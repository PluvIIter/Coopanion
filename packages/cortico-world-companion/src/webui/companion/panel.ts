/**
 * `companion` panel (陪伴方式):
 * - Single status banner showing active driver (`decision` vs `rule`), guardrails, hourly budget, and Normal/Advanced toggle.
 * - Normal mode: concise presets (`quiet / balanced / lively`), micro-reactions toggle, chat/touch/watch visual policies,
 *   and loud red banner if auto-routing lacks a configured Decision Model.
 * - Advanced mode: full Decision Engine parameters + full Rule Engine parameters + Scene App Rules.
 *   Runtime observability, manual triggers, outreach ledger, and Decision logs live in the `debug` panel.
 */
import type {
  CompanionActivityPreset,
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
import { createHelpTipController, emptyInline, errText, makeNumberUnit, makeRowBuilder, outlineButton, runLocked } from '../ui-helpers.ts';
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
    effectiveCooldownMinutes: number;
    budget: { usedLastHour: number; limit: number; modelReady: boolean; visualAvailable: boolean; activeDriver: ProactiveDriverActive };
  };
  routerConfig: ContextRouterConfig;
  sceneRules: SceneAppRule[];
}

export const companionPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = companionText(language);

    const wrap = ui.h('div', 'companion-section-group companion-suite-scope companion-wide-inputs');
    const helpTip = createHelpTipController(ui, wrap, signal);
    const row = makeRowBuilder(ui, helpTip);

    let latest: CompanionPanelStatus | null = null;
    let draftRules: SceneAppRule[] = [];
    let rulesDirty = false;
    let rulesEditRev = 0;
    let syncSeq = 0;
    let inFlight = 0;
    let hadErrorInBatch = false;
    let mutQueue: Promise<void> = Promise.resolve();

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
    const personaHintInput = ui.input({ placeholder: t.personaHintPh, value: '' });
    personaHintInput.setAttribute('aria-label', t.personaHintLabel);
    personaHintInput.classList.add('companion-wide-input');
    const personaHintCount = ui.h('span', 'companion-inline-label', '0 / 240');
    const personaHintWrap = ui.rowbar();
    personaHintWrap.append(personaHintInput, personaHintCount);
    const normalizePersonaHint = (raw: string) =>
      Array.from(raw.replace(/\s+/g, ' ').trim()).slice(0, 240).join('');
    const updatePersonaHintCount = (raw: string) => {
      const len = Array.from(raw.replace(/\s+/g, ' ').trim()).length;
      personaHintCount.textContent = `${len} / 240`;
      personaHintCount.classList.toggle('is-over', len > 240);
    };
    let confirmedPersonaHint = '';
    let lastSavedPersonaHint = '';
    let personaHintEditing = false;
    let personaHintDirty = false;
    let personaHintPending = 0;
    const commitPersonaHint = () => {
      if (!personaHintDirty) {
        if (personaHintPending === 0) {
          personaHintInput.value = lastSavedPersonaHint;
          updatePersonaHintCount(lastSavedPersonaHint);
        }
        return;
      }
      personaHintDirty = false;
      const val = normalizePersonaHint(personaHintInput.value);
      personaHintInput.value = val;
      updatePersonaHintCount(val);
      if (val !== lastSavedPersonaHint) {
        personaHintPending += 1;
        lastSavedPersonaHint = val;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          personaHintPending = Math.max(0, personaHintPending - 1);
        };
        void enqueueMutation(
          () => ctx.invoke<CompanionPanelStatus>('saveProactive', [{ decision: { personaHint: val } }]),
          {
            onFinally: finish,
            onError: () => {
              if (personaHintPending === 0) {
                lastSavedPersonaHint = confirmedPersonaHint;
                if (!personaHintEditing && !personaHintDirty && doc.activeElement !== personaHintInput) {
                  personaHintInput.value = confirmedPersonaHint;
                  updatePersonaHintCount(confirmedPersonaHint);
                }
              }
            },
          },
        );
      }
    };
    personaHintInput.addEventListener('focus', () => {
      personaHintEditing = true;
    }, { signal });
    personaHintInput.addEventListener('input', () => {
      personaHintDirty = true;
      updatePersonaHintCount(personaHintInput.value);
    }, { signal });
    personaHintInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        personaHintInput.blur();
      }
    }, { signal });
    personaHintInput.addEventListener('blur', () => {
      personaHintEditing = false;
      commitPersonaHint();
    }, { signal });
    const startupSw = ui.checkbox(t.startupCheck, { onChange: (on) => void saveProactive({ startupGreeting: on }) });
    const breakSw = ui.checkbox(t.breakCheck, { onChange: (on) => void saveProactive({ breakReminder: on }) });
    const breakMinNum = makeNumberUnit(ui, signal, { min: 15, max: 360, step: '1', unit: t.unitMin, ariaLabel: t.breakMinLabel, onCommit: (v) => void saveProactive({ breakMinutes: v }), onInvalid: showErr });
    const breakResetNum = makeNumberUnit(ui, signal, { min: 3, max: 120, step: '1', unit: t.unitMin, ariaLabel: t.breakResetLabel, onCommit: (v) => void saveProactive({ breakResetAwayMinutes: v }), onInvalid: showErr });

    bannerSheet.body.append(
      guardBar,
      noModelBanner,
      circuitBanner,
      visionOffBanner,
      row(t.enabledLabel, enabledSw.el, undefined, t.tips?.enabled),
      row(t.presetLabel, presetBar, undefined, t.tips?.preset),
      row(t.microLabel, microSw.el, undefined, t.tips?.micro),
      row(t.personaHintLabel, personaHintWrap, undefined, t.tips?.personaHint),
      row(t.startupLabel, startupSw.el, undefined, t.tips?.startup),
      row(t.breakLabel, breakSw.el, undefined, t.tips?.break),
      row(t.breakMinLabel, breakMinNum.box, undefined, t.tips?.breakMin),
      row(t.breakResetLabel, breakResetNum.box, undefined, t.tips?.breakReset),
      row(t.advancedModeLabel, advSw.el, undefined, t.tips?.advancedMode),
      msgLine,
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
    const manualRow = row(t.ctxManualLabel, manualGroup, undefined, t.tips?.ctxManual);
    manualRow.hidden = true;
    chatSheet.body.append(
      row(t.chatVisLabel, chatVisSel, undefined, t.tips?.chatVis),
      row(t.touchVisLabel, touchVisSel, undefined, t.tips?.touchVis),
      row(t.watchVisLabel, watchVisSel, undefined, t.tips?.watchVis),
      row(t.ctxOverrideLabel, ctxOverrideSel, undefined, t.tips?.ctxOverride),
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
    const deltaNum = makeNumberUnit(ui, signal, { min: 0.01, max: 0.5, step: '0.01', ariaLabel: t.deltaLabel, onCommit: (v) => void saveProactive({ decision: { visualDeltaThreshold: v } }), onInvalid: showErr });
    const silenceNum = makeNumberUnit(ui, signal, { min: 5, max: 600, step: '1', unit: t.unitSec, ariaLabel: t.minSilenceLabel, onCommit: (v) => void saveProactive({ decision: { minSilenceSeconds: v } }), onInvalid: showErr });
    const microCdNum = makeNumberUnit(ui, signal, { min: 10, max: 600, step: '1', unit: t.unitSec, ariaLabel: t.microCdLabel, onCommit: (v) => void saveProactive({ decision: { microReactionCooldownSeconds: v } }), onInvalid: showErr });
    const budgetNum = makeNumberUnit(ui, signal, { min: 0, max: 1000, step: '1', unit: t.unitPerHour, ariaLabel: t.budgetLabel, onCommit: (v) => void saveProactive({ decision: { hourlyBudget: v } }), onInvalid: showErr });
    const longFramesNum = makeNumberUnit(ui, signal, { min: 0, max: 4, step: '1', ariaLabel: t.longFramesLabel, onCommit: (v) => void saveProactive({ decision: { longFrameCount: v } }), onInvalid: showErr });
    const longSpanNum = makeNumberUnit(ui, signal, { min: 2, max: 15, step: '1', unit: t.unitMin, ariaLabel: t.longSpanLabel, onCommit: (v) => void saveProactive({ decision: { longSpanMinutes: v } }), onInvalid: showErr });
    const shortFramesNum = makeNumberUnit(ui, signal, { min: 1, max: 4, step: '1', ariaLabel: t.shortFramesLabel, onCommit: (v) => void saveProactive({ decision: { shortFrameCount: v } }), onInvalid: showErr });
    const speakThreshNum = makeNumberUnit(ui, signal, { min: 0.1, max: 0.95, step: '0.02', ariaLabel: t.speakThreshLabel, onCommit: (v) => void saveProactive({ decision: { speakThreshold: v } }), onInvalid: showErr });
    const silenceDecaySw = ui.checkbox(t.hbEnableCheck, { onChange: (on) => void saveProactive({ decision: { silenceDecayEnabled: on } }) });
    silenceDecaySw.el.querySelector('input')?.setAttribute('aria-label', `${t.silenceDecayLabel} · ${t.hbEnableCheck}`);
    const silenceDecayStartNum = makeNumberUnit(ui, signal, { min: 1, max: 60, step: '1', unit: t.unitMin, ariaLabel: `${t.silenceDecayLabel} · ${t.silenceDecayStartLabel}`, onCommit: (v) => void saveProactive({ decision: { silenceDecayStartMinutes: v } }), onInvalid: showErr });
    const silenceDecayMaxNum = makeNumberUnit(ui, signal, { min: 0, max: 0.35, step: '0.01', ariaLabel: `${t.silenceDecayLabel} · ${t.silenceDecayMaxLabel}`, onCommit: (v) => void saveProactive({ decision: { silenceDecayMax: v } }), onInvalid: showErr });
    const silenceDecayParams = ui.rowbar();
    silenceDecayParams.style.marginBottom = '0';
    silenceDecayParams.append(
      ui.h('span', 'companion-inline-label', t.silenceDecayStartLabel),
      silenceDecayStartNum.box,
      ui.h('span', 'companion-inline-label', t.silenceDecayMaxLabel),
      silenceDecayMaxNum.box,
    );
    const silenceDecayRow = ui.rowbar();
    silenceDecayRow.append(silenceDecaySw.el, silenceDecayParams);

    // Rule engine parameters
    const ruleInterval = makeNumberUnit(ui, signal, { min: 5, max: 240, step: '1', unit: t.unitMin, ariaLabel: t.ruleIntervalLabel, onCommit: (v) => void saveProactive({ rule: { intervalMinutes: v } }), onInvalid: showErr });
    const ruleRhythmSw = ui.checkbox(t.ruleRhythmCheck, { onChange: (on) => void saveProactive({ rule: { naturalRhythm: on } }) });
    const ruleRhythmMin = makeNumberUnit(ui, signal, { min: 0.3, max: 2.5, step: '0.05', ariaLabel: t.ruleRhythmMinLabel, onCommit: (v) => void saveProactive({ rule: { naturalRhythmMinMultiplier: v } }), onInvalid: showErr });
    const ruleRhythmMax = makeNumberUnit(ui, signal, { min: 0.3, max: 2.5, step: '0.05', ariaLabel: t.ruleRhythmMaxLabel, onCommit: (v) => void saveProactive({ rule: { naturalRhythmMaxMultiplier: v } }), onInvalid: showErr });
    const ruleGameSw = ui.checkbox(t.ruleGameCheck, { onChange: (on) => void saveProactive({ rule: { gameCompanionEnabled: on } }) });
    const ruleGameMult = makeNumberUnit(ui, signal, { min: 0.15, max: 1, step: '0.05', ariaLabel: t.ruleGameMultLabel, onCommit: (v) => void saveProactive({ rule: { gameCooldownMultiplier: v } }), onInvalid: showErr });
    const ruleGameFloor = makeNumberUnit(ui, signal, { min: 1, max: 60, step: '1', unit: t.unitMin, ariaLabel: t.ruleGameFloorLabel, onCommit: (v) => void saveProactive({ rule: { gameMinIntervalMinutes: v } }), onInvalid: showErr });
    const transSw = ui.checkbox(t.ruleTransCheck, { onChange: (on) => void saveProactive({ transitionTriggersEnabled: on }) });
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
      row(t.driverModeLabel, driverSel, undefined, t.tips?.driverMode),
      row(t.ctxThresholdLabel, ctxThreshNum.box, undefined, t.tips?.ctxThreshold),
      row(t.ruleTransLabel, transSw.el, undefined, t.tips?.ruleTrans),
      decHead,
      row(t.gameHbLabel, gameHbRow, undefined, t.tips?.gameHb),
      row(t.normalHbLabel, normHbRow, undefined, t.tips?.normalHb),
      row(t.deltaLabel, deltaNum.box, undefined, t.tips?.delta),
      row(t.minSilenceLabel, silenceNum.box, undefined, t.tips?.minSilence),
      row(t.microCdLabel, microCdNum.box, undefined, t.tips?.microCd),
      row(t.budgetLabel, budgetNum.box, undefined, t.tips?.budget),
      row(t.longFramesLabel, longFramesNum.box, undefined, t.tips?.longFrames),
      row(t.longSpanLabel, longSpanNum.box, undefined, t.tips?.longSpan),
      row(t.shortFramesLabel, shortFramesNum.box, undefined, t.tips?.shortFrames),
      row(t.speakThreshLabel, speakThreshNum.box, undefined, t.tips?.speakThresh),
      row(t.silenceDecayLabel, silenceDecayRow, undefined, t.tips?.silenceDecay),
      ruleHead,
      row(t.ruleIntervalLabel, ruleInterval.box, undefined, t.tips?.ruleInterval),
      row(t.ruleRhythmLabel, ruleRhythmSw.el, undefined, t.tips?.ruleRhythm),
      row(t.ruleRhythmMinLabel, ruleRhythmMin.box, undefined, t.tips?.ruleRhythmMin),
      row(t.ruleRhythmMaxLabel, ruleRhythmMax.box, undefined, t.tips?.ruleRhythmMax),
      row(t.ruleGameLabel, ruleGameSw.el, undefined, t.tips?.ruleGame),
      row(t.ruleGameMultLabel, ruleGameMult.box, undefined, t.tips?.ruleGameMult),
      row(t.ruleGameFloorLabel, ruleGameFloor.box, undefined, t.tips?.ruleGameFloor),
      row(t.ruleVisLabel, ruleVisSel, undefined, t.tips?.ruleVis),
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
      confirmedPersonaHint = p.decision.personaHint;
      if (personaHintPending === 0) {
        lastSavedPersonaHint = p.decision.personaHint;
        if (!personaHintEditing && !personaHintDirty && doc.activeElement !== personaHintInput) {
          personaHintInput.value = p.decision.personaHint;
          updatePersonaHintCount(p.decision.personaHint);
        }
      }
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

      driverSel.value = p.driverMode;
      transSw.setChecked(p.transitionTriggersEnabled);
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
      silenceDecaySw.setChecked(p.decision.silenceDecayEnabled);
      silenceDecayParams.hidden = !p.decision.silenceDecayEnabled;
      silenceDecayStartNum.setValue(p.decision.silenceDecayStartMinutes);
      silenceDecayMaxNum.setValue(p.decision.silenceDecayMax);

      ruleInterval.setValue(p.rule.intervalMinutes);
      ruleRhythmSw.setChecked(p.rule.naturalRhythm);
      ruleRhythmMin.setValue(p.rule.naturalRhythmMinMultiplier);
      ruleRhythmMax.setValue(p.rule.naturalRhythmMaxMultiplier);
      ruleGameSw.setChecked(p.rule.gameCompanionEnabled);
      ruleGameMult.setValue(p.rule.gameCooldownMultiplier);
      ruleGameFloor.setValue(p.rule.gameMinIntervalMinutes);
      ruleVisSel.value = p.rule.visualMode;

      if (!rulesDirty) {
        draftRules = st.sceneRules.map((item) => ({ ...item }));
        renderRules();
      }
    };

    const enqueueMutation = (
      run: () => Promise<CompanionPanelStatus>,
      opts?: { revertOnError?: boolean; onError?: () => void; onFinally?: () => void },
    ): Promise<void> => {
      if (inFlight === 0) {
        hadErrorInBatch = false;
        msgLine.classList.remove('bad');
        msgLine.textContent = t.saving;
      }
      inFlight += 1;
      syncSeq += 1;
      const task = mutQueue.then(async () => {
        let finalized = false;
        const finalize = () => {
          if (!finalized) {
            finalized = true;
            opts?.onFinally?.();
          }
        };
        let shouldResync = false;
        if (signal.aborted) {
          finalize();
          inFlight = Math.max(0, inFlight - 1);
          return;
        }
        try {
          const next = await run();
          if (signal.aborted) return;
          syncSeq += 1;
          latest = next;
          finalize();
          applyStatus(next);
          if (inFlight === 1 && !hadErrorInBatch) {
            msgLine.classList.remove('bad');
            msgLine.textContent = t.saved;
          }
        } catch (e) {
          if (!signal.aborted) {
            hadErrorInBatch = true;
            shouldResync = !latest;
            finalize();
            opts?.onError?.();
            showErr(t.saveFailed(errText(e)));
            if (opts?.revertOnError !== false && latest) applyStatus(latest);
          }
        } finally {
          finalize();
          inFlight = Math.max(0, inFlight - 1);
          if (shouldResync && inFlight === 0 && !latest && !signal.aborted) sync();
        }
      });
      mutQueue = task.catch(() => {});
      return task;
    };

    const saveProactive = (patch: ProactiveConfigPatch) =>
      enqueueMutation(() => ctx.invoke<CompanionPanelStatus>('saveProactive', [patch]));

    const applyPreset = (preset: CompanionActivityPreset) =>
      enqueueMutation(() => ctx.invoke<CompanionPanelStatus>('applyPreset', [preset]), { revertOnError: false });

    const saveRouter = (patch: Partial<ContextRouterConfig>) =>
      enqueueMutation(() => ctx.invoke<CompanionPanelStatus>('saveRouter', [patch]));

    const saveThresholdPair = (v: number) =>
      enqueueMutation(() => ctx.invoke<CompanionPanelStatus>('saveContextBlockThreshold', [v]));

    const saveRules = () => {
      const startRev = rulesEditRev;
      const clean = draftRules.filter((r) => r.pattern.trim().length > 0);
      return runLocked(ui, [saveRulesBtn], () =>
        enqueueMutation(async () => {
          const next = await ctx.invoke<CompanionPanelStatus>('saveSceneRules', [clean]);
          if (rulesEditRev === startRev) rulesDirty = false;
          return next;
        }, { revertOnError: false }),
      );
    };

    wrap.append(bannerSheet.el, chatSheet.el, advSheet.el, rulesSheet.el);
    ctx.root.append(wrap);
    ctx.guardLeave(() => {
      const hasPersonaHintDraft = personaHintDirty && normalizePersonaHint(personaHintInput.value) !== lastSavedPersonaHint;
      return rulesDirty || hasPersonaHintDraft || inFlight > 0 ? t.unsavedLeave : null;
    });

    const sync = () => {
      if (inFlight > 0) return;
      const mySeq = ++syncSeq;
      void ctx.invoke<CompanionPanelStatus>('status', []).then((st) => {
        if (signal.aborted || mySeq !== syncSeq) return;
        latest = st;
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
