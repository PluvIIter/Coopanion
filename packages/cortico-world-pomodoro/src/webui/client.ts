/**
 * Native World panel for `world:pomodoro`.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { PomodoroConfig, PomodoroStatusView } from '../world.ts';
import { errText, makeRow, pickText } from './helpers.ts';
import { POMODORO_TEXT } from './strings.ts';
import './styles.css';

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

const pomodoroPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal } = ctx;
    const t = pickText(ctx.language, POMODORO_TEXT);
    ctx.root.classList.add('pomo-panel');
    const row = makeRow(ui);

    let lastStatus: PomodoroStatusView | null = null;
    let lastSyncedAt = 0;
    let lastDigest = '';
    let inFlight = 0;
    let timerLocks = 0;
    let opSeq = 0;

    /* ---------- 1. Live Timer & Stats Sheet ---------- */
    const timerSheet = ui.sheet({
      title: t.title,
      desc: t.desc,
    });
    const phasePill = ui.pill(t.phases.idle, 'off');
    timerSheet.el.querySelector(':scope > h3')?.append(phasePill);

    const clockVal = ui.h('span', null, '--:--');
    const todayVal = ui.h('span', null, t.zeroRounds);
    const weekVal = ui.h('span', null, t.zeroRounds);
    const cycleVal = ui.h('span', null, '0 / 4');
    const statsGrid = ui.statgrid([
      { k: t.statRemaining, v: clockVal, accent: true },
      { k: t.statToday, v: todayVal },
      { k: t.statWeek, v: weekVal },
      { k: t.statCycle, v: cycleVal },
    ]);

    const taskIn = ui.input({ placeholder: t.taskPlaceholder });
    const timerControls: Array<{ disabled: boolean }> = [];
    const startBtn = ui.button(t.startBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => void callMethod('start', [{ task: taskIn.value.trim() }], timerControls, true),
    });
    const pauseBtn = ui.button(t.pauseBtn, {
      size: 'sm',
      onClick: () => void callMethod('pause', [], timerControls, true),
    });
    pauseBtn.classList.add('companion-btn-outline');
    const resumeBtn = ui.button(t.resumeBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => void callMethod('resume', [], timerControls, true),
    });
    const extBtn = ui.button(t.extendBtn, {
      size: 'sm',
      onClick: () => void callMethod('extend', [5], timerControls, true),
    });
    extBtn.classList.add('companion-btn-outline');
    const skipBtn = ui.button(t.skipBtn, {
      size: 'sm',
      onClick: () => void callMethod('skip', [], timerControls, true),
    });
    skipBtn.classList.add('companion-btn-outline');
    const stopBtn = ui.button(t.stopBtn, {
      size: 'sm',
      variant: 'danger',
      onClick: () => void callMethod('stop', [], timerControls, true),
    });
    timerControls.push(startBtn, pauseBtn, resumeBtn, extBtn, skipBtn, stopBtn);

    const taskBar = ui.rowbar();
    taskIn.style.flex = '1 1 220px';
    taskBar.append(taskIn, startBtn, pauseBtn, resumeBtn, extBtn, skipBtn, stopBtn);
    const activeTaskNote = ui.h('p', 'home-note');

    const toggleInputs: Array<{ disabled: boolean }> = [];
    const enabledSw = ui.checkbox(t.enableSwitch, {
      onChange: (on) => {
        void callMethod('save', [{ enabled: on }], toggleInputs).then((ok) => {
          if (ok && !signal.aborted && typeof ctx.refresh === 'function') {
            void ctx.refresh().catch((err) => {
              if (!signal.aborted) ui.toast(t.actionFailed(errText(err)), 'bad');
            });
          }
        });
      },
    });
    const lockSw = ui.checkbox(t.lockDeepWorkSwitch, {
      onChange: (on) => void callMethod('save', [{ lockDeepWorkOnFocus: on }], toggleInputs),
    });
    const announceSw = ui.checkbox(t.announceSwitch, {
      onChange: (on) => void callMethod('save', [{ announceTransitions: on }], toggleInputs),
    });
    const autoSw = ui.checkbox(t.autoContinueSwitch, {
      onChange: (on) => void callMethod('save', [{ autoContinue: on }], toggleInputs),
    });
    toggleInputs.push(enabledSw.input, lockSw.input, announceSw.input, autoSw.input);

    timerSheet.body.append(
      statsGrid,
      row(t.rowControl, taskBar),
      row(t.rowEnable, enabledSw.el, t.rowEnableHint),
      row(t.rowDnd, lockSw.el, t.rowDndHint),
      row(t.rowAnnounce, announceSw.el),
      row(t.rowAutoContinue, autoSw.el),
    );
    taskBar.after(activeTaskNote);

    /* ---------- 2. Durations & Cycle (Folded, Auto-Save on Change) ---------- */
    const durSheet = ui.foldSheet('pomodoro-durations', {
      title: t.durationsTitle,
      desc: t.durationsDesc,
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
          ui.toast(t.rangeError(label, min, max), 'bad');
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

    const focusRow = makeNumRow(t.focusMinutesLabel, 'focusMinutes', 5, 120, t.unitMinutes);
    const shortRow = makeNumRow(t.shortBreakLabel, 'shortBreakMinutes', 1, 30, t.unitMinutes);
    const longRow = makeNumRow(t.longBreakLabel, 'longBreakMinutes', 5, 60, t.unitMinutes);
    const roundsRow = makeNumRow(t.roundsLabel, 'roundsBeforeLongBreak', 2, 8, t.unitRounds, t.roundsHint);
    durSheet.body.append(focusRow.el, shortRow.el, longRow.el, roundsRow.el);

    ctx.root.append(timerSheet.el, durSheet.el);

    const syncStartDisabled = () => {
      if (signal.aborted) return;
      if (timerLocks > 0) {
        startBtn.disabled = true;
      } else if (lastStatus) {
        startBtn.disabled = !lastStatus.config.enabled;
      }
    };

    /* ---------- Sync & Tick ---------- */
    const callMethod = async (
      method: string,
      args: unknown[] = [],
      lockEls: Array<{ disabled: boolean }> = [],
      locksTimer = false,
    ): Promise<boolean> => {
      const seq = ++opSeq;
      inFlight += 1;
      if (locksTimer) timerLocks += 1;
      const lock = ui.disable(...lockEls);
      try {
        const next = await ctx.invoke<PomodoroStatusView>(method, args);
        if (signal.aborted) return false;
        if (seq === opSeq) applyStatus(next, true);
        return true;
      } catch (err) {
        if (!signal.aborted) {
          ui.toast(t.actionFailed(errText(err)), 'bad');
          if (seq === opSeq && lastStatus) applyStatus(lastStatus, true);
        }
        return false;
      } finally {
        lock.dispose();
        if (locksTimer) timerLocks = Math.max(0, timerLocks - 1);
        inFlight = Math.max(0, inFlight - 1);
        syncStartDisabled();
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

      phasePill.textContent = !st.config.enabled ? t.disabledPill : t.phases[st.phase];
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
      syncStartDisabled();

      renderClock(st);
      todayVal.textContent = t.roundsAndMinutes(st.today.completedFocus, st.today.focusedMinutes);
      weekVal.textContent = t.roundsAndMinutes(st.week.completedFocus, st.week.focusedMinutes);
      cycleVal.textContent = `${st.roundInCycle} / ${st.config.roundsBeforeLongBreak}`;
      activeTaskNote.textContent = st.task ? t.activeTask(st.task) : '';
      activeTaskNote.hidden = !st.task;
    };

    const refresh = async () => {
      if (inFlight > 0) return;
      const seq = opSeq;
      try {
        const st = await ctx.invoke<PomodoroStatusView>('status');
        if (!signal.aborted && inFlight === 0 && seq === opSeq) applyStatus(st);
      } catch (err) {
        if (!signal.aborted) {
          lastDigest = '';
          phasePill.textContent = t.loadFailedPill;
          phasePill.className = 'pill off';
          activeTaskNote.hidden = false;
          activeTaskNote.textContent = t.loadFailed(errText(err));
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
