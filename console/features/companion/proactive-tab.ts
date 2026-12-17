/**
 * Section 3 of 「情感与记忆」: 主动陪伴 (Proactive Companion Engine)
 * Strictly follows Coopanion's native design language:
 * - Native `ui.statgrid` live scene telemetry + `ui.pill` beside heading
 * - One setting per `companion-row` with `.home-note` hints & instant auto-save
 * - Advanced pacing, custom app rules, gate test & recent ledger neatly organized inside `ui.foldSheet`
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
import { actionProblem } from '../../base/ui/problem.ts';
import { BRAIN_PAGE, emptyInline, errText, fmtTime, outlineButton, runLocked, type RowBuilder } from './shared.ts';

interface ProactiveStatusView {
  config: ProactiveConfig;
  unansweredStreak: number;
  effectiveCooldownMinutes: number;
  currentScene?: SceneAssessment;
  recentOutreach: OutreachRecord[];
}

const REASON_LABELS: Record<ProactiveReasonCode, string> = {
  delivered: '已直接送出',
  queued: '已排队待桌宠播报',
  disabled: '主动陪伴总开关已关闭',
  quiet_hours: '当前处于免打扰时段',
  user_away: '检测到已离席，无限期推迟',
  deep_work_quiet: '深度工作 / 专注态，已自动静音',
  fullscreen_active: '未知全屏应用运行中，已静音避让',
  user_busy: '你正在输入或说话，暂不打扰',
  cooldown_active: '尚在退避冷却期内',
  in_flight: '上一轮主动陪伴仍在生成或等待播报',
  no_candidate: '当前没有合适的搭话话题',
  draft_empty: '未生成合适台词（请检查模型连接）',
  blocked_directive: '撞上用户禁令词，已静默拦截',
  blocked_anti_repeat: '与近期话题或内容重复，已拦截',
  preempted_by_user: '你刚好发起互动，已礼貌让位',
  delivery_failed: '投递至桌宠失败，请检查桌面运行状态',
};

const SCENE_LABELS: Record<ActivityScene, string> = {
  entertainment_game: '游戏陪玩',
  deep_work: '深度工作',
  casual: '日常休闲',
  away: '已离席',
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
  { value: 'ignore', label: '交由自动判断' },
];

const RULE_MODE_LABELS: Record<SceneRuleMode, string> = Object.fromEntries(
  RULE_MODE_OPTIONS.map((o) => [o.value, o.label]),
) as Record<SceneRuleMode, string>;

export interface ProactiveTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildProactiveTab(ctx: PageContext, row: RowBuilder): ProactiveTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const doc = ctx.root.ownerDocument;
  const problem = actionProblem(ui, doc, signal);

  const wrap = ui.h('div', 'companion-section-group');
  const sheet = ui.sheet({
    title: '主动陪伴',
    desc: '结合键鼠与手柄输入、四态场景感知（游戏陪玩 / 深度工作 / 日常 / 离席）与三层防复读门控决定开口时机。',
  });
  const statusPill = ui.pill('读取中', 'off');
  sheet.el.querySelector(':scope > h3')?.append(statusPill);

  let lastStatus: ProactiveStatusView | null = null;
  let lastDigest = '';
  let inFlight = 0;
  let ruleBusy = false;

  /* ---------- Live Telemetry StatGrid ---------- */
  const sceneVal = ui.h('span', null, '—');
  const inputVal = ui.h('span', null, '—');
  const cooldownVal = ui.h('span', null, '—');
  const streakVal = ui.h('span', null, '0 次');
  const statGrid = ui.statgrid([
    { k: '当前场景', v: sceneVal, accent: true },
    { k: '设备输入', v: inputVal },
    { k: '有效冷却', v: cooldownVal },
    { k: '连续未回复', v: streakVal },
  ]);
  const sceneDetailNote = ui.h('p', 'home-note');

  const callSave = async (
    patch: Partial<ProactiveConfig>,
    anchor: HTMLElement,
    lockEls: Array<{ disabled: boolean }> = [],
  ): Promise<boolean> => {
    inFlight += 1;
    try {
      const next = await runLocked(ui, lockEls, () =>
        invokePanel<ProactiveStatusView>(BRAIN_PAGE, 'proactive', 'save', [patch], opts),
      );
      if (signal.aborted) return false;
      applyStatus(next, true);
      return true;
    } catch (err) {
      if (!signal.aborted) {
        problem(anchor, `保存失败：${errText(err)}`);
        if (lastStatus) applyStatus(lastStatus, true);
      }
      return false;
    } finally {
      inFlight = Math.max(0, inFlight - 1);
    }
  };

  /* ---------- Core Toggles (one setting per native companion-row) ---------- */
  const enabledSw = ui.checkbox('在合适时机主动开口陪伴', {
    onChange: (on) => void callSave({ enabled: on }, enabledSw.el),
  });
  const privacySw = ui.checkbox('锁定静默前台窗口标题感知与视觉看屏', {
    onChange: (on) => void callSave({ privacyMode: on }, privacySw.el),
  });
  const sceneAwareSw = ui.checkbox('自动识别游戏陪玩、深度工作、日常与离席', {
    onChange: (on) => void callSave({ sceneAwareEnabled: on }, sceneAwareSw.el),
  });
  const gameCompSw = ui.checkbox('打游戏与看视频时适度加快陪玩频率', {
    onChange: (on) => void callSave({ gameCompanionEnabled: on }, gameCompSw.el),
  });
  const workQuietSw = ui.checkbox('编程、办公、会议与番茄专注时保持安静', {
    onChange: (on) => void callSave({ workQuietEnabled: on }, workQuietSw.el),
  });
  const afkDeferSw = ui.checkbox('键鼠与手柄无操作时无限推迟主动搭话', {
    onChange: (on) => void callSave({ afkDeferEnabled: on }, afkDeferSw.el),
  });

  /* ---------- Core Numeric Rows (auto-save on change / Enter) ---------- */
  const makeNumField = (
    label: string,
    key: keyof ProactiveConfig,
    min: number,
    max: number,
    step: string,
    isFloat: boolean,
  ) => {
    const inp = ui.input({ type: 'number' });
    inp.min = String(min);
    inp.max = String(max);
    inp.step = step;
    inp.addEventListener('change', () => {
      const raw = inp.value.trim();
      const n = isFloat ? Math.round(Number(raw) * 100) / 100 : Math.round(Number(raw));
      if (!raw || !Number.isFinite(n) || n < min || n > max) {
        inp.value = inp.dataset.saved ?? '';
        problem(inp, `${label}须在 ${min}–${max} 之间`);
        return;
      }
      inp.value = String(n);
      if (inp.value === inp.dataset.saved) return;
      void callSave({ [key]: n } as Partial<ProactiveConfig>, inp).then((ok) => {
        if (ok && !signal.aborted) inp.dataset.saved = String(n);
      });
    }, { signal });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); }, { signal });
    return inp;
  };

  const makeUnitRow = (
    label: string,
    key: keyof ProactiveConfig,
    min: number,
    max: number,
    unit: string,
    hint?: string,
    isFloat = false,
  ) => {
    const inp = makeNumField(label, key, min, max, isFloat ? '0.05' : '1', isFloat);
    const box = ui.h('div', 'companion-rangebox');
    box.append(inp, ui.h('span', 'companion-rangeval', unit));
    return { el: row(label, box, hint), inp };
  };

  const intervalRow = makeUnitRow('基础间隔', 'intervalMinutes', 5, 480, '分钟', '连续未获回复时自动按 1× → 2× → 4× 指数退避。');

  const quietStartIn = makeNumField('免打扰开始', 'quietStartHour', 0, 23, '1', false);
  const quietEndIn = makeNumField('免打扰结束', 'quietEndHour', 0, 23, '1', false);
  const quietBox = ui.h('div', 'companion-rangebox');
  quietBox.append(quietStartIn, ui.h('span', 'companion-rangeval', '时 至'), quietEndIn, ui.h('span', 'companion-rangeval', '时'));

  sheet.body.append(
    statGrid,
    sceneDetailNote,
    row('主动搭话', enabledSw.el),
    row('隐私模式', privacySw.el),
    row('场景感知', sceneAwareSw.el),
    row('游戏陪玩', gameCompSw.el),
    row('工作免打扰', workQuietSw.el),
    row('离席推迟', afkDeferSw.el),
    intervalRow.el,
    row('免打扰时段', quietBox, '支持跨午夜，例如 23 时至 8 时。'),
  );

  /* ---------- Advanced Folded Sheet: Pacing, App Rules, Gate Test & Ledger ---------- */
  const advSheet = ui.foldSheet('companion-proactive-advanced', {
    title: '节奏微调、应用归属与门控测试',
    desc: '所有数值修改后按回车或移开焦点自动保存。',
  });

  const aiSceneSw = ui.checkbox('陌生程序调用一次轻量模型自动归类（缓存 6 小时）', {
    onChange: (on) => void callSave({ aiSceneClassifierEnabled: on }, aiSceneSw.el),
  });
  const greetSw = ui.checkbox('启动时温和问候（每日轮换角度，不重复寒暄）', {
    onChange: (on) => void callSave({ startupGreeting: on }, greetSw.el),
  });
  const breakSw = ui.checkbox('连续使用电脑超过阈值后温和提醒休息', {
    onChange: (on) => void callSave({ breakReminder: on }, breakSw.el),
  });

  const breakRow = makeUnitRow('久坐阈值', 'breakMinutes', 20, 360, '分钟');
  const afkRow = makeUnitRow('离席阈值', 'afkMinutes', 1, 60, '分钟');
  const intensityWinRow = makeUnitRow('操作密度窗口', 'intensityWindowSeconds', 10, 120, '秒');
  const gameMultRow = makeUnitRow('陪玩冷却倍率', 'gameCooldownMultiplier', 0.15, 1, '倍', '游戏陪玩态按该倍率缩短等待（密集操作再缩 25%）。', true);
  const gameMinRow = makeUnitRow('陪玩最短间隔', 'gameMinIntervalMinutes', 2, 60, '分钟');

  /* Custom App Rules */
  const rulePatternIn = ui.input({ placeholder: '进程名、路径关键词或窗口标题（如：eldenring.exe / 哔哩哔哩）' });
  const ruleModeSel = ui.select({ value: 'entertainment_game', options: RULE_MODE_OPTIONS });
  const ruleDelBtns: HTMLButtonElement[] = [];
  const mutateRules = (nextRules: SceneAppRule[], anchor: HTMLElement, onSuccess?: () => void) => {
    if (ruleBusy) return;
    ruleBusy = true;
    void callSave({ sceneRules: nextRules }, anchor, [ruleAddBtn, rulePatternIn, ruleModeSel, ...ruleDelBtns]).then((ok) => {
      if (ok && !signal.aborted) onSuccess?.();
    }).finally(() => {
      ruleBusy = false;
    });
  };
  const ruleAddBtn = ui.button('添加规则', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      const pattern = rulePatternIn.value.trim();
      if (!pattern) { rulePatternIn.focus(); return; }
      const mode = ruleModeSel.value as SceneRuleMode;
      const existing = lastStatus?.config.sceneRules ?? [];
      const deduped = existing.filter((r) => r.pattern.toLowerCase() !== pattern.toLowerCase());
      const nextRules: SceneAppRule[] = [...deduped, { id: `rule-${Date.now()}`, pattern, mode }];
      mutateRules(nextRules, ruleAddBtn, () => {
        rulePatternIn.value = '';
        ui.toast(`已添加规则「${pattern}」`, 'ok');
      });
    },
  });
  rulePatternIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') ruleAddBtn.click(); }, { signal });
  const ruleBar = ui.rowbar();
  rulePatternIn.style.flex = '1 1 200px';
  ruleBar.append(rulePatternIn, ruleModeSel, ruleAddBtn);
  const rulesList = ui.h('div', 'companion-card-list');
  const rulesBox = ui.h('div');
  rulesBox.append(ruleBar, rulesList);

  /* Live Gate Test (left-aligned outlined button + inline result) */
  const testResultLine = ui.msgline('');
  const testBtn = outlineButton(ui, '立即测试门控', () => {
    testResultLine.classList.remove('bad');
    testResultLine.textContent = '正在执行完整门控检验…';
    inFlight += 1;
    void (async () => {
      let okToSync = false;
      try {
        const out = await runLocked(ui, [testBtn], () =>
          invokePanel<ProactiveOutcome>(BRAIN_PAGE, 'proactive', 'triggerNow', [], opts),
        );
        if (signal.aborted) return;
        const label = REASON_LABELS[out.reasonCode] ?? out.reasonCode;
        testResultLine.classList.toggle('bad', !out.ok);
        testResultLine.textContent = out.ok
          ? `${label}：${out.text ?? ''}`
          : `未触发（${label}）`;
        okToSync = true;
      } catch (err) {
        if (!signal.aborted) {
          testResultLine.classList.add('bad');
          testResultLine.textContent = `测试失败：${errText(err)}`;
        }
      } finally {
        inFlight = Math.max(0, inFlight - 1);
      }
      if (okToSync && !signal.aborted) await sync();
    })();
  });
  const testBar = ui.rowbar();
  testBar.append(testBtn, testResultLine);

  /* Recent Outreach Ledger */
  const ledgerList = ui.h('div', 'companion-card-list');

  advSheet.body.append(
    row('AI 辅助归类', aiSceneSw.el),
    row('启动问候', greetSw.el),
    row('久坐提醒', breakSw.el),
    breakRow.el,
    afkRow.el,
    intensityWinRow.el,
    gameMultRow.el,
    gameMinRow.el,
    row('应用归属规则', rulesBox, '手动指定优先于自动识别，仅次于离席推迟与番茄专注锁。'),
    row('门控测试', testBar, '跳过基础间隔冷却，立即验证当前禁令与防复读效果。'),
    row('近期播报记录', ledgerList, '仅在桌宠真正播报成功后入账。'),
  );

  wrap.append(sheet.el, advSheet.el);

  /* ---------- Renderers ---------- */
  function renderRules(rules: SceneAppRule[]): void {
    rulesList.replaceChildren();
    ruleDelBtns.length = 0;
    if (!rules.length) {
      rulesList.append(emptyInline(ui, '暂无自定义规则（当前自动识别手柄、Steam/Epic 游戏目录、常见 IDE/会议软件与视频站）'));
      return;
    }
    for (const r of rules) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      const left = ui.h('div', 'companion-item-inline');
      left.append(
        ui.h('span', 'companion-item-title', r.pattern),
        ui.chip(RULE_MODE_LABELS[r.mode] ?? r.mode, r.mode === 'entertainment_game' ? 'accent' : r.mode === 'deep_work' ? 'warn' : undefined),
      );
      const delBtn = ui.button('删除', {
        size: 'sm',
        variant: 'danger',
        onClick: () => {
          const nextRules = (lastStatus?.config.sceneRules ?? []).filter(
            (x) => x.pattern.toLowerCase() !== r.pattern.toLowerCase(),
          );
          mutateRules(nextRules, delBtn);
        },
      });
      ruleDelBtns.push(delBtn);
      head.append(left, delBtn);
      item.append(head);
      rulesList.append(item);
    }
  }

  function renderLedger(records: OutreachRecord[]): void {
    ledgerList.replaceChildren();
    if (!records.length) {
      ledgerList.append(emptyInline(ui, '近期尚无已播报的主动搭话记录'));
      return;
    }
    for (const r of [...records].reverse().slice(0, 12)) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      head.append(ui.h('div', 'companion-item-text', r.text));
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(ui.chip(r.topicKey), ui.h('span', null, fmtTime(r.deliveredAt)));
      if (r.angle) meta.append(ui.chip(r.angle));
      item.append(head, meta);
      ledgerList.append(item);
    }
  }

  function applyStatus(st: ProactiveStatusView, force = false): void {
    const digest = JSON.stringify(st);
    if (!force && digest === lastDigest) return;
    lastDigest = digest;
    lastStatus = st;

    const c = st.config;
    enabledSw.setChecked(c.enabled);
    privacySw.setChecked(c.privacyMode);
    sceneAwareSw.setChecked(c.sceneAwareEnabled);
    gameCompSw.setChecked(c.gameCompanionEnabled);
    workQuietSw.setChecked(c.workQuietEnabled);
    afkDeferSw.setChecked(c.afkDeferEnabled);
    aiSceneSw.setChecked(c.aiSceneClassifierEnabled);
    greetSw.setChecked(c.startupGreeting);
    breakSw.setChecked(c.breakReminder);

    const active = doc.activeElement;
    const setNum = (inp: HTMLInputElement, val: number) => {
      inp.dataset.saved = String(val);
      if (active !== inp) inp.value = String(val);
    };
    setNum(intervalRow.inp, c.intervalMinutes);
    setNum(quietStartIn, c.quietStartHour);
    setNum(quietEndIn, c.quietEndHour);
    setNum(breakRow.inp, c.breakMinutes);
    setNum(afkRow.inp, c.afkMinutes);
    setNum(intensityWinRow.inp, c.intensityWindowSeconds);
    setNum(gameMultRow.inp, c.gameCooldownMultiplier);
    setNum(gameMinRow.inp, c.gameMinIntervalMinutes);

    const sc = st.currentScene;
    if (!c.enabled) {
      statusPill.textContent = '已关闭';
      statusPill.className = 'pill off';
    } else if (c.privacyMode) {
      statusPill.textContent = '隐私静默';
      statusPill.className = 'pill off';
    } else if (sc) {
      statusPill.textContent = SCENE_LABELS[sc.scene];
      statusPill.className = sc.scene === 'entertainment_game' || sc.scene === 'casual' ? 'pill on' : 'pill off';
    } else {
      statusPill.textContent = '运行中';
      statusPill.className = 'pill on';
    }

    sceneVal.textContent = sc ? SCENE_LABELS[sc.scene] : (c.enabled ? '待判定' : '已关闭');
    inputVal.textContent = sc
      ? `${INTENSITY_LABELS[sc.intensity]}${sc.gamepadActive ? ' · 手柄' : ''}`
      : '—';
    cooldownVal.textContent = `${st.effectiveCooldownMinutes} 分`;
    streakVal.textContent = `${st.unansweredStreak} 次`;

    sceneDetailNote.textContent = sc
      ? `${sc.processName ? `前台：${sc.processName} · ` : ''}判定依据：${sc.reason}`
      : '';
    sceneDetailNote.hidden = !sceneDetailNote.textContent;

    renderRules(c.sceneRules ?? []);
    renderLedger(st.recentOutreach ?? []);
  }

  async function sync(): Promise<void> {
    if (inFlight > 0) return;
    try {
      const st = await invokePanel<ProactiveStatusView>(BRAIN_PAGE, 'proactive', 'status', [], opts);
      if (!signal.aborted && inFlight === 0) applyStatus(st);
    } catch (err) {
      if (!signal.aborted) {
        lastDigest = '';
        statusPill.textContent = '读取失败';
        statusPill.className = 'pill off';
        sceneDetailNote.hidden = false;
        sceneDetailNote.textContent = `无法读取主动陪伴状态：${errText(err)}`;
      }
    }
  }

  return { el: wrap, sync };
}
