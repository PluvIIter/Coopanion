/**
 * Tab 3: 主动陪伴 (Proactive Companion Engine)
 * - Strict non-empty validated numeric inputs (intervalMinutes, breakMinutes, quietStartHour, quietEndHour)
 * - Separate persistent runtime status line & independent trigger test result line (all 13 reason codes mapped)
 * - Recent outreach history ledger (`recentOutreach`)
 */
import type { OutreachRecord, ProactiveConfig, ProactiveOutcome, ProactiveReasonCode } from 'companion-proactive';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { badge, BRAIN_PAGE, errText, fmtTime, runLocked, type RowBuilder } from './shared.ts';

interface ProactiveStatusView {
  config: ProactiveConfig;
  unansweredStreak: number;
  effectiveCooldownMinutes: number;
  recentOutreach: OutreachRecord[];
}

const REASON_LABELS: Record<ProactiveReasonCode, string> = {
  delivered: '已直接送出',
  queued: '已排队待桌宠播报（播报成功后再计入冷却）',
  disabled: '主动陪伴总开关已关闭',
  quiet_hours: '当前处于免打扰时段',
  fullscreen_active: '检测到全屏应用或游戏运行中，已静音避让',
  user_busy: '你正在输入或语音说话，暂不打扰',
  cooldown_active: '尚在退避冷却期内',
  in_flight: '上一轮主动陪伴仍在生成或等待播报',
  no_candidate: '当前没有合适的搭话话题',
  draft_empty: '未生成合适台词（请检查辅助模型或主模型连接）',
  blocked_directive: '撞上用户禁令词，已静默拦截',
  blocked_anti_repeat: '与近期话题或内容重复，已拦截',
  preempted_by_user: '用户刚好发起互动，已礼貌让位',
};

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

