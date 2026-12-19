/**
 * Multi-stage Proactive Companion Engine (pure rhythm + scene/transition wake scheduler).
 *
 * Strictly decoupled from `world:memory` and `world:expression`:
 * - Reads global privacy & quiet hours from Layer-0 `CompanionGuardrailsReader`.
 * - Optionally consumes sanitized desktop environment signals from `world:environment`.
 * - When woken, the main model already sees its full Memory prefix, and `world:expression`'s
 *   `PersonaLifecycleHook.validateSpeech` enforces user directives uniformly across all autonomous speech.
 * - Tracks 3-layer anti-repeat and commit-on-delivery accounting locally.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  isWithinQuietHours,
  sanitizeTriggerRecipe,
  SerializedJsonStore,
  type AuxiliaryModelClient,
  type CompanionGuardrailsReader,
  type TriggerRecipe,
  type VisualAttachMode,
} from 'companion-runtime';
import type { DesktopTransitionEvent } from 'companion-context';
import { AntiRepeatLedger } from './anti-repeat.ts';
import {
  aiSceneCacheKey,
  classifyScene,
  classifyUnknownAppWithAi,
  FocusSignalBus,
  type ActivityScene,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
  type SceneAppRule,
  type SceneAssessment,
} from './scene.ts';

export { isWithinQuietHours };

export type ProactiveScenarioKind =
  | 'startup_greeting'
  | 'break_reminder'
  | 'game_companion'
  | 'desktop_transition'
  | 'visual_watch'
  | 'gentle_checkin';

export const PROACTIVE_SCENARIO_KINDS: readonly ProactiveScenarioKind[] = [
  'startup_greeting',
  'break_reminder',
  'game_companion',
  'desktop_transition',
  'visual_watch',
  'gentle_checkin',
];

export const PROACTIVE_VISUAL_MODES: readonly VisualAttachMode[] = [
  'off',
  'screenshot',
  'recent_video',
  'pulse_frames',
];

export function defaultProactiveRecipes(attachVisual = true): Record<ProactiveScenarioKind, TriggerRecipe> {
  return {
    startup_greeting: { enabled: true, contextBlocks: ['os.hardware'], visualMode: 'off' },
    break_reminder: { enabled: true, contextBlocks: ['desktop.foreground', 'desktop.timeline'], visualMode: 'off' },
    game_companion: { enabled: true, contextBlocks: ['desktop.foreground'], visualMode: attachVisual ? 'recent_video' : 'off' },
    desktop_transition: { enabled: true, contextBlocks: ['desktop.foreground', 'desktop.timeline'], visualMode: 'off' },
    visual_watch: { enabled: true, contextBlocks: ['desktop.foreground', 'os.media'], visualMode: 'pulse_frames' },
    gentle_checkin: { enabled: true, contextBlocks: ['desktop.foreground', 'os.media'], visualMode: 'off' },
  };
}

function defaultSleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function clampHalfStep(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : (typeof val === 'string' && val.trim() !== '' ? Number(val) : Number.NaN);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(min, Math.min(max, n));
  return Math.round(clamped * 2) / 2;
}

export interface ProactiveConfig {
  /** Master on/off toggle for proactive emotional outreach. */
  enabled: boolean;
  /** Base idle minutes before considering proactive outreach. */
  intervalMinutes: number;
  /** Add per-cycle cooldown jitter within `[naturalRhythmMinMultiplier, naturalRhythmMaxMultiplier]`. */
  naturalRhythm: boolean;
  /** Minimum multiplier applied to cycle cooldown when `naturalRhythm` is enabled (0.30–2.50). */
  naturalRhythmMinMultiplier: number;
  /** Maximum multiplier applied to cycle cooldown when `naturalRhythm` is enabled (0.30–2.50). */
  naturalRhythmMaxMultiplier: number;
  /** Wait a random buffer after returning from `away` or `deep_work` before speaking up. */
  recoveryBufferEnabled: boolean;
  /** Minimum recovery buffer wait in seconds (0–600). */
  recoveryBufferMinSeconds: number;
  /** Maximum recovery buffer wait in seconds (0–600). */
  recoveryBufferMaxSeconds: number;
  /** Enable gentle startup greeting once per app launch. */
  startupGreeting: boolean;
  /** Enable gentle break reminder after continuous activity. */
  breakReminder: boolean;
  /** Minutes of continuous activity before suggesting a short break. */
  breakMinutes: number;
  /** Away duration (minutes) that resets the continuous-activity break counter (3–120). */
  breakResetAwayMinutes: number;
  /** Enable 4-state scene awareness (distinguishing games/entertainment vs deep work vs casual vs away). */
  sceneAwareEnabled: boolean;
  /** Allow speaking during games/entertainment (including fullscreen games) with accelerated companion pacing. */
  gameCompanionEnabled: boolean;
  /** Attach recent screen video/screenshot directly on game-companion outreach when `world:environment` vision is active. */
  attachVisual: boolean;
  /** Cooldown multiplier applied in `entertainment_game` mode (0.15–1.0). */
  gameCooldownMultiplier: number;
  /** Minimum cooldown floor (minutes) in game companion mode so outreach stays lively without spamming. */
  gameMinIntervalMinutes: number;
  /** Automatically suppress proactive outreach during `deep_work` (IDEs, office, meetings, Pomodoro focus). */
  workQuietEnabled: boolean;
  /** Sliding window (seconds) used to gauge input activity intensity. */
  intensityWindowSeconds: number;
  /** Active-slot percentage (35–95%) required inside `intensityWindowSeconds` to classify input as `intense`. */
  intenseThresholdPct: number;
  /** Optional lightweight `recognition` AI classification + 6h cache for unknown desktop apps. */
  aiSceneClassifierEnabled: boolean;
  /** Allow desktop state transitions (focus ended, game ended, return from away, late night) to trigger natural check-ins. */
  transitionTriggersEnabled: boolean;
  /** Enable Decision-driven continuous visual watch mode (replaces blind casual/game timer polling while active). */
  decisionWatchEnabled: boolean;
  /** Minimum silent window (seconds) after last chat/outreach before calling Decisions (5–600). */
  decisionMinSilenceSeconds: number;
  /** Local low-res frame polling interval in seconds (5–60). */
  decisionPollSeconds: number;
  /** Sliding 60-minute cap on Decisions API calls (0–1000; 0 = unlimited). */
  decisionHourlyBudget: number;
  /** Overall dynamic threshold sensitivity for visual watch outreach. */
  decisionSensitivity: 'quiet' | 'balanced' | 'lively';
  /** Minimum normalized 16x9 luma delta (0.01–0.30) treated as a significant visual change. */
  decisionVisualDeltaThreshold: number;
  /** Catch-and-Confirm delay (seconds, 0–10, step 0.5) before sending delta/window-change frames to Decisions. */
  decisionConfirmDelaySeconds: number;
  /** Composable per-scenario context block & visual attachment recipes. */
  recipes: Record<ProactiveScenarioKind, TriggerRecipe>;
}

export function defaultProactiveConfig(): ProactiveConfig {
  return {
    enabled: true,
    intervalMinutes: 45,
    naturalRhythm: true,
    naturalRhythmMinMultiplier: 0.75,
    naturalRhythmMaxMultiplier: 1.3,
    recoveryBufferEnabled: true,
    recoveryBufferMinSeconds: 30,
    recoveryBufferMaxSeconds: 150,
    startupGreeting: true,
    breakReminder: true,
    breakMinutes: 90,
    breakResetAwayMinutes: 15,
    sceneAwareEnabled: true,
    gameCompanionEnabled: true,
    attachVisual: true,
    gameCooldownMultiplier: 0.4,
    gameMinIntervalMinutes: 8,
    workQuietEnabled: true,
    intensityWindowSeconds: 30,
    intenseThresholdPct: 75,
    aiSceneClassifierEnabled: false,
    transitionTriggersEnabled: true,
    decisionWatchEnabled: false,
    decisionMinSilenceSeconds: 30,
    decisionPollSeconds: 10,
    decisionHourlyBudget: 240,
    decisionSensitivity: 'balanced',
    decisionVisualDeltaThreshold: 0.06,
    decisionConfirmDelaySeconds: 2.5,
    recipes: defaultProactiveRecipes(true),
  };
}

export type ProactiveReasonCode =
  | 'delivered'
  | 'queued'
  | 'disabled'
  | 'quiet_hours'
  | 'user_away'
  | 'deep_work_quiet'
  | 'fullscreen_active'
  | 'user_busy'
  | 'cooldown_active'
  | 'in_flight'
  | 'no_candidate'
  | 'blocked_anti_repeat'
  | 'preempted_by_user'
  | 'delivery_failed';

export type ProactiveCountdownKind =
  | 'disabled'
  | 'in_flight'
  | 'away'
  | 'quiet_hours'
  | 'delivery_unavailable'
  | 'deep_work_quiet'
  | 'fullscreen_active'
  | 'user_busy'
  | 'recovery_buffer'
  | 'backoff'
  | 'cooldown'
  | 'startup_warmup'
  | 'ready';

export interface ProactiveCountdownSnapshot {
  /** Authoritative active gate or timer state matching `maybeTrigger` precedence. */
  kind: ProactiveCountdownKind;
  /** Remaining ms for the active wait (`cooldown`, `recovery_buffer`, `backoff`, `startup_warmup`), or 0 when ready/blocked. */
  remainingMs: number;
  /** Remaining ms on the main cycle cooldown (`Math.max(0, cooldownMs - sinceLast)`), always reported even while away/quiet. */
  cooldownRemainingMs: number;
  /** Effective cycle cooldown length in minutes for the current scene & streak. */
  effectiveCooldownMinutes: number;
  /** Remaining ms on an active recovery buffer hold, or 0. */
  recoveryRemainingMs: number;
  /** Remaining ms on rejection/abort backoff (`nextAttemptAt`), or 0. */
  backoffRemainingMs: number;
  /** Server clock ms when this snapshot was computed. */
  computedAtMs: number;
}

export interface ProactiveOutcome {
  ok: boolean;
  reasonCode: ProactiveReasonCode;
  text?: string;
  topicKey?: string;
  scene?: ActivityScene;
}

export interface VisualWatchFrame {
  at: number;
  jpegBase64: string;
  width: number;
  height: number;
}

export interface VisualWatchBlob {
  bytes: Uint8Array;
  mime: string;
  name: string;
  fallbackText: string;
}

export interface VisualWatchEvalSnapshot {
  at: string;
  triggered: boolean;
  reason: string;
  visualDelta: number;
  momentValue?: number;
  interruptCost?: number;
  speakProb?: number;
  speakConfidence?: number;
  netScore?: number;
  threshold?: number;
  dryRun?: boolean;
}

export interface ProactiveDecisionBudgetSnapshot {
  usedLastHour: number;
  limit: number;
  ready: boolean;
  slotBound: boolean;
  visionAvailable: boolean;
}

