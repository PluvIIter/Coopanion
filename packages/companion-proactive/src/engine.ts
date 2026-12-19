/**
 * Multi-stage Proactive Companion Engine with strict ordered gates:
 * 0. Admission Gate: master switch, quiet hours, idle cooldown * exponential backoff, privacy boundary.
 * 1. Candidate Selection: startup greeting (angle rotation) / pinned commitments / break reminder / gentle check-in.
 * 2. Hard Gate 1 — User Directives (runs BEFORE any anti-repeat persistence or logging; drops silently on hit).
 * 3. Hard Gate 2 — 3-Layer Anti-Repeat (exact + BM25 + topic cooldown).
 * 4. Hard Gate 3 — Atomic Round Preemption (aborts immediately if user interacted during generation).
 * 5. Commit-on-Delivery Accounting (writes anti-repeat ledger & increments unanswered streak ONLY on success).
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FileWriteQueue, readFileSafe, type AuxiliaryModelClient } from 'companion-runtime';
import type { DesktopTransitionEvent } from 'companion-context';
import type { ExpressionGuard } from 'companion-expression';
import type { MemoryEngine } from 'companion-memory';
import { AntiRepeatLedger } from './anti-repeat.ts';
import {
  aiSceneCacheKey,
  classifyScene,
  classifyUnknownAppWithAi,
  FocusSignalBus,
  sanitizeSceneRules,
  type ActivityScene,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
  type SceneAppRule,
  type SceneAssessment,
} from './scene.ts';

export interface ProactiveConfig {
  /** Master on/off toggle for proactive emotional outreach. */
  enabled: boolean;
  /** Privacy mode: when true, NEVER reads foreground window / screen context (memory & promises still work). */
  privacyMode: boolean;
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
  /** Quiet hours start (0-23, local time). */
  quietStartHour: number;
  /** Quiet hours end (0-23, local time). */
  quietEndHour: number;
  /** Enable gentle startup greeting once per app launch. */
  startupGreeting: boolean;
  /** Enable gentle break reminder after continuous activity. */
  breakReminder: boolean;
  /** Minutes of continuous activity before suggesting a short break. */
  breakMinutes: number;
  /** When true, indefinitely defer all proactive outreach when keyboard + mouse + gamepad are idle >= `afkMinutes`. */
  afkDeferEnabled: boolean;
  /** Idle threshold (minutes) before entering `away` (infinite deferral). */
  afkMinutes: number;
  /** Enable 4-state scene awareness (distinguishing games/entertainment vs deep work vs casual vs away). */
  sceneAwareEnabled: boolean;
  /** Allow speaking during games/entertainment (including fullscreen games) with accelerated companion pacing. */
  gameCompanionEnabled: boolean;
  /** Attach recent screen video/screenshot directly on game-companion outreach when `world:screen-vision` is active. */
  attachVisual: boolean;
  /** Cooldown multiplier applied in `entertainment_game` mode (0.15–1.0). */
  gameCooldownMultiplier: number;
  /** Minimum cooldown floor (minutes) in game companion mode so outreach stays lively without spamming. */
  gameMinIntervalMinutes: number;
  /** Automatically suppress proactive outreach during `deep_work` (IDEs, office, meetings, Pomodoro focus). */
  workQuietEnabled: boolean;
  /** Sliding window (seconds) used to gauge input activity intensity. */
  intensityWindowSeconds: number;
  /** Optional lightweight `recognition` AI classification + 6h cache for unknown desktop apps. */
  aiSceneClassifierEnabled: boolean;
  /** Allow desktop state transitions (focus ended, game ended, return from away, late night) to trigger natural check-ins. */
  transitionTriggersEnabled: boolean;
  /** User-configured app/window classification rules (highest priority after AFK and plugin focus locks). */
  sceneRules: SceneAppRule[];
}