export interface ProactiveTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildProactiveTab(ctx: PageContext, row: RowBuilder): ProactiveTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const sheet = ui.sheet({
    title: '主动陪伴',
    desc: '四级严格门控：免打扰时段 / 全屏与忙碌感知 / 指数退避冷却 / 用户禁令与三层防复读。',
  });

  let lastStatus: ProactiveStatusView | null = null;
  let lastStatusDigest = '';
  let inFlightActions = 0;
  const liveStatusLine = ui.h('div', 'companion-banner');
  const saveMsgLine = ui.msgline('');
  const testResultLine = ui.msgline('');

  const callSave = async (patch: Partial<ProactiveConfig>, lockEls: Array<{ disabled: boolean }> = []): Promise<boolean> => {
    inFlightActions += 1;
    try {
      const next = await runLocked(ui, lockEls, () =>
        invokePanel<ProactiveStatusView>(BRAIN_PAGE, 'proactive', 'save', [patch], opts),
      );
      if (signal.aborted) return false;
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

  /* ---------- Toggles ---------- */
  const enabledSw = ui.checkbox('允许主动搭话', {
    onChange: (on) => void callSave({ enabled: on }),
  });
  const privacySw = ui.checkbox('隐私模式（严格禁止读取前台窗口标题，仅依靠记忆与约定）', {
    onChange: (on) => void callSave({ privacyMode: on }),
  });
  const greetSw = ui.checkbox('启动时温和问候（每日轮换角度，不重复客服寒暄）', {
    onChange: (on) => void callSave({ startupGreeting: on }),
  });
  const breakSw = ui.checkbox('久坐休息提醒（连续使用电脑超过阈值后温和关心）', {
    onChange: (on) => void callSave({ breakReminder: on }),
  });
  const switchBox = ui.h('div', 'companion-switchbox');
  switchBox.append(enabledSw.el, privacySw.el, greetSw.el, breakSw.el);

  /* ---------- Validated Numeric Timing Inputs ---------- */
  let timingDirty = false;
  const makeNumInput = (min: number, max: number) => {
    const el = ui.input({ type: 'number', onInput: () => { timingDirty = true; } });
    el.min = String(min);
    el.max = String(max);
    el.step = '1';
    el.classList.add('companion-num-input');
    return el;
  };
  const intervalIn = makeNumInput(5, 480);
  const breakIn = makeNumInput(20, 360);
  const quietStartIn = makeNumInput(0, 23);
  const quietEndIn = makeNumInput(0, 23);

  const saveTimingBtn = ui.button('保存频率与时段', {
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

      saveMsgLine.textContent = '';
      void callSave({
        intervalMinutes: rInt.value,
        breakMinutes: rBreak.value,
        quietStartHour: rStart.value,
        quietEndHour: rEnd.value,
      }, [saveTimingBtn]).then((ok) => {
        if (ok && !signal.aborted) {
          timingDirty = false;
          saveMsgLine.textContent = '已保存主动陪伴参数。';
        }
      });
    },
  });

  const timingRow1 = ui.h('div', 'companion-inline');
  timingRow1.append(
    ui.h('span', null, '基础间隔（分钟）'),
    intervalIn,
    ui.h('span', null, '久坐阈值（分钟）'),
    breakIn,
  );
  const timingRow2 = ui.h('div', 'companion-inline');
  timingRow2.append(
    ui.h('span', null, '免打扰时段（时）'),
    quietStartIn,
    ui.h('span', null, '至'),
    quietEndIn,
    saveTimingBtn,
  );
  const timingBox = ui.h('div', 'companion-switchbox');
  timingBox.append(timingRow1, timingRow2, saveMsgLine);

  /* ---------- Independent Live Test ---------- */
  const testBtn = ui.button('立即测试一次主动陪伴门控', {
    size: 'sm',
    onClick: () => {
      testResultLine.textContent = '正在执行四级门控与草稿生成…';
      inFlightActions += 1;
      void runLocked(ui, [testBtn], () =>
        invokePanel<ProactiveOutcome>(BRAIN_PAGE, 'proactive', 'triggerNow', [], opts),
      ).then((res) => {
        if (signal.aborted) return;
        const label = REASON_LABELS[res.reasonCode] ?? res.reasonCode;
        testResultLine.textContent = res.ok && res.text
          ? `${label}：「${res.text}」`
          : `本次未触发：${label}`;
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

  sheet.body.append(
    row('运行状态', liveStatusLine),
    row('主动陪伴开关', switchBox, '关闭隐私模式时仅读取 Windows 前台窗口标题作为一句话参考，不上传任何截屏。'),
    row('频率与免打扰', timingBox, '连续未获回复时会自动按 1× → 2× → 4× 指数退避，绝不刷屏打扰。'),
    row('手动测试门控', testBox, '跳过基础间隔冷却，立即检验当前隐私、禁令与防复读门控效果。'),
    row('近期主动记录', outreachList, '仅在桌宠真正播报成功后入账，用于防复读校验与状态追踪。'),
  );

  function applyStatus(st: ProactiveStatusView, force = false): void {
    const digest = JSON.stringify(st);
    if (!force && digest === lastStatusDigest) return;
    lastStatusDigest = digest;
    lastStatus = st;
    enabledSw.setChecked(st.config.enabled);
    privacySw.setChecked(st.config.privacyMode);
    greetSw.setChecked(st.config.startupGreeting);
    breakSw.setChecked(st.config.breakReminder);

    if (!timingDirty) {
      const active = ctx.root.ownerDocument.activeElement;
      if (active !== intervalIn) intervalIn.value = String(st.config.intervalMinutes);
      if (active !== breakIn) breakIn.value = String(st.config.breakMinutes);
      if (active !== quietStartIn) quietStartIn.value = String(st.config.quietStartHour);
      if (active !== quietEndIn) quietEndIn.value = String(st.config.quietEndHour);
    }

    liveStatusLine.className = `companion-banner ${st.config.enabled ? 'is-ok' : 'is-warn'}`;
    liveStatusLine.textContent = st.config.enabled
      ? `主动陪伴运行中 · 连续未回复 ${st.unansweredStreak} 次 · 当前退避冷却 ${st.effectiveCooldownMinutes} 分钟 · 隐私模式：${st.config.privacyMode ? '已开启' : '未开启'}`
      : '主动陪伴总开关已关闭（不会自动搭话）';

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
