/**
 * Single-source configuration schema, activity presets, validation, and one-way
 * legacy disk migration for `companion-proactive`.
 *
 * No zombie `attachVisual`, no `aiSceneClassifierEnabled`, and no 6x7 static recipe matrix:
 * - In `'decision'` driver mode, the single Decision Model dynamically selects both
 *   visual carrier and multi-select context blocks (`noul`).
 * - In `'rule'` driver mode, the full rule-based parameter set remains customizable.
 */

export type ProactiveDriverMode = 'auto' | 'rule';
export type CompanionActivityPreset = 'quiet' | 'balanced' | 'lively';
export type ProactiveRuleVisualMode = 'off' | 'screenshot' | 'recent_video';

export interface ProactiveDecisionConfig {
  /** Whether the adaptive high-activity game/video/fullscreen heartbeat is enabled. */
  gameHeartbeatEnabled: boolean;
  /** Adaptive heartbeat interval (seconds) during high-activity game/video/fullscreen states (10–300). */
  gameHeartbeatSeconds: number;
  /** Whether the adaptive regular desktop heartbeat is enabled. */
  normalHeartbeatEnabled: boolean;
  /** Adaptive heartbeat interval (seconds) during regular desktop states (30–600). */
  normalHeartbeatSeconds: number;
  /** Minimum normalized 16x9 luma delta (0.01–0.50) treated as a `visual_spike`. */
  visualDeltaThreshold: number;
  /** Minimum silent window (seconds) after last chat/outreach before calling Decisions (5–600). */
  minSilenceSeconds: number;
  /** Minimum cooldown (seconds) between `react_only` micro-reactions (10–600). */
  microReactionCooldownSeconds: number;
  /** Sliding 60-minute cap on proactive Decisions API calls (0–1000; 0 = unlimited). */
  hourlyBudget: number;
  /** Long-horizon frames fed to Decisions (0–4). */
  longFrameCount: number;
  /** Lookback span (minutes) for long-horizon frames (2–15). */
  longSpanMinutes: number;
  /** Short-horizon high-frequency frames fed to Decisions (1–4). */
  shortFrameCount: number;
  /** Threshold applied to Decision `netScore` before speaking (0.10–0.95). */
  speakThreshold: number;
  /** Minimum probability threshold (0.20–0.95) for each multi-select `noul` context block. */
  contextBlockThreshold: number;
  /** Optional persona observation/speaking style preference injected into the Decision Model (max 240 chars). */
  personaHint: string;
  /** Whether prolonged silence progressively lowers `speakThreshold` outside the hot-chat window. */
  silenceDecayEnabled: boolean;
  /** Silence duration (minutes) before threshold decay begins (1–60). */
  silenceDecayStartMinutes: number;
  /** Maximum reduction applied to `speakThreshold` as silence grows (0–0.35). */
  silenceDecayMax: number;
}

export interface ProactiveRuleConfig {
  /** Base idle minutes before considering proactive outreach (5–240). */
  intervalMinutes: number;
  /** Add per-cycle cooldown jitter within `[naturalRhythmMinMultiplier, naturalRhythmMaxMultiplier]`. */
  naturalRhythm: boolean;
  naturalRhythmMinMultiplier: number;
  naturalRhythmMaxMultiplier: number;
  /** Allow speaking during games/entertainment with accelerated pacing. */
  gameCompanionEnabled: boolean;
  gameCooldownMultiplier: number;
  gameMinIntervalMinutes: number;
  /** Default visual attachment in rule-only mode. */
  visualMode: ProactiveRuleVisualMode;
}

