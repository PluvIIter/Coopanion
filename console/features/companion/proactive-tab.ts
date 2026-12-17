/**
 * Tab 3: 主动陪伴 (Proactive Companion Engine)
 * - Live 4-state scene assessment banner (`entertainment_game` / `deep_work` / `casual` / `away`) + input intensity & gamepad indicator
 * - All toggles & validated numeric parameters (interval, break, quiet hours, AFK infinite deferral, game companion pacing, intensity window)
 * - User-editable Scene App Rules table (override any process/title as game/work/casual/ignore)
 * - Independent live gate test with all 15 reason codes + recent outreach ledger
 */
import type {
  ActivityScene,
  InputIntensityLevel,
  OutreachRecord,
  ProactiveConfig,
  ProactiveOutcome,
  ProactiveReasonCode,
  SceneAppRule,
  SceneAssessment,
  SceneRuleMode,
} from 'companion-proactive';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { badge, BRAIN_PAGE, errText, fmtTime, runLocked, type RowBuilder } from './shared.ts';

interface ProactiveStatusView {
  config: ProactiveConfig;
  unansweredStreak: number;
  effectiveCooldownMinutes: number;
  currentScene?: SceneAssessment;
  recentOutreach: OutreachRecord[];
}

const REASON_LABELS: Record<ProactiveReasonCode, string> = {
  delivered: '已直接送出',
  queued: '已排队待桌宠播报（播报成功后再计入冷却）',
  disabled: '主动陪伴总开关已关闭',
  quiet_hours: '当前处于免打扰时段',
  user_away: '检测到已离席（键鼠与手柄无操作），无限期推迟',
  deep_work_quiet: '当前处于深度工作 / 会议 / 专注态，已自动静音免打扰',
  fullscreen_active: '检测到未知全屏应用运行中，已静音避让',
  user_busy: '你正在输入或语音说话，暂不打扰',
  cooldown_active: '尚在退避冷却期内',
  in_flight: '上一轮主动陪伴仍在生成或等待播报',
  no_candidate: '当前没有合适的搭话话题',
  draft_empty: '未生成合适台词（请检查辅助模型或主模型连接）',
  blocked_directive: '撞上用户禁令词，已静默拦截',
  blocked_anti_repeat: '与近期话题或内容重复，已拦截',
  preempted_by_user: '用户刚好发起互动，已礼貌让位',
};

const SCENE_LABELS: Record<ActivityScene, string> = {
  entertainment_game: '游戏 / 娱乐陪玩态',
  deep_work: '深度工作免打扰态',
  casual: '日常休闲态',
  away: '已离席（推迟中）',
};

const INTENSITY_LABELS: Record<InputIntensityLevel, string> = {
  idle: '静止',
  low: '轻度',
  medium: '活跃',
  intense: '密集操作',
};

const RULE_MODE_OPTIONS: Array<{ value: SceneRuleMode; label: string }> = [
  { value: 'entertainment_game', label: '游戏 / 娱乐陪玩' },
  { value: 'deep_work', label: '深度工作免打扰' },
  { value: 'casual', label: '日常休闲' },
  { value: 'ignore', label: '不干预（交给自动判断）' },
];

const RULE_MODE_LABELS: Record<SceneRuleMode, string> = Object.fromEntries(
  RULE_MODE_OPTIONS.map((o) => [o.value, o.label]),
) as Record<SceneRuleMode, string>;

function parseBoundedInt(raw: string, min: number, max: number, label: string): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${label}不能为空` };
  if (!/^-?\d+$/.test(trimmed)) return { ok: false, error: `${label}必须为整数` };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < min || n > max) {
    return { ok: false, error: `${label}须在 ${min}–${max} 之间` };
  }
  return { ok: true, value: n };
}

function parseBoundedFloat(raw: string, min: number, max: number, label: string): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${label}不能为空` };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < min || n > max) {
    return { ok: false, error: `${label}须在 ${min}–${max} 之间` };
  }
  return { ok: true, value: Math.round(n * 100) / 100 };
}

