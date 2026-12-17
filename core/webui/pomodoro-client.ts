/**
 * Native World panel for `world:pomodoro`, served directly under 「世界 → 番茄时钟」.
 * Built by `scripts/stage.ts` into `build/panels/pomodoro/` and styled strictly with
 * Coopanion's native `ui.statgrid`, `ui.pill`, `ui.foldSheet`, `.companion-row`, and auto-save inputs.
 */
import type { WebUi, WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { PomodoroConfig, PomodoroPhase, PomodoroStatusView } from '../plugins/pomodoro-world.ts';

const PHASE_LABELS: Record<PomodoroPhase, string> = {
  idle: '待机',
  focus: '专注中',
  short_break: '短休息',
  long_break: '长休息',
  paused: '已暂停',
};

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function makeRow(ui: WebUi) {
  return (label: string, control: HTMLElement, hint?: string): HTMLElement => {
    const r = ui.h('div', 'companion-row');
    r.append(ui.h('div', 'companion-label', label));
    const ctrl = ui.h('div', 'companion-control');
    ctrl.append(control);
    if (hint) ctrl.append(ui.h('p', 'home-note', hint));
    r.append(ctrl);
    return r;
  };
}

const pomodoroPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal } = ctx;
    const row = makeRow(ui);

    let lastStatus: PomodoroStatusView | null = null;
    let lastSyncedAt = 0;
    let lastDigest = '';
    let inFlight = 0;

    /* ---------- 1. Live Timer & Stats Sheet ---------- */
    const timerSheet = ui.sheet({
      title: '番茄时钟',
      desc: '专注期间自动通过 FocusSignalBus 进入深度工作免打扰；也可直接对桌宠说“开一个 25 分钟番茄钟”。',
    });
    const phasePill = ui.pill('待机', 'off');
    timerSheet.el.querySelector(':scope > h3')?.append(phasePill);

    const clockVal = ui.h('span', null, '--:--');
    const todayVal = ui.h('span', null, '0 轮');
    const weekVal = ui.h('span', null, '0 轮');
    const cycleVal = ui.h('span', null, '0 / 4');
    const statsGrid = ui.statgrid([
      { k: '剩余时间', v: clockVal, accent: true },
      { k: '今日专注', v: todayVal },
      { k: '近 7 天', v: weekVal },
      { k: '长休周期', v: cycleVal },
    ]);

    const taskIn = ui.input({ placeholder: '可选：本轮专注目标（例如：写完接口文档）' });
    const timerControls: Array<{ disabled: boolean }> = [];
    const startBtn = ui.button('开始专注', {
      size: 'sm',
      variant: 'primary',
      onClick: () => void callMethod('start', [{ task: taskIn.value.trim() }], timerControls),
    });
    const pauseBtn = ui.button('暂停', { size: 'sm', onClick: () => void callMethod('pause', [], timerControls) });
    pauseBtn.classList.add('companion-btn-outline');
    const resumeBtn = ui.button('继续', { size: 'sm', variant: 'primary', onClick: () => void callMethod('resume', [], timerControls) });
    const extBtn = ui.button('+5 分钟', { size: 'sm', onClick: () => void callMethod('extend', [5], timerControls) });
    extBtn.classList.add('companion-btn-outline');
    const skipBtn = ui.button('跳过本段', { size: 'sm', onClick: () => void callMethod('skip', [], timerControls) });
    skipBtn.classList.add('companion-btn-outline');
    const stopBtn = ui.button('结束重置', { size: 'sm', variant: 'danger', onClick: () => void callMethod('stop', [], timerControls) });
    timerControls.push(startBtn, pauseBtn, resumeBtn, extBtn, skipBtn, stopBtn);

    const taskBar = ui.rowbar();
    taskIn.style.flex = '1 1 220px';
    taskBar.append(taskIn, startBtn, pauseBtn, resumeBtn, extBtn, skipBtn, stopBtn);
    const activeTaskNote = ui.h('p', 'home-note');

    const enabledSw = ui.checkbox('启用番茄时钟插件', {
      onChange: (on) => void callMethod('save', [{ enabled: on }]),
    });
    const lockSw = ui.checkbox('专注期自动锁定「深度工作免打扰」', {
      onChange: (on) => void callMethod('save', [{ lockDeepWorkOnFocus: on }]),
    });
    const announceSw = ui.checkbox('阶段切换时由桌宠温柔播报提醒', {
      onChange: (on) => void callMethod('save', [{ announceTransitions: on }]),
    });
    const autoSw = ui.checkbox('休息结束后自动开始下一轮专注', {
      onChange: (on) => void callMethod('save', [{ autoContinue: on }]),
    });

    timerSheet.body.append(
      statsGrid,
      row('专注控制', taskBar),
      row('启用插件', enabledSw.el, '关闭后从上下文卸载全部番茄钟工具。'),
      row('免打扰联动', lockSw.el, '专注期间暂停主动搭话；暂停或结束后自动恢复。'),
      row('播报提醒', announceSw.el),
      row('自动连播', autoSw.el),
    );
    taskBar.after(activeTaskNote);

    /* ---------- 2. Durations & Cycle (Folded, Auto-Save on Change) ---------- */
    const durSheet = ui.foldSheet('pomodoro-durations', {
      title: '时长与周期',
      desc: '修改数值后按回车或移开焦点即自动保存。',
    });

    const makeNumRow = (
      label: string,
      key: keyof Pick<PomodoroConfig, 'focusMinutes' | 'shortBreakMinutes' | 'longBreakMinutes' | 'roundsBeforeLongBreak'>,
      min: number,
      max: number,
      unit: string,
      hint?: string,
    ) => {
      const inp = ui.input({ type: 'number' });
      inp.min = String(min);
      inp.max = String(max);
      inp.step = '1';
      inp.addEventListener('change', () => {
        const n = Math.round(Number(inp.value));
        if (inp.value === '' || !Number.isFinite(n) || n < min || n > max) {
          inp.value = inp.dataset.saved ?? '';
          ui.toast(`${label}须在 ${min}–${max} 之间`, 'bad');
          return;
        }
        inp.value = String(n);
        if (inp.value === inp.dataset.saved) return;
        void callMethod('save', [{ [key]: n }]).then((ok) => {
          if (ok && !signal.aborted) inp.dataset.saved = String(n);
        });
      }, { signal });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); }, { signal });
      const box = ui.h('div', 'companion-rangebox');
      box.append(inp, ui.h('span', 'companion-rangeval', unit));
      return { el: row(label, box, hint), inp };
    };

    const focusRow = makeNumRow('专注时长', 'focusMinutes', 5, 120, '分钟');
    const shortRow = makeNumRow('短休时长', 'shortBreakMinutes', 1, 30, '分钟');
    const longRow = makeNumRow('长休时长', 'longBreakMinutes', 5, 60, '分钟');
    const roundsRow = makeNumRow('长休周期', 'roundsBeforeLongBreak', 2, 8, '轮', '每完成这么多轮专注后进入一次长休息。');
    durSheet.body.append(focusRow.el, shortRow.el, longRow.el, roundsRow.el);

    ctx.root.append(timerSheet.el, durSheet.el);

    /* ---------- Sync & Tick ---------- */
    const callMethod = async (
      method: string,
      args: unknown[] = [],
      lockEls: Array<{ disabled: boolean }> = [],
    ): Promise<boolean> => {
      inFlight += 1;
      const lock = ui.disable(...lockEls);
      try {
        const next = await ctx.invoke<PomodoroStatusView>(method, args);
        if (signal.aborted) return false;
        applyStatus(next, true);
        return true;
      } catch (err) {
        if (!signal.aborted) {
          ui.toast(`操作失败：${errText(err)}`, 'bad');
          if (lastStatus) applyStatus(lastStatus, true);
        }
        return false;
      } finally {
        lock.dispose();
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    const renderClock = (st: PomodoroStatusView) => {
      const running = st.phase === 'focus' || st.phase === 'short_break' || st.phase === 'long_break';
      const elapsed = running ? Math.floor((Date.now() - lastSyncedAt) / 1000) : 0;
      const rem = Math.max(0, st.remainingSeconds - elapsed);
      clockVal.textContent = st.phase === 'idle' ? fmtClock(st.config.focusMinutes * 60) : fmtClock(rem);
    };

    const applyStatus = (st: PomodoroStatusView, force = false) => {
      const digest = JSON.stringify(st);
      if (!force && digest === lastDigest) return;
      lastDigest = digest;
      lastStatus = st;
      lastSyncedAt = Date.now();

      phasePill.textContent = !st.config.enabled ? '已关闭' : PHASE_LABELS[st.phase];
      phasePill.className = !st.config.enabled ? 'pill off' : st.phase === 'focus' ? 'pill on' : 'pill';

      enabledSw.setChecked(st.config.enabled);
      lockSw.setChecked(st.config.lockDeepWorkOnFocus);
      announceSw.setChecked(st.config.announceTransitions);
      autoSw.setChecked(st.config.autoContinue);

      const doc = ctx.root.ownerDocument;
      const setNum = (inp: HTMLInputElement, val: number) => {
        inp.dataset.saved = String(val);
        if (doc.activeElement !== inp) inp.value = String(val);
      };
      setNum(focusRow.inp, st.config.focusMinutes);
      setNum(shortRow.inp, st.config.shortBreakMinutes);
      setNum(longRow.inp, st.config.longBreakMinutes);
      setNum(roundsRow.inp, st.config.roundsBeforeLongBreak);

      const isIdle = st.phase === 'idle';
      const isPaused = st.phase === 'paused';
      startBtn.hidden = !isIdle;
      pauseBtn.hidden = isIdle || isPaused;
      resumeBtn.hidden = !isPaused;
      extBtn.hidden = isIdle;
      skipBtn.hidden = isIdle;
      stopBtn.hidden = isIdle;
      startBtn.disabled = !st.config.enabled;

      renderClock(st);
      todayVal.textContent = `${st.today.completedFocus} 轮 · ${st.today.focusedMinutes} 分`;
      weekVal.textContent = `${st.week.completedFocus} 轮 · ${st.week.focusedMinutes} 分`;
      cycleVal.textContent = `${st.roundInCycle} / ${st.config.roundsBeforeLongBreak}`;
      activeTaskNote.textContent = st.task ? `当前专注目标：${st.task}` : '';
      activeTaskNote.hidden = !st.task;
    };

    const refresh = async () => {
      if (inFlight > 0) return;
      try {
        const st = await ctx.invoke<PomodoroStatusView>('status');
        if (!signal.aborted && inFlight === 0) applyStatus(st);
      } catch (err) {
        if (!signal.aborted) {
          lastDigest = '';
          phasePill.textContent = '读取失败';
          phasePill.className = 'pill off';
          activeTaskNote.hidden = false;
          activeTaskNote.textContent = `读取番茄时钟状态失败：${errText(err)}`;
        }
      }
    };

    void refresh();
    ctx.interval(() => {
      if (!lastStatus || ctx.root.ownerDocument.hidden) return;
      if (lastStatus.phase === 'focus' || lastStatus.phase === 'short_break' || lastStatus.phase === 'long_break') {
        renderClock(lastStatus);
      }
    }, 1_000);
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 5_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    pomodoro: pomodoroPanel,
  },
};

export default bundle;
