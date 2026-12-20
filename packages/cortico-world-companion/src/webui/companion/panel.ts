/**
 * `companion` panel (陪伴方式):
 * - Single status banner showing active driver (`decision` vs `rule`), guardrails, hourly budget, and Normal/Advanced toggle.
 * - Normal mode: concise presets (`quiet / balanced / lively`), micro-reactions toggle, chat/touch/watch visual policies,
 *   loud red banner if auto-routing lacks a configured Decision Model, and live "Inspect screen now" diagnostic preview.
 * - Advanced mode: full Decision Engine parameters + full Rule Engine parameters + Scene App Rules + Recent Ledger.
 */
import type {
  CompanionActivityPreset,
  DecisionEvalSnapshot,
  ProactiveConfig,
  ProactiveConfigPatch,
  ProactiveDriverActive,
  ProactiveRuleVisualMode,
  SceneAppRule,
  SceneRuleMode,
} from 'companion-proactive';
import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type {
  ChatVisualPolicy,
  ContextRouterConfig,
  ContextRoutingOverride,
  ManualContextBlockId,
  SimpleVisualPolicy,
} from '../../attach/context-router.ts';
import { navigateCompanionTab } from '../nav.ts';
import { emptyInline, errText, formatLocalTime, makeNumberUnit, makeRowBuilder, outlineButton, runLocked } from '../ui-helpers.ts';
import { companionText } from './strings.ts';

interface CompanionPanelStatus {
  worldRunning: boolean;
  guardrails: { privacyMode: boolean; quietHoursEnabled: boolean; quietStartHour: number; quietEndHour: number };
  quietHoursActive?: boolean;
  temporaryDnd: { active: boolean; label?: string; ownerId?: string };
  decisionModelReady: boolean;
  decisionCircuitOpen?: boolean;
  decisionBreakerRemainingMs?: number;
  activeDecisionProfileName: string | null;
  visionAvailable: boolean;
  screenshotAvailable: boolean;
  rollingVideoEnabled: boolean;
  proactive: {
    config: ProactiveConfig;
    activeDriver: ProactiveDriverActive;
    unansweredStreak: number;
    effectiveCooldownMinutes: number;
    budget: { usedLastHour: number; limit: number; modelReady: boolean; visualAvailable: boolean; activeDriver: ProactiveDriverActive };
    recentOutreach: Array<{ text: string; topicKey: string; deliveredAt: string }>;
    recentReactions: Array<{ at: string; move: string; vibe: string; reason: string }>;
    lastDecisionEval: DecisionEvalSnapshot | null;
  };
  routerConfig: ContextRouterConfig;
  sceneRules: SceneAppRule[];
}