export interface ProactiveConfig {
  /** Master on/off switch for proactive companion behavior. */
  enabled: boolean;
  /** `'auto'`: Decision Brain when configured, otherwise rule fallback. `'rule'`: force rule mode. */
  driverMode: ProactiveDriverMode;
  /** High-level activity preset for Normal mode. */
  activityPreset: CompanionActivityPreset;
  /** Allow non-verbal desktop pet micro-reactions (`react_only`) without waking the main LLM (Decision mode). */
  allowMicroReactions: boolean;
  /** Enable desktop state transition triggers (focus ended, game ended, return from away, late night) in both modes. */
  transitionTriggersEnabled: boolean;
  /** Once-per-launch gentle startup greeting (rule & decision modes share this mechanical milestone). */
  startupGreeting: boolean;
  /** Continuous-activity break reminder. */
  breakReminder: boolean;
  /** Continuous activity minutes before suggesting a break (15–360). */
  breakMinutes: number;
  /** Away duration (minutes) that resets the continuous-activity counter (3–120). */
  breakResetAwayMinutes: number;
  /** Persisted Normal / Advanced UI view flag. */
  uiAdvancedMode: boolean;
  /** Fine-grained Decision Brain parameters (exposed in Advanced mode). */
  decision: ProactiveDecisionConfig;
  /** Fine-grained Rule Engine parameters (exposed in Advanced mode, active in rule mode). */
  rule: ProactiveRuleConfig;
}

export function presetDefaults(preset: CompanionActivityPreset): {
  decision: Pick<
    ProactiveDecisionConfig,
    'gameHeartbeatSeconds' | 'normalHeartbeatSeconds' | 'minSilenceSeconds' | 'microReactionCooldownSeconds' | 'speakThreshold'
  >;
  rule: Pick<ProactiveRuleConfig, 'intervalMinutes' | 'gameCooldownMultiplier' | 'gameMinIntervalMinutes'>;
} {
  if (preset === 'quiet') {
    return {
      decision: {
        gameHeartbeatSeconds: 55,
        normalHeartbeatSeconds: 120,
        minSilenceSeconds: 60,
        microReactionCooldownSeconds: 90,
        speakThreshold: 0.68,
      },
      rule: {
        intervalMinutes: 75,
        gameCooldownMultiplier: 0.6,
        gameMinIntervalMinutes: 15,
      },
    };
  }
  if (preset === 'lively') {
    return {
      decision: {
        gameHeartbeatSeconds: 20,
        normalHeartbeatSeconds: 45,
        minSilenceSeconds: 15,
        microReactionCooldownSeconds: 25,
        speakThreshold: 0.38,
      },
      rule: {
        intervalMinutes: 25,
        gameCooldownMultiplier: 0.3,
        gameMinIntervalMinutes: 5,
      },
    };
  }
  return {
    decision: {
      gameHeartbeatSeconds: 35,
      normalHeartbeatSeconds: 75,
      minSilenceSeconds: 30,
      microReactionCooldownSeconds: 45,
      speakThreshold: 0.52,
    },
    rule: {
      intervalMinutes: 45,
      gameCooldownMultiplier: 0.4,
      gameMinIntervalMinutes: 8,
    },
  };
}

export function defaultProactiveConfig(): ProactiveConfig {
  const p = presetDefaults('lively');
  return {
    enabled: true,
    driverMode: 'auto',
    activityPreset: 'lively',
    allowMicroReactions: true,
    transitionTriggersEnabled: true,
    startupGreeting: true,
    breakReminder: true,
    breakMinutes: 90,
    breakResetAwayMinutes: 15,
    uiAdvancedMode: false,
    decision: {
      ...p.decision,
      gameHeartbeatEnabled: true,
      normalHeartbeatEnabled: false,
      visualDeltaThreshold: 0.15,
      hourlyBudget: 240,
      longFrameCount: 2,
      longSpanMinutes: 4,
      shortFrameCount: 2,
      contextBlockThreshold: 0.55,
      personaHint: '',
      silenceDecayEnabled: true,
      silenceDecayStartMinutes: 3,
      silenceDecayMax: 0.12,
    },
    rule: {
      ...p.rule,
      naturalRhythm: true,
      naturalRhythmMinMultiplier: 0.75,
      naturalRhythmMaxMultiplier: 1.3,
      gameCompanionEnabled: true,
      visualMode: 'recent_video',
    },
  };
}

