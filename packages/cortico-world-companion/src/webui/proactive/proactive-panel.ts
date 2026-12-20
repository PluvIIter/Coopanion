/**
 * `proactive` panel of `world:proactive`: Proactive Companion Engine,
 * 4-state scene rules, AFK deferral, and live gate test.
 */
import { navigateCompanionTab } from '../nav.ts';
import type {
  CompanionGuardrailsSnapshot,
  ContextBlockDescriptor,
  PluginModelSlotsView,
  TriggerRecipe,
  VisualAttachMode,
} from 'companion-runtime';
import type {
  OutreachRecord,
  ProactiveConfig,
  ProactiveCountdownKind,
  ProactiveCountdownSnapshot,
  ProactiveDecisionBudgetSnapshot,
  ProactiveOutcome,
  ProactiveReasonCode,
  ProactiveScenarioKind,
  SceneAssessment,
  VisualWatchEvalSnapshot,
} from 'companion-proactive';
import type { WebUi, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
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

function actionProblem(ui: WebUi, _doc: Document, signal: AbortSignal) {
  return (_anchor: Element | null | undefined, text: string): void => {
    if (signal.aborted) return;
    ui.toast(text, 'bad');
  };
}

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
  /** True when `world:screen-vision` is active with screenshot or rolling video enabled. */
  visionAvailable?: boolean;
  effectiveAfk?: { afkDeferEnabled: boolean; afkMinutes: number };
  effectiveSceneRuleCount?: number;
  availableBlocks?: ContextBlockDescriptor[];
  decisionBudget?: ProactiveDecisionBudgetSnapshot;
  lastDecisionEval?: VisualWatchEvalSnapshot | null;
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
    const problem = actionProblem(ui, doc, signal);

    const openEnvironment = () => {
      if (navigateCompanionTab(wrap, 'desktop-os')) return;
      const win = doc.defaultView;
      if (win) win.location.hash = '#/provider/world%3Acompanion';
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

    let saveChain: Promise<void> = Promise.resolve();

    const callSave = (
      patchOrBuild: Partial<ProactiveConfig> | ((base: ProactiveConfig) => Partial<ProactiveConfig> | null),
      anchor: HTMLElement,
      lockEls: Array<{ disabled: boolean }> = [],
    ): Promise<boolean> => {
      if (typeof patchOrBuild === 'function' && !lastStatus) return Promise.resolve(false);
      inFlight += 1;
      const seq = ++opSeq;
      let ok = false;
      const run = async () => {
        try {
          const base = lastStatus?.config ?? null;
          const patch = typeof patchOrBuild === 'function'
            ? (base ? patchOrBuild(base) : null)
            : patchOrBuild;
          if (!patch) {
            if (!signal.aborted && seq === opSeq && lastStatus) applyStatus(lastStatus, true, false);
            return;
          }
          const next = await runLocked(ui, lockEls, () =>
            ctx.invoke<ProactiveStatusView>('save', [patch]),
          );
          if (signal.aborted) return;
          // Always advance lastStatus/lastRecipes from committed responses so rollback never reverts an earlier save.
          lastStatus = next;
          if (next.config.recipes) lastRecipes = next.config.recipes;
          if (Array.isArray(next.availableBlocks)) lastBlocks = next.availableBlocks;
          if (seq === opSeq) {
            applyStatus(next, true);
          }
          ok = true;
        } catch (err) {
          if (!signal.aborted && seq === opSeq) {
            problem(anchor, t.saveFailed(errText(err)));
            if (lastStatus) applyStatus(lastStatus, true, false);
          }
        } finally {
          inFlight = Math.max(0, inFlight - 1);
        }
      };
      const queued = saveChain.then(run, run);
      saveChain = queued;
      return queued.then(() => ok);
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

    /* Environment policy summary (SSOT lives in world:desktop-context) */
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
    const decisionWatchSw = ui.checkbox(
      isZh ? '启用实时注视（Decisions 动态判断是否开口）' : 'Enable real-time visual watch (Decisions)',
      { onChange: (on) => void callSave({ decisionWatchEnabled: on }, decisionWatchSw.el, [decisionWatchSw.input]) },
    );
    const decisionBudgetPill = ui.pill('—', 'off');
    const decisionEvalNote = ui.h('p', 'home-note');
    decisionEvalNote.hidden = true;
    const decisionWatchBar = ui.rowbar();
    decisionWatchBar.style.marginBottom = '0';
    decisionWatchBar.append(decisionWatchSw.el, decisionBudgetPill);
    const decisionWatchRow = row(isZh ? '实时注视' : 'Visual watch', decisionWatchBar, decisionEvalNote);
    decisionWatchRow.hidden = true;

    const watchSlotRow = createModelSlotRow(ctx, {
      slot: 'proactive.watch',
      capability: 'decision',
      label: isZh ? '实时注视模型' : 'Visual watch model',
      onBound: (next) => { lastSlotsView = next; slotSyncSeq += 1; void sync(true); },
    });
    const sceneSlotRow = createModelSlotRow(ctx, {
      slot: 'proactive.scene',
      capability: 'decision',
      label: isZh ? '场景分类模型' : 'Scene classifier model',
      onBound: (next) => { lastSlotsView = next; slotSyncSeq += 1; },
    });
    let lastSlotsView: PluginModelSlotsView | null = null;
    let slotSyncSeq = 0;
    const syncWatchSlotVisibility = () => {
      watchSlotRow.refresh(lastSlotsView);
      const st = lastStatus;
      if (!st || !st.config.enabled || !st.config.decisionWatchEnabled) {
        watchSlotRow.el.hidden = true;
      }
      sceneSlotRow.refresh(lastSlotsView);
      if (!st || !st.config.enabled || !st.config.sceneAwareEnabled) {
        sceneSlotRow.el.hidden = true;
      }
    };
    const syncModelSlots = () => {
      const mySeq = ++slotSyncSeq;
      void ctx.invoke<PluginModelSlotsView | null>('modelSlots').then((view) => {
        if (signal.aborted || mySeq !== slotSyncSeq) return;
        lastSlotsView = view;
        syncWatchSlotVisibility();
      }).catch(() => {
        if (signal.aborted || mySeq !== slotSyncSeq) return;
        lastSlotsView = null;
        syncWatchSlotVisibility();
      });
    };

    const strategySheet = ui.sheet({ title: t.proStrategyTitle });
    strategySheet.body.append(
      enabledRow,
      decisionWatchRow,
      watchSlotRow.el,
      sceneAwareRow,
      gameCompRow,
      attachVisualRow,
      workQuietRow,
      transitionTriggersRow,
      greetRow,
      breakToggleRow,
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
    const watchSheet = ui.sheet({ title: isZh ? '实时注视参数（Decisions）' : 'Visual Watch Parameters' });
    watchSheet.el.hidden = true;
    const minSilenceRow = makeUnitRow(isZh ? '绝对静音底线' : 'Min silence', 'decisionMinSilenceSeconds', 5, 600, t.proSecUnit, isZh ? '刚聊完或说完这段时间内不调用决策模型。' : undefined);
    const pollSecRow = makeUnitRow(isZh ? '本地探测周期' : 'Poll interval', 'decisionPollSeconds', 5, 60, t.proSecUnit, isZh ? '画面静止时不会发起云端请求。' : undefined);
    const budgetRow = makeUnitRow(isZh ? '每小时预算上限' : 'Hourly budget', 'decisionHourlyBudget', 0, 1000, isZh ? '次' : 'calls', isZh ? '0 表示不限制。' : '0 = unlimited.');
    const sensSelect = ui.select({
      value: 'balanced',
      options: [
        { value: 'quiet', label: isZh ? '安静（只在高光/明显空档开口）' : 'Quiet' },
        { value: 'balanced', label: isZh ? '均衡（推荐）' : 'Balanced' },
        { value: 'lively', label: isZh ? '积极（更像爱聊天的真人）' : 'Lively' },
      ],
      onChange: (val) => {
        const v = val === 'quiet' || val === 'lively' ? val : 'balanced';
        void callSave({ decisionSensitivity: v }, sensSelect, [sensSelect]);
      },
    });
    const deltaRow = makeUnitRow(isZh ? '画面变化阈值' : 'Visual delta threshold', 'decisionVisualDeltaThreshold', 0.01, 0.3, '', isZh ? '值越小越灵敏（默认 0.06）。' : 'Lower = more sensitive (default 0.06).', true);
    deltaRow.inp.step = '0.01';
    const confirmDelayRow = makeUnitRow(
      isZh ? '确认延迟' : 'Confirm delay',
      'decisionConfirmDelaySeconds',
      0,
      10,
      t.proSecUnit,
      isZh ? '画面突变后等待片刻再截取确认帧（默认 2.5 秒）。' : 'Wait before capturing confirmation frame (default 2.5 s).',
      true,
    );
    confirmDelayRow.inp.step = '0.5';
    watchSheet.body.append(
      minSilenceRow.el,
      pollSecRow.el,
      budgetRow.el,
      row(isZh ? '开口积极度' : 'Sensitivity', sensSelect),
      deltaRow.el,
      confirmDelayRow.el,
    );

    /* ==================== Composable TriggerRecipe Editor ==================== */
    const SCENARIO_LABELS: Record<ProactiveScenarioKind, string> = isZh
      ? {
          startup_greeting: '启动问候',
          break_reminder: '久坐提醒',
          game_companion: '游戏陪玩',
          desktop_transition: '状态转折',
          visual_watch: '实时注视',
          gentle_checkin: '日常陪伴',
        }
      : {
          startup_greeting: 'Startup greeting',
          break_reminder: 'Break reminder',
          game_companion: 'Game companion',
          desktop_transition: 'State transition',
          visual_watch: 'Visual watch',
          gentle_checkin: 'Gentle check-in',
        };
    const VISUAL_LABELS: Record<VisualAttachMode, string> = isZh
      ? {
          off: '关闭',
          screenshot: '当前截图',
          recent_video: '近期回放',
          decision_auto: '智能判断',
          pulse_frames: '变化脉冲帧',
        }
      : {
          off: 'Off',
          screenshot: 'Screenshot',
          recent_video: 'Recent replay',
          decision_auto: 'Auto (Decisions)',
          pulse_frames: 'Pulse frames',
        };
    const ALLOWED_PROACTIVE_VIS: readonly VisualAttachMode[] = ['off', 'screenshot', 'recent_video', 'pulse_frames'];
    let selectedScenario: ProactiveScenarioKind = 'game_companion';
    let lastRecipes: Record<ProactiveScenarioKind, TriggerRecipe> | null = null;
    let lastBlocks: ContextBlockDescriptor[] = [];

    const recipesSheet = ui.sheet({
      title: isZh ? '场景上下文配方' : 'Scenario context recipes',
    });
    const scenarioSel = ui.select({
      value: selectedScenario,
      options: (Object.keys(SCENARIO_LABELS) as ProactiveScenarioKind[]).map((k) => ({ value: k, label: SCENARIO_LABELS[k] })),
      onChange: (val) => {
        selectedScenario = val as ProactiveScenarioKind;
        renderRecipeEditor();
      },
    });
    const recipeVisSel = ui.select({
      value: 'off',
      options: ALLOWED_PROACTIVE_VIS.map((m) => ({ value: m, label: VISUAL_LABELS[m] })),
      onChange: (val) => {
        const scenario = selectedScenario;
        const mode = val as VisualAttachMode;
        void callSave((base) => {
          const baseRecipes = base.recipes ?? lastRecipes;
          if (!baseRecipes?.[scenario]) return null;
          return {
            recipes: {
              ...baseRecipes,
              [scenario]: { ...baseRecipes[scenario], visualMode: mode },
            },
          };
        }, recipeVisSel, [recipeVisSel]).finally(() => {
          if (!signal.aborted && hydrated) {
            recipeVisSel.disabled = selectedScenario === 'visual_watch';
          }
        });
      },
    });
    const recipeBlocksBox = ui.h('div', 'companion-card-list');
    recipesSheet.body.append(
      row(isZh ? '选择场景' : 'Scenario', scenarioSel),
      row(isZh ? '视觉附带' : 'Visual attach', recipeVisSel),
      row(isZh ? '文本信息块' : 'Context blocks', recipeBlocksBox),
    );
    const renderRecipeEditor = () => {
      recipeBlocksBox.replaceChildren();
      if (!lastRecipes) return;
      const cur = lastRecipes[selectedScenario];
      if (!cur) return;
      recipeVisSel.value = cur.visualMode;
      recipeVisSel.disabled = selectedScenario === 'visual_watch';
      if (lastBlocks.length === 0) {
        recipeBlocksBox.append(emptyInline(ui, isZh ? '暂无已注册的信息块。' : 'No registered context blocks.'));
        return;
      }
      for (const blk of lastBlocks) {
        const checked = cur.contextBlocks.includes(blk.id);
        const cb = ui.checkbox(blk.available ? blk.label : `${blk.label}（未启用）`, {
          checked,
          onChange: (on) => {
            const scenario = selectedScenario;
            const blkId = blk.id;
            void callSave((base) => {
              const baseRecipes = base.recipes ?? lastRecipes;
              const latestCur = baseRecipes?.[scenario];
              if (!baseRecipes || !latestCur) return null;
              const set = new Set(latestCur.contextBlocks);
              if (on) set.add(blkId);
              else set.delete(blkId);
              return {
                recipes: {
                  ...baseRecipes,
                  [scenario]: { ...latestCur, contextBlocks: [...set] },
                },
              };
            }, cb.el, [cb.input]);
          },
        });
        recipeBlocksBox.append(cb.el);
      }
    };

    tabPacingWrap.append(pacingDisabledNote, watchSheet.el, pacingSheet.el, thresholdsSheet.el, recipesSheet.el);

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
    const formatWatchEval = (ev: VisualWatchEvalSnapshot): string => {
      const parts: string[] = [];
      if (typeof ev.momentValue === 'number') parts.push(isZh ? `看点 ${ev.momentValue.toFixed(2)}/5` : `moment ${ev.momentValue.toFixed(2)}/5`);
      if (typeof ev.interruptCost === 'number') parts.push(isZh ? `打扰 ${ev.interruptCost.toFixed(2)}/5` : `interrupt ${ev.interruptCost.toFixed(2)}/5`);
      if (typeof ev.speakProb === 'number') parts.push(isZh ? `开口概率 ${ev.speakProb.toFixed(2)}` : `speak ${ev.speakProb.toFixed(2)}`);
      if (typeof ev.netScore === 'number' && typeof ev.threshold === 'number') {
        parts.push(isZh ? `综合 ${ev.netScore.toFixed(2)} / 阈值 ${ev.threshold.toFixed(2)}` : `score ${ev.netScore.toFixed(2)} / th ${ev.threshold.toFixed(2)}`);
      }
      parts.push(isZh ? `变化 ${ev.visualDelta.toFixed(3)}` : `delta ${ev.visualDelta.toFixed(3)}`);
      parts.push(`${ev.triggered ? (isZh ? '放行' : 'PASS') : (isZh ? '拦截' : 'SKIP')} (${ev.reason})`);
      return parts.join(' · ');
    };

    const watchTestLine = ui.msgline('');
    const watchTestBtn = outlineButton(ui, isZh ? '试跑实时注视' : 'Test visual watch', () => {
      watchTestLine.classList.remove('bad');
      watchTestLine.textContent = isZh ? '正在采样并评估…' : 'Sampling and evaluating…';
      void runLocked(ui, [watchTestBtn], () =>
        ctx.invoke<VisualWatchEvalSnapshot>('testVisualWatch'),
      ).then((ev) => {
        if (signal.aborted) return;
        watchTestLine.classList.toggle('bad', !ev.triggered);
        watchTestLine.textContent = formatWatchEval(ev);
      }).catch((err) => {
        if (!signal.aborted) {
          watchTestLine.classList.add('bad');
          watchTestLine.textContent = errText(err);
        }
      });
    });

    const testBar = ui.rowbar();
    testBar.style.marginBottom = '0';
    testBar.append(testBtn, watchTestBtn, testResultLine);
    testSheet.body.append(testBar, watchTestLine);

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
      decisionWatchSw.input,
      minSilenceRow.inp,
      pollSecRow.inp,
      budgetRow.inp,
      sensSelect,
      deltaRow.inp,
      confirmDelayRow.inp,
      scenarioSel,
      recipeVisSel,
      testBtn,
      watchTestBtn,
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
      decisionWatchSw.setChecked(Boolean(c.decisionWatchEnabled));
      sensSelect.value = c.decisionSensitivity ?? 'balanced';

      const bud = st.decisionBudget;
      if (bud) {
        const limitLabel = bud.limit > 0 ? String(bud.limit) : (isZh ? '不限' : '∞');
        decisionBudgetPill.textContent = `${bud.usedLastHour} / ${limitLabel}${isZh ? ' 次' : ''}`;
        decisionBudgetPill.className = `pill ${bud.ready ? 'on' : 'off'}`;
      }
      if (st.lastDecisionEval) {
        decisionEvalNote.hidden = false;
        decisionEvalNote.textContent = formatWatchEval(st.lastDecisionEval);
      } else {
        decisionEvalNote.hidden = true;
        decisionEvalNote.textContent = '';
      }

      // Conditional visibility: hide dependent rows whenever their prerequisite capability or toggle is off
      const on = c.enabled;
      const sceneOn = on && c.sceneAwareEnabled;
      const gameOn = sceneOn && c.gameCompanionEnabled;
      const watchOn = on && Boolean(c.decisionWatchEnabled);
      privacyNote.hidden = !effectivePrivacy;
      decisionWatchRow.hidden = !on;
      watchSheet.el.hidden = !watchOn;
      syncWatchSlotVisibility();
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
      setNum(minSilenceRow.inp, c.decisionMinSilenceSeconds ?? 30);
      setNum(pollSecRow.inp, c.decisionPollSeconds ?? 10);
      setNum(budgetRow.inp, c.decisionHourlyBudget ?? 240);
      setNum(deltaRow.inp, c.decisionVisualDeltaThreshold ?? 0.06);
      setNum(confirmDelayRow.inp, c.decisionConfirmDelaySeconds ?? 2.5);
      if (c.recipes) lastRecipes = c.recipes;
      if (Array.isArray(st.availableBlocks)) lastBlocks = st.availableBlocks;
      renderRecipeEditor();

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