export const companionPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = companionText(language);
    const row = makeRowBuilder(ui);

    const wrap = ui.h('div', 'companion-section-group companion-suite-scope companion-wide-inputs');

    let latest: CompanionPanelStatus | null = null;
    let draftRules: SceneAppRule[] = [];
    let rulesDirty = false;
    let rulesEditRev = 0;
    let syncSeq = 0;
    let mutationSeq = 0;
    let inFlight = 0;

    /* ---------- Status Banner + Normal/Advanced Toggle ---------- */
    const bannerSheet = ui.sheet({ title: t.proactiveTitle, desc: t.proactiveDesc });
    const guardBar = ui.rowbar();
    guardBar.classList.add('companion-guardrails-bar');
    const driverPill = ui.pill(t.statusLoading, 'off');
    const budgetPill = ui.pill('—', 'off');
    const guardPill = ui.pill('—', 'off');
    guardPill.hidden = true;
    const openHabitsBtn = outlineButton(ui, t.habitsLink, () => {
      if (doc.defaultView) doc.defaultView.location.hash = '#/pet';
    });
    const advSw = ui.checkbox(t.advancedModeCheck, {
      onChange: (on) => void saveProactive({ uiAdvancedMode: on }),
    });
    guardBar.append(driverPill, budgetPill, guardPill, ui.h('span', 'grow'), openHabitsBtn);

    const noModelBanner = ui.h('div', 'companion-banner-note bad');
    noModelBanner.hidden = true;
    const noModelText = ui.h('span', null, `${t.noModelWarn} `);
    const goBrainBtn = outlineButton(ui, t.goBrainBtn, () => navigateCompanionTab(goBrainBtn, 'brain'));
    noModelBanner.append(noModelText, goBrainBtn);

    const circuitBanner = ui.h('div', 'companion-banner-note bad');
    circuitBanner.hidden = true;
    const circuitText = ui.h('span', null, '');
    const goBrainCircuitBtn = outlineButton(ui, t.goBrainBtn, () => navigateCompanionTab(goBrainCircuitBtn, 'brain'));
    circuitBanner.append(circuitText, goBrainCircuitBtn);

    const visionOffBanner = ui.h('div', 'companion-banner-note');
    visionOffBanner.hidden = true;
    const visionOffText = ui.h('span', null, `${t.visionOffWarn} `);
    const goPerceptionBtn = outlineButton(ui, t.goPerceptionBtn, () => navigateCompanionTab(goPerceptionBtn, 'perception'));
    visionOffBanner.append(visionOffText, goPerceptionBtn);

    const msgLine = ui.msgline('');

    /* ---------- Normal Controls ---------- */
    const enabledSw = ui.checkbox(t.enabledCheck, { onChange: (on) => void saveProactive({ enabled: on }) });
    const presetBar = ui.h('div', 'companion-preset-bar');
    const presetButtons: Record<CompanionActivityPreset, HTMLButtonElement> = {
      quiet: outlineButton(ui, t.presetQuiet, () => void applyPreset('quiet')),
      balanced: outlineButton(ui, t.presetBalanced, () => void applyPreset('balanced')),
      lively: outlineButton(ui, t.presetLively, () => void applyPreset('lively')),
    };
    presetBar.append(presetButtons.quiet, presetButtons.balanced, presetButtons.lively);

    const microSw = ui.checkbox(t.microCheck, { onChange: (on) => void saveProactive({ allowMicroReactions: on }) });
    const startupSw = ui.checkbox(t.startupCheck, { onChange: (on) => void saveProactive({ startupGreeting: on }) });
    const breakSw = ui.checkbox(t.breakCheck, { onChange: (on) => void saveProactive({ breakReminder: on }) });
    const breakMinNum = makeNumberUnit(ui, signal, { min: 15, max: 360, step: '1', unit: t.unitMin, ariaLabel: t.breakMinLabel, onCommit: (v) => void saveProactive({ breakMinutes: v }), onInvalid: showErr });
    const breakResetNum = makeNumberUnit(ui, signal, { min: 3, max: 120, step: '1', unit: t.unitMin, ariaLabel: t.breakResetLabel, onCommit: (v) => void saveProactive({ breakResetAwayMinutes: v }), onInvalid: showErr });

    const previewBox = ui.h('div', 'companion-preview-box');
    previewBox.hidden = true;
    const previewBtn = outlineButton(ui, t.previewBtn, () => void runPreview(false));
    const triggerNowBtn = outlineButton(ui, t.triggerNowBtn, () => void runPreview(true));
    const previewBar = ui.rowbar();
    previewBar.style.marginBottom = '0';
    previewBar.append(previewBtn, triggerNowBtn, msgLine);

    bannerSheet.body.append(
      guardBar,
      noModelBanner,
      circuitBanner,
      visionOffBanner,
      row(t.enabledLabel, enabledSw.el),
      row(t.presetLabel, presetBar),
      row(t.microLabel, microSw.el),
      row(t.startupLabel, startupSw.el),
      row(t.breakLabel, breakSw.el),
      row(t.breakMinLabel, breakMinNum.box),
      row(t.breakResetLabel, breakResetNum.box),
      row(t.advancedModeLabel, advSw.el),
      previewBar,
      previewBox,
    );

    /* ---------- Chat & Interaction Vision ---------- */
    const chatSheet = ui.sheet({ title: t.chatTitle, desc: t.chatDesc });
    const chatVisSel = ui.select({
      value: 'decision_auto',
      options: [
        { value: 'decision_auto', label: t.visAuto },
        { value: 'screenshot', label: t.visShot },
        { value: 'recent_video', label: t.visVideo },
        { value: 'off', label: t.visOff },
      ],
      onChange: (val) => void saveRouter({ chatVisualPolicy: val as ChatVisualPolicy }),
    });
    const touchVisSel = ui.select({
      value: 'decision_auto',
      options: [
        { value: 'decision_auto', label: t.visAuto },
        { value: 'screenshot', label: t.visShot },
        { value: 'off', label: t.visOff },
      ],
      onChange: (val) => void saveRouter({ touchVisualPolicy: val as SimpleVisualPolicy }),
    });
    const watchVisSel = ui.select({
      value: 'decision_auto',
      options: [
        { value: 'decision_auto', label: t.visAuto },
        { value: 'screenshot', label: t.visShot },
        { value: 'off', label: t.visOff },
      ],
      onChange: (val) => void saveRouter({ watchVisualPolicy: val as SimpleVisualPolicy }),
    });
    const ctxOverrideSel = ui.select({
      value: 'decision_auto',
      options: [
        { value: 'decision_auto', label: t.ctxAuto },
        { value: 'all_authorized', label: t.ctxAll },
        { value: 'manual', label: t.ctxManual },
        { value: 'none', label: t.ctxNone },
      ],
      onChange: (val) => {
        const mode = val as ContextRoutingOverride;
        manualRow.hidden = mode !== 'manual';
        void saveRouter({ contextOverride: mode });
      },
    });
    let manualSelected = new Set<ManualContextBlockId>(['desktop.foreground', 'os.media']);
    const manualCheckSpec: Array<{ id: ManualContextBlockId; label: string }> = [
      { id: 'desktop.foreground', label: t.blkForeground },
      { id: 'desktop.timeline', label: t.blkTimeline },
      { id: 'os.media', label: t.blkMedia },
      { id: 'os.hardware', label: t.blkHardware },
      { id: 'os.notifications', label: t.blkNotifications },
      { id: 'os.clipboard', label: t.blkClipboard },
    ];
    const manualGroup = ui.h('div', 'companion-checks');
    const manualChecks = new Map<ManualContextBlockId, ReturnType<typeof ui.checkbox>>();
    for (const item of manualCheckSpec) {
      const sw = ui.checkbox(item.label, {
        checked: manualSelected.has(item.id),
        onChange: (on) => {
          const next = new Set(manualSelected);
          if (on) next.add(item.id);
          else next.delete(item.id);
          manualSelected = next;
          void saveRouter({ manualBlocks: [...next] });
        },
      });
      manualChecks.set(item.id, sw);
      manualGroup.append(sw.el);
    }
    const manualRow = row(t.ctxManualLabel, manualGroup);
    manualRow.hidden = true;
    chatSheet.body.append(
      row(t.chatVisLabel, chatVisSel),
      row(t.touchVisLabel, touchVisSel),
      row(t.watchVisLabel, watchVisSel),
      row(t.ctxOverrideLabel, ctxOverrideSel),
      manualRow,
    );

    /* ---------- Advanced Tuning Sheet ---------- */
    const advSheet = ui.sheet({ title: t.advTitle, desc: t.advDesc });
    advSheet.el.hidden = true;

    const driverSel = ui.select({
      value: 'auto',
      options: [
        { value: 'auto', label: t.driverModeAuto },
        { value: 'rule', label: t.driverModeRule },
      ],
      onChange: (val) => void saveProactive({ driverMode: val === 'rule' ? 'rule' : 'auto' }),
    });
    const ctxThreshNum = makeNumberUnit(ui, signal, {
      min: 0.2,
      max: 0.95,
      step: '0.05',
      ariaLabel: t.ctxThresholdLabel,
      onCommit: (v) => void saveThresholdPair(v),
      onInvalid: showErr,
    });

    // Decision engine parameters
    const gameHbSw = ui.checkbox(t.hbEnableCheck, { onChange: (on) => void saveProactive({ decision: { gameHeartbeatEnabled: on } }) });
    const gameHb = makeNumberUnit(ui, signal, { min: 10, max: 300, step: '1', unit: t.unitSec, ariaLabel: t.gameHbLabel, onCommit: (v) => void saveProactive({ decision: { gameHeartbeatSeconds: v } }), onInvalid: showErr });
    const gameHbRow = ui.rowbar();
    gameHbRow.append(gameHbSw.el, gameHb.box);
    const normHbSw = ui.checkbox(t.hbEnableCheck, { onChange: (on) => void saveProactive({ decision: { normalHeartbeatEnabled: on } }) });
    const normHb = makeNumberUnit(ui, signal, { min: 30, max: 600, step: '1', unit: t.unitSec, ariaLabel: t.normalHbLabel, onCommit: (v) => void saveProactive({ decision: { normalHeartbeatSeconds: v } }), onInvalid: showErr });
    const normHbRow = ui.rowbar();
    normHbRow.append(normHbSw.el, normHb.box);
    const deltaNum = makeNumberUnit(ui, signal, { min: 0.01, max: 0.3, step: '0.01', ariaLabel: t.deltaLabel, onCommit: (v) => void saveProactive({ decision: { visualDeltaThreshold: v } }), onInvalid: showErr });
    const silenceNum = makeNumberUnit(ui, signal, { min: 5, max: 600, step: '1', unit: t.unitSec, ariaLabel: t.minSilenceLabel, onCommit: (v) => void saveProactive({ decision: { minSilenceSeconds: v } }), onInvalid: showErr });
    const microCdNum = makeNumberUnit(ui, signal, { min: 10, max: 600, step: '1', unit: t.unitSec, ariaLabel: t.microCdLabel, onCommit: (v) => void saveProactive({ decision: { microReactionCooldownSeconds: v } }), onInvalid: showErr });
    const budgetNum = makeNumberUnit(ui, signal, { min: 0, max: 1000, step: '1', unit: t.unitPerHour, ariaLabel: t.budgetLabel, onCommit: (v) => void saveProactive({ decision: { hourlyBudget: v } }), onInvalid: showErr });
    const longFramesNum = makeNumberUnit(ui, signal, { min: 0, max: 4, step: '1', ariaLabel: t.longFramesLabel, onCommit: (v) => void saveProactive({ decision: { longFrameCount: v } }), onInvalid: showErr });
    const longSpanNum = makeNumberUnit(ui, signal, { min: 2, max: 15, step: '1', unit: t.unitMin, ariaLabel: t.longSpanLabel, onCommit: (v) => void saveProactive({ decision: { longSpanMinutes: v } }), onInvalid: showErr });
    const shortFramesNum = makeNumberUnit(ui, signal, { min: 1, max: 4, step: '1', ariaLabel: t.shortFramesLabel, onCommit: (v) => void saveProactive({ decision: { shortFrameCount: v } }), onInvalid: showErr });
    const speakThreshNum = makeNumberUnit(ui, signal, { min: 0.1, max: 1.35, step: '0.02', ariaLabel: t.speakThreshLabel, onCommit: (v) => void saveProactive({ decision: { speakThreshold: v } }), onInvalid: showErr });
    const maxIntNum = makeNumberUnit(ui, signal, { min: 1, max: 5, step: '0.1', ariaLabel: t.maxInterruptLabel, onCommit: (v) => void saveProactive({ decision: { maxInterruptCost: v } }), onInvalid: showErr });

    // Rule engine parameters
    const ruleInterval = makeNumberUnit(ui, signal, { min: 5, max: 240, step: '1', unit: t.unitMin, ariaLabel: t.ruleIntervalLabel, onCommit: (v) => void saveProactive({ rule: { intervalMinutes: v } }), onInvalid: showErr });
    const ruleRhythmSw = ui.checkbox(t.ruleRhythmCheck, { onChange: (on) => void saveProactive({ rule: { naturalRhythm: on } }) });
    const ruleRhythmMin = makeNumberUnit(ui, signal, { min: 0.3, max: 2.5, step: '0.05', ariaLabel: t.ruleRhythmMinLabel, onCommit: (v) => void saveProactive({ rule: { naturalRhythmMinMultiplier: v } }), onInvalid: showErr });
    const ruleRhythmMax = makeNumberUnit(ui, signal, { min: 0.3, max: 2.5, step: '0.05', ariaLabel: t.ruleRhythmMaxLabel, onCommit: (v) => void saveProactive({ rule: { naturalRhythmMaxMultiplier: v } }), onInvalid: showErr });
    const ruleRecSw = ui.checkbox(t.ruleRecoveryCheck, { onChange: (on) => void saveProactive({ rule: { recoveryBufferEnabled: on } }) });
    const ruleRecMin = makeNumberUnit(ui, signal, { min: 0, max: 600, step: '1', unit: t.unitSec, ariaLabel: t.ruleRecoveryMinLabel, onCommit: (v) => void saveProactive({ rule: { recoveryBufferMinSeconds: v } }), onInvalid: showErr });
    const ruleRecMax = makeNumberUnit(ui, signal, { min: 0, max: 600, step: '1', unit: t.unitSec, ariaLabel: t.ruleRecoveryMaxLabel, onCommit: (v) => void saveProactive({ rule: { recoveryBufferMaxSeconds: v } }), onInvalid: showErr });
    const ruleSceneSw = ui.checkbox(t.ruleSceneAwareCheck, { onChange: (on) => void saveProactive({ rule: { sceneAwareEnabled: on } }) });
    const ruleGameSw = ui.checkbox(t.ruleGameCheck, { onChange: (on) => void saveProactive({ rule: { gameCompanionEnabled: on } }) });
    const ruleGameMult = makeNumberUnit(ui, signal, { min: 0.15, max: 1, step: '0.05', ariaLabel: t.ruleGameMultLabel, onCommit: (v) => void saveProactive({ rule: { gameCooldownMultiplier: v } }), onInvalid: showErr });
    const ruleGameFloor = makeNumberUnit(ui, signal, { min: 1, max: 60, step: '1', unit: t.unitMin, ariaLabel: t.ruleGameFloorLabel, onCommit: (v) => void saveProactive({ rule: { gameMinIntervalMinutes: v } }), onInvalid: showErr });
    const ruleWorkSw = ui.checkbox(t.ruleWorkQuietCheck, { onChange: (on) => void saveProactive({ rule: { workQuietEnabled: on } }) });
    const ruleIntenseWin = makeNumberUnit(ui, signal, { min: 10, max: 120, step: '1', unit: t.unitSec, ariaLabel: t.ruleIntenseWinLabel, onCommit: (v) => void saveProactive({ rule: { intensityWindowSeconds: v } }), onInvalid: showErr });
    const ruleIntensePct = makeNumberUnit(ui, signal, { min: 35, max: 95, step: '1', unit: t.unitPct, ariaLabel: t.ruleIntensePctLabel, onCommit: (v) => void saveProactive({ rule: { intenseThresholdPct: v } }), onInvalid: showErr });
    const ruleTransSw = ui.checkbox(t.ruleTransCheck, { onChange: (on) => void saveProactive({ rule: { transitionTriggersEnabled: on } }) });
    const ruleVisSel = ui.select({
      value: 'recent_video',
      options: [
        { value: 'off', label: t.visOff },
        { value: 'screenshot', label: t.visShot },
        { value: 'recent_video', label: t.visVideo },
      ],
      onChange: (val) => void saveProactive({ rule: { visualMode: val as ProactiveRuleVisualMode } }),
    });

    const decHead = ui.h('div', 'companion-list-head');
    decHead.append(ui.h('span', 'companion-label', t.decSectionTitle));
    const ruleHead = ui.h('div', 'companion-list-head');
    ruleHead.append(ui.h('span', 'companion-label', t.ruleSectionTitle));

    advSheet.body.append(
      row(t.driverModeLabel, driverSel),
      row(t.ctxThresholdLabel, ctxThreshNum.box),
      decHead,
      row(t.gameHbLabel, gameHbRow),
      row(t.normalHbLabel, normHbRow),
      row(t.deltaLabel, deltaNum.box),
      row(t.minSilenceLabel, silenceNum.box),
      row(t.microCdLabel, microCdNum.box),
      row(t.budgetLabel, budgetNum.box),
      row(t.longFramesLabel, longFramesNum.box),
      row(t.longSpanLabel, longSpanNum.box),
      row(t.shortFramesLabel, shortFramesNum.box),
      row(t.speakThreshLabel, speakThreshNum.box),
      row(t.maxInterruptLabel, maxIntNum.box),
      ruleHead,
      row(t.ruleIntervalLabel, ruleInterval.box),
      row(t.ruleRhythmLabel, ruleRhythmSw.el),
      row(t.ruleRhythmMinLabel, ruleRhythmMin.box),
      row(t.ruleRhythmMaxLabel, ruleRhythmMax.box),
      row(t.ruleRecoveryLabel, ruleRecSw.el),
      row(t.ruleRecoveryMinLabel, ruleRecMin.box),
      row(t.ruleRecoveryMaxLabel, ruleRecMax.box),
      row(t.ruleSceneAwareLabel, ruleSceneSw.el),
      row(t.ruleGameLabel, ruleGameSw.el),
      row(t.ruleGameMultLabel, ruleGameMult.box),
      row(t.ruleGameFloorLabel, ruleGameFloor.box),
      row(t.ruleWorkQuietLabel, ruleWorkSw.el),
      row(t.ruleIntenseWinLabel, ruleIntenseWin.box),
      row(t.ruleIntensePctLabel, ruleIntensePct.box),
      row(t.ruleTransLabel, ruleTransSw.el),
      row(t.ruleVisLabel, ruleVisSel),
    );

    // Scene rules editor (visible in Advanced mode)
    const rulesSheet = ui.sheet({ title: t.rulesTitle });
    rulesSheet.el.hidden = true;
    const rulesList = ui.h('div', 'companion-card-list');
    const rulesBar = ui.rowbar();
    rulesBar.style.marginBottom = '0';
    const addRuleBtn = outlineButton(ui, `+ ${t.rulesAddBtn}`, () => {
      draftRules.push({ id: `r-${Date.now().toString(36)}`, pattern: '', mode: 'entertainment_game' });
      rulesDirty = true;
      rulesEditRev += 1;
      renderRules();
    });
    const saveRulesBtn = ui.button(t.rulesSaveBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => void saveRules(),
    });
    rulesBar.append(addRuleBtn, saveRulesBtn);
    rulesSheet.body.append(rulesList, rulesBar);

    const ledgerSheet = ui.foldSheet('companion-ledger', { title: t.ledgerTitle });
    ledgerSheet.el.hidden = true;
    const ledgerList = ui.h('div', 'companion-card-list');
    ledgerSheet.body.append(ledgerList);

    const renderRules = () => {
      rulesList.replaceChildren();
      if (draftRules.length === 0) {
        rulesList.append(emptyInline(ui, t.rulesEmpty));
        return;
      }
      draftRules.forEach((rule, idx) => {
        const card = ui.h('div', 'companion-item-card');
        const line = ui.h('div', 'companion-rule-row');
        const patIn = ui.input({
          value: rule.pattern,
          placeholder: t.rulesPatternPh,
          onInput: () => {
            const cur = draftRules[idx] ?? rule;
            draftRules[idx] = { ...cur, pattern: patIn.value };
            rulesDirty = true;
            rulesEditRev += 1;
          },
        });
        const modeSel = ui.select({
          value: rule.mode,
          options: [
            { value: 'entertainment_game', label: t.modeGame },
            { value: 'deep_work', label: t.modeWork },
            { value: 'casual', label: t.modeCasual },
            { value: 'ignore', label: t.modeIgnore },
          ],
          onChange: (val) => {
            const cur = draftRules[idx] ?? rule;
            draftRules[idx] = { ...cur, mode: val as SceneRuleMode };
            rulesDirty = true;
            rulesEditRev += 1;
          },
        });
        const delBtn = outlineButton(ui, t.deleteBtn, () => {
          draftRules.splice(idx, 1);
          rulesDirty = true;
          rulesEditRev += 1;
          renderRules();
        });
        line.append(patIn, modeSel, delBtn);
        card.append(line);
        rulesList.append(card);
      });
    };

    function showErr(msg: string) {
      msgLine.classList.add('bad');
      msgLine.textContent = msg;
    }

    const applyStatus = (st: CompanionPanelStatus) => {
      latest = st;
      const p = st.proactive.config;
      const r = st.routerConfig;

      const isDec = st.proactive.activeDriver === 'decision';
      driverPill.textContent = isDec
        ? (st.activeDecisionProfileName ? `${t.driverDecision} · ${st.activeDecisionProfileName}` : t.driverDecision)
        : t.driverRule;
      driverPill.className = `pill ${isDec ? 'on' : 'off'}`;
      budgetPill.textContent = t.budgetText(st.proactive.budget.usedLastHour, st.proactive.budget.limit);
      budgetPill.className = 'pill off';

      if (st.guardrails.privacyMode) {
        guardPill.hidden = false;
        guardPill.textContent = t.privacyOn;
        guardPill.className = 'pill companion-pill-bad';
      } else if (st.temporaryDnd.active) {
        guardPill.hidden = false;
        guardPill.textContent = t.dndOn;
        guardPill.className = 'pill on';
      } else if (st.quietHoursActive === true) {
        guardPill.hidden = false;
        guardPill.textContent = t.quietOn;
        guardPill.className = 'pill off';
      } else {
        guardPill.hidden = true;
      }

      const routerNeedsDecision = r.enabled && (
        r.chatVisualPolicy === 'decision_auto'
        || r.touchVisualPolicy === 'decision_auto'
        || r.watchVisualPolicy === 'decision_auto'
        || r.contextOverride === 'decision_auto'
      );
      const proactiveNeedsDecision = p.enabled && p.driverMode === 'auto';
      noModelBanner.hidden = st.decisionModelReady || (!routerNeedsDecision && !proactiveNeedsDecision);
      const breakerOpen = st.decisionModelReady && st.decisionCircuitOpen === true;
      circuitBanner.hidden = !breakerOpen;
      if (breakerOpen) {
        const sec = Math.max(1, Math.ceil((st.decisionBreakerRemainingMs ?? 0) / 1000));
        circuitText.textContent = `${t.circuitOpenWarn(sec)} `;
      }
      visionOffBanner.hidden = !st.decisionModelReady || st.visionAvailable || !p.enabled;

      enabledSw.setChecked(p.enabled);
      (['quiet', 'balanced', 'lively'] as CompanionActivityPreset[]).forEach((k) => {
        presetButtons[k].classList.toggle('is-active', p.activityPreset === k);
      });
      microSw.setChecked(p.allowMicroReactions);
      startupSw.setChecked(p.startupGreeting);
      breakSw.setChecked(p.breakReminder);
      breakMinNum.setValue(p.breakMinutes);
      breakResetNum.setValue(p.breakResetAwayMinutes);
      advSw.setChecked(p.uiAdvancedMode);

      chatVisSel.value = r.chatVisualPolicy;
      touchVisSel.value = r.touchVisualPolicy;
      watchVisSel.value = r.watchVisualPolicy;

      advSheet.el.hidden = !p.uiAdvancedMode;
      rulesSheet.el.hidden = !p.uiAdvancedMode;
      ledgerSheet.el.hidden = !p.uiAdvancedMode;

      driverSel.value = p.driverMode;
      ctxOverrideSel.value = r.contextOverride;
      manualSelected = new Set(r.manualBlocks ?? ['desktop.foreground', 'os.media']);
      manualRow.hidden = r.contextOverride !== 'manual';
      for (const [id, sw] of manualChecks) sw.setChecked(manualSelected.has(id));
      ctxThreshNum.setValue(r.contextBlockThreshold);

      const gameHbOn = p.decision.gameHeartbeatEnabled !== false;
      const normHbOn = p.decision.normalHeartbeatEnabled !== false;
      gameHbSw.setChecked(gameHbOn);
      gameHb.box.hidden = !gameHbOn;
      gameHb.setValue(p.decision.gameHeartbeatSeconds);
      normHbSw.setChecked(normHbOn);
      normHb.box.hidden = !normHbOn;
      normHb.setValue(p.decision.normalHeartbeatSeconds);
      deltaNum.setValue(p.decision.visualDeltaThreshold);
      silenceNum.setValue(p.decision.minSilenceSeconds);
      microCdNum.setValue(p.decision.microReactionCooldownSeconds);
      budgetNum.setValue(p.decision.hourlyBudget);
      longFramesNum.setValue(p.decision.longFrameCount);
      longSpanNum.setValue(p.decision.longSpanMinutes);
      shortFramesNum.setValue(p.decision.shortFrameCount);
      speakThreshNum.setValue(p.decision.speakThreshold);
      maxIntNum.setValue(p.decision.maxInterruptCost);

      ruleInterval.setValue(p.rule.intervalMinutes);
      ruleRhythmSw.setChecked(p.rule.naturalRhythm);
      ruleRhythmMin.setValue(p.rule.naturalRhythmMinMultiplier);
      ruleRhythmMax.setValue(p.rule.naturalRhythmMaxMultiplier);
      ruleRecSw.setChecked(p.rule.recoveryBufferEnabled);
      ruleRecMin.setValue(p.rule.recoveryBufferMinSeconds);
      ruleRecMax.setValue(p.rule.recoveryBufferMaxSeconds);
      ruleSceneSw.setChecked(p.rule.sceneAwareEnabled);
      ruleGameSw.setChecked(p.rule.gameCompanionEnabled);
      ruleGameMult.setValue(p.rule.gameCooldownMultiplier);
      ruleGameFloor.setValue(p.rule.gameMinIntervalMinutes);
      ruleWorkSw.setChecked(p.rule.workQuietEnabled);
      ruleIntenseWin.setValue(p.rule.intensityWindowSeconds);
      ruleIntensePct.setValue(p.rule.intenseThresholdPct);
      ruleTransSw.setChecked(p.rule.transitionTriggersEnabled);
      ruleVisSel.value = p.rule.visualMode;

      if (!rulesDirty) {
        draftRules = st.sceneRules.map((item) => ({ ...item }));
        renderRules();
      }

      ledgerList.replaceChildren();
      const items = [
        ...st.proactive.recentOutreach.map((o) => ({ at: o.deliveredAt, text: `[${formatLocalTime(o.deliveredAt)}] ${o.text}` })),
        ...st.proactive.recentReactions.map((x) => ({ at: x.at, text: `[${formatLocalTime(x.at)}] ${x.vibe} · ${x.move} (${x.reason})` })),
      ].sort((a, b) => b.at.localeCompare(a.at));
      if (items.length === 0) {
        ledgerList.append(emptyInline(ui, t.ledgerEmpty));
      } else {
        for (const item of items) ledgerList.append(ui.h('div', 'companion-item-card', item.text));
      }
    };

    const saveProactive = async (patch: ProactiveConfigPatch) => {
      inFlight += 1;
      syncSeq += 1;
      const myMut = ++mutationSeq;
      msgLine.classList.remove('bad');
      msgLine.textContent = t.saving;
      try {
        const next = await ctx.invoke<CompanionPanelStatus>('saveProactive', [patch]);
        if (signal.aborted) return;
        syncSeq += 1;
        latest = next;
        if (myMut === mutationSeq) {
          msgLine.textContent = t.saved;
          applyStatus(next);
        }
      } catch (e) {
        if (!signal.aborted && myMut === mutationSeq) {
          showErr(t.saveFailed(errText(e)));
          if (latest) applyStatus(latest);
        }
      } finally {
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    const applyPreset = async (preset: CompanionActivityPreset) => {
      inFlight += 1;
      syncSeq += 1;
      const myMut = ++mutationSeq;
      msgLine.classList.remove('bad');
      msgLine.textContent = t.saving;
      try {
        const next = await ctx.invoke<CompanionPanelStatus>('applyPreset', [preset]);
        if (signal.aborted) return;
        syncSeq += 1;
        latest = next;
        if (myMut === mutationSeq) {
          msgLine.textContent = t.saved;
          applyStatus(next);
        }
      } catch (e) {
        if (!signal.aborted && myMut === mutationSeq) showErr(t.saveFailed(errText(e)));
      } finally {
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    const saveRouter = async (patch: Partial<ContextRouterConfig>) => {
      inFlight += 1;
      syncSeq += 1;
      const myMut = ++mutationSeq;
      msgLine.classList.remove('bad');
      msgLine.textContent = t.saving;
      try {
        const next = await ctx.invoke<CompanionPanelStatus>('saveRouter', [patch]);
        if (signal.aborted) return;
        syncSeq += 1;
        latest = next;
        if (myMut === mutationSeq) {
          msgLine.textContent = t.saved;
          applyStatus(next);
        }
      } catch (e) {
        if (!signal.aborted && myMut === mutationSeq) {
          showErr(t.saveFailed(errText(e)));
          if (latest) applyStatus(latest);
        }
      } finally {
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    const saveThresholdPair = async (v: number) => {
      inFlight += 1;
      syncSeq += 1;
      const myMut = ++mutationSeq;
      msgLine.classList.remove('bad');
      msgLine.textContent = t.saving;
      try {
        const next = await ctx.invoke<CompanionPanelStatus>('saveContextBlockThreshold', [v]);
        if (signal.aborted) return;
        syncSeq += 1;
        latest = next;
        if (myMut === mutationSeq) {
          msgLine.textContent = t.saved;
          applyStatus(next);
        }
      } catch (e) {
        if (!signal.aborted && myMut === mutationSeq) {
          showErr(t.saveFailed(errText(e)));
          if (latest) applyStatus(latest);
        }
      } finally {
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    const saveRules = async () => {
      inFlight += 1;
      syncSeq += 1;
      const myMut = ++mutationSeq;
      const startRev = rulesEditRev;
      msgLine.classList.remove('bad');
      msgLine.textContent = t.saving;
      try {
        const clean = draftRules.filter((r) => r.pattern.trim().length > 0);
        const next = await runLocked(ui, [saveRulesBtn], () =>
          ctx.invoke<CompanionPanelStatus>('saveSceneRules', [clean]),
        );
        if (signal.aborted) return;
        if (rulesEditRev === startRev) rulesDirty = false;
        syncSeq += 1;
        latest = next;
        if (myMut === mutationSeq) {
          msgLine.textContent = t.saved;
          applyStatus(next);
        }
      } catch (e) {
        if (!signal.aborted && myMut === mutationSeq) showErr(t.saveFailed(errText(e)));
      } finally {
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    const runPreview = async (live: boolean) => {
      previewBox.hidden = false;
      previewBox.textContent = t.previewRunning;
      try {
        const res = await runLocked(ui, [previewBtn, triggerNowBtn], () =>
          ctx.invoke<DecisionEvalSnapshot>(live ? 'triggerDecision' : 'previewDecision', []),
        );
        if (signal.aborted) return;
        if (res.reason === 'no_decision_model') {
          previewBox.textContent = t.previewNoModel;
          return;
        }
        if (res.reason === 'circuit_open') {
          previewBox.textContent = t.previewCircuitOpen;
          return;
        }
        const lines = [
          `${t.pvAction}: ${res.action} (${res.reason})`,
          res.momentValue !== undefined ? `${t.pvScore}: ${res.momentValue}/5 · -${res.interruptCost}/5 · ${res.netScore} / ${res.threshold}` : '',
          `${t.pvFrames}: ${res.longFrameCount} (${res.visualSources?.long ?? t.pvNone}) + ${res.shortFrameCount} (${res.visualSources?.short ?? t.pvNone}) · Δ${res.visualDelta}`,
          res.petMove || res.petVibe ? `${t.pvPet}: ${res.petMove ?? 'stay'} · ${res.petVibe ?? '—'}` : '',
          res.visualForMain ? `${t.pvVisual}: ${res.visualForMain}` : '',
          `${t.pvBlocks}: ${res.selectedBlocks && res.selectedBlocks.length > 0 ? res.selectedBlocks.join(', ') : t.pvNone}`,
          res.latencyMs !== undefined ? `${t.pvLatency}: ${res.latencyMs}ms · ${res.model ?? '—'}` : '',
        ].filter(Boolean);
        previewBox.textContent = lines.join('\n');
        if (live) sync();
      } catch (e) {
        if (!signal.aborted) previewBox.textContent = errText(e);
      }
    };

    wrap.append(bannerSheet.el, chatSheet.el, advSheet.el, rulesSheet.el, ledgerSheet.el);
    ctx.root.append(wrap);
    ctx.guardLeave(() => (rulesDirty ? t.unsavedLeave : null));

    const sync = () => {
      if (inFlight > 0) return;
      const mySeq = ++syncSeq;
      void ctx.invoke<CompanionPanelStatus>('status', []).then((st) => {
        if (signal.aborted || mySeq !== syncSeq) return;
        applyStatus(st);
      }).catch((e) => {
        if (signal.aborted || mySeq !== syncSeq) return;
        driverPill.textContent = '—';
        driverPill.className = 'pill companion-pill-bad';
        showErr(t.loadFailed(errText(e)));
      });
    };

    sync();
    ctx.interval(() => { if (!doc.hidden) sync(); }, 10_000);
  },
};