function clampNum(val: unknown, min: number, max: number, fallback: number, round = false): number {
  const n = typeof val === 'number' ? val : (typeof val === 'string' && val.trim() !== '' ? Number(val) : Number.NaN);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(min, Math.min(max, n));
  return round ? Math.round(clamped) : Math.round(clamped * 100) / 100;
}

export function sanitizePersonaHint(val: unknown, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  return Array.from(val.replace(/\s+/g, ' ').trim()).slice(0, 240).join('');
}

function isDriverMode(v: unknown): v is ProactiveDriverMode {
  return v === 'auto' || v === 'rule';
}

function isPreset(v: unknown): v is CompanionActivityPreset {
  return v === 'quiet' || v === 'balanced' || v === 'lively';
}

function isRuleVisualMode(v: unknown): v is ProactiveRuleVisualMode {
  return v === 'off' || v === 'screenshot' || v === 'recent_video';
}

export function cloneProactiveConfig(c: ProactiveConfig): ProactiveConfig {
  return {
    enabled: c.enabled,
    driverMode: c.driverMode,
    activityPreset: c.activityPreset,
    allowMicroReactions: c.allowMicroReactions,
    transitionTriggersEnabled: c.transitionTriggersEnabled,
    startupGreeting: c.startupGreeting,
    breakReminder: c.breakReminder,
    breakMinutes: c.breakMinutes,
    breakResetAwayMinutes: c.breakResetAwayMinutes,
    uiAdvancedMode: c.uiAdvancedMode,
    decision: { ...c.decision },
    rule: { ...c.rule },
  };
}

export interface ProactiveConfigPatch {
  enabled?: boolean;
  driverMode?: ProactiveDriverMode;
  activityPreset?: CompanionActivityPreset;
  allowMicroReactions?: boolean;
  transitionTriggersEnabled?: boolean;
  startupGreeting?: boolean;
  breakReminder?: boolean;
  breakMinutes?: number;
  breakResetAwayMinutes?: number;
  uiAdvancedMode?: boolean;
  decision?: Partial<ProactiveDecisionConfig>;
  rule?: Partial<ProactiveRuleConfig>;
}

/**
 * Validates and merges a structured v2 config or patch.
 * Handles one-way migration when loading a flat legacy v1 `proactive/config.json`.
 */
