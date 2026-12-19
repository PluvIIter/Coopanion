/**
 * `proactive` panel of `world:proactive`: Proactive Companion Engine,
 * 4-state scene rules, AFK deferral, and live gate test.
 */
import type { CompanionGuardrailsSnapshot, PluginModelSlotsView } from 'companion-runtime';
import type {
  OutreachRecord,
  ProactiveConfig,
  ProactiveCountdownKind,
  ProactiveCountdownSnapshot,
  ProactiveOutcome,
  ProactiveReasonCode,
  SceneAssessment,
} from 'companion-proactive';
import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { actionProblem } from '../../../shared/ui/problem.ts';
import {
  createDeactivatedNotice,
  createModelSlotRow,
  emptyInline,
  errText,
  fmtTime,
  makeRowBuilder,
  openWorldsPage,
  outlineButton,
  runLocked,
} from './shared.ts';
import { companionText } from './strings.ts';

export interface ProactiveStatusView {
  config: ProactiveConfig;
  unansweredStreak: number;
  effectiveCooldownMinutes: number;
  countdown?: ProactiveCountdownSnapshot;
  nextTickInMs?: number | null;
  lastTick?: { at: string; ok: boolean; reasonCode: ProactiveReasonCode } | null;
  currentScene?: SceneAssessment;
  recentOutreach: OutreachRecord[];
  worldRunning?: boolean;
  guardrails?: CompanionGuardrailsSnapshot;
  environmentAvailable?: boolean;
  /** True when `world:environment` is active with screenshot or rolling video enabled. */
  visionAvailable?: boolean;
  effectiveAfk?: { afkDeferEnabled: boolean; afkMinutes: number };
  effectiveSceneRuleCount?: number;
}

function formatClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '00:00';
  const totalSec = Math.ceil(ms / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export const proactivePanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = companionText(language);
    const formatTime = (iso: string | null | undefined) => fmtTime(iso, language, t.neverRun);
    const row = makeRowBuilder(ui);
    const problem = actionProblem(ui, doc, signal, language);

    const openEnvironment = () => {
      const win = doc.defaultView;
      if (win) win.location.hash = '#/provider/world%3Aenvironment';
    };
    const openHabits = () => {
      const win = doc.defaultView;
      if (win) win.location.hash = '#/pet';
    };

    const wrap = ui.h('div', 'companion-section-group companion-wide-inputs');
    const deactivatedNotice = createDeactivatedNotice(ui, t, () => openWorldsPage(doc), t.proWorldDeactivatedDesc);
    wrap.append(deactivatedNotice);

    type ProactiveTab = 'overview' | 'pacing' | 'diagnostics';
    let activeTab: ProactiveTab = 'overview';

    /* ---------- 3-Tab Primary Navigation ---------- */
    const tabBar = ui.segmented([
      { value: 'overview', label: t.proTabOverview },
      { value: 'pacing', label: t.proTabPacing },
      { value: 'diagnostics', label: t.proTabDiagnostics },
    ], {
      value: activeTab,
      onSelect: (val) => {
        activeTab = val as ProactiveTab;
        syncTabs();
      },
    });
    tabBar.el.classList.add('companion-page-tabs');

    /* ---------- Compact Global Guardrails Status Bar ---------- */
    const guardrailsBar = ui.rowbar();
    guardrailsBar.classList.add('companion-guardrails-bar');
    const guardPrivacyPill = ui.pill(t.proGuardPrivacyOff, 'off');
    const guardQuietPill = ui.pill(t.proGuardQuietOff, 'off');
    const goHabitsBtn = outlineButton(ui, t.proOpenHabitsBtn, openHabits);
    guardrailsBar.append(
      ui.h('span', 'companion-label', t.proGuardTitle),
      guardPrivacyPill,
      guardQuietPill,
      ui.h('span', 'grow'),
      goHabitsBtn,
    );

    const syncErrLine = ui.msgline('', true);
    syncErrLine.hidden = true;

    const tabOverviewWrap = ui.h('div', 'companion-section-group');
    const tabPacingWrap = ui.h('div', 'companion-section-group');
    const tabDiagWrap = ui.h('div', 'companion-section-group');
    const syncTabs = () => {
      tabOverviewWrap.hidden = activeTab !== 'overview';
      tabPacingWrap.hidden = activeTab !== 'pacing';
      tabDiagWrap.hidden = activeTab !== 'diagnostics';
    };
    syncTabs();

    wrap.append(tabBar.el, guardrailsBar, syncErrLine, tabOverviewWrap, tabPacingWrap, tabDiagWrap);

    let lastStatus: ProactiveStatusView | null = null;
    let hydrated = false;
    let lastDigest = '';
    let lastCountdownText = '';
    let lastDetailText = '';
    let lastDetailHidden = true;
    let snapshotReceivedAtMs = 0;
    let lastEdgeSyncAtMs = 0;
    let inFlight = 0;
    let opSeq = 0;
    let syncInFlight = false;
    let syncSeq = 0;
    let syncErrored = false;

    /* ---------- Live Telemetry StatGrid ---------- */
    const sceneVal = ui.h('span', null, '—');
    const inputVal = ui.h('span', null, '—');
    const cooldownVal = ui.h('span', null, '—');
    const streakVal = ui.h('span', null, t.proStreakCount(0));
    const statGrid = ui.statgrid([
      { k: t.proStatScene, v: sceneVal, accent: true },
      { k: t.proStatInput, v: inputVal },
      { k: t.proStatCountdown, v: cooldownVal },
      { k: t.proStatStreak, v: streakVal },
    ]);
    const sceneDetailNote = ui.h('p', 'home-note');
    const countdownDetailNote = ui.h('p', 'home-note');
    countdownDetailNote.hidden = true;

    const callSave = async (
      patch: Partial<ProactiveConfig>,
      anchor: HTMLElement,
      lockEls: Array<{ disabled: boolean }> = [],
    ): Promise<boolean> => {
      inFlight += 1;
      const seq = ++opSeq;
      try {
        const next = await runLocked(ui, lockEls, () =>
          ctx.invoke<ProactiveStatusView>('save', [patch]),
        );
        if (signal.aborted || seq !== opSeq) return false;
        applyStatus(next, true);
        return true;
      } catch (err) {
        if (!signal.aborted && seq === opSeq) {
          problem(anchor, t.saveFailed(errText(err)));
          if (lastStatus) applyStatus(lastStatus, true, false);
        }
        return false;
      } finally {
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    /* ---------- Core Toggles (one setting per native companion-row) ---------- */
    const enabledSw = ui.checkbox(t.proEnabledCheck, {
      onChange: (on) => void callSave({ enabled: on }, enabledSw.el, [enabledSw.input]),
    });
    const sceneAwareSw = ui.checkbox(t.proSceneAwareCheck, {
      onChange: (on) => void callSave({ sceneAwareEnabled: on }, sceneAwareSw.el, [sceneAwareSw.input]),
    });
    const gameCompSw = ui.checkbox(t.proGameCompCheck, {
      onChange: (on) => void callSave({ gameCompanionEnabled: on }, gameCompSw.el, [gameCompSw.input]),
    });
    const attachVisualSw = ui.checkbox(t.proAttachVisualCheck, {
      onChange: (on) => void callSave({ attachVisual: on }, attachVisualSw.el, [attachVisualSw.input]),
    });
    const workQuietSw = ui.checkbox(t.proWorkQuietCheck, {
      onChange: (on) => void callSave({ workQuietEnabled: on }, workQuietSw.el, [workQuietSw.input]),
    });
    const transitionTriggersSw = ui.checkbox(t.proTransitionCheck, {
      onChange: (on) => void callSave({ transitionTriggersEnabled: on }, transitionTriggersSw.el, [transitionTriggersSw.input]),
    });
    const naturalRhythmSw = ui.checkbox(t.proNaturalRhythmCheck, {
      onChange: (on) => void callSave({ naturalRhythm: on }, naturalRhythmSw.el, [naturalRhythmSw.input]),
    });
    const recoveryBufferSw = ui.checkbox(t.proRecoveryBufferCheck, {
      onChange: (on) => void callSave({ recoveryBufferEnabled: on }, recoveryBufferSw.el, [recoveryBufferSw.input]),
    });
    const privacyNote = ui.h('p', 'home-note bad', t.proPrivacyActiveNote);
    privacyNote.hidden = true;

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
          problem(inp, t.rangeError(label, min, max));
          return;
        }
        inp.value = String(n);
        if (inp.value === inp.dataset.saved) return;
        void callSave({ [key]: n } as Partial<ProactiveConfig>, inp, [inp]);
      }, { signal });
      inp.addEventListener('blur', () => {
        if (!inp.disabled && inp.dataset.saved !== undefined && inp.value !== inp.dataset.saved) {
          inp.value = inp.dataset.saved;
        }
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

    const intervalRow = makeUnitRow(t.proIntervalLabel, 'intervalMinutes', 5, 480, t.proIntervalUnit, t.proIntervalHint);

    const aiSceneSw = ui.checkbox(t.proAiSceneCheck, {
      onChange: (on) => void callSave({ aiSceneClassifierEnabled: on }, aiSceneSw.el, [aiSceneSw.input]),
    });
    const greetSw = ui.checkbox(t.proGreetCheck, {
      onChange: (on) => void callSave({ startupGreeting: on }, greetSw.el, [greetSw.input]),
    });
    const breakSw = ui.checkbox(t.proBreakCheck, {
      onChange: (on) => void callSave({ breakReminder: on }, breakSw.el, [breakSw.input]),
    });

    const enabledRow = row(t.proEnabledLabel, enabledSw.el);
    const sceneAwareRow = row(t.proSceneAwareLabel, sceneAwareSw.el);
    const gameCompRow = row(t.proGameCompLabel, gameCompSw.el);
    const attachVisualRow = row(t.proAttachVisualLabel, attachVisualSw.el);
    const workQuietRow = row(t.proWorkQuietLabel, workQuietSw.el);
    const transitionTriggersRow = row(t.proTransitionLabel, transitionTriggersSw.el);
    const greetRow = row(t.proGreetLabel, greetSw.el);
    const breakToggleRow = row(t.proBreakLabel, breakSw.el);
    const naturalRhythmRow = row(t.proNaturalRhythmLabel, naturalRhythmSw.el);
    const recoveryBufferRow = row(t.proRecoveryBufferLabel, recoveryBufferSw.el);

    /* Environment policy summary (SSOT lives in world:environment) */
    const unifiedPolicyText = ui.h('span', 'home-note');
    const unifiedPolicyBtn = outlineButton(ui, t.openDesktopContextBtn, openEnvironment);
    const unifiedPolicyBar = ui.rowbar();
    unifiedPolicyBar.style.marginBottom = '0';
    unifiedPolicyBar.append(unifiedPolicyText, unifiedPolicyBtn);
    const unifiedPolicyRow = row(t.proUnifiedPolicyLabel, unifiedPolicyBar, t.proUnifiedPolicyHint);

    /* Pre-hide dependent rows to avoid flash before initial status resolves */
    sceneAwareRow.hidden = true;
    gameCompRow.hidden = true;
    attachVisualRow.hidden = true;
    workQuietRow.hidden = true;
    transitionTriggersRow.hidden = true;
    greetRow.hidden = true;
    breakToggleRow.hidden = true;

    /* ==================== TAB 1: Overview & Toggles ==================== */
    const overviewSheet = ui.sheet({
      title: t.proTitle,
      desc: t.proDesc,
    });
    overviewSheet.el.classList.add('companion-overview-sheet');
    const statusPill = ui.pill(t.statusLoading, 'off');
    overviewSheet.el.querySelector(':scope > h3')?.append(statusPill);
    overviewSheet.body.append(
      statGrid,
      sceneDetailNote,
      countdownDetailNote,
      privacyNote,
    );

    const isZh = language === 'zh' || language === 'zh-Hant';
    const watchSlotRow = createModelSlotRow(ctx, {
      slot: 'proactive.watch',
      capability: 'decision',
      label: isZh ? '实时注视模型' : 'Visual watch model',
    });
    const sceneSlotRow = createModelSlotRow(ctx, {
      slot: 'proactive.scene',
      capability: 'chat',
      label: isZh ? '场景分类模型' : 'Scene classifier model',
    });
    const syncModelSlots = () => {
      void ctx.invoke<PluginModelSlotsView | null>('modelSlots').then((view) => {
        if (signal.aborted) return;
        watchSlotRow.refresh(view);
        sceneSlotRow.refresh(view);
      }).catch(() => {
        watchSlotRow.refresh(null);
        sceneSlotRow.refresh(null);
      });
    };

    const strategySheet = ui.sheet({ title: t.proStrategyTitle });
    strategySheet.body.append(
      enabledRow,
      sceneAwareRow,
      gameCompRow,
      attachVisualRow,
      workQuietRow,
      transitionTriggersRow,
      greetRow,
      breakToggleRow,
      watchSlotRow.el,
      sceneSlotRow.el,
      unifiedPolicyRow,
    );
    tabOverviewWrap.append(overviewSheet.el, strategySheet.el);

    /* ==================== TAB 2: Pacing & Thresholds ==================== */
    const pacingDisabledNote = ui.h('p', 'home-note bad', t.proDisabledNote);
    pacingDisabledNote.hidden = true;

    const pacingSheet = ui.sheet({
      title: t.proPacingTitle,
    });
    pacingSheet.el.hidden = true;

    const rhythmMinIn = makeNumField(t.proNaturalRhythmMinLabel, 'naturalRhythmMinMultiplier', 0.3, 2.5, '0.05', true);
    const rhythmMaxIn = makeNumField(t.proNaturalRhythmMaxLabel, 'naturalRhythmMaxMultiplier', 0.3, 2.5, '0.05', true);
    const rhythmBox = ui.h('div', 'companion-rangebox');
    rhythmBox.append(
      rhythmMinIn,
      ui.h('span', 'companion-rangeval', t.proNaturalRhythmRangeTo),
      rhythmMaxIn,
      ui.h('span', 'companion-rangeval', t.proGameMultUnit),
    );
    const rhythmRangeRow = row(t.proNaturalRhythmRangeLabel, rhythmBox, t.proNaturalRhythmRangeHint);
    rhythmRangeRow.hidden = true;

    const recMinIn = makeNumField(t.proRecoveryBufferMinLabel, 'recoveryBufferMinSeconds', 0, 600, '1', false);
    const recMaxIn = makeNumField(t.proRecoveryBufferMaxLabel, 'recoveryBufferMaxSeconds', 0, 600, '1', false);
    const recBox = ui.h('div', 'companion-rangebox');
    recBox.append(
      recMinIn,
      ui.h('span', 'companion-rangeval', t.proRecoveryBufferRangeTo),
      recMaxIn,
      ui.h('span', 'companion-rangeval', t.proSecUnit),
    );
    const recoveryRangeRow = row(t.proRecoveryBufferRangeLabel, recBox, t.proRecoveryBufferRangeHint);
    recoveryRangeRow.hidden = true;

    pacingSheet.body.append(
      intervalRow.el,
      naturalRhythmRow,
      rhythmRangeRow,
      recoveryBufferRow,
      recoveryRangeRow,
    );

    const thresholdsSheet = ui.sheet({ title: t.proThresholdsTitle });
    thresholdsSheet.el.hidden = true;

    const breakRow = makeUnitRow(t.proBreakMinLabel, 'breakMinutes', 20, 360, t.proIntervalUnit);
    const breakResetAwayRow = makeUnitRow(t.proBreakResetAwayLabel, 'breakResetAwayMinutes', 3, 120, t.proIntervalUnit, t.proBreakResetAwayHint);
    const intensityWinRow = makeUnitRow(t.proIntensityWinLabel, 'intensityWindowSeconds', 10, 120, t.proSecUnit);
    const intenseThresholdRow = makeUnitRow(t.proIntenseThresholdLabel, 'intenseThresholdPct', 35, 95, '%', t.proIntenseThresholdHint);
    const gameMultRow = makeUnitRow(t.proGameMultLabel, 'gameCooldownMultiplier', 0.15, 1, t.proGameMultUnit, t.proGameMultHint, true);
    const gameMinRow = makeUnitRow(t.proGameMinLabel, 'gameMinIntervalMinutes', 2, 60, t.proIntervalUnit);
    const aiSceneRow = row(t.proAiSceneLabel, aiSceneSw.el);
    aiSceneRow.hidden = true;
    intensityWinRow.el.hidden = true;
    intenseThresholdRow.el.hidden = true;
    gameMultRow.el.hidden = true;
    gameMinRow.el.hidden = true;
    breakRow.el.hidden = true;
    breakResetAwayRow.el.hidden = true;

    thresholdsSheet.body.append(
      aiSceneRow,
      intensityWinRow.el,
      intenseThresholdRow.el,
      gameMultRow.el,
      gameMinRow.el,
      breakRow.el,
      breakResetAwayRow.el,
    );
    tabPacingWrap.append(pacingDisabledNote, pacingSheet.el, thresholdsSheet.el);

    /* ==================== TAB 3: Diagnostics & Ledger ==================== */
    const testSheet = ui.sheet({
      title: t.proTestLabel,
      desc: t.proTestHint,
    });
    const testResultLine = ui.msgline('');
    const testBtn = outlineButton(ui, t.proTestBtn, () => {
      testResultLine.classList.remove('bad');
      testResultLine.textContent = t.proTesting;
      inFlight += 1;
      const triggerSeq = ++opSeq;
      void (async () => {
        let okToSync = false;
        try {
          const out = await runLocked(ui, [testBtn], () =>
            ctx.invoke<ProactiveOutcome>('triggerNow'),
          );
          if (signal.aborted) return;
          const label = t.proReasons[out.reasonCode] ?? out.reasonCode;
          testResultLine.classList.toggle('bad', !out.ok);
          testResultLine.textContent = out.ok
            ? t.proTestOk(label, out.text ?? '')
            : t.proTestSkipped(label);
          okToSync = triggerSeq === opSeq;
        } catch (err) {
          if (!signal.aborted) {
            testResultLine.classList.add('bad');
            testResultLine.textContent = t.proTestFailed(errText(err));
          }
        } finally {
          inFlight = Math.max(0, inFlight - 1);
        }
        if (okToSync && !signal.aborted) await sync(true);
      })();
    });
    const testBar = ui.rowbar();
    testBar.style.marginBottom = '0';
    testBar.append(testBtn, testResultLine);
    testSheet.body.append(testBar);

    const ledgerSheet = ui.sheet({
      title: t.proLedgerLabel,
      desc: t.proLedgerHint,
    });
    const ledgerCountPill = ui.pill('—', 'off');
    ledgerSheet.el.querySelector(':scope > h3')?.append(ledgerCountPill);
    const ledgerList = ui.h('div', 'companion-card-list');
    ledgerSheet.body.append(ledgerList);
    tabDiagWrap.append(testSheet.el, ledgerSheet.el);

    const hydratedControls: Array<{ disabled: boolean }> = [
      enabledSw.input,
      sceneAwareSw.input,
      gameCompSw.input,
      attachVisualSw.input,
      workQuietSw.input,
      transitionTriggersSw.input,
      naturalRhythmSw.input,
      recoveryBufferSw.input,
      aiSceneSw.input,
      greetSw.input,
      breakSw.input,
      intervalRow.inp,
      rhythmMinIn,
      rhythmMaxIn,
      recMinIn,
      recMaxIn,
      breakRow.inp,
      breakResetAwayRow.inp,
      intensityWinRow.inp,
      intenseThresholdRow.inp,
      gameMultRow.inp,
      gameMinRow.inp,
      testBtn,
    ];
    const setHydratedControlsEnabled = (enabled: boolean) => {
      for (const el of hydratedControls) el.disabled = !enabled;
    };
    setHydratedControlsEnabled(false);

    ctx.root.appendChild(wrap);

    /* ---------- Renderers ---------- */

    function renderLedger(records: OutreachRecord[]): void {
      ledgerList.replaceChildren();
      if (!records.length) {
        ledgerList.append(emptyInline(ui, t.proNoLedger));
        return;
      }
      for (const r of [...records].reverse().slice(0, 12)) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        head.append(ui.h('div', 'companion-item-text', r.text));
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(ui.chip(r.topicKey), ui.h('span', null, formatTime(r.deliveredAt)));
        if (r.angle) meta.append(ui.chip(r.angle));
        item.append(head, meta);
        ledgerList.append(item);
      }
    }

    function setCountdownDom(valText: string, detailText: string, detailHidden: boolean): void {
      if (valText !== lastCountdownText) {
        lastCountdownText = valText;
        cooldownVal.textContent = valText;
      }
      if (detailText !== lastDetailText) {
        lastDetailText = detailText;
        countdownDetailNote.textContent = detailText;
      }
      if (detailHidden !== lastDetailHidden) {
        lastDetailHidden = detailHidden;
        countdownDetailNote.hidden = detailHidden;
      }
    }

    function renderLiveCountdown(allowEdgeSync = true): void {
      if (syncErrored) {
        setCountdownDom('—', '', true);
        return;
      }
      const st = lastStatus;
      if (!st) {
        setCountdownDom('—', '', true);
        return;
      }
      if (st.worldRunning === false) {
        setCountdownDom(t.worldDeactivated, '', true);
        return;
      }
      const cd = st.countdown;
      if (!cd) {
        setCountdownDom(t.proCooldownMin(st.effectiveCooldownMinutes), '', true);
        return;
      }
      const elapsed = Math.max(0, Date.now() - snapshotReceivedAtMs);
      const rawRemMs = Number.isFinite(cd.remainingMs) ? Math.max(0, cd.remainingMs) : 0;
      const rawCdRemMs = Number.isFinite(cd.cooldownRemainingMs) ? Math.max(0, cd.cooldownRemainingMs) : 0;
      const rawBackoffRemMs = Number.isFinite(cd.backoffRemainingMs) ? Math.max(0, cd.backoffRemainingMs) : 0;
      const rawNextTickMs = typeof st.nextTickInMs === 'number' && Number.isFinite(st.nextTickInMs)
        ? Math.max(0, st.nextTickInMs)
        : null;
      const remMs = Math.max(0, rawRemMs - elapsed);
      const cdRemMs = Math.max(0, rawCdRemMs - elapsed);
      const backoffRemMs = Math.max(0, rawBackoffRemMs - elapsed);
      const tickRemMs = rawNextTickMs !== null ? Math.max(0, rawNextTickMs - elapsed) : null;
      const isTimedKind = cd.kind === 'cooldown' || cd.kind === 'recovery_buffer' || cd.kind === 'backoff' || cd.kind === 'startup_warmup';

      let effectiveKind: ProactiveCountdownKind = cd.kind;
      if (isTimedKind && rawRemMs > 0 && remMs === 0) {
        if (cd.kind === 'recovery_buffer') {
          if (backoffRemMs > 0 && backoffRemMs > cdRemMs) effectiveKind = 'backoff';
          else if (cdRemMs > 0) effectiveKind = 'cooldown';
          else effectiveKind = 'ready';
        } else {
          effectiveKind = 'ready';
        }
      }

      if (effectiveKind === 'disabled') {
        setCountdownDom(t.proStatusOff, '', true);
        return;
      }

      let headlineText: string;
      if (effectiveKind === 'ready') {
        headlineText = tickRemMs !== null && tickRemMs > 0
          ? t.proCountdownReadyTick(formatClock(tickRemMs))
          : t.proCountdownShort.ready;
      } else if (effectiveKind === 'cooldown') {
        const displayMs = cd.kind === 'cooldown' ? remMs : cdRemMs;
        headlineText = displayMs > 0 ? formatClock(displayMs) : t.proCountdownShort.ready;
      } else if (effectiveKind === 'backoff') {
        const displayMs = cd.kind === 'backoff' ? remMs : backoffRemMs;
        headlineText = displayMs > 0 ? formatClock(displayMs) : t.proCountdownShort.ready;
      } else if ((effectiveKind === 'recovery_buffer' || effectiveKind === 'startup_warmup') && remMs > 0) {
        headlineText = formatClock(remMs);
      } else {
        headlineText = t.proCountdownShort[effectiveKind] ?? t.proCooldownMin(cd.effectiveCooldownMinutes);
      }

      const parts: string[] = [
        t.proCycleTarget(cd.effectiveCooldownMinutes),
        t.proCountdownState[effectiveKind] ?? effectiveKind,
      ];
      if (effectiveKind !== 'cooldown' && effectiveKind !== 'ready' && effectiveKind !== 'in_flight' && effectiveKind !== 'startup_warmup') {
        parts.push(cdRemMs > 0 ? t.proMainCooldownLeft(formatClock(cdRemMs)) : t.proMainCooldownReady);
      }
      if (tickRemMs !== null) {
        parts.push(t.proNextPollIn(formatClock(tickRemMs)));
      }
      if (st.lastTick) {
        parts.push(t.proLastPoll(formatTime(st.lastTick.at), t.proReasons[st.lastTick.reasonCode] ?? st.lastTick.reasonCode));
      }
      setCountdownDom(headlineText, parts.join(' · '), false);

      const hitZero = (rawRemMs > 0 && remMs === 0)
        || (rawNextTickMs !== null && rawNextTickMs > 0 && tickRemMs === 0);
      if (allowEdgeSync && hitZero && !doc.hidden && inFlight === 0 && !syncInFlight && (lastEdgeSyncAtMs === 0 || Date.now() - lastEdgeSyncAtMs >= 3_000)) {
        lastEdgeSyncAtMs = Date.now();
        void sync();
      }
    }

    function applyStatus(st: ProactiveStatusView, force = false, freshSnapshot = true): void {
      lastStatus = st;
      if (freshSnapshot) {
        syncErrored = false;
        syncErrLine.hidden = true;
        syncErrLine.textContent = '';
        snapshotReceivedAtMs = Date.now();
      }
      if (!hydrated) {
        hydrated = true;
        setHydratedControlsEnabled(true);
      }
      renderLiveCountdown(false);

      const { countdown: _c, nextTickInMs: _nt, lastTick: _lt, ...stable } = st;
      const digest = JSON.stringify(stable);
      if (!force && digest === lastDigest) return;
      if (!syncErrored) lastDigest = digest;

      const worldStopped = st.worldRunning === false;
      deactivatedNotice.hidden = !worldStopped;

      const c = st.config;
      const g = st.guardrails;
      const effectivePrivacy = g?.privacyMode === true;
      guardPrivacyPill.textContent = effectivePrivacy ? t.proGuardPrivacyOn : t.proGuardPrivacyOff;
      guardPrivacyPill.className = `pill ${effectivePrivacy ? 'bad' : 'off'}`;
      if (g) {
        const quietDisabled = !g.quietHoursEnabled || g.quietStartHour === g.quietEndHour;
        guardQuietPill.textContent = quietDisabled
          ? t.proGuardQuietOff
          : t.proGuardQuietHours(g.quietStartHour, g.quietEndHour);
        guardQuietPill.className = `pill ${quietDisabled ? 'off' : 'ok'}`;
      }
      enabledSw.setChecked(c.enabled);
      sceneAwareSw.setChecked(c.sceneAwareEnabled);
      gameCompSw.setChecked(c.gameCompanionEnabled);
      attachVisualSw.setChecked(c.attachVisual !== false);
      workQuietSw.setChecked(c.workQuietEnabled);
      transitionTriggersSw.setChecked(c.transitionTriggersEnabled !== false);
      naturalRhythmSw.setChecked(c.naturalRhythm);
      recoveryBufferSw.setChecked(c.recoveryBufferEnabled);
      aiSceneSw.setChecked(c.aiSceneClassifierEnabled);
      greetSw.setChecked(c.startupGreeting);
      breakSw.setChecked(c.breakReminder);

      // Conditional visibility: hide dependent rows whenever their prerequisite capability or toggle is off
      const on = c.enabled;
      const sceneOn = on && c.sceneAwareEnabled;
      const gameOn = sceneOn && c.gameCompanionEnabled;
      privacyNote.hidden = !effectivePrivacy;
      sceneAwareRow.hidden = !on;
      gameCompRow.hidden = !sceneOn;
      attachVisualRow.hidden = !(gameOn && st.visionAvailable === true && !effectivePrivacy);
      workQuietRow.hidden = !sceneOn;
      transitionTriggersRow.hidden = !on;
      greetRow.hidden = !on;
      breakToggleRow.hidden = !on;
      pacingDisabledNote.hidden = on;
      pacingSheet.el.hidden = !on;
      thresholdsSheet.el.hidden = !on || (!sceneOn && !c.breakReminder);
      rhythmRangeRow.hidden = !c.naturalRhythm;
      recoveryRangeRow.hidden = !c.recoveryBufferEnabled;
      aiSceneRow.hidden = !sceneOn;
      breakRow.el.hidden = !c.breakReminder;
      breakResetAwayRow.el.hidden = !c.breakReminder;
      intensityWinRow.el.hidden = !sceneOn;
      intenseThresholdRow.el.hidden = !sceneOn;
      gameMultRow.el.hidden = !gameOn;
      gameMinRow.el.hidden = !gameOn;

      const effAfk = st.effectiveAfk ?? { afkDeferEnabled: false, afkMinutes: 10 };
      const effRuleCount = typeof st.effectiveSceneRuleCount === 'number' ? st.effectiveSceneRuleCount : 0;
      unifiedPolicyText.textContent = st.environmentAvailable === false
        ? t.proEnvDisabledSummary
        : t.proUnifiedPolicySummary(effAfk.afkDeferEnabled, effAfk.afkMinutes, effRuleCount);

      const active = doc.activeElement;
      const setNum = (inp: HTMLInputElement, val: number) => {
        inp.dataset.saved = String(val);
        if (active !== inp) inp.value = String(val);
      };
      setNum(intervalRow.inp, c.intervalMinutes);
      setNum(rhythmMinIn, c.naturalRhythmMinMultiplier);
      setNum(rhythmMaxIn, c.naturalRhythmMaxMultiplier);
      setNum(recMinIn, c.recoveryBufferMinSeconds);
      setNum(recMaxIn, c.recoveryBufferMaxSeconds);
      setNum(breakRow.inp, c.breakMinutes);
      setNum(breakResetAwayRow.inp, c.breakResetAwayMinutes);
      setNum(intensityWinRow.inp, c.intensityWindowSeconds);
      setNum(intenseThresholdRow.inp, c.intenseThresholdPct);
      setNum(gameMultRow.inp, c.gameCooldownMultiplier);
      setNum(gameMinRow.inp, c.gameMinIntervalMinutes);

      const sc = st.currentScene;
      if (!syncErrored) {
        if (worldStopped) {
          statusPill.textContent = t.worldDeactivated;
          statusPill.className = 'pill off';
        } else if (!c.enabled) {
          statusPill.textContent = t.proStatusOff;
          statusPill.className = 'pill off';
        } else if (effectivePrivacy) {
          statusPill.textContent = t.proStatusPrivacy;
          statusPill.className = 'pill off';
        } else if (sc) {
          statusPill.textContent = t.proScenes[sc.scene];
          statusPill.className = sc.scene === 'entertainment_game' || sc.scene === 'casual' ? 'pill on' : 'pill off';
        } else {
          statusPill.textContent = t.statusRunning;
          statusPill.className = 'pill on';
        }
      }

      sceneVal.textContent = worldStopped
        ? t.worldDeactivated
        : sc
          ? t.proScenes[sc.scene]
          : (c.enabled ? t.proScenePending : t.proStatusOff);
      inputVal.textContent = sc
        ? `${t.proIntensities[sc.intensity]}${sc.gamepadActive ? t.proGamepad : ''}`
        : '—';
      streakVal.textContent = t.proStreakCount(st.unansweredStreak);

      if (!syncErrored) {
        sceneDetailNote.textContent = sc
          ? `${sc.processName ? t.proForeground(sc.processName) : ''}${t.proReasonBasis(sc.reason)}`
          : '';
        sceneDetailNote.hidden = !sceneDetailNote.textContent;
      }

      const ledgerRecords = st.recentOutreach ?? [];
      if (!syncErrored) ledgerCountPill.textContent = String(ledgerRecords.length);
      renderLedger(ledgerRecords);
    }

    async function sync(force = false): Promise<void> {
      if (inFlight > 0 || (!force && syncInFlight)) return;
      syncInFlight = true;
      const syncAt = opSeq;
      const mySync = ++syncSeq;
      try {
        const st = await ctx.invoke<ProactiveStatusView>('status');
        if (!signal.aborted && inFlight === 0 && syncAt === opSeq && mySync === syncSeq) applyStatus(st);
      } catch (err) {
        if (!signal.aborted && syncAt === opSeq && mySync === syncSeq) {
          syncErrored = true;
          lastDigest = '';
          setCountdownDom('—', '', true);
          ledgerCountPill.textContent = '—';
          statusPill.textContent = t.statusReadFailed;
          statusPill.className = 'pill off';
          const msg = t.proLoadFailed(errText(err));
          syncErrLine.hidden = false;
          syncErrLine.textContent = msg;
          sceneDetailNote.hidden = true;
          sceneDetailNote.textContent = '';
        }
      } finally {
        if (mySync === syncSeq) syncInFlight = false;
      }
    }

    void sync();
    syncModelSlots();
    ctx.interval(() => { if (!doc.hidden) { void sync(); syncModelSlots(); } }, 10_000);
    ctx.interval(() => { if (!doc.hidden) renderLiveCountdown(); }, 500);
    doc.addEventListener('visibilitychange', () => {
      if (!doc.hidden) {
        renderLiveCountdown(false);
        void sync();
      }
    }, { signal });
  },
};