export interface ProactiveCandidate {
  kind: 'startup_greeting' | 'break_reminder' | 'gentle_checkin' | 'game_companion' | 'desktop_transition' | 'visual_watch';
  topicKey: string;
  /** Topic cooldown used consistently by BOTH `selectCandidate` and Hard Gate 2 (`undefined` = ledger 12h default). */
  topicCooldownMs?: number;
  angle?: string;
  contextHint: string;
  /** Exact triggering frames captured when `visual_watch` fired (avoids re-capture mismatch). */
  preCapturedVisual?: { text: string; blobs: VisualWatchBlob[] };
}

export type DeliverResult = boolean | 'queued';

export interface ProactiveDeliveryPayload {
  kind: ProactiveCandidate['kind'];
  topicKey: string;
  /** Objective situation + memory cue handed directly to the main model so it composes its own speech. */
  contextHint: string;
  scene: SceneAssessment;
  angle?: string;
  /** True for manual `maybeTrigger({ force: true })` test triggers (bypasses `enabled` & quiet hours). */
  force?: boolean;
  /** Pre-captured visual attachment handed verbatim by `visual_watch`. */
  preCapturedVisual?: { text: string; blobs: VisualWatchBlob[] };
}

export interface ProactiveEngineDeps {
  dir: string;
  /** Layer-0 global privacy & quiet-hours guardrails reader (SSOT). */
  guardrails?: CompanionGuardrailsReader;
  /** Optional AFK policy reader from `world:environment` (when absent, AFK defer is disabled). */
  getAfkPolicy?: () => { afkDeferEnabled: boolean; afkMinutes: number };
  /** Optional scene classification rules reader from `world:environment`. */
  getSceneRules?: () => SceneAppRule[];
  /** Optional debounced recent activity timeline text (called only when `!isPrivacyActive()`). */
  readTimelineSummary?: () => string | null;
  client: AuxiliaryModelClient;
  /**
   * Delivers an approved proactive context cue to the host/main model.
   * Return `true` if immediately displayed, `'queued'` if enqueued for `pet_say` (call `confirmPendingDelivery`
   * on actual speech or `abortPendingDelivery` on silence/failure), or `false` if rejected.
   */
  deliver: (payload: ProactiveDeliveryPayload) => Promise<DeliverResult> | DeliverResult;
  /** Optional pre-check before triggering (e.g. pet hidden, disconnected, or Core paused). */
  canDeliver?: () => boolean;
  /** Optional desktop activity snapshot reader — called ONLY when privacyMode is false. */
  readActivitySummary?: () => string | null;
  /** Optional structured foreground window sensor (respects `includeTitle = !privacyMode`). */
  readForegroundWindow?: (includeTitle: boolean) => ForegroundWindowInfo;
  /** Optional full input activity sensor (keyboard + mouse + gamepad + intensity). */
  readInputActivity?: (windowSec: number, intenseThresholdPct?: number) => InputActivitySnapshot;
  /** Optional check returning true when a fullscreen app/game is currently focused (fallback when `readForegroundWindow` is absent). */
  isFullscreenActive?: () => boolean;
  /** Optional OS keyboard/mouse idle duration in ms (fallback when `readInputActivity` is absent). */
  getSystemIdleMs?: () => number | null;
  /** Optional check returning true when the user is actively speaking into the mic (blocks even in game companion mode). */
  isVoiceActive?: () => boolean;
  /** Optional check returning true when the user is currently typing or speaking into the mic (used when scene-aware mode is off or game companion is disabled). */
  isUserBusy?: () => boolean;
  /** Optional external plugin FocusSignal bus (defaults to a fresh internal bus). */
  focusBus?: FocusSignalBus;
  /** When false, defers FocusSignalBus subscription until `attachFocusBus()` is called on World start. */
  autoAttachFocusBus?: boolean;
  now?: () => number;
  /** Optional PRNG returning [0, 1) for deterministic tests (defaults to `Math.random`). */
  random?: () => number;
  /** Optional check returning true when screen vision is available for visual watch sampling. */
  isVisionAvailable?: () => boolean;
  /** Optional stricter check returning true only when direct screenshot capture is enabled (required for visual watch pulse frames). */
  isScreenshotAvailable?: () => boolean;
  /** Optional RAM-only pulse frame sampler wired from `world:environment`. */
  sampleVisualPulse?: (nowMs: number, opts?: { dryRun?: boolean }) => Promise<{ frames: VisualWatchFrame[]; visualDelta: number } | null>;
  /** Optional rolling recent dialogue lines (e.g. last 3–5 turns). */
  readRecentDialogue?: (limit: number) => string[];
  /** Optional sleep hook for Catch-and-Confirm delay (injectable in tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const GREETING_ANGLES = ['warm_hello', 'day_curiosity', 'gentle_checkin', 'light_mood'] as const;

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' && typeof val !== 'string') return fallback;
  if (typeof val === 'string' && val.trim() === '') return fallback;
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' && typeof val !== 'string') return fallback;
  if (typeof val === 'string' && val.trim() === '') return fallback;
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n * 100) / 100));
}

export class ProactiveEngine {
  private readonly cfgStore: SerializedJsonStore<ProactiveConfig>;
  private get config(): ProactiveConfig {
    return this.cfgStore.get();
  }
  private set config(next: ProactiveConfig) {
    this.cfgStore.set(next);
  }
  readonly ledger: AntiRepeatLedger;
  readonly focusBus: FocusSignalBus;
  private readonly now: () => number;
  private readonly random: () => number;
  private cycleJitterFactor = 1;
  private suppressedByScene = false;
  private recoveryHoldUntil = 0;
  private unsubFocusBus: (() => void) | null = null;
  private readonly aiSceneCache = new Map<string, { scene: Exclude<ActivityScene, 'away'>; expiresAtMs: number }>();
  private readonly aiSceneNegativeCache = new Map<string, number>();
  private aiClassifyInFlight = false;

  /** Monotonic counter bumped on every user message/speech/touch to detect round preemption. */
  private engagementSeq = 0;
  private lastUserActivityAt: number;
  private lastProactiveAt = 0;
  private readonly launchedAt: number;
  private sessionStartAt: number;
  private greetingSentThisSession = false;
  private unansweredStreak = 0;
  private inFlight = false;
  /** Backoff timestamp after empty/rejected attempts so a failing candidate never triggers a 60s LLM spin loop. */
  private nextAttemptAt = 0;
  /** Per-topic cooldown after anti-repeat rejection so a rejected topic doesn't starve or burn tokens. */
  private readonly rejectedUntilByTopic = new Map<string, number>();
  private pendingDelivery: { candidate: ProactiveCandidate; contextHint: string; queuedAt: number; confirmed?: boolean } | null = null;
  private decisionCallTimestamps: number[] = [];
  private lastDecisionEval: VisualWatchEvalSnapshot | null = null;
  private lastWatchWindowKey = '';
  private lastWatchIntensity: InputActivitySnapshot['intensity'] | null = null;
  private staticPollsSinceDecision = 0;
  private visualWatchInFlightCount = 0;

  constructor(private readonly deps: ProactiveEngineDeps) {
    mkdirSync(deps.dir, { recursive: true });
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.cfgStore = new SerializedJsonStore<ProactiveConfig>({
      file: join(deps.dir, 'proactive_config.json'),
      label: 'companion-proactive',
      createDefault: () => defaultProactiveConfig(),
      parse: (raw) => this.sanitizeConfig(defaultProactiveConfig(), raw as Partial<ProactiveConfig>),
      serialize: (cfg) => `${JSON.stringify(cfg, null, 2)}\n`,
    });
    this.cycleJitterFactor = this.rollJitterFactor();
    this.ledger = new AntiRepeatLedger(deps.dir);
    this.focusBus = deps.focusBus ?? new FocusSignalBus();
    if (deps.autoAttachFocusBus !== false) {
      this.attachFocusBus();
    }
    const startMs = this.now();
    this.launchedAt = startMs;
    this.lastUserActivityAt = startMs;
    this.sessionStartAt = startMs;
  }