export function sanitizeProactiveConfig(raw: unknown, fallback: ProactiveConfig): ProactiveConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return cloneProactiveConfig(fallback);
  const rec = raw as Record<string, unknown>;

  const isLegacyFlat = !rec.decision && !rec.rule && (
    'intervalMinutes' in rec
    || 'decisionWatchEnabled' in rec
    || 'decisionSensitivity' in rec
    || 'recipes' in rec
    || 'aiSceneClassifierEnabled' in rec
  );

  if (isLegacyFlat) {
    const legacyPreset: CompanionActivityPreset = isPreset(rec.decisionSensitivity)
      ? rec.decisionSensitivity
      : fallback.activityPreset;
    const p = presetDefaults(legacyPreset);
    const legacyRecipes = rec.recipes && typeof rec.recipes === 'object'
      ? rec.recipes as Record<string, { visualMode?: unknown }>
      : {};
    const gameVis = legacyRecipes.game_companion?.visualMode;
    const ruleVis: ProactiveRuleVisualMode = isRuleVisualMode(gameVis)
      ? gameVis
      : (rec.attachVisual === false ? 'off' : fallback.rule.visualMode);
    const minMult = clampNum(rec.naturalRhythmMinMultiplier, 0.3, 2.5, fallback.rule.naturalRhythmMinMultiplier);
    const maxMult = Math.max(minMult, clampNum(rec.naturalRhythmMaxMultiplier, 0.3, 2.5, fallback.rule.naturalRhythmMaxMultiplier));

    return {
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : fallback.enabled,
      driverMode: 'auto',
      activityPreset: legacyPreset,
      allowMicroReactions: fallback.allowMicroReactions,
      transitionTriggersEnabled: typeof rec.transitionTriggersEnabled === 'boolean' ? rec.transitionTriggersEnabled : fallback.transitionTriggersEnabled,
      startupGreeting: typeof rec.startupGreeting === 'boolean' ? rec.startupGreeting : fallback.startupGreeting,
      breakReminder: typeof rec.breakReminder === 'boolean' ? rec.breakReminder : fallback.breakReminder,
      breakMinutes: clampNum(rec.breakMinutes, 15, 360, fallback.breakMinutes, true),
      breakResetAwayMinutes: clampNum(rec.breakResetAwayMinutes, 3, 120, fallback.breakResetAwayMinutes, true),
      uiAdvancedMode: false,
      decision: {
        ...fallback.decision,
        ...p.decision,
        visualDeltaThreshold: clampNum(rec.decisionVisualDeltaThreshold, 0.01, 0.5, fallback.decision.visualDeltaThreshold),
        minSilenceSeconds: clampNum(rec.decisionMinSilenceSeconds, 5, 600, p.decision.minSilenceSeconds, true),
        hourlyBudget: clampNum(rec.decisionHourlyBudget, 0, 1000, fallback.decision.hourlyBudget, true),
      },
      rule: {
        ...fallback.rule,
        intervalMinutes: clampNum(rec.intervalMinutes, 5, 240, fallback.rule.intervalMinutes, true),
        naturalRhythm: typeof rec.naturalRhythm === 'boolean' ? rec.naturalRhythm : fallback.rule.naturalRhythm,
        naturalRhythmMinMultiplier: minMult,
        naturalRhythmMaxMultiplier: maxMult,
        gameCompanionEnabled: typeof rec.gameCompanionEnabled === 'boolean' ? rec.gameCompanionEnabled : fallback.rule.gameCompanionEnabled,
        gameCooldownMultiplier: clampNum(rec.gameCooldownMultiplier, 0.15, 1, fallback.rule.gameCooldownMultiplier),
        gameMinIntervalMinutes: clampNum(rec.gameMinIntervalMinutes, 1, 60, fallback.rule.gameMinIntervalMinutes, true),
        visualMode: ruleVis,
      },
    };
  }

  const decRaw = rec.decision && typeof rec.decision === 'object' ? rec.decision as Record<string, unknown> : {};
  const ruleRaw = rec.rule && typeof rec.rule === 'object' ? rec.rule as Record<string, unknown> : {};

  const minMult = clampNum(ruleRaw.naturalRhythmMinMultiplier, 0.3, 2.5, fallback.rule.naturalRhythmMinMultiplier);
  const maxMult = Math.max(minMult, clampNum(ruleRaw.naturalRhythmMaxMultiplier, 0.3, 2.5, fallback.rule.naturalRhythmMaxMultiplier));

  return {
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : fallback.enabled,
    driverMode: isDriverMode(rec.driverMode) ? rec.driverMode : fallback.driverMode,
    activityPreset: isPreset(rec.activityPreset) ? rec.activityPreset : fallback.activityPreset,
    allowMicroReactions: typeof rec.allowMicroReactions === 'boolean' ? rec.allowMicroReactions : fallback.allowMicroReactions,
    transitionTriggersEnabled: typeof rec.transitionTriggersEnabled === 'boolean'
      ? rec.transitionTriggersEnabled
      : (typeof ruleRaw.transitionTriggersEnabled === 'boolean' ? ruleRaw.transitionTriggersEnabled : fallback.transitionTriggersEnabled),
    startupGreeting: typeof rec.startupGreeting === 'boolean' ? rec.startupGreeting : fallback.startupGreeting,
    breakReminder: typeof rec.breakReminder === 'boolean' ? rec.breakReminder : fallback.breakReminder,
    breakMinutes: clampNum(rec.breakMinutes, 15, 360, fallback.breakMinutes, true),
    breakResetAwayMinutes: clampNum(rec.breakResetAwayMinutes, 3, 120, fallback.breakResetAwayMinutes, true),
    uiAdvancedMode: typeof rec.uiAdvancedMode === 'boolean' ? rec.uiAdvancedMode : fallback.uiAdvancedMode,
    decision: {
      gameHeartbeatEnabled: typeof decRaw.gameHeartbeatEnabled === 'boolean' ? decRaw.gameHeartbeatEnabled : fallback.decision.gameHeartbeatEnabled,
      gameHeartbeatSeconds: clampNum(decRaw.gameHeartbeatSeconds, 10, 300, fallback.decision.gameHeartbeatSeconds, true),
      normalHeartbeatEnabled: typeof decRaw.normalHeartbeatEnabled === 'boolean' ? decRaw.normalHeartbeatEnabled : fallback.decision.normalHeartbeatEnabled,
      normalHeartbeatSeconds: clampNum(decRaw.normalHeartbeatSeconds, 30, 600, fallback.decision.normalHeartbeatSeconds, true),
      visualDeltaThreshold: clampNum(decRaw.visualDeltaThreshold, 0.01, 0.5, fallback.decision.visualDeltaThreshold),
      minSilenceSeconds: clampNum(decRaw.minSilenceSeconds, 5, 600, fallback.decision.minSilenceSeconds, true),
      microReactionCooldownSeconds: clampNum(decRaw.microReactionCooldownSeconds, 10, 600, fallback.decision.microReactionCooldownSeconds, true),
      hourlyBudget: clampNum(decRaw.hourlyBudget, 0, 1000, fallback.decision.hourlyBudget, true),
      longFrameCount: clampNum(decRaw.longFrameCount, 0, 4, fallback.decision.longFrameCount, true),
      longSpanMinutes: clampNum(decRaw.longSpanMinutes, 2, 15, fallback.decision.longSpanMinutes, true),
      shortFrameCount: clampNum(decRaw.shortFrameCount, 1, 4, fallback.decision.shortFrameCount, true),
      speakThreshold: clampNum(decRaw.speakThreshold, 0.1, 0.95, fallback.decision.speakThreshold),
      contextBlockThreshold: clampNum(decRaw.contextBlockThreshold, 0.2, 0.95, fallback.decision.contextBlockThreshold),
      personaHint: sanitizePersonaHint(decRaw.personaHint, fallback.decision.personaHint),
      silenceDecayEnabled: typeof decRaw.silenceDecayEnabled === 'boolean' ? decRaw.silenceDecayEnabled : fallback.decision.silenceDecayEnabled,
      silenceDecayStartMinutes: clampNum(decRaw.silenceDecayStartMinutes, 1, 60, fallback.decision.silenceDecayStartMinutes, true),
      silenceDecayMax: clampNum(decRaw.silenceDecayMax, 0, 0.35, fallback.decision.silenceDecayMax),
    },
    rule: {
      intervalMinutes: clampNum(ruleRaw.intervalMinutes, 5, 240, fallback.rule.intervalMinutes, true),
      naturalRhythm: typeof ruleRaw.naturalRhythm === 'boolean' ? ruleRaw.naturalRhythm : fallback.rule.naturalRhythm,
      naturalRhythmMinMultiplier: minMult,
      naturalRhythmMaxMultiplier: maxMult,
      gameCompanionEnabled: typeof ruleRaw.gameCompanionEnabled === 'boolean' ? ruleRaw.gameCompanionEnabled : fallback.rule.gameCompanionEnabled,
      gameCooldownMultiplier: clampNum(ruleRaw.gameCooldownMultiplier, 0.15, 1, fallback.rule.gameCooldownMultiplier),
      gameMinIntervalMinutes: clampNum(ruleRaw.gameMinIntervalMinutes, 1, 60, fallback.rule.gameMinIntervalMinutes, true),
      visualMode: isRuleVisualMode(ruleRaw.visualMode) ? ruleRaw.visualMode : fallback.rule.visualMode,
    },
  };
}