export function defaultProactiveConfig(): ProactiveConfig {
  return {
    enabled: true,
    privacyMode: false,
    intervalMinutes: 45,
    naturalRhythm: true,
    naturalRhythmMinMultiplier: 0.75,
    naturalRhythmMaxMultiplier: 1.3,
    recoveryBufferEnabled: true,
    recoveryBufferMinSeconds: 30,
    recoveryBufferMaxSeconds: 150,
    quietStartHour: 23,
    quietEndHour: 8,
    startupGreeting: true,
    breakReminder: true,
    breakMinutes: 90,
    afkDeferEnabled: true,
    afkMinutes: 3,
    sceneAwareEnabled: true,
    gameCompanionEnabled: true,
    attachVisual: true,
    gameCooldownMultiplier: 0.4,
    gameMinIntervalMinutes: 8,
    workQuietEnabled: true,
    intensityWindowSeconds: 30,
    aiSceneClassifierEnabled: false,
    transitionTriggersEnabled: true,
    sceneRules: [],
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
  | 'blocked_directive'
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
  directiveHitCount?: number;
  scene?: ActivityScene;
}

export interface ProactiveCandidate {
  kind: 'startup_greeting' | 'pinned_followup' | 'break_reminder' | 'gentle_checkin' | 'game_companion' | 'desktop_transition';
  topicKey: string;
  /** Topic cooldown used consistently by BOTH `selectCandidate` and Hard Gate 2 (`undefined` = ledger 12h default). */
  topicCooldownMs?: number;
  angle?: string;
  contextHint: string;
}

export type DeliverResult = boolean | 'queued';

export interface ProactiveDeliveryPayload {
  kind: ProactiveCandidate['kind'];
  topicKey: string;
  /** Objective situation + memory cue handed directly to the main model so it composes its own speech. */
  contextHint: string;
  scene: SceneAssessment;
  angle?: string;
}

export interface ProactiveEngineDeps {
  dir: string;
  /** Optional static memory engine (or use `getMemory` for dynamic World toggling). */
  memory?: MemoryEngine | null;
  /** Optional dynamic getter for `MemoryEngine` (returns null when memory World is disabled). */
  getMemory?: () => MemoryEngine | null;
  /** Optional static expression guard (or use `getExpression` for dynamic World toggling). */
  expression?: ExpressionGuard | null;
  /** Optional dynamic getter for `ExpressionGuard` (returns null when expression World is disabled). */
  getExpression?: () => ExpressionGuard | null;
  /** Optional global privacy mode reader; when supplied, overrides local `config.privacyMode`. */
  isPrivacyMode?: () => boolean;
  /** Optional SSOT AFK policy reader (overrides local `config.afkDeferEnabled` / `config.afkMinutes`). */
  getAfkPolicy?: () => { afkDeferEnabled: boolean; afkMinutes: number };
  /** Optional SSOT scene rules reader (overrides local `config.sceneRules`). */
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
  /** Optional desktop activity snapshot reader — called ONLY when `privacyMode === false`. */
  readActivitySummary?: () => string | null;
  /** Optional structured foreground window sensor (respects `includeTitle = !privacyMode`). */
  readForegroundWindow?: (includeTitle: boolean) => ForegroundWindowInfo;
  /** Optional full input activity sensor (keyboard + mouse + gamepad + intensity). */
  readInputActivity?: (windowSec: number) => InputActivitySnapshot;
  /** Optional check returning true when a fullscreen app/game is currently focused (fallback when `readForegroundWindow` is absent). */
  isFullscreenActive?: () => boolean;
  /** Optional OS keyboard/mouse idle duration in ms (fallback when `readInputActivity` is absent). */
  getSystemIdleMs?: () => number | null;
  /** Optional check returning true when the user is actively speaking into the mic (blocks even in game companion mode). */
  isVoiceActive?: () => boolean;
  /** Optional check returning true when the user is currently typing or speaking into the mic (suppresses outreach in casual mode). */
  isUserBusy?: () => boolean;
  /** Optional external plugin FocusSignal bus (defaults to a fresh internal bus). */
  focusBus?: FocusSignalBus;
  /** When false, defers FocusSignalBus subscription until `attachFocusBus()` is called on World start. */
  autoAttachFocusBus?: boolean;
  now?: () => number;
  /** Optional PRNG returning [0, 1) for deterministic tests (defaults to `Math.random`). */
  random?: () => number;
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

/** Checks whether local hour falls inside `[startHour, endHour)` (supports midnight wrap like 23..8). */
export function isWithinQuietHours(hour: number, startHour: number, endHour: number): boolean {
  if (startHour === endHour) return false;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

export class ProactiveEngine {
  private readonly cfgFile: string;
  private readonly writer = new FileWriteQueue();
  private configLoadBlocked = false;
  private saveChain: Promise<void> = Promise.resolve();
  private config: ProactiveConfig;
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
  /** Per-topic cooldown after Hard Gate 1/2 rejection so a directive-blocked pin doesn't starve or burn tokens. */
  private readonly rejectedUntilByTopic = new Map<string, number>();
  private pendingDelivery: { candidate: ProactiveCandidate; contextHint: string; queuedAt: number; confirmed?: boolean } | null = null;

  constructor(private readonly deps: ProactiveEngineDeps) {
    mkdirSync(deps.dir, { recursive: true });
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.cfgFile = join(deps.dir, 'proactive_config.json');
    this.config = this.loadConfig();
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
      return { ...base, sceneRules: base.sceneRules.map((r) => ({ ...r })) };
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

    return {
      ...base,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch.privacyMode === 'boolean' ? { privacyMode: patch.privacyMode } : {}),
      ...(typeof patch.naturalRhythm === 'boolean' ? { naturalRhythm: patch.naturalRhythm } : {}),
      ...(typeof patch.recoveryBufferEnabled === 'boolean' ? { recoveryBufferEnabled: patch.recoveryBufferEnabled } : {}),
      ...(typeof patch.startupGreeting === 'boolean' ? { startupGreeting: patch.startupGreeting } : {}),
      ...(typeof patch.breakReminder === 'boolean' ? { breakReminder: patch.breakReminder } : {}),
      ...(typeof patch.afkDeferEnabled === 'boolean' ? { afkDeferEnabled: patch.afkDeferEnabled } : {}),
      ...(typeof patch.sceneAwareEnabled === 'boolean' ? { sceneAwareEnabled: patch.sceneAwareEnabled } : {}),
      ...(typeof patch.gameCompanionEnabled === 'boolean' ? { gameCompanionEnabled: patch.gameCompanionEnabled } : {}),
      ...(typeof patch.attachVisual === 'boolean' ? { attachVisual: patch.attachVisual } : {}),
      ...(typeof patch.workQuietEnabled === 'boolean' ? { workQuietEnabled: patch.workQuietEnabled } : {}),
      ...(typeof patch.aiSceneClassifierEnabled === 'boolean' ? { aiSceneClassifierEnabled: patch.aiSceneClassifierEnabled } : {}),
      ...(typeof patch.transitionTriggersEnabled === 'boolean' ? { transitionTriggersEnabled: patch.transitionTriggersEnabled } : {}),
      intervalMinutes: clampInt(patch.intervalMinutes, 5, 480, base.intervalMinutes),
      naturalRhythmMinMultiplier: rhythmMin,
      naturalRhythmMaxMultiplier: rhythmMax,
      recoveryBufferMinSeconds: recMin,
      recoveryBufferMaxSeconds: recMax,
      breakMinutes: clampInt(patch.breakMinutes, 20, 360, base.breakMinutes),
      quietStartHour: clampInt(patch.quietStartHour, 0, 23, base.quietStartHour),
      quietEndHour: clampInt(patch.quietEndHour, 0, 23, base.quietEndHour),
      afkMinutes: clampInt(patch.afkMinutes, 1, 60, base.afkMinutes),
      gameCooldownMultiplier: clampFloat(patch.gameCooldownMultiplier, 0.15, 1, base.gameCooldownMultiplier),
      gameMinIntervalMinutes: clampInt(patch.gameMinIntervalMinutes, 2, 60, base.gameMinIntervalMinutes),
      intensityWindowSeconds: clampInt(patch.intensityWindowSeconds, 10, 120, base.intensityWindowSeconds),
      sceneRules: patch.sceneRules !== undefined ? sanitizeSceneRules(patch.sceneRules) : base.sceneRules.map((r) => ({ ...r })),
    };
  }

  private loadConfig(): ProactiveConfig {
    const def = defaultProactiveConfig();
    try {
      const res = readFileSafe(this.cfgFile);
      if (res.readError) {
        this.configLoadBlocked = true;
        console.error('[companion-proactive] startup read error for proactive_config.json; blocking overwrite:', res.readError instanceof Error ? res.readError.message : String(res.readError));
        return def;
      }
      if (!res.exists || res.content === null) return def;
      const parsed = JSON.parse(res.content) as Partial<ProactiveConfig>;
      return this.sanitizeConfig(def, parsed);
    } catch (err) {
      this.configLoadBlocked = true;
      console.error('[companion-proactive] failed to parse proactive_config.json; blocking overwrite:', err instanceof Error ? err.message : String(err));
      return def;
    }
  }

  isConfigLoadBlocked(): boolean {
    return this.configLoadBlocked;
  }

  getConfig(): ProactiveConfig {
    return {
      ...this.config,
      sceneRules: this.config.sceneRules.map((r) => ({ ...r })),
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
    const prev = this.config;
    const next = this.sanitizeConfig(this.config, patch);
    if (this.configLoadBlocked) {
      console.error('[companion-proactive] refused to overwrite proactive_config.json because startup read failed');
      return this.getConfig();
    }
    void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`).catch(() => {});
    this.config = next;
    this.applyConfigSideEffects(prev, next);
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

  /** Serialized, rollback-safe persistence for RPC saves (throws when startup read failed or disk write fails). */
  saveConfig(patch: Partial<ProactiveConfig>): Promise<ProactiveConfig> {
    const run = this.saveChain.then(async () => {
      if (this.configLoadBlocked) {
        throw new Error('主动陪伴配置文件启动读取失败，已阻止覆盖以保护原有数据');
      }
      const prev = this.config;
      const prevRecoveryHoldUntil = this.recoveryHoldUntil;
      const prevJitterFactor = this.cycleJitterFactor;
      const next = this.sanitizeConfig(this.config, patch);
      const mark = this.writer.markSeq();
      this.config = next;
      this.applyConfigSideEffects(prev, next);
      void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`).catch(() => {});
      try {
        await this.writer.flushStrictSince(mark);
        return this.getConfig();
      } catch (err) {
        this.config = prev;
        this.recoveryHoldUntil = prevRecoveryHoldUntil;
        this.cycleJitterFactor = prevJitterFactor;
        const rbMark = this.writer.markSeq();
        void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(prev, null, 2)}\n`).catch(() => {});
        await this.writer.flushStrictSince(rbMark).catch(() => {});
        throw err;
      }
    });
    this.saveChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Flushes pending async config & ledger writes to disk (non-throwing, for shutdown). */
  async flush(): Promise<void> {
    await Promise.all([this.writer.flush(), this.ledger.flush()]);
  }

  /** Flushes pending disk writes and rejects if any write failed (for explicit user config saves). */
  async flushStrict(): Promise<void> {
    await Promise.all([this.writer.flushStrict(), this.ledger.flushStrict()]);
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

  private currentMemory(): MemoryEngine | null {
    return this.deps.getMemory ? this.deps.getMemory() : (this.deps.memory ?? null);
  }

  private currentExpression(): ExpressionGuard | null {
    return this.deps.getExpression ? this.deps.getExpression() : (this.deps.expression ?? null);
  }

  private isPrivacyActive(): boolean {
    return this.deps.isPrivacyMode ? this.deps.isPrivacyMode() : this.config.privacyMode;
  }

  private effectiveAfkPolicy(): { afkDeferEnabled: boolean; afkMinutes: number } {
    return this.deps.getAfkPolicy
      ? this.deps.getAfkPolicy()
      : { afkDeferEnabled: this.config.afkDeferEnabled, afkMinutes: this.config.afkMinutes };
  }

  private effectiveSceneRules(): SceneAppRule[] {
    return this.deps.getSceneRules ? this.deps.getSceneRules() : this.config.sceneRules;
  }

  /** Validates final speech text before display on a proactive turn (enforces user directives + 3-layer anti-repeat). */
  validateOutboundSpeech(text: string): { ok: true } | { ok: false; reason: 'blocked_directive' | 'blocked_anti_repeat' } {
    const nowMs = this.now();
    const expr = this.currentExpression();
    if (expr && expr.checkProactiveDirectives(text, nowMs).blocked) {
      const topicKey = this.pendingDelivery?.candidate.topicKey;
      if (topicKey) {
        this.pruneRejectedTopics(nowMs);
        this.rejectedUntilByTopic.set(topicKey, nowMs + 2 * 3600_000);
      }
      return { ok: false, reason: 'blocked_directive' };
    }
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
    // If the user returned after >= 30 min idle, restart continuous-activity break counter
    if (cur - this.lastUserActivityAt >= 30 * 60_000) {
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
      return this.deps.readInputActivity(this.config.intensityWindowSeconds);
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
    if (isWithinQuietHours(new Date(nowMs).getHours(), this.config.quietStartHour, this.config.quietEndHour)) {
      return { ...base, kind: 'quiet_hours', remainingMs: 0 };
    }
    if (this.deps.canDeliver && !this.deps.canDeliver()) {
      return { ...base, kind: 'delivery_unavailable', remainingMs: 0 };
    }

    if (this.config.sceneAwareEnabled) {
      if (scene.scene === 'deep_work' && this.config.workQuietEnabled) {
        return { ...base, kind: 'deep_work_quiet', remainingMs: 0 };
      }
      if (scene.scene === 'entertainment_game' && this.config.gameCompanionEnabled) {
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

  getStatus(): {
    config: ProactiveConfig;
    unansweredStreak: number;
    effectiveCooldownMinutes: number;
    countdown: ProactiveCountdownSnapshot;
    currentScene: SceneAssessment;
    recentOutreach: ReturnType<AntiRepeatLedger['getRecent']>;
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
          contextHint: `现在是${period}，刚打开应用不久。角度：${angle}。自然地打个简短招呼，不要说“好久不见”或客服腔。`,
        };
      }
      if (this.ledger.isTopicOnCooldown(greetKey, undefined, nowMs)) {
        this.greetingSentThisSession = true;
      }
    }

    // 2. Live Pinned Commitments / Upcoming Plans (honors explicit YYYY-MM-DD date in text if present, else expiresAt)
    const mem = this.currentMemory();
    const livePinned = mem ? mem.store.getLivePinned(nowMs) : [];
    const soonPin = livePinned.find((p) => {
      const pinKey = `pin:${p.id}`;
      if (this.isTopicRejected(pinKey, nowMs, force)) return false;
      const explicitDate = p.text.match(/\b(20\d{2}-\d{2}-\d{2})\b/)?.[1];
      let targetMs = Date.parse(p.expiresAt);
      if (explicitDate) {
        const parsedDay = Date.parse(`${explicitDate}T12:00:00`);
        if (Number.isFinite(parsedDay)) targetMs = parsedDay;
      }
      const rem = targetMs - nowMs;
      return rem >= -12 * 3600_000 && rem <= 48 * 3600_000 && !this.ledger.isTopicOnCooldown(pinKey, undefined, nowMs);
    });
    if (soonPin) {
      return {
        kind: 'pinned_followup',
        topicKey: `pin:${soonPin.id}`,
        contextHint: `常驻记忆中有一条临近事项/承诺（${soonPin.category}）：${soonPin.text}。顺口关心一下进展或轻声提醒。`,
      };
    }

    // 3. Gentle Break Reminder (stable topicKey with 3h cooldown — passed identically to Hard Gate 2!)
    const continuousMin = (nowMs - this.sessionStartAt) / 60_000;
    const breakCooldownMs = 3 * 3600_000;
    if (this.config.breakReminder && continuousMin >= this.config.breakMinutes) {
      if (!this.isTopicRejected('break:reminder', nowMs, force) && !this.ledger.isTopicOnCooldown('break:reminder', breakCooldownMs, nowMs)) {
        return {
          kind: 'break_reminder',
          topicKey: 'break:reminder',
          topicCooldownMs: breakCooldownMs,
          contextHint: `对方已经在电脑前连续待了大约 ${Math.round(continuousMin)} 分钟。用自然、不唠叨的语气提醒活动一下或喝口水。`,
        };
      }
    }

    // 3.5 Game / Entertainment Companion Check-in (verifiable sensor signals only; zero speculative narration)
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
        const paceNote = scene.intensity === 'intense'
          ? '说一句很短、轻快、不打断操作节奏的话。'
          : '顺口搭一句简短轻松的话，不要说教、不要催休息。';
        return {
          kind: 'game_companion',
          topicKey: 'companion:game',
          topicCooldownMs: gameCooldownMs,
          contextHint: `当前可观测状态：${signals.join('，')}。${paceNote}`,
        };
      }
    }

    // 4. Gentle Check-in (reads activity summary & recent timeline ONLY when privacyMode === false; stable key with 2h cooldown unless forced)
    const checkinCooldown = force ? 0 : 2 * 3600_000;
    const privacy = this.isPrivacyActive();
    const activity = privacy ? null : (this.deps.readActivitySummary?.() ?? null);
    const timeline = privacy ? null : (this.deps.readTimelineSummary?.() ?? null);
    if ((activity || timeline || force) && !this.isTopicRejected('checkin:gentle', nowMs, force) && !this.ledger.isTopicOnCooldown('checkin:gentle', checkinCooldown, nowMs)) {
      const ctxParts: string[] = [];
      if (activity) ctxParts.push(`对方此刻桌面活动简述：${activity}`);
      if (timeline) ctxParts.push(`近期轨迹：\n${timeline}`);
      return {
        kind: 'gentle_checkin',
        topicKey: 'checkin:gentle',
        topicCooldownMs: checkinCooldown,
        contextHint: ctxParts.length > 0
          ? `${ctxParts.join('\n')}。轻轻搭一句自然的话，不打扰也不要查户口。`
          : '空闲时间轻轻问候一句或找个轻松简短的小话题。',
      };
    }

    // Fallback check-in using durable persona/reflections even in privacy mode (read-only so lastRenderedIds is untouched)
    const rendered = mem ? mem.renderPrefixReadOnly(nowMs) : '';
    if (rendered && !this.isTopicRejected('checkin:gentle', nowMs, force) && !this.ledger.isTopicOnCooldown('checkin:gentle', checkinCooldown, nowMs)) {
      return {
        kind: 'gentle_checkin',
        topicKey: 'checkin:gentle',
        topicCooldownMs: checkinCooldown,
        contextHint: '在空闲时基于你们过往的默契轻轻聊一句（一两句即可，不要说教）。',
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
      // HARD GATE 1 (pre-wake): Drop candidate topics whose own cue already hits a user directive before waking the main model
      const expr = this.currentExpression();
      const cueCheck = expr
        ? expr.checkProactiveDirectives(candidate.contextHint, this.now())
        : { blocked: false, hitCount: 0 };
      if (cueCheck.blocked) {
        if (!force) {
          const t = this.now();
          this.pruneRejectedTopics(t);
          this.rejectedUntilByTopic.set(candidate.topicKey, t + 2 * 3600_000);
          this.nextAttemptAt = t + 10 * 60_000;
        }
        return { ok: false, reasonCode: 'blocked_directive', directiveHitCount: cueCheck.hitCount, topicKey: candidate.topicKey, scene: scene.scene };
      }

      // HARD GATE 2 (pre-wake): Enforce candidate topic cooldown consistently before waking the main model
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
    if (isWithinQuietHours(new Date(nowMs).getHours(), this.config.quietStartHour, this.config.quietEndHour)) {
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
      if (scene.scene === 'entertainment_game' && this.config.gameCompanionEnabled) {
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
    contextParts.push('顺着这个自然节点轻声搭一句 1~2 句，不查户口不说教；若此刻不适合打扰请直接调用 end_turn。');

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
      // Sync AFK state: if the OS has been idle >= 15 min (away/overnight), reset continuous desk session timer
      const osIdleMs = inputSnap.idleMs;
      if (osIdleMs !== null && osIdleMs >= 15 * 60_000) {
        this.sessionStartAt = nowMs;
      }

      // 0a. Strict AFK infinite deferral (no keyboard, mouse, or gamepad activity >= afkMinutes)
      if (afk.afkDeferEnabled && scene.scene === 'away') {
        this.suppressedByScene = true;
        return { ok: false, reasonCode: 'user_away', scene: 'away' };
      }

      // 0b. Quiet hours gate BEFORE any optional AI scene classifier LLM call
      const hour = new Date(nowMs).getHours();
      if (isWithinQuietHours(hour, this.config.quietStartHour, this.config.quietEndHour)) {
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
        if (inputSnap.idleMs !== null && inputSnap.idleMs >= 15 * 60_000) {
          this.sessionStartAt = nowMs;
        }
        if (freshAfk.afkDeferEnabled && scene.scene === 'away') {
          this.suppressedByScene = true;
          return { ok: false, reasonCode: 'user_away', scene: 'away' };
        }
        if (isWithinQuietHours(new Date(nowMs).getHours(), this.config.quietStartHour, this.config.quietEndHour)) {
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
        if (scene.scene === 'entertainment_game' && this.config.gameCompanionEnabled) {
          // In game companion mode, allow fullscreen & intense gameplay; ONLY pause if user is actively speaking into mic
          if (this.deps.isVoiceActive?.()) {
            return { ok: false, reasonCode: 'user_busy', scene: scene.scene };
          }
        } else {
          // Unknown fullscreen app (not recognized as a game) or gameCompanion disabled -> respect fullscreen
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