  private sanitizeConfig(base: ProactiveConfig, patch?: Partial<ProactiveConfig>): ProactiveConfig {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ...base };
    }
    const parsedRhythmMin = clampFloat(patch.naturalRhythmMinMultiplier, 0.3, 2.5, Number.NaN);
    const parsedRhythmMax = clampFloat(patch.naturalRhythmMaxMultiplier, 0.3, 2.5, Number.NaN);
    const hasRhythmMin = Number.isFinite(parsedRhythmMin);
    const hasRhythmMax = Number.isFinite(parsedRhythmMax);
    let rhythmMin = hasRhythmMin ? parsedRhythmMin : base.naturalRhythmMinMultiplier;
    let rhythmMax = hasRhythmMax ? parsedRhythmMax : base.naturalRhythmMaxMultiplier;
    if (rhythmMin > rhythmMax) {
      if (hasRhythmMin && !hasRhythmMax) rhythmMax = rhythmMin;
      else if (hasRhythmMax && !hasRhythmMin) rhythmMin = rhythmMax;
      else [rhythmMin, rhythmMax] = [rhythmMax, rhythmMin];
    }

    const parsedRecMin = clampInt(patch.recoveryBufferMinSeconds, 0, 600, Number.NaN);
    const parsedRecMax = clampInt(patch.recoveryBufferMaxSeconds, 0, 600, Number.NaN);
    const hasRecMin = Number.isFinite(parsedRecMin);
    const hasRecMax = Number.isFinite(parsedRecMax);
    let recMin = hasRecMin ? parsedRecMin : base.recoveryBufferMinSeconds;
    let recMax = hasRecMax ? parsedRecMax : base.recoveryBufferMaxSeconds;
    if (recMin > recMax) {
      if (hasRecMin && !hasRecMax) recMax = recMin;
      else if (hasRecMax && !hasRecMin) recMin = recMax;
      else [recMin, recMax] = [recMax, recMin];
    }

    const baseRecipes = base.recipes ?? defaultProactiveRecipes(base.attachVisual);
    const rawRecipes = patch.recipes && typeof patch.recipes === 'object' ? patch.recipes as Partial<Record<ProactiveScenarioKind, unknown>> : null;
    const nextRecipes: Record<ProactiveScenarioKind, TriggerRecipe> = {
      startup_greeting: sanitizeTriggerRecipe(rawRecipes?.startup_greeting, baseRecipes.startup_greeting, PROACTIVE_VISUAL_MODES),
      break_reminder: sanitizeTriggerRecipe(rawRecipes?.break_reminder, baseRecipes.break_reminder, PROACTIVE_VISUAL_MODES),
      game_companion: sanitizeTriggerRecipe(rawRecipes?.game_companion, baseRecipes.game_companion, PROACTIVE_VISUAL_MODES),
      desktop_transition: sanitizeTriggerRecipe(rawRecipes?.desktop_transition, baseRecipes.desktop_transition, PROACTIVE_VISUAL_MODES),
      visual_watch: sanitizeTriggerRecipe(rawRecipes?.visual_watch, baseRecipes.visual_watch, PROACTIVE_VISUAL_MODES),
      gentle_checkin: sanitizeTriggerRecipe(rawRecipes?.gentle_checkin, baseRecipes.gentle_checkin, PROACTIVE_VISUAL_MODES),
    };
    let nextAttachVisual = typeof patch.attachVisual === 'boolean' ? patch.attachVisual : base.attachVisual;
    if (rawRecipes?.game_companion) {
      nextAttachVisual = nextRecipes.game_companion.visualMode !== 'off';
    } else if (typeof patch.attachVisual === 'boolean') {
      if (!patch.attachVisual) {
        nextRecipes.game_companion = { ...nextRecipes.game_companion, visualMode: 'off' };
      } else if (nextRecipes.game_companion.visualMode === 'off') {
        nextRecipes.game_companion = { ...nextRecipes.game_companion, visualMode: 'recent_video' };
      }
    }

    return {
      ...base,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch.naturalRhythm === 'boolean' ? { naturalRhythm: patch.naturalRhythm } : {}),
      ...(typeof patch.recoveryBufferEnabled === 'boolean' ? { recoveryBufferEnabled: patch.recoveryBufferEnabled } : {}),
      ...(typeof patch.startupGreeting === 'boolean' ? { startupGreeting: patch.startupGreeting } : {}),
      ...(typeof patch.breakReminder === 'boolean' ? { breakReminder: patch.breakReminder } : {}),
      ...(typeof patch.sceneAwareEnabled === 'boolean' ? { sceneAwareEnabled: patch.sceneAwareEnabled } : {}),
      ...(typeof patch.gameCompanionEnabled === 'boolean' ? { gameCompanionEnabled: patch.gameCompanionEnabled } : {}),
      attachVisual: nextAttachVisual,
      ...(typeof patch.workQuietEnabled === 'boolean' ? { workQuietEnabled: patch.workQuietEnabled } : {}),
      ...(typeof patch.aiSceneClassifierEnabled === 'boolean' ? { aiSceneClassifierEnabled: patch.aiSceneClassifierEnabled } : {}),
      ...(typeof patch.transitionTriggersEnabled === 'boolean' ? { transitionTriggersEnabled: patch.transitionTriggersEnabled } : {}),
      intervalMinutes: clampInt(patch.intervalMinutes, 5, 480, base.intervalMinutes),
      naturalRhythmMinMultiplier: rhythmMin,
      naturalRhythmMaxMultiplier: rhythmMax,
      recoveryBufferMinSeconds: recMin,
      recoveryBufferMaxSeconds: recMax,
      breakMinutes: clampInt(patch.breakMinutes, 20, 360, base.breakMinutes),
      breakResetAwayMinutes: clampInt(patch.breakResetAwayMinutes, 3, 120, base.breakResetAwayMinutes),
      gameCooldownMultiplier: clampFloat(patch.gameCooldownMultiplier, 0.15, 1, base.gameCooldownMultiplier),
      gameMinIntervalMinutes: clampInt(patch.gameMinIntervalMinutes, 2, 60, base.gameMinIntervalMinutes),
      intensityWindowSeconds: clampInt(patch.intensityWindowSeconds, 10, 120, base.intensityWindowSeconds),
      intenseThresholdPct: clampInt(patch.intenseThresholdPct, 35, 95, base.intenseThresholdPct),
      ...(typeof patch.decisionWatchEnabled === 'boolean' ? { decisionWatchEnabled: patch.decisionWatchEnabled } : {}),
      decisionMinSilenceSeconds: clampInt(patch.decisionMinSilenceSeconds, 5, 600, base.decisionMinSilenceSeconds),
      decisionPollSeconds: clampInt(patch.decisionPollSeconds, 5, 60, base.decisionPollSeconds),
      decisionHourlyBudget: clampInt(patch.decisionHourlyBudget, 0, 1000, base.decisionHourlyBudget),
      decisionSensitivity: patch.decisionSensitivity === 'quiet' || patch.decisionSensitivity === 'balanced' || patch.decisionSensitivity === 'lively'
        ? patch.decisionSensitivity
        : base.decisionSensitivity,
      decisionVisualDeltaThreshold: clampFloat(patch.decisionVisualDeltaThreshold, 0.01, 0.3, base.decisionVisualDeltaThreshold),
      decisionConfirmDelaySeconds: clampHalfStep(patch.decisionConfirmDelaySeconds, 0, 10, base.decisionConfirmDelaySeconds),
      recipes: nextRecipes,
    };
  }

  isConfigLoadBlocked(): boolean {
    return this.cfgStore.isLoadBlocked();
  }

  getConfig(): ProactiveConfig {
    const r = this.config.recipes;
    return {
      ...this.config,
      recipes: {
        startup_greeting: { ...r.startup_greeting, contextBlocks: [...r.startup_greeting.contextBlocks] },
        break_reminder: { ...r.break_reminder, contextBlocks: [...r.break_reminder.contextBlocks] },
        game_companion: { ...r.game_companion, contextBlocks: [...r.game_companion.contextBlocks] },
        desktop_transition: { ...r.desktop_transition, contextBlocks: [...r.desktop_transition.contextBlocks] },
        visual_watch: { ...r.visual_watch, contextBlocks: [...r.visual_watch.contextBlocks] },
        gentle_checkin: { ...r.gentle_checkin, contextBlocks: [...r.gentle_checkin.contextBlocks] },
      },
    };
  }

  private rollJitterFactor(cfg: ProactiveConfig = this.config): number {
    const raw = this.random();
    const u = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.5;
    const lo = Math.min(cfg.naturalRhythmMinMultiplier, cfg.naturalRhythmMaxMultiplier);
    const hi = Math.max(cfg.naturalRhythmMinMultiplier, cfg.naturalRhythmMaxMultiplier);
    return Math.round((lo + u * (hi - lo)) * 1000) / 1000;
  }

  private rollRecoveryBufferMs(cfg: ProactiveConfig = this.config): number {
    const raw = this.random();
    const u = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.5;
    const lo = Math.min(cfg.recoveryBufferMinSeconds, cfg.recoveryBufferMaxSeconds);
    const hi = Math.max(cfg.recoveryBufferMinSeconds, cfg.recoveryBufferMaxSeconds);
    return Math.round((lo + u * (hi - lo)) * 1000);
  }

  updateConfig(patch: Partial<ProactiveConfig>): ProactiveConfig {
    if (this.cfgStore.isLoadBlocked()) {
      console.error('[companion-proactive] refused to overwrite proactive_config.json because startup read failed');
      return this.getConfig();
    }
    const prev = { ...this.config };
    const next = this.sanitizeConfig(this.config, patch);
    this.config = next;
    this.applyConfigSideEffects(prev, next);
    void this.cfgStore.enqueueSave(next).catch(() => {});
    return this.getConfig();
  }

  private applyConfigSideEffects(prev: ProactiveConfig, next: ProactiveConfig): void {
    if (
      (!prev.naturalRhythm && next.naturalRhythm)
      || (next.naturalRhythm && (
        next.naturalRhythmMinMultiplier !== prev.naturalRhythmMinMultiplier
        || next.naturalRhythmMaxMultiplier !== prev.naturalRhythmMaxMultiplier
      ))
    ) {
      this.cycleJitterFactor = this.rollJitterFactor(next);
    }
    if (!next.recoveryBufferEnabled) {
      this.recoveryHoldUntil = 0;
    } else if (this.recoveryHoldUntil > 0 && next.recoveryBufferMaxSeconds !== prev.recoveryBufferMaxSeconds) {
      this.recoveryHoldUntil = Math.min(this.recoveryHoldUntil, this.now() + next.recoveryBufferMaxSeconds * 1000);
    }
  }

  /** Serialized, targeted rollback-safe persistence for RPC saves. */
  saveConfig(patch: Partial<ProactiveConfig>): Promise<ProactiveConfig> {
    const patchKeys = (Object.keys(patch) as Array<keyof ProactiveConfig>).filter((k) => patch[k] !== undefined);
    const touchesRhythm = patchKeys.some((k) => (
      k === 'naturalRhythm' || k === 'naturalRhythmMinMultiplier' || k === 'naturalRhythmMaxMultiplier'
    ));
    const touchesRecovery = patchKeys.some((k) => (
      k === 'recoveryBufferEnabled' || k === 'recoveryBufferMaxSeconds'
    ));
    return this.cfgStore.transact((cur) => {
      const prev = { ...cur };
      const prevRecoveryHoldUntil = this.recoveryHoldUntil;
      const prevJitterFactor = this.cycleJitterFactor;
      const next = this.sanitizeConfig(cur, patch);
      Object.assign(cur, next);
      this.applyConfigSideEffects(prev, next);
      return {
        result: { ...cur },
        snapshot: (live) => ({ ...live }),
        rollback: (live) => {
          const mutable = live as unknown as Record<string, unknown>;
          const prevRec = prev as unknown as Record<string, unknown>;
          for (const key of patchKeys) {
            if (key in prevRec) mutable[key] = prevRec[key];
          }
          if (touchesRecovery) this.recoveryHoldUntil = prevRecoveryHoldUntil;
          if (touchesRhythm) this.cycleJitterFactor = prevJitterFactor;
        },
      };
    });
  }

  /** Flushes pending async config & ledger writes to disk (non-throwing, for shutdown). */
  async flush(): Promise<void> {
    await Promise.all([this.cfgStore.flush(), this.ledger.flush()]);
  }

  /** Flushes pending disk writes and rejects if any write failed (for explicit user config saves). */
  async flushStrict(): Promise<void> {
    await Promise.all([this.cfgStore.flushStrict(), this.ledger.flushStrict()]);
  }

  /** Subscribes to FocusSignalBus events idempotently (called on World start). */
  attachFocusBus(): void {
    if (this.unsubFocusBus) return;
    this.unsubFocusBus = this.focusBus.onEvent((event) => {
      if (event.kind === 'break_started') {
        this.nextAttemptAt = 0;
        this.recoveryHoldUntil = 0;
        this.suppressedByScene = false;
      }
    });
  }

  /** Detaches FocusSignalBus listeners cleanly when the hosting World stops or restarts. */
  dispose(): void {
    this.unsubFocusBus?.();
    this.unsubFocusBus = null;
  }

  private isPrivacyActive(): boolean {
    return this.deps.guardrails?.isPrivacyMode() === true;
  }

  private isQuietHoursNow(nowMs: number): boolean {
    return this.deps.guardrails ? this.deps.guardrails.isQuietHours(new Date(nowMs).getHours()) : false;
  }

  private effectiveAfkPolicy(): { afkDeferEnabled: boolean; afkMinutes: number } {
    return this.deps.getAfkPolicy
      ? this.deps.getAfkPolicy()
      : { afkDeferEnabled: false, afkMinutes: 10 };
  }

  private effectiveSceneRules(): SceneAppRule[] {
    return this.deps.getSceneRules ? this.deps.getSceneRules() : [];
  }

  /** Validates final speech text before display on a proactive turn (enforces 3-layer anti-repeat). */
  validateOutboundSpeech(text: string): { ok: true } | { ok: false; reason: 'blocked_anti_repeat' } {
    const nowMs = this.now();
    const topicKey = this.pendingDelivery?.candidate.topicKey ?? '';
    if (!this.ledger.check(text, topicKey, nowMs, 0).allowed) {
      return { ok: false, reason: 'blocked_anti_repeat' };
    }
    return { ok: true };
  }

  /** Commits cooldown, streak, and anti-repeat ledger ONLY once `pet_say` has actually succeeded. */
  confirmPendingDelivery(actualText?: string): boolean {
    const pending = this.pendingDelivery;
    if (!pending || pending.confirmed) return false;
    pending.confirmed = true;
    this.pendingDelivery = null;
    const nowMs = this.now();
    const spoken = (actualText?.trim() || pending.contextHint).trim();
    this.lastProactiveAt = nowMs;
    this.nextAttemptAt = 0;
    this.unansweredStreak += 1;
    this.cycleJitterFactor = this.rollJitterFactor();
    if (pending.candidate.kind === 'startup_greeting') this.greetingSentThisSession = true;
    this.ledger.recordDelivered({
      text: spoken,
      topicKey: pending.candidate.topicKey,
      ...(pending.candidate.angle ? { angle: pending.candidate.angle } : {}),
      deliveredAt: new Date(nowMs).toISOString(),
    });
    return true;
  }

  /** Clears a queued proactive delivery that ended silently or failed, applying a short backoff so the 60s tick never spin-loops. */
  abortPendingDelivery(backoffMs = 10 * 60_000): void {
    if (!this.pendingDelivery) return;
    this.pendingDelivery = null;
    if (backoffMs > 0) {
      this.nextAttemptAt = Math.max(this.nextAttemptAt, this.now() + backoffMs);
    }
  }

  /** Returns whether a queued proactive outreach is currently awaiting final speech confirmation. */
  hasPendingDelivery(): boolean {
    if (this.pendingDelivery && this.now() - this.pendingDelivery.queuedAt > 5 * 60_000) {
      this.pendingDelivery = null;
      this.nextAttemptAt = Math.max(this.nextAttemptAt, this.now() + 10 * 60_000);
    }
    return this.pendingDelivery !== null;
  }

  /** Returns the pending candidate kind while a queued proactive delivery is active, or null. */
  getPendingKind(): ProactiveCandidate['kind'] | null {
    return this.hasPendingDelivery() ? (this.pendingDelivery?.candidate.kind ?? null) : null;
  }

  /** Called whenever the user talks, types, or actively interacts: resets backoff, clears pending proactive queue, & preempts in-flight drafts. */
  noteUserEngagement(): void {
    const cur = this.now();
    // If the user returned after >= breakResetAwayMinutes idle, restart continuous-activity break counter
    if (cur - this.lastUserActivityAt >= this.config.breakResetAwayMinutes * 60_000) {
      this.sessionStartAt = cur;
    }
    this.engagementSeq += 1;
    this.lastUserActivityAt = cur;
    this.unansweredStreak = 0;
    this.nextAttemptAt = 0;
    this.cycleJitterFactor = this.rollJitterFactor();
    this.suppressedByScene = false;
    this.recoveryHoldUntil = 0;
    // Once the user initiates conversation on their own, never send a delayed "just opened the app" startup greeting later
    this.greetingSentThisSession = true;
    this.pendingDelivery = null;
  }

  private readWindowInfo(): ForegroundWindowInfo {
    const privacy = this.isPrivacyActive();
    if (this.deps.readForegroundWindow) {
      const info = this.deps.readForegroundWindow(!privacy);
      if (privacy) {
        return {
          title: null,
          processName: null,
          processPath: null,
          fullscreen: info.fullscreen,
          fullscreenKind: info.fullscreenKind,
        };
      }
      return info;
    }
    const fullscreen = this.deps.isFullscreenActive?.() ?? false;
    const title = privacy ? null : (this.deps.readActivitySummary?.() ?? null);
    return {
      title,
      processName: null,
      processPath: null,
      fullscreen,
      fullscreenKind: fullscreen ? 'borderless' : 'none',
    };
  }

  private readInputSnapshot(): InputActivitySnapshot {
    if (this.deps.readInputActivity) {
      return this.deps.readInputActivity(this.config.intensityWindowSeconds, this.config.intenseThresholdPct);
    }
    const idleMs = this.deps.getSystemIdleMs?.() ?? null;
    return {
      idleMs,
      keyboardMouseIdleMs: idleMs,
      gamepadIdleMs: null,
      gamepadActive: false,
      intensity: idleMs !== null && idleMs < 5_000 ? 'medium' : 'idle',
      activeTicksInWindow: 0,
      windowSec: this.config.intensityWindowSeconds,
    };
  }

  /** Computes live 4-state scene assessment (safe to call from status API & admission gate). */
  assessCurrentScene(nowMs = this.now()): SceneAssessment {
    const afk = this.effectiveAfkPolicy();
    return classifyScene({
      windowInfo: this.readWindowInfo(),
      input: this.readInputSnapshot(),
      afkDeferEnabled: afk.afkDeferEnabled,
      afkMinutes: afk.afkMinutes,
      privacyMode: this.isPrivacyActive(),
      rules: this.effectiveSceneRules(),
      focusLock: this.focusBus.getActiveLock(nowMs),
      aiCache: this.aiSceneCache,
      nowMs,
    });
  }

  private computeEffectiveCooldownMinutes(scene?: SceneAssessment): number {
    const mult = Math.min(4, 2 ** this.unansweredStreak);
    let mins = this.config.intervalMinutes * mult;
    const isGame = this.config.sceneAwareEnabled
      && this.config.gameCompanionEnabled
      && scene?.scene === 'entertainment_game';
    if (isGame) {
      mins = Math.round(mins * this.config.gameCooldownMultiplier);
      if (scene.intensity === 'intense') {
        mins = Math.round(mins * 0.75);
      }
      const gameFloor = Math.min(this.config.intervalMinutes, this.config.gameMinIntervalMinutes);
      mins = Math.max(gameFloor, mins);
    }
    if (this.config.naturalRhythm) {
      const floor = isGame
        ? Math.min(this.config.intervalMinutes, this.config.gameMinIntervalMinutes)
        : Math.min(5, this.config.intervalMinutes);
      mins = Math.max(floor, Math.round(mins * this.cycleJitterFactor));
    }
    return mins;
  }

  /** Read-only snapshot of the exact remaining countdown and active admission gate (zero side effects). */
  private computeCountdown(
    nowMs: number,
    scene: SceneAssessment,
    windowInfo: ForegroundWindowInfo,
  ): ProactiveCountdownSnapshot {
    const effectiveCooldownMinutes = this.computeEffectiveCooldownMinutes(scene);
    const cooldownMs = effectiveCooldownMinutes * 60_000;
    const sinceLast = Math.max(0, nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt));
    const cooldownRemainingMs = Math.max(0, cooldownMs - sinceLast);
    const recoveryRemainingMs = this.config.recoveryBufferEnabled
      ? Math.max(0, this.recoveryHoldUntil - nowMs)
      : 0;
    const hasActivePending = this.pendingDelivery !== null && nowMs - this.pendingDelivery.queuedAt <= 5 * 60_000;
    const hasExpiredPending = this.pendingDelivery !== null && !hasActivePending;
    const effectiveNextAttemptAt = hasExpiredPending
      ? Math.max(this.nextAttemptAt, nowMs + 10 * 60_000)
      : this.nextAttemptAt;
    const backoffRemainingMs = Math.max(0, effectiveNextAttemptAt - nowMs);
    const base = {
      cooldownRemainingMs,
      effectiveCooldownMinutes,
      recoveryRemainingMs,
      backoffRemainingMs,
      computedAtMs: nowMs,
    };

    if (this.inFlight || hasActivePending) {
      return { ...base, kind: 'in_flight', remainingMs: 0 };
    }
    if (!this.config.enabled) {
      return { ...base, kind: 'disabled', remainingMs: 0 };
    }
    if (this.effectiveAfkPolicy().afkDeferEnabled && scene.scene === 'away') {
      return { ...base, kind: 'away', remainingMs: 0 };
    }
    if (this.isQuietHoursNow(nowMs)) {
      return { ...base, kind: 'quiet_hours', remainingMs: 0 };
    }
    if (this.deps.canDeliver && !this.deps.canDeliver()) {
      return { ...base, kind: 'delivery_unavailable', remainingMs: 0 };
    }

    if (this.config.sceneAwareEnabled) {
      if (scene.scene === 'deep_work' && this.config.workQuietEnabled) {
        return { ...base, kind: 'deep_work_quiet', remainingMs: 0 };
      }
      if ((scene.scene === 'entertainment_game' && this.config.gameCompanionEnabled) || scene.scene === 'casual') {
        if (this.deps.isVoiceActive?.()) {
          return { ...base, kind: 'user_busy', remainingMs: 0 };
        }
      } else {
        if (windowInfo.fullscreen) {
          return { ...base, kind: 'fullscreen_active', remainingMs: 0 };
        }
        if (this.deps.isVoiceActive?.() || this.deps.isUserBusy?.()) {
          return { ...base, kind: 'user_busy', remainingMs: 0 };
        }
      }
    } else {
      if (windowInfo.fullscreen) {
        return { ...base, kind: 'fullscreen_active', remainingMs: 0 };
      }
      if (this.deps.isVoiceActive?.() || this.deps.isUserBusy?.()) {
        return { ...base, kind: 'user_busy', remainingMs: 0 };
      }
    }

    if (recoveryRemainingMs > 0) {
      return { ...base, kind: 'recovery_buffer', remainingMs: recoveryRemainingMs };
    }
    if (this.suppressedByScene && this.config.recoveryBufferEnabled && this.config.recoveryBufferMaxSeconds > 0) {
      return { ...base, kind: 'recovery_buffer', remainingMs: 0 };
    }

    let startupGreetingEligible = false;
    if (
      this.config.startupGreeting
      && !this.greetingSentThisSession
      && this.engagementSeq === 0
      && this.lastProactiveAt === 0
    ) {
      const localDay = new Intl.DateTimeFormat('en-CA').format(new Date(nowMs));
      const greetKey = `greeting:${localDay}`;
      const rejected = (this.rejectedUntilByTopic.get(greetKey) ?? 0) > nowMs;
      if (!rejected && !this.ledger.isTopicOnCooldown(greetKey, undefined, nowMs)) {
        startupGreetingEligible = true;
      }
    }
    if (startupGreetingEligible) {
      const warmupMs = Math.max(0, 15_000 - Math.max(0, nowMs - this.launchedAt));
      const waitMs = Math.max(warmupMs, backoffRemainingMs);
      if (waitMs > 0) {
        return {
          ...base,
          kind: backoffRemainingMs > warmupMs ? 'backoff' : 'startup_warmup',
          remainingMs: waitMs,
        };
      }
      return { ...base, kind: 'ready', remainingMs: 0 };
    }

    const waitMs = Math.max(cooldownRemainingMs, backoffRemainingMs);
    if (waitMs > 0) {
      return {
        ...base,
        kind: backoffRemainingMs > cooldownRemainingMs ? 'backoff' : 'cooldown',
        remainingMs: waitMs,
      };
    }
    return { ...base, kind: 'ready', remainingMs: 0 };
  }

  private pruneDecisionBudget(nowMs: number): void {
    const cutoff = nowMs - 3_600_000;
    this.decisionCallTimestamps = this.decisionCallTimestamps.filter((ts) => ts >= cutoff);
  }

  private isVisualWatchVisionOk(): boolean {
    const check = this.deps.isScreenshotAvailable ?? this.deps.isVisionAvailable;
    return check?.() === true;
  }

  /** True when Decision-driven visual watch is enabled, bound, and backed by screen vision. */
  isVisualWatchReady(): boolean {
    if (!this.config.decisionWatchEnabled) return false;
    const slotBound = this.deps.client.hasSlot('proactive.watch');
    const visionOk = this.isVisualWatchVisionOk() && Boolean(this.deps.sampleVisualPulse);
    return slotBound && visionOk;
  }

  getDecisionBudgetStatus(nowMs = this.now()): ProactiveDecisionBudgetSnapshot {
    this.pruneDecisionBudget(nowMs);
    return {
      usedLastHour: this.decisionCallTimestamps.length,
      limit: this.config.decisionHourlyBudget,
      ready: this.isVisualWatchReady(),
      slotBound: this.deps.client.hasSlot('proactive.watch'),
      visionAvailable: this.isVisualWatchVisionOk(),
    };
  }

  /**
   * Runs one local-delta + Decisions real-time visual watch pulse.
   * When `dryRun` is true, returns the full evaluation snapshot without delivering or burning budget.
   */
  async evaluateVisualWatchPulse(opts: { force?: boolean; dryRun?: boolean; signal?: AbortSignal } = {}): Promise<VisualWatchEvalSnapshot> {
    const force = opts.force === true;
    const dryRun = opts.dryRun === true;
    const record = (snap: VisualWatchEvalSnapshot): VisualWatchEvalSnapshot => {
      if (!dryRun) this.lastDecisionEval = snap;
      return snap;
    };
    const nowMs = this.now();
    const at = new Date(nowMs).toISOString();

    if (!force && !dryRun) {
      if (!this.config.enabled || !this.config.decisionWatchEnabled) {
        return record({ at, triggered: false, reason: 'disabled', visualDelta: 0 });
      }
      if (this.isPrivacyActive() || this.isQuietHoursNow(nowMs)) {
        return record({ at, triggered: false, reason: this.isPrivacyActive() ? 'privacy' : 'quiet_hours', visualDelta: 0 });
      }
      if (this.deps.isVoiceActive?.()) {
        return record({ at, triggered: false, reason: 'voice_active', visualDelta: 0 });
      }
      if (this.inFlight || this.hasPendingDelivery() || this.visualWatchInFlightCount > 0) {
        return record({ at, triggered: false, reason: 'in_flight', visualDelta: 0 });
      }
      if (nowMs < this.nextAttemptAt) {
        return record({ at, triggered: false, reason: 'backoff', visualDelta: 0 });
      }
      const sinceLast = nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt);
      if (sinceLast < this.config.decisionMinSilenceSeconds * 1000) {
        return record({ at, triggered: false, reason: 'min_silence', visualDelta: 0 });
      }
      if (this.deps.canDeliver && !this.deps.canDeliver()) {
        return record({ at, triggered: false, reason: 'delivery_unavailable', visualDelta: 0 });
      }
    }

    if (this.isPrivacyActive()) {
      return record({ at, triggered: false, reason: 'privacy', visualDelta: 0, dryRun });
    }
    if (!this.deps.client.hasSlot('proactive.watch')) {
      return record({ at, triggered: false, reason: 'no_decision_model', visualDelta: 0, dryRun });
    }
    if (!this.deps.sampleVisualPulse || ((this.deps.isScreenshotAvailable ?? this.deps.isVisionAvailable) && !this.isVisualWatchVisionOk())) {
      return record({ at, triggered: false, reason: 'vision_unavailable', visualDelta: 0, dryRun });
    }

    this.pruneDecisionBudget(nowMs);
    if (!dryRun && this.config.decisionHourlyBudget > 0 && this.decisionCallTimestamps.length >= this.config.decisionHourlyBudget) {
      return record({ at, triggered: false, reason: 'budget_exhausted', visualDelta: 0 });
    }

    const windowInfo = this.readWindowInfo();
    const inputSnap = this.readInputSnapshot();
    const afk = this.effectiveAfkPolicy();
    const scene = classifyScene({
      windowInfo,
      input: inputSnap,
      afkDeferEnabled: afk.afkDeferEnabled,
      afkMinutes: afk.afkMinutes,
      privacyMode: this.isPrivacyActive(),
      rules: this.effectiveSceneRules(),
      focusLock: this.focusBus.getActiveLock(nowMs),
      aiCache: this.aiSceneCache,
      nowMs,
    });
    if (!force && !dryRun && afk.afkDeferEnabled && scene.scene === 'away') {
      return record({ at, triggered: false, reason: 'user_away', visualDelta: 0 });
    }

    if (!dryRun) this.visualWatchInFlightCount += 1;
    const expectedSeq = this.engagementSeq;
    try {
      const sampled = await this.deps.sampleVisualPulse(nowMs, { dryRun });
      if (!sampled || sampled.frames.length === 0) {
        return record({ at, triggered: false, reason: 'sample_unavailable', visualDelta: 0, dryRun });
      }
      const visionCheck = this.deps.isScreenshotAvailable ?? this.deps.isVisionAvailable;
      if (!dryRun && (opts.signal?.aborted || this.engagementSeq !== expectedSeq || this.isPrivacyActive())) {
        return record({ at, triggered: false, reason: 'preempted_or_blocked', visualDelta: 0 });
      }
      if (!force && !dryRun) {
        if (
          !this.config.enabled
          || !this.config.decisionWatchEnabled
          || this.isQuietHoursNow(this.now())
          || this.deps.isVoiceActive?.()
          || (visionCheck && !visionCheck())
          || (this.deps.canDeliver && !this.deps.canDeliver())
        ) {
          return record({ at, triggered: false, reason: 'preempted_or_blocked', visualDelta: 0 });
        }
      }
      const winKey = `${windowInfo.processName ?? ''}|${windowInfo.title ?? ''}`;
      const winChanged = this.lastWatchWindowKey !== '' && winKey !== this.lastWatchWindowKey;
      const intensityDropped = this.lastWatchIntensity === 'intense' && inputSnap.intensity !== 'intense';
      if (!dryRun) {
        this.lastWatchWindowKey = winKey;
        this.lastWatchIntensity = inputSnap.intensity;
      }

      const deltaHit = sampled.visualDelta >= this.config.decisionVisualDeltaThreshold;
      const sparseHit = this.staticPollsSinceDecision >= 2;
      if (!force && !dryRun && !deltaHit && !winChanged && !intensityDropped && !sparseHit) {
        this.staticPollsSinceDecision += 1;
        return record({ at, triggered: false, reason: 'static_screen', visualDelta: Math.round(sampled.visualDelta * 1000) / 1000 });
      }
      if (!dryRun) {
        this.staticPollsSinceDecision = 0;
      }

      // Catch-and-Confirm: wait briefly on deltaHit / winChanged so Decisions sees the settled outcome (T0 + T1).
      // Explicitly skipped on intensityDropped and sparseHit where context is already settled.
      let framesForCall = sampled.frames.slice(-3);
      let activeWindowInfo = windowInfo;
      let activeInputSnap = inputSnap;
      let activeScene = scene;
      const shouldConfirm = !force
        && !dryRun
        && (deltaHit || winChanged)
        && !intensityDropped
        && !sparseHit
        && this.config.decisionConfirmDelaySeconds > 0;
      if (shouldConfirm) {
        const t0Frame = sampled.frames[sampled.frames.length - 1]!;
        const sleepFn = this.deps.sleep ?? defaultSleepMs;
        await sleepFn(this.config.decisionConfirmDelaySeconds * 1000, opts.signal);
        if (
          opts.signal?.aborted
          || this.engagementSeq !== expectedSeq
          || this.isPrivacyActive()
          || !this.config.enabled
          || !this.config.decisionWatchEnabled
          || this.isQuietHoursNow(this.now())
          || this.deps.isVoiceActive?.()
          || (visionCheck && !visionCheck())
          || (this.deps.canDeliver && !this.deps.canDeliver())
        ) {
          return record({ at, triggered: false, reason: 'preempted_or_blocked', visualDelta: Math.round(sampled.visualDelta * 1000) / 1000 });
        }
        const confirmSample = await this.deps.sampleVisualPulse(this.now(), { dryRun });
        if (
          !confirmSample
          || confirmSample.frames.length === 0
          || opts.signal?.aborted
          || this.engagementSeq !== expectedSeq
          || this.isPrivacyActive()
          || !this.config.enabled
          || !this.config.decisionWatchEnabled
          || this.isQuietHoursNow(this.now())
          || this.deps.isVoiceActive?.()
          || (visionCheck && !visionCheck())
          || (this.deps.canDeliver && !this.deps.canDeliver())
        ) {
          return record({ at, triggered: false, reason: 'preempted_or_blocked', visualDelta: Math.round(sampled.visualDelta * 1000) / 1000 });
        }
        const t1Tail = confirmSample.frames.filter((f) => f.at !== t0Frame.at).slice(-2);
        framesForCall = t1Tail.length > 0 ? [t0Frame, ...t1Tail] : confirmSample.frames.slice(-3);
        const afterNow = this.now();
        activeWindowInfo = this.readWindowInfo();
        activeInputSnap = this.readInputSnapshot();
        activeScene = classifyScene({
          windowInfo: activeWindowInfo,
          input: activeInputSnap,
          afkDeferEnabled: afk.afkDeferEnabled,
          afkMinutes: afk.afkMinutes,
          privacyMode: this.isPrivacyActive(),
          rules: this.effectiveSceneRules(),
          focusLock: this.focusBus.getActiveLock(afterNow),
          aiCache: this.aiSceneCache,
          nowMs: afterNow,
        });
        if (!force && afk.afkDeferEnabled && activeScene.scene === 'away') {
          return record({ at, triggered: false, reason: 'user_away', visualDelta: Math.round(sampled.visualDelta * 1000) / 1000 });
        }
      }

      if (!dryRun) {
        this.decisionCallTimestamps.push(this.now());
      }

      const sinceLastSec = Math.max(0, Math.round((this.now() - Math.max(this.lastUserActivityAt, this.lastProactiveAt)) / 1000));
      const recent = this.deps.readRecentDialogue?.(5) ?? [];
      const contextLines = [
        `Foreground window: ${activeWindowInfo.processName ?? 'unknown'}${activeWindowInfo.title ? ` — ${activeWindowInfo.title}` : ''}`,
        `Scene: ${activeScene.scene}, input intensity: ${activeInputSnap.intensity}, fullscreen: ${activeWindowInfo.fullscreen ? 'yes' : 'no'}`,
        `Seconds since last chat or proactive speech: ${sinceLastSec}s`,
        `Consecutive unanswered proactive messages: ${this.unansweredStreak}`,
        `Visual change delta (0..1): ${sampled.visualDelta.toFixed(3)}`,
        recent.length > 0 ? `Recent dialogue:\n${recent.join('\n')}` : 'Recent dialogue: (none)',
      ].join('\n');

      const decided = await this.deps.client.decide({
        slot: 'proactive.watch',
        input: [
          { type: 'text', text: contextLines },
          ...framesForCall.map((f) => ({ type: 'image' as const, dataBase64: f.jpegBase64, mimeType: 'image/jpeg' })),
        ],
        questions: {
          moment_value: {
            type: 'score',
            instructions: 'How interesting or worth briefly commenting on is what just happened across these frames (1=nothing notable/static, 3=mildly interesting, 5=highlight/fail/surprise/funny/big change)?',
            criteria: ['1 - Boring or static', '2 - Routine', '3 - Mildly interesting', '4 - Notable event', '5 - Exciting highlight or surprise'],
          },
          interrupt_cost: {
            type: 'score',
            instructions: 'How intrusive would a short casual remark from a desk companion be right now (1=loading/lobby/idle/great moment, 5=intense combat/rapid typing/meeting)?',
            criteria: ['1 - Great moment', '2 - Low interruption', '3 - Moderate', '4 - Busy', '5 - Do not interrupt'],
          },
          speak_now: {
            type: 'noul',
            instructions: 'As a warm friend sitting beside the user watching their screen, would you naturally make a brief comment right now?',
          },
        },
        timeoutMs: 6_000,
        signal: opts.signal,
      });
      if (!decided) {
        return record({ at, triggered: false, reason: 'decision_failed', visualDelta: Math.round(sampled.visualDelta * 1000) / 1000, dryRun });
      }

      const mvAns = decided.answers.moment_value;
      const icAns = decided.answers.interrupt_cost;
      const snAns = decided.answers.speak_now;
      const momentValue = mvAns?.type === 'score' ? mvAns.score : 1;
      const interruptCost = icAns?.type === 'score' ? icAns.score : 3;
      const speakProb = snAns?.type === 'noul' ? snAns.probability : 0;
      const speakConfidence = snAns?.type === 'noul' ? snAns.confidence : 0;

      const netScore = (momentValue - 1) * 0.25 - (interruptCost - 1) * 0.14 + speakProb * 0.45;
      const sensBase = this.config.decisionSensitivity === 'quiet'
        ? 0.72
        : this.config.decisionSensitivity === 'lively'
          ? 0.36
          : 0.54;
      const earlyBoost = 0.42 * Math.exp(-sinceLastSec / 600);
      const streakPenalty = Math.min(0.45, this.unansweredStreak * 0.12);
      const threshold = sensBase + earlyBoost + streakPenalty;

      const peakBusy = interruptCost >= 4.2 && momentValue < 4.5;
      const passed = !peakBusy && speakProb >= 0.45 && speakConfidence >= 0.45 && netScore >= threshold;

      const snap: VisualWatchEvalSnapshot = {
        at,
        triggered: passed,
        reason: passed ? 'passed' : peakBusy ? 'high_interrupt_cost' : 'below_threshold',
        visualDelta: Math.round(sampled.visualDelta * 1000) / 1000,
        momentValue: Math.round(momentValue * 100) / 100,
        interruptCost: Math.round(interruptCost * 100) / 100,
        speakProb: Math.round(speakProb * 100) / 100,
        speakConfidence: Math.round(speakConfidence * 100) / 100,
        netScore: Math.round(netScore * 100) / 100,
        threshold: Math.round(threshold * 100) / 100,
        dryRun,
      };
      record(snap);

      if (!passed || dryRun) return snap;
      if (
        opts.signal?.aborted
        || this.engagementSeq !== expectedSeq
        || this.isPrivacyActive()
        || (!force && (
          !this.config.enabled
          || !this.config.decisionWatchEnabled
          || this.isQuietHoursNow(this.now())
          || this.deps.isVoiceActive?.()
          || (visionCheck && !visionCheck())
          || (this.deps.canDeliver && !this.deps.canDeliver())
        ))
      ) {
        return record({ ...snap, triggered: false, reason: 'preempted_or_blocked' });
      }
      if (this.inFlight || this.hasPendingDelivery()) {
        return record({ ...snap, triggered: false, reason: 'in_flight' });
      }

      const blobs: VisualWatchBlob[] = framesForCall.map((f, i) => ({
        bytes: Buffer.from(f.jpegBase64, 'base64'),
        mime: 'image/jpeg',
        name: `watch_${i + 1}.jpg`,
        fallbackText: `注视帧 ${i + 1}`,
      }));
      const candidate: ProactiveCandidate = {
        kind: 'visual_watch',
        topicKey: `visual:${nowMs}`,
        topicCooldownMs: 0,
        contextHint: [
          `前台：${activeWindowInfo.title || activeWindowInfo.processName || '桌面'}`,
          `沉默时长：${sinceLastSec} 秒`,
          `注视评分：看点 ${momentValue.toFixed(1)}/5，打扰度 ${interruptCost.toFixed(1)}/5`,
        ].join(' · '),
        preCapturedVisual: {
          text: `[实时注视画面] 已附带触发判断时的连续 ${blobs.length} 帧低清画面。`,
          blobs,
        },
      };
      const outcome = await this.runCandidateDelivery(candidate, activeScene, expectedSeq, force);
      if (!outcome.ok) {
        return record({ ...snap, triggered: false, reason: outcome.reasonCode });
      }
      return snap;
    } finally {
      if (!dryRun) this.visualWatchInFlightCount = Math.max(0, this.visualWatchInFlightCount - 1);
    }
  }

  getStatus(): {
    config: ProactiveConfig;
    unansweredStreak: number;
    effectiveCooldownMinutes: number;
    countdown: ProactiveCountdownSnapshot;
    currentScene: SceneAssessment;
    recentOutreach: ReturnType<AntiRepeatLedger['getRecent']>;
    decisionBudget: ProactiveDecisionBudgetSnapshot;
    lastDecisionEval: VisualWatchEvalSnapshot | null;
  } {
    const nowMs = this.now();
    const windowInfo = this.readWindowInfo();
    const input = this.readInputSnapshot();
    const afk = this.effectiveAfkPolicy();
    const currentScene = classifyScene({
      windowInfo,
      input,
      afkDeferEnabled: afk.afkDeferEnabled,
      afkMinutes: afk.afkMinutes,
      privacyMode: this.isPrivacyActive(),
      rules: this.effectiveSceneRules(),
      focusLock: this.focusBus.getActiveLock(nowMs),
      aiCache: this.aiSceneCache,
      nowMs,
    });
    const countdown = this.computeCountdown(nowMs, currentScene, windowInfo);
    return {
      config: this.getConfig(),
      unansweredStreak: this.unansweredStreak,
      effectiveCooldownMinutes: countdown.effectiveCooldownMinutes,
      countdown,
      currentScene,
      recentOutreach: this.ledger.getRecent(10),
      decisionBudget: this.getDecisionBudgetStatus(nowMs),
      lastDecisionEval: this.lastDecisionEval ? { ...this.lastDecisionEval } : null,
    };
  }

  private pruneAiCache(nowMs: number): void {
    const MAX_ENTRIES = 128;
    for (const [k, v] of this.aiSceneCache) {
      if (v.expiresAtMs <= nowMs) this.aiSceneCache.delete(k);
    }
    while (this.aiSceneCache.size >= MAX_ENTRIES) {
      const oldest = this.aiSceneCache.keys().next().value;
      if (oldest === undefined) break;
      this.aiSceneCache.delete(oldest);
    }
    for (const [k, exp] of this.aiSceneNegativeCache) {
      if (exp <= nowMs) this.aiSceneNegativeCache.delete(k);
    }
    while (this.aiSceneNegativeCache.size >= MAX_ENTRIES) {
      const oldest = this.aiSceneNegativeCache.keys().next().value;
      if (oldest === undefined) break;
      this.aiSceneNegativeCache.delete(oldest);
    }
  }

  private pruneRejectedTopics(nowMs: number): void {
    for (const [k, until] of this.rejectedUntilByTopic) {
      if (until <= nowMs) this.rejectedUntilByTopic.delete(k);
    }
    while (this.rejectedUntilByTopic.size > 200) {
      const oldest = this.rejectedUntilByTopic.keys().next().value;
      if (oldest === undefined) break;
      this.rejectedUntilByTopic.delete(oldest);
    }
  }

  private isTopicRejected(topicKey: string, nowMs: number, force: boolean): boolean {
    if (force) return false;
    const until = this.rejectedUntilByTopic.get(topicKey) ?? 0;
    if (until <= nowMs) {
      if (until > 0) this.rejectedUntilByTopic.delete(topicKey);
      return false;
    }
    return true;
  }

  /** Picks the highest-value proactive candidate right now, strictly honoring privacyMode, scene & topic cooldowns. */
  selectCandidate(nowMs: number, force = false, scene?: SceneAssessment): ProactiveCandidate | null {
    this.pruneRejectedTopics(nowMs);

    // 1. Startup greeting (once per day/session; check ledger FIRST so relaunch within 12h never starves other candidates)
    if (this.config.startupGreeting && !this.greetingSentThisSession) {
      const localDay = new Intl.DateTimeFormat('en-CA').format(new Date(nowMs));
      const greetKey = `greeting:${localDay}`;
      if (!this.isTopicRejected(greetKey, nowMs, force) && !this.ledger.isTopicOnCooldown(greetKey, undefined, nowMs)) {
        const angle = this.ledger.pickNextGreetingAngle(GREETING_ANGLES);
        const hour = new Date(nowMs).getHours();
        const period = hour < 11 ? '上午' : hour < 14 ? '中午' : hour < 18 ? '下午' : '晚上';
        return {
          kind: 'startup_greeting',
          topicKey: greetKey,
          angle,
          contextHint: `现在是${period}，刚打开应用不久。角度：${angle}。`,
        };
      }
      if (this.ledger.isTopicOnCooldown(greetKey, undefined, nowMs)) {
        this.greetingSentThisSession = true;
      }
    }

    // 2. Gentle Break Reminder (stable topicKey with 3h cooldown — passed identically to Hard Gate 2!)
    const continuousMin = (nowMs - this.sessionStartAt) / 60_000;
    const breakCooldownMs = 3 * 3600_000;
    if (this.config.breakReminder && continuousMin >= this.config.breakMinutes) {
      if (!this.isTopicRejected('break:reminder', nowMs, force) && !this.ledger.isTopicOnCooldown('break:reminder', breakCooldownMs, nowMs)) {
        return {
          kind: 'break_reminder',
          topicKey: 'break:reminder',
          topicCooldownMs: breakCooldownMs,
          contextHint: `对方已在电脑前连续活动约 ${Math.round(continuousMin)} 分钟。`,
        };
      }
    }

    // 3.5 Game / Entertainment Companion Check-in (suppressed while real-time visual watch is active)
    if (!force && this.isVisualWatchReady()) {
      return null;
    }
    if (
      this.config.sceneAwareEnabled
      && this.config.gameCompanionEnabled
      && scene?.scene === 'entertainment_game'
    ) {
      const gameCooldownMs = force ? 0 : this.config.gameMinIntervalMinutes * 60_000;
      if (!this.isTopicRejected('companion:game', nowMs, force) && !this.ledger.isTopicOnCooldown('companion:game', gameCooldownMs, nowMs)) {
        const signals: string[] = [];
        if (scene.title) signals.push(`前台窗口：${scene.title}`);
        else if (scene.processName) signals.push(`前台进程：${scene.processName}`);
        if (scene.fullscreen) signals.push('全屏状态');
        if (scene.gamepadActive) signals.push('检测到手柄输入');
        const intensityLabel = scene.intensity === 'intense'
          ? '高频输入'
          : scene.intensity === 'medium'
            ? '持续输入'
            : scene.intensity === 'low'
              ? '低频输入'
              : '暂无输入';
        signals.push(`近期输入频率：${intensityLabel}`);
        const durMin = Math.max(0, Math.round((nowMs - this.sessionStartAt) / 60_000));
        if (durMin > 0) signals.push(`本次连续活动约 ${durMin} 分钟`);
        return {
          kind: 'game_companion',
          topicKey: 'companion:game',
          topicCooldownMs: gameCooldownMs,
          contextHint: `当前可观测状态：${signals.join('，')}。`,
        };
      }
    }

    // 4. Gentle Check-in (reads activity summary & recent timeline ONLY when privacyMode === false; falls back to a light generic check-in so the main model decides using its own system prefix)
    const checkinCooldown = force ? 0 : 2 * 3600_000;
    const privacy = this.isPrivacyActive();
    const activity = privacy ? null : (this.deps.readActivitySummary?.() ?? null);
    const timeline = privacy ? null : (this.deps.readTimelineSummary?.() ?? null);
    if (!this.isTopicRejected('checkin:gentle', nowMs, force) && !this.ledger.isTopicOnCooldown('checkin:gentle', checkinCooldown, nowMs)) {
      const ctxParts: string[] = [];
      if (activity) ctxParts.push(`对方此刻桌面活动简述：${activity}`);
      if (timeline) ctxParts.push(`近期轨迹：\n${timeline}`);
      return {
        kind: 'gentle_checkin',
        topicKey: 'checkin:gentle',
        topicCooldownMs: checkinCooldown,
        contextHint: ctxParts.length > 0
          ? ctxParts.join('\n')
          : '当前无前台桌面活动摘要。',
      };
    }
    return null;
  }

  private async runCandidateDelivery(
    candidate: ProactiveCandidate,
    scene: SceneAssessment,
    expectedSeq: number,
    force = false,
  ): Promise<ProactiveOutcome> {
    this.inFlight = true;
    try {
      // Pre-wake topic cooldown gate (user directives are enforced uniformly by `world:expression` on `autonomous` turns).
      const topicCooldown = force ? 0 : (candidate.topicCooldownMs ?? 12 * 3600_000);
      if (this.ledger.isTopicOnCooldown(candidate.topicKey, topicCooldown, this.now())) {
        if (!force) {
          const t = this.now();
          this.pruneRejectedTopics(t);
          this.rejectedUntilByTopic.set(candidate.topicKey, t + 60 * 60_000);
          this.nextAttemptAt = t + 15 * 60_000;
        }
        return { ok: false, reasonCode: 'blocked_anti_repeat', topicKey: candidate.topicKey, scene: scene.scene };
      }

      // HARD GATE 3: Atomic Round Preemption check
      if (this.engagementSeq !== expectedSeq) {
        return { ok: false, reasonCode: 'preempted_by_user', scene: scene.scene };
      }

      // Pre-arm `pendingDelivery` BEFORE calling `deliver()` so any synchronous or immediate `render()` sees it reliably.
      const queuedEntry: { candidate: ProactiveCandidate; contextHint: string; queuedAt: number; confirmed?: boolean } = {
        candidate,
        contextHint: candidate.contextHint,
        queuedAt: this.now(),
      };
      this.pendingDelivery = queuedEntry;
      let delivered: DeliverResult;
      try {
        delivered = await this.deps.deliver({
          kind: candidate.kind,
          topicKey: candidate.topicKey,
          contextHint: candidate.contextHint,
          scene,
          ...(candidate.angle ? { angle: candidate.angle } : {}),
          ...(force ? { force: true } : {}),
          ...(candidate.preCapturedVisual ? { preCapturedVisual: candidate.preCapturedVisual } : {}),
        });
      } catch (err) {
        if (this.pendingDelivery === queuedEntry) this.pendingDelivery = null;
        console.warn('[companion-proactive] deliver() failed:', err instanceof Error ? err.message : String(err));
        if (!force) this.nextAttemptAt = this.now() + 5 * 60_000;
        return { ok: false, reasonCode: 'delivery_failed', topicKey: candidate.topicKey, scene: scene.scene };
      }

      if (this.engagementSeq !== expectedSeq) {
        if (this.pendingDelivery === queuedEntry) this.pendingDelivery = null;
        return { ok: false, reasonCode: 'preempted_by_user', scene: scene.scene };
      }
      if (!delivered) {
        if (this.pendingDelivery === queuedEntry) this.pendingDelivery = null;
        if (!force) this.nextAttemptAt = this.now() + 5 * 60_000;
        return { ok: false, reasonCode: 'delivery_failed', topicKey: candidate.topicKey, scene: scene.scene };
      }

      if (delivered === 'queued') {
        return { ok: true, reasonCode: 'queued', text: candidate.contextHint, topicKey: candidate.topicKey, scene: scene.scene };
      }

      if (queuedEntry.confirmed) {
        return { ok: true, reasonCode: 'delivered', text: candidate.contextHint, topicKey: candidate.topicKey, scene: scene.scene };
      }
      if (this.pendingDelivery === queuedEntry) this.pendingDelivery = null;
      queuedEntry.confirmed = true;
      const deliveredNow = this.now();
      const deliveredAt = new Date(deliveredNow).toISOString();
      this.lastProactiveAt = deliveredNow;
      this.nextAttemptAt = 0;
      this.unansweredStreak += 1;
      this.cycleJitterFactor = this.rollJitterFactor();
      if (candidate.kind === 'startup_greeting') this.greetingSentThisSession = true;
      this.ledger.recordDelivered({
        text: candidate.contextHint,
        topicKey: candidate.topicKey,
        ...(candidate.angle ? { angle: candidate.angle } : {}),
        deliveredAt,
      });

      return { ok: true, reasonCode: 'delivered', text: candidate.contextHint, topicKey: candidate.topicKey, scene: scene.scene };
    } finally {
      this.inFlight = false;
    }
  }

  /** Evaluates a high-signal desktop state transition (e.g. focus ended, game ended, return from away, late night). */
  async triggerFromTransition(ev: DesktopTransitionEvent): Promise<ProactiveOutcome> {
    const nowMs = this.now();
    if (this.inFlight || this.hasPendingDelivery()) return { ok: false, reasonCode: 'in_flight' };
    if (!this.config.enabled || !this.config.transitionTriggersEnabled) return { ok: false, reasonCode: 'disabled' };

    const expectedSeq = this.engagementSeq;
    const windowInfo = this.readWindowInfo();
    const inputSnap = this.readInputSnapshot();
    const afk = this.effectiveAfkPolicy();
    const scene = classifyScene({
      windowInfo,
      input: inputSnap,
      afkDeferEnabled: afk.afkDeferEnabled,
      afkMinutes: afk.afkMinutes,
      privacyMode: this.isPrivacyActive(),
      rules: this.effectiveSceneRules(),
      focusLock: this.focusBus.getActiveLock(nowMs),
      aiCache: this.aiSceneCache,
      nowMs,
    });

    if (afk.afkDeferEnabled && scene.scene === 'away') {
      return { ok: false, reasonCode: 'user_away', scene: 'away' };
    }
    if (this.isQuietHoursNow(nowMs)) {
      return { ok: false, reasonCode: 'quiet_hours', scene: scene.scene };
    }
    if (this.deps.canDeliver && !this.deps.canDeliver()) {
      return { ok: false, reasonCode: 'delivery_failed', scene: scene.scene };
    }
    // Transitions such as `returned_from_away` or app-exit happen precisely when the user just touched
    // mouse/keyboard, so gate on voice activity & fullscreen rather than the 5s `isUserBusy()` check.
    if (this.config.sceneAwareEnabled) {
      if (scene.scene === 'deep_work' && this.config.workQuietEnabled) {
        return { ok: false, reasonCode: 'deep_work_quiet', scene: 'deep_work' };
      }
      if ((scene.scene === 'entertainment_game' && this.config.gameCompanionEnabled) || scene.scene === 'casual') {
        if (this.deps.isVoiceActive?.()) {
          return { ok: false, reasonCode: 'user_busy', scene: scene.scene };
        }
      } else {
        if (windowInfo.fullscreen) {
          return { ok: false, reasonCode: 'fullscreen_active', scene: scene.scene };
        }
        if (this.deps.isVoiceActive?.()) {
          return { ok: false, reasonCode: 'user_busy', scene: scene.scene };
        }
      }
    } else {
      if (windowInfo.fullscreen) {
        return { ok: false, reasonCode: 'fullscreen_active', scene: scene.scene };
      }
      if (this.deps.isVoiceActive?.()) {
        return { ok: false, reasonCode: 'user_busy', scene: scene.scene };
      }
    }

    const minSpacingMs = Math.min(10, this.config.intervalMinutes) * 60_000;
    const sinceLast = nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt);
    if (nowMs < this.nextAttemptAt || sinceLast < minSpacingMs) {
      return { ok: false, reasonCode: 'cooldown_active', scene: scene.scene };
    }

    const topicKey = `transition:${ev.kind}`;
    const transitionCooldownMs = 2 * 3600_000;
    this.pruneRejectedTopics(nowMs);
    if (this.isTopicRejected(topicKey, nowMs, false)) {
      return { ok: false, reasonCode: 'cooldown_active', topicKey, scene: scene.scene };
    }
    if (this.ledger.isTopicOnCooldown(topicKey, transitionCooldownMs, nowMs)) {
      return { ok: false, reasonCode: 'blocked_anti_repeat', topicKey, scene: scene.scene };
    }

    const timeline = this.isPrivacyActive() ? null : (this.deps.readTimelineSummary?.() ?? null);
    const contextParts = [`状态转折：${ev.summary}`];
    if (timeline) contextParts.push(`近期轨迹：\n${timeline}`);

    const candidate: ProactiveCandidate = {
      kind: 'desktop_transition',
      topicKey,
      topicCooldownMs: transitionCooldownMs,
      contextHint: contextParts.join('\n'),
    };
    return this.runCandidateDelivery(candidate, scene, expectedSeq, false);
  }

  /**
   * Evaluates the complete gate chain and delivers at most one proactive message.
   * `force = true` bypasses quiet-hours & cooldown (for manual "test proactive now" button in Settings),
   * while STILL enforcing User Directives, Anti-Repeat, and Preemption!
   */
  async maybeTrigger(opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<ProactiveOutcome> {
    let nowMs = this.now();
    if (this.inFlight || this.hasPendingDelivery()) return { ok: false, reasonCode: 'in_flight' };
    if (!this.config.enabled && !opts.force) return { ok: false, reasonCode: 'disabled' };

    const expectedSeq = this.engagementSeq;
    let windowInfo = this.readWindowInfo();
    let inputSnap = this.readInputSnapshot();
    const afk = this.effectiveAfkPolicy();
    let scene = classifyScene({
      windowInfo,
      input: inputSnap,
      afkDeferEnabled: afk.afkDeferEnabled,
      afkMinutes: afk.afkMinutes,
      privacyMode: this.isPrivacyActive(),
      rules: this.effectiveSceneRules(),
      focusLock: this.focusBus.getActiveLock(nowMs),
      aiCache: this.aiSceneCache,
      nowMs,
    });

    if (!opts.force) {
      // Sync AFK state: if the OS has been idle >= breakResetAwayMinutes, reset continuous desk session timer
      const osIdleMs = inputSnap.idleMs;
      if (osIdleMs !== null && osIdleMs >= this.config.breakResetAwayMinutes * 60_000) {
        this.sessionStartAt = nowMs;
      }

      // 0a. Strict AFK infinite deferral (no keyboard, mouse, or gamepad activity >= afkMinutes)
      if (afk.afkDeferEnabled && scene.scene === 'away') {
        this.suppressedByScene = true;
        return { ok: false, reasonCode: 'user_away', scene: 'away' };
      }

      // 0b. Quiet hours gate BEFORE any optional AI scene classifier LLM call
      if (this.isQuietHoursNow(nowMs)) {
        return { ok: false, reasonCode: 'quiet_hours', scene: scene.scene };
      }

      // 0b2. Deliverability gate BEFORE optional AI scene classifier so hidden pet / paused Core burns zero tokens
      if (this.deps.canDeliver && !this.deps.canDeliver()) {
        return { ok: false, reasonCode: 'delivery_failed', scene: scene.scene };
      }

      // 0c. Optional AI classification for unknown apps ONLY when past earliest possible cooldown (guarded + negative-cached)
      let ranAiClassify = false;
      if (
        this.config.sceneAwareEnabled
        && this.config.aiSceneClassifierEnabled
        && !this.isPrivacyActive()
        && !this.aiClassifyInFlight
        && scene.source === 'fallback'
      ) {
        const key = aiSceneCacheKey(windowInfo);
        const negUntil = key ? (this.aiSceneNegativeCache.get(key) ?? 0) : Infinity;
        const sinceLastAny = nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt);
        const earliestCooldownMs = this.config.gameCompanionEnabled
          ? Math.min(
            this.computeEffectiveCooldownMinutes(scene),
            this.computeEffectiveCooldownMinutes({ ...scene, scene: 'entertainment_game' }),
          ) * 60_000
          : this.computeEffectiveCooldownMinutes(scene) * 60_000;
        const recoveryClear = !this.config.recoveryBufferEnabled || nowMs >= this.recoveryHoldUntil;
        const mayTriggerSoon = nowMs >= this.nextAttemptAt && recoveryClear && (sinceLastAny >= earliestCooldownMs || (this.config.startupGreeting && !this.greetingSentThisSession && this.engagementSeq === 0 && this.lastProactiveAt === 0 && nowMs - this.launchedAt >= 15_000));
        if (key && negUntil <= nowMs && mayTriggerSoon) {
          this.aiClassifyInFlight = true;
          ranAiClassify = true;
          try {
            const aiScene = await classifyUnknownAppWithAi(this.deps.client, windowInfo, opts.signal);
            const curNow = this.now();
            if (aiScene) {
              this.aiSceneNegativeCache.delete(key);
              this.pruneAiCache(curNow);
              this.aiSceneCache.set(key, { scene: aiScene, expiresAtMs: curNow + 6 * 3600_000 });
            } else {
              this.pruneAiCache(curNow);
              this.aiSceneNegativeCache.set(key, curNow + 30 * 60_000);
            }
          } catch (err) {
            console.warn('[companion-proactive] AI scene classification failed:', err instanceof Error ? err.message : String(err));
            const curNow = this.now();
            this.pruneAiCache(curNow);
            this.aiSceneNegativeCache.set(key, curNow + 30 * 60_000);
          } finally {
            this.aiClassifyInFlight = false;
          }
        }
      }

      // Re-validate preemption, abort signal, clock, sensors, focus lock & admission gates after async AI classification
      if (ranAiClassify) {
        if (opts.signal?.aborted || this.engagementSeq !== expectedSeq) {
          return { ok: false, reasonCode: 'preempted_by_user', scene: scene.scene };
        }
        nowMs = this.now();
        windowInfo = this.readWindowInfo();
        inputSnap = this.readInputSnapshot();
        const freshAfk = this.effectiveAfkPolicy();
        scene = classifyScene({
          windowInfo,
          input: inputSnap,
          afkDeferEnabled: freshAfk.afkDeferEnabled,
          afkMinutes: freshAfk.afkMinutes,
          privacyMode: this.isPrivacyActive(),
          rules: this.effectiveSceneRules(),
          focusLock: this.focusBus.getActiveLock(nowMs),
          aiCache: this.aiSceneCache,
          nowMs,
        });
        if (inputSnap.idleMs !== null && inputSnap.idleMs >= this.config.breakResetAwayMinutes * 60_000) {
          this.sessionStartAt = nowMs;
        }
        if (freshAfk.afkDeferEnabled && scene.scene === 'away') {
          this.suppressedByScene = true;
          return { ok: false, reasonCode: 'user_away', scene: 'away' };
        }
        if (this.isQuietHoursNow(nowMs)) {
          return { ok: false, reasonCode: 'quiet_hours', scene: scene.scene };
        }
        if (this.deps.canDeliver && !this.deps.canDeliver()) {
          return { ok: false, reasonCode: 'delivery_failed', scene: scene.scene };
        }
      }

      // 0d. Scene-aware admission vs legacy fullscreen/busy rules
      if (this.config.sceneAwareEnabled) {
        if (scene.scene === 'deep_work' && this.config.workQuietEnabled) {
          this.suppressedByScene = true;
          return { ok: false, reasonCode: 'deep_work_quiet', scene: 'deep_work' };
        }
        if ((scene.scene === 'entertainment_game' && this.config.gameCompanionEnabled) || scene.scene === 'casual') {
          // Both game companion and casual allow fullscreen & active kb/mouse/gamepad; pause only while speaking into mic.
          if (this.deps.isVoiceActive?.()) {
            return { ok: false, reasonCode: 'user_busy', scene: scene.scene };
          }
        } else {
          // Game companion disabled or uncategorized scene -> respect fullscreen & typing busy state
          if (windowInfo.fullscreen) {
            return { ok: false, reasonCode: 'fullscreen_active', scene: scene.scene };
          }
          if (this.deps.isVoiceActive?.() || this.deps.isUserBusy?.()) {
            return { ok: false, reasonCode: 'user_busy', scene: scene.scene };
          }
        }
      } else {
        if (windowInfo.fullscreen) {
          return { ok: false, reasonCode: 'fullscreen_active', scene: scene.scene };
        }
        if (this.deps.isVoiceActive?.() || this.deps.isUserBusy?.()) {
          return { ok: false, reasonCode: 'user_busy', scene: scene.scene };
        }
      }

      if (this.suppressedByScene) {
        this.suppressedByScene = false;
        if (this.config.recoveryBufferEnabled) {
          this.recoveryHoldUntil = Math.max(this.recoveryHoldUntil, nowMs + this.rollRecoveryBufferMs());
        }
      }

      if (this.config.recoveryBufferEnabled && nowMs < this.recoveryHoldUntil) {
        return { ok: false, reasonCode: 'cooldown_active', scene: scene.scene };
      }

      // Startup greeting fires shortly after launch (>= 15s warm-up) ONLY if no outreach has succeeded yet,
      // no rejection backoff is active, and today's greeting has neither been sent nor rejected
      let startupGreetingReady = false;
      if (
        this.config.startupGreeting
        && !this.greetingSentThisSession
        && this.engagementSeq === 0
        && this.lastProactiveAt === 0
        && nowMs - this.launchedAt >= 15_000
        && nowMs >= this.nextAttemptAt
      ) {
        const localDay = new Intl.DateTimeFormat('en-CA').format(new Date(nowMs));
        const greetKey = `greeting:${localDay}`;
        if (!this.isTopicRejected(greetKey, nowMs, false)) {
          if (!this.ledger.isTopicOnCooldown(greetKey, undefined, nowMs)) {
            startupGreetingReady = true;
          } else {
            this.greetingSentThisSession = true;
          }
        }
      }
      if (!startupGreetingReady) {
        if (nowMs < this.nextAttemptAt) {
          return { ok: false, reasonCode: 'cooldown_active', scene: scene.scene };
        }
        const cooldownMs = this.computeEffectiveCooldownMinutes(scene) * 60_000;
        const sinceLast = nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt);
        if (sinceLast < cooldownMs) {
          return { ok: false, reasonCode: 'cooldown_active', scene: scene.scene };
        }
      }
    }

    // Check deliverability BEFORE calling the recognition LLM so hidden pet / paused Core never spin-burns API tokens
    if (this.deps.canDeliver && !this.deps.canDeliver()) {
      return { ok: false, reasonCode: 'delivery_failed', scene: scene.scene };
    }

    const candidate = this.selectCandidate(nowMs, opts.force, scene);
    if (!candidate) return { ok: false, reasonCode: 'no_candidate', scene: scene.scene };

    // Re-check after async AI classification in case a concurrent triggerNow() entered in-flight
    if (this.inFlight || this.hasPendingDelivery()) {
      return { ok: false, reasonCode: 'in_flight', scene: scene.scene };
    }
    return this.runCandidateDelivery(candidate, scene, expectedSeq, opts.force === true);
  }
}