export interface ProactiveTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildProactiveTab(ctx: PageContext, row: RowBuilder): ProactiveTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const sheet = ui.sheet({
    title: '主动陪伴与场景感知',
    desc: '全设备输入（键鼠 + 手柄）+ 四态场景判断（游戏陪玩加速 / 深度工作静音 / 离席无限推迟）+ 禁令与三层防复读。',
  });

  let lastStatus: ProactiveStatusView | null = null;
  let lastStatusDigest = '';
  let inFlightActions = 0;
  const liveStatusLine = ui.h('div', 'companion-banner');
  const sceneDetailLine = ui.h('div', 'companion-hint-line');
  const saveMsgLine = ui.msgline('');
  const testResultLine = ui.msgline('');

  const callSave = async (
    patch: Partial<ProactiveConfig>,
    lockEls: Array<{ disabled: boolean }> = [],
    clearDirty = false,
  ): Promise<boolean> => {
    inFlightActions += 1;
    try {
      const next = await runLocked(ui, lockEls, () =>
        invokePanel<ProactiveStatusView>(BRAIN_PAGE, 'proactive', 'save', [patch], opts),
      );
      if (signal.aborted) return false;
      if (clearDirty) timingDirty = false;
      applyStatus(next, true);
      return true;
    } catch (err) {
      if (!signal.aborted) {
        const msg = `保存失败：${errText(err)}`;
        saveMsgLine.textContent = msg;
        ui.toast(msg, 'bad');
        if (lastStatus) applyStatus(lastStatus, true);
      }
      return false;
    } finally {
      inFlightActions = Math.max(0, inFlightActions - 1);
    }
  };

  /* ---------- Master & Scene Toggles ---------- */
  const enabledSw = ui.checkbox('允许主动搭话', {
    onChange: (on) => void callSave({ enabled: on }),
  });
  const privacySw = ui.checkbox('隐私模式（严格禁止读取前台进程与窗口标题，仅依靠记忆与约定）', {
    onChange: (on) => void callSave({ privacyMode: on }),
  });
  const sceneAwareSw = ui.checkbox('启用四态智能场景判断（识别游戏陪玩 / 深度工作 / 日常休闲 / 离席）', {
    onChange: (on) => void callSave({ sceneAwareEnabled: on }),
  });
  const gameCompSw = ui.checkbox('游戏 / 娱乐陪玩模式（全屏打游戏也允许开口，密集操作时加快节奏）', {
    onChange: (on) => void callSave({ gameCompanionEnabled: on }),
  });
  const workQuietSw = ui.checkbox('深度工作 / 会议自动免打扰（写代码、文档、开会、演示、番茄专注期静音）', {
    onChange: (on) => void callSave({ workQuietEnabled: on }),
  });
  const afkDeferSw = ui.checkbox('离席无限推迟（键鼠与手柄全部无操作超时后，暂停一切主动搭话直到回来）', {
    onChange: (on) => void callSave({ afkDeferEnabled: on }),
  });
  const aiSceneSw = ui.checkbox('未知软件 AI 辅助归类（陌生程序调用一次轻量模型识别并缓存 6 小时）', {
    onChange: (on) => void callSave({ aiSceneClassifierEnabled: on }),
  });
  const greetSw = ui.checkbox('启动时温和问候（每日轮换角度，不重复客服寒暄）', {
    onChange: (on) => void callSave({ startupGreeting: on }),
  });
  const breakSw = ui.checkbox('久坐休息提醒（连续使用电脑超过阈值后温和关心）', {
    onChange: (on) => void callSave({ breakReminder: on }),
  });
  const switchBox = ui.h('div', 'companion-switchbox');
  switchBox.append(
    enabledSw.el,
    privacySw.el,
    sceneAwareSw.el,
    gameCompSw.el,
    workQuietSw.el,
    afkDeferSw.el,
    aiSceneSw.el,
    greetSw.el,
    breakSw.el,
  );

  /* ---------- Validated Numeric Timing & Scene Parameters ---------- */
  let timingDirty = false;
  const makeNumInput = (min: number, max: number, step = '1') => {
    const el = ui.input({ type: 'number', onInput: () => { timingDirty = true; } });
    el.min = String(min);
    el.max = String(max);
    el.step = step;
    el.classList.add('companion-num-input');
    return el;
  };
  const intervalIn = makeNumInput(5, 480);
  const breakIn = makeNumInput(20, 360);
  const quietStartIn = makeNumInput(0, 23);
  const quietEndIn = makeNumInput(0, 23);
  const afkMinIn = makeNumInput(1, 60);
  const intensityWinIn = makeNumInput(10, 120);
  const gameMultIn = makeNumInput(0.15, 1, '0.05');
  const gameMinIn = makeNumInput(2, 60);

  const saveTimingBtn = ui.button('保存全部参数', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      const rInt = parseBoundedInt(intervalIn.value, 5, 480, '基础间隔');
      if (!rInt.ok) { saveMsgLine.textContent = rInt.error; return; }
      const rBreak = parseBoundedInt(breakIn.value, 20, 360, '久坐提醒阈值');
      if (!rBreak.ok) { saveMsgLine.textContent = rBreak.error; return; }
      const rStart = parseBoundedInt(quietStartIn.value, 0, 23, '免打扰开始小时');
      if (!rStart.ok) { saveMsgLine.textContent = rStart.error; return; }
      const rEnd = parseBoundedInt(quietEndIn.value, 0, 23, '免打扰结束小时');
      if (!rEnd.ok) { saveMsgLine.textContent = rEnd.error; return; }
      const rAfk = parseBoundedInt(afkMinIn.value, 1, 60, '离席推迟阈值');
      if (!rAfk.ok) { saveMsgLine.textContent = rAfk.error; return; }
      const rWin = parseBoundedInt(intensityWinIn.value, 10, 120, '操作密度窗口');
      if (!rWin.ok) { saveMsgLine.textContent = rWin.error; return; }
      const rMult = parseBoundedFloat(gameMultIn.value, 0.15, 1, '陪玩冷却倍率');
      if (!rMult.ok) { saveMsgLine.textContent = rMult.error; return; }
      const rGameMin = parseBoundedInt(gameMinIn.value, 2, 60, '陪玩最短间隔');
      if (!rGameMin.ok) { saveMsgLine.textContent = rGameMin.error; return; }

      saveMsgLine.textContent = '';
      void callSave({
        intervalMinutes: rInt.value,
        breakMinutes: rBreak.value,
        quietStartHour: rStart.value,
        quietEndHour: rEnd.value,
        afkMinutes: rAfk.value,
        intensityWindowSeconds: rWin.value,
        gameCooldownMultiplier: rMult.value,
        gameMinIntervalMinutes: rGameMin.value,
      }, [saveTimingBtn], true).then((ok) => {
        if (ok && !signal.aborted) {
          saveMsgLine.textContent = '已保存主动陪伴与场景感知参数。';
        }
      });
    },
  });

  const timingRow1 = ui.h('div', 'companion-inline');
  timingRow1.append(
    ui.h('span', null, '基础间隔（分）'),
    intervalIn,
    ui.h('span', null, '久坐阈值（分）'),
    breakIn,
    ui.h('span', null, '免打扰（时）'),
    quietStartIn,
    ui.h('span', null, '至'),
    quietEndIn,
  );
  const timingRow2 = ui.h('div', 'companion-inline');
  timingRow2.append(
    ui.h('span', null, '离席阈值（分）'),
    afkMinIn,
    ui.h('span', null, '操作密度窗口（秒）'),
    intensityWinIn,
    ui.h('span', null, '陪玩冷却倍率'),
    gameMultIn,
    ui.h('span', null, '陪玩最短间隔（分）'),
    gameMinIn,
    saveTimingBtn,
  );
  const timingBox = ui.h('div', 'companion-switchbox');
  timingBox.append(timingRow1, timingRow2, saveMsgLine);

  /* ---------- Custom Scene App Rules Table ---------- */
  const rulePatternIn = ui.input({ placeholder: '进程名、路径关键词或窗口标题（如：eldenring.exe / 哔哩哔哩 / notion）' });
  const ruleModeSel = ui.select({ value: 'entertainment_game', options: RULE_MODE_OPTIONS });
  const ruleAddBtn = ui.button('添加规则', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      const pattern = rulePatternIn.value.trim();
      if (!pattern) return;
      const prev = lastStatus?.config.sceneRules ?? [];
      const nextRules: SceneAppRule[] = [
        ...prev,
        { id: `rule_${Date.now().toString(36)}`, pattern, mode: ruleModeSel.value as SceneRuleMode },
      ];
      void callSave({ sceneRules: nextRules }, [ruleAddBtn, rulePatternIn]).then((ok) => {
        if (ok && !signal.aborted) {
          rulePatternIn.value = '';
          saveMsgLine.textContent = `已添加自定义场景规则「${pattern}」。`;
        }
      });
    },
  });
  const ruleAddRow = ui.h('div', 'companion-inline');
  ruleAddRow.append(rulePatternIn, ruleModeSel, ruleAddBtn);
  const rulesList = ui.h('div', 'companion-card-list');
  const rulesBox = ui.h('div');
  rulesBox.append(ruleAddRow, rulesList);

  /* ---------- Independent Live Test ---------- */
  const testBtn = ui.button('立即测试一次主动陪伴门控', {
    size: 'sm',
    onClick: () => {
      testResultLine.textContent = '正在执行四态场景判断与草稿生成…';
      inFlightActions += 1;
      void runLocked(ui, [testBtn], () =>
        invokePanel<ProactiveOutcome>(BRAIN_PAGE, 'proactive', 'triggerNow', [], opts),
      ).then((res) => {
        if (signal.aborted) return;
        const label = REASON_LABELS[res.reasonCode] ?? res.reasonCode;
        const sc = res.scene ? ` [${SCENE_LABELS[res.scene]}]` : '';
        testResultLine.textContent = res.ok && res.text
          ? `${label}${sc}：「${res.text}」`
          : `本次未触发${sc}：${label}`;
      }).catch((err) => {
        if (!signal.aborted) testResultLine.textContent = `测试失败：${errText(err)}`;
      }).finally(() => {
        inFlightActions = Math.max(0, inFlightActions - 1);
        if (!signal.aborted) void sync();
      });
    },
  });
  const testBox = ui.h('div', 'companion-switchbox');
  testBox.append(testBtn, testResultLine);

  /* ---------- Recent Outreach Ledger ---------- */
  const outreachList = ui.h('div', 'companion-card-list');
  const statusBox = ui.h('div');
  statusBox.append(liveStatusLine, sceneDetailLine);

  sheet.body.append(
    row('运行与场景状态', statusBox),
    row('主动与场景开关', switchBox, '关闭隐私模式时仅读取本机前台进程名与窗口标题，不上传任何截屏；手柄与全屏 D3D 检测无需隐私权限即可自动生效。'),
    row('频率与阈值参数', timingBox, '连续未获回复时自动 1× → 2× → 4× 指数退避；游戏陪玩态按倍率加快节奏（密集操作时再缩短 25%，不低于最短间隔）。'),
    row('自定义应用归属', rulesBox, '手动指定某款软件或网页归属；匹配优先级高于自动判断，仅次于离席推迟与专注锁。'),
    row('手动测试门控', testBox, '跳过基础间隔冷却，立即检验当前禁令与防复读门控效果。'),
    row('近期主动记录', outreachList, '仅在桌宠真正播报成功后入账，用于防复读校验与状态追踪。'),
  );

  function renderRules(rules: readonly SceneAppRule[]): void {
    rulesList.replaceChildren();
    if (!rules.length) {
      rulesList.append(ui.placeholder('暂无自定义规则（当前自动识别手柄、Steam/Epic 游戏目录、常见 IDE/会议软件与主流视频网站）'));
      return;
    }
    for (const r of rules) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      head.append(ui.h('div', 'companion-item-text', r.pattern));
      const delBtn = ui.button('删除', {
        size: 'sm',
        variant: 'danger',
        onClick: () => {
          const nextRules = (lastStatus?.config.sceneRules ?? []).filter((x) => x.id !== r.id);
          void callSave({ sceneRules: nextRules }, [delBtn]);
        },
      });
      head.append(delBtn);
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(badge(ui, RULE_MODE_LABELS[r.mode] ?? r.mode, r.mode === 'entertainment_game' ? 'accent' : r.mode === 'deep_work' ? 'warn' : 'default'));
      item.append(head, meta);
      rulesList.append(item);
    }
  }

  function applyStatus(st: ProactiveStatusView, force = false): void {
    const digest = JSON.stringify(st);
    if (!force && digest === lastStatusDigest) return;
    lastStatusDigest = digest;
    lastStatus = st;
    enabledSw.setChecked(st.config.enabled);
    privacySw.setChecked(st.config.privacyMode);
    sceneAwareSw.setChecked(st.config.sceneAwareEnabled);
    gameCompSw.setChecked(st.config.gameCompanionEnabled);
    workQuietSw.setChecked(st.config.workQuietEnabled);
    afkDeferSw.setChecked(st.config.afkDeferEnabled);
    aiSceneSw.setChecked(st.config.aiSceneClassifierEnabled);
    greetSw.setChecked(st.config.startupGreeting);
    breakSw.setChecked(st.config.breakReminder);

    if (!timingDirty) {
      const active = ctx.root.ownerDocument.activeElement;
      if (active !== intervalIn) intervalIn.value = String(st.config.intervalMinutes);
      if (active !== breakIn) breakIn.value = String(st.config.breakMinutes);
      if (active !== quietStartIn) quietStartIn.value = String(st.config.quietStartHour);
      if (active !== quietEndIn) quietEndIn.value = String(st.config.quietEndHour);
      if (active !== afkMinIn) afkMinIn.value = String(st.config.afkMinutes);
      if (active !== intensityWinIn) intensityWinIn.value = String(st.config.intensityWindowSeconds);
      if (active !== gameMultIn) gameMultIn.value = String(st.config.gameCooldownMultiplier);
      if (active !== gameMinIn) gameMinIn.value = String(st.config.gameMinIntervalMinutes);
    }

    const sc = st.currentScene;
    liveStatusLine.className = `companion-banner ${st.config.enabled ? 'is-ok' : 'is-warn'}`;
    liveStatusLine.textContent = st.config.enabled
      ? `主动陪伴运行中 · 当前场景：${sc ? SCENE_LABELS[sc.scene] : '未知'} · 当前冷却 ${st.effectiveCooldownMinutes} 分钟 · 连续未回复 ${st.unansweredStreak} 次`
      : '主动陪伴总开关已关闭（不会自动搭话）';
    sceneDetailLine.textContent = sc
      ? `判定依据：${sc.reason} · 操作密度：${INTENSITY_LABELS[sc.intensity]}${sc.gamepadActive ? ' · 手柄活跃' : ''}${sc.idleMs !== null ? ` · 已静止 ${Math.floor(sc.idleMs / 1000)} 秒` : ''}`
      : '';

    renderRules(st.config.sceneRules ?? []);

    outreachList.replaceChildren();
    const recent = st.recentOutreach ?? [];
    if (!recent.length) {
      outreachList.append(ui.placeholder('近期尚无已播报的主动搭话记录'));
      return;
    }
    for (const r of [...recent].reverse()) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      head.append(ui.h('div', 'companion-item-text', r.text));
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(
        badge(ui, r.topicKey, 'accent'),
        ui.h('span', null, fmtTime(r.deliveredAt)),
      );
      if (r.angle) meta.append(badge(ui, `角度：${r.angle}`));
      item.append(head, meta);
      outreachList.append(item);
    }
  }

  async function sync(): Promise<void> {
    if (inFlightActions > 0) return;
    try {
      const st = await invokePanel<ProactiveStatusView>(BRAIN_PAGE, 'proactive', 'status', [], opts);
      if (!signal.aborted && inFlightActions === 0) applyStatus(st);
    } catch (err) {
      if (!signal.aborted) liveStatusLine.textContent = `主动陪伴状态加载失败：${errText(err)}`;
    }
  }

  return { el: sheet.el, sync };
}
