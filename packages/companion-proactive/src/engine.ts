/**
 * Unified Proactive Companion Engine.
 *
 * Single outer shell for both mutually exclusive drivers:
 * - `'decision'`: single global Decision Model + dual-scale frames + fast events + adaptive heartbeat
 *   + non-verbal pet micro-reactions (`react_only`) + multi-select `noul` context routing.
 * - `'rule'`: pure rule-based scheduler (active ONLY when no Decision Model is configured or when
 *   explicitly forced via `driverMode: 'rule'`).
 *
 * Shares ONE guardrails gate (privacy / sensitive window / quiet hours / temporary DND / away /
 * voice / busy / cooldown / hourly budget), ONE `engagementSeq` preemption counter, ONE
 * `AntiRepeatLedger`, and unconditional white-box logging into `DecisionLogStore`.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  isWithinQuietHours,
  SerializedJsonStore,
  type AuxiliaryModelClient,
  type CompanionGuardrailsReader,
  type HostPetDirector,
  type PetMoveIntent,
  type PetReactionVibe,
} from 'companion-runtime';
import type { DesktopTransitionEvent } from 'companion-context';
import { AntiRepeatLedger } from './anti-repeat.ts';
import {
  cloneProactiveConfig,
  defaultProactiveConfig,
  presetDefaults,
  sanitizeProactiveConfig,
  type CompanionActivityPreset,
  type ProactiveConfig,
  type ProactiveConfigPatch,
} from './config.ts';
import {
  runProactiveDecision,
  type AuthorizedContextSnapshotInput,
  type DecisionEvalSnapshot,
  type DecisionVisualChoice,
  type DualScaleFramesInput,
  type RoutableContextBlockId,
} from './decision-router.ts';
import { computeEffectiveCooldownMinutes, pickRuleCandidate } from './rule-fallback.ts';
import {
  classifyScene,
  FocusSignalBus,
  type ActivityScene,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
  type SceneAppRule,
  type SceneAssessment,
} from './scene.ts';
import { ProactiveTriggerBus, type ProactiveTriggerReason } from './trigger-bus.ts';

export { isWithinQuietHours };

export type ProactiveScenarioKind = 'startup_greeting' | 'break_reminder' | 'decision_companion' | 'gentle_checkin';
export type ProactiveDriverActive = 'decision' | 'rule';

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
  | 'delivery_failed'
  | 'reacted';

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
  kind: ProactiveCountdownKind;
  remainingMs: number;
  cooldownRemainingMs: number;
  effectiveCooldownMinutes: number;
  recoveryRemainingMs: number;
  backoffRemainingMs: number;
  computedAtMs: number;
}

export interface ProactiveOutcome {
  ok: boolean;
  reasonCode: ProactiveReasonCode;
  text?: string;
  topicKey?: string;
  scene?: ActivityScene;
}

export interface ProactiveCandidate {
  kind: ProactiveScenarioKind;
  topicKey: string;
  topicCooldownMs: number;
  contextHint: string;
  visualChoice?: DecisionVisualChoice;
  selectedBlocks?: RoutableContextBlockId[];
  dualScaleFrames?: DualScaleFramesInput | null;
  logId?: string;
  isTransition?: boolean;
  petMove?: PetMoveIntent;
  petVibe?: PetReactionVibe;
}

export interface ProactiveBudgetSnapshot {
  usedLastHour: number;
  limit: number;
  modelReady: boolean;
  visualAvailable: boolean;
  activeDriver: ProactiveDriverActive;
}

export interface MicroReactionRecord {
  at: string;
  move: string;
  vibe: string;
  reason: string;
}

export interface ProactiveEngineDeps {
  dir: string;
  client: AuxiliaryModelClient;
  guardrails?: CompanionGuardrailsReader;
  focusBus?: FocusSignalBus;
  petDirector?: () => HostPetDirector | null;
  readAuthorizedContext?: (nowMs: number) => Promise<AuthorizedContextSnapshotInput>;
  readRecentDialogue?: (limit: number, maxChars?: number) => string[];
  readDualScaleFrames?: (opts: {
    nowMs: number;
    longCount: number;
    shortCount: number;
    longSpanMinutes: number;
    dryRun?: boolean;
  }) => Promise<DualScaleFramesInput | null>;
  isScreenshotAvailable?: () => boolean;
  isRollingVideoEnabled?: () => boolean;
  isFullscreenActive?: () => boolean;
  getSystemIdleMs?: () => number | null;
  readForegroundWindow?: () => ForegroundWindowInfo;
  readInputActivity?: (windowSec: number, intenseThresholdPct?: number) => InputActivitySnapshot;
  getAfkPolicy?: () => { afkDeferEnabled: boolean; afkMinutes: number };
  getSceneRules?: () => SceneAppRule[];
  isVoiceActive?: () => boolean;
  isUserBusy?: () => boolean;
  canDeliver?: () => boolean;
  deliverCandidate: (candidate: ProactiveCandidate, scene: SceneAssessment, expectedSeq: number) => Promise<ProactiveOutcome>;
  now?: () => number;
  rng?: () => number;
}

const MAX_RECENT_REACTIONS = 12;
const HOT_CHAT_WINDOW_MS = 3 * 60_000;
const BACKOFF_MS = 90_000;

export class ProactiveEngine {
  readonly focusBus: FocusSignalBus;
  readonly antiRepeat: AntiRepeatLedger;
  private readonly cfgStore: SerializedJsonStore<ProactiveConfig>;
  private readonly triggerBus = new ProactiveTriggerBus();
  private readonly now: () => number;
  private readonly rng: () => number;
  private readonly launchedAt: number;
  private startupGreeted = false;
  private lastUserActivityAt: number;
  private lastProactiveAt = 0;
  private lastMicroReactionAt = 0;
  private unansweredStreak = 0;
  private inFlight = false;
  private nextAttemptAt = 0;
  private recoveryUntil = 0;
  private cycleJitterFactor = 1;
  private continuousActiveMs = 0;
  private awayAccumMs = 0;
  private lastTickAt: number;
  private prevScene: ActivityScene = 'casual';
  private engagementSeq = 0;
  private decisionCallTimestamps: number[] = [];
  private recentReactions: MicroReactionRecord[] = [];
  private lastDecisionEval: DecisionEvalSnapshot | null = null;
  private pendingTransition: DesktopTransitionEvent | null = null;
  private pendingProactiveTopic: { topicKey: string; topicCooldownMs: number } | null = null;
  private pendingQueuedUntil = 0;
  private lastLocalGateKey = '';

  constructor(private readonly deps: ProactiveEngineDeps) {
    this.now = deps.now ?? Date.now;
    this.rng = deps.rng ?? Math.random;
    this.focusBus = deps.focusBus ?? new FocusSignalBus();
    mkdirSync(deps.dir, { recursive: true });
    this.antiRepeat = new AntiRepeatLedger(deps.dir);
    this.cfgStore = new SerializedJsonStore<ProactiveConfig>({
      file: join(deps.dir, 'config.json'),
      label: 'companion-proactive',
      createDefault: () => defaultProactiveConfig(),
      parse: (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return { ok: false, error: 'non-object JSON in proactive/config.json' };
        }
        return { ok: true, value: sanitizeProactiveConfig(raw, defaultProactiveConfig()) };
      },
      serialize: (cfg) => `${JSON.stringify(cfg, null, 2)}\n`,
    });
    const t = this.now();
    this.launchedAt = t;
    this.lastUserActivityAt = t;
    this.lastTickAt = t;
    this.rollJitter();
  }

  private rollJitter(): void {
    const r = this.cfgStore.get().rule;
    const lo = r.naturalRhythmMinMultiplier;
    const hi = Math.max(lo, r.naturalRhythmMaxMultiplier);
    this.cycleJitterFactor = lo + this.rng() * (hi - lo);
  }

  getConfig(): ProactiveConfig {
    return cloneProactiveConfig(this.cfgStore.get());
  }

  isLoadBlocked(): boolean {
    return this.cfgStore.isLoadBlocked();
  }

  async saveConfig(patch: ProactiveConfigPatch): Promise<ProactiveConfig> {
    await this.cfgStore.transact((cur) => {
      const prev = cloneProactiveConfig(cur);
      let base: ProactiveConfig = cloneProactiveConfig(cur);
      if (patch.activityPreset && patch.activityPreset !== cur.activityPreset && !patch.decision && !patch.rule) {
        const pd = presetDefaults(patch.activityPreset);
        base = {
          ...base,
          activityPreset: patch.activityPreset,
          decision: { ...base.decision, ...pd.decision },
          rule: { ...base.rule, ...pd.rule },
        };
      }
      const merged = {
        ...base,
        ...patch,
        decision: { ...base.decision, ...(patch.decision ?? {}) },
        rule: { ...base.rule, ...(patch.rule ?? {}) },
      };
      const next = sanitizeProactiveConfig(merged, prev);
      Object.assign(cur, next);
      return {
        result: undefined,
        rollback: (live) => { Object.assign(live, prev); },
      };
    });
    this.rollJitter();
    if (!this.cfgStore.get().enabled) {
      this.triggerBus.clearPending();
    }
    return this.getConfig();
  }

  /** Applies a high-level preset immediately and persists it. */
  async applyPreset(preset: CompanionActivityPreset): Promise<ProactiveConfig> {
    const pd = presetDefaults(preset);
    return this.saveConfig({
      activityPreset: preset,
      decision: { ...pd.decision },
      rule: { ...pd.rule },
    });
  }

  flush(): Promise<void> {
    return Promise.all([this.cfgStore.flush(), this.antiRepeat.flush()]).then(() => undefined);
  }

  /** Resolves the single active driver — NEVER runs both simultaneously. */
  getActiveDriver(): ProactiveDriverActive {
    const cfg = this.cfgStore.get();
    if (cfg.driverMode === 'rule') return 'rule';
    return this.deps.client.hasDecisionModel() ? 'decision' : 'rule';
  }

  notifyUserActivity(at = this.now()): void {
    this.lastUserActivityAt = at;
    this.unansweredStreak = 0;
    this.engagementSeq += 1;
    this.nextAttemptAt = 0;
    this.lastLocalGateKey = '';
  }

  notifySpeechStart(at = this.now()): void {
    this.notifyUserActivity(at);
  }

  notifyTransition(ev: DesktopTransitionEvent): void {
    if (!this.cfgStore.get().enabled || this.isPrivacyActive()) return;
    this.pendingTransition = ev;
    if (ev.kind === 'long_focus_ended' || ev.kind === 'game_session_ended' || ev.kind === 'returned_from_away') {
      this.triggerBus.enqueue('window_switch', ev.summary, ev.at);
    }
  }

  notifyFastEvent(reason: ProactiveTriggerReason, summary: string, at = this.now()): void {
    if (!this.cfgStore.get().enabled || this.isPrivacyActive()) return;
    this.triggerBus.enqueue(reason, summary, at);
  }

  resetTransientOnGuardrails(): void {
    if (this.isPrivacyActive() || this.isQuietHoursNow(this.now())) {
      this.triggerBus.clearPending();
      this.engagementSeq += 1;
      this.lastLocalGateKey = '';
    }
  }

  private isPrivacyActive(): boolean {
    return this.deps.guardrails?.isPrivacyMode() === true;
  }

  private isQuietHoursNow(nowMs: number): boolean {
    if (this.deps.guardrails?.isQuietHours(nowMs)) return true;
    const tmp = (this.deps.guardrails as { getTemporaryDnd?: (ms?: number) => { active: boolean } } | undefined)?.getTemporaryDnd?.(nowMs);
    return tmp?.active === true;
  }

  private readWindowInfo(): ForegroundWindowInfo {
    return this.deps.readForegroundWindow?.() ?? {
      title: null,
      processName: null,
      processPath: null,
      fullscreen: this.deps.isFullscreenActive?.() === true,
      fullscreenKind: this.deps.isFullscreenActive?.() ? 'borderless' : 'none',
    };
  }

  private readInputSnapshot(): InputActivitySnapshot {
    const rule = this.cfgStore.get().rule;
    return this.deps.readInputActivity?.(rule.intensityWindowSeconds, rule.intenseThresholdPct) ?? {
      idleMs: this.deps.getSystemIdleMs?.() ?? null,
      keyboardMouseIdleMs: this.deps.getSystemIdleMs?.() ?? null,
      gamepadIdleMs: null,
      gamepadActive: false,
      intensity: 'low',
      activeTicksInWindow: 0,
      windowSec: rule.intensityWindowSeconds,
    };
  }

  private assessScene(nowMs: number): SceneAssessment {
    const afk = this.deps.getAfkPolicy?.() ?? { afkDeferEnabled: true, afkMinutes: 10 };
    return classifyScene({
      windowInfo: this.readWindowInfo(),
      input: this.readInputSnapshot(),
      afkDeferEnabled: afk.afkDeferEnabled,
      afkMinutes: afk.afkMinutes,
      privacyMode: this.isPrivacyActive(),
      rules: this.deps.getSceneRules?.() ?? [],
      focusLock: this.focusBus.getActiveLock(nowMs),
      nowMs,
    });
  }

  private pruneBudget(nowMs: number): void {
    const cutoff = nowMs - 3_600_000;
    this.decisionCallTimestamps = this.decisionCallTimestamps.filter((ts) => ts >= cutoff);
  }

  private logLocalGate(triggerReason: string, reason: string): void {
    const key = `${triggerReason}|${reason}|${this.lastUserActivityAt}|${this.lastProactiveAt}`;
    if (key === this.lastLocalGateKey) return;
    this.lastLocalGateKey = key;
    this.deps.client.decisionLog.record({
      source: 'proactive',
      triggerReason,
      stage: 'local_gate',
      outcome: 'blocked',
      reason,
    });
  }

  readRecentOutreachSummary(limit = 6): string[] {
    const speech = this.antiRepeat.getRecent(limit).map((r) => `[Proactive ${r.deliveredAt.slice(11, 19)}] ${r.text.slice(0, 80)}`);
    const reacts = this.recentReactions.slice(-Math.max(1, limit)).map((r) => `[Reaction ${r.at.slice(11, 19)}] ${r.vibe}/${r.move}`);
    return [...speech, ...reacts].slice(-limit);
  }

  /** Registers the topic key for an in-flight proactive turn awaiting LLM speech validation/commit. */
  recordPendingProactiveTopic(topicKey: string, topicCooldownMs: number): void {
    this.pendingProactiveTopic = { topicKey, topicCooldownMs };
  }

  /** Validates outbound proactive speech against the 3-layer AntiRepeatLedger. Returns a rejection reason or `null`. */
  validateProactiveSpeech(draftText: string, nowMs = this.now()): string | null {
    const pending = this.pendingProactiveTopic;
    if (!pending) return null;
    const res = this.antiRepeat.check(draftText, pending.topicKey, nowMs, pending.topicCooldownMs);
    if (res.allowed) return null;
    this.nextAttemptAt = nowMs + BACKOFF_MS;
    return res.reason === 'exact_repeat'
      ? 'This line repeats a recent proactive remark verbatim; rephrase it or stay silent.'
      : res.reason === 'bm25_similar'
        ? 'This line is too similar to a recent proactive remark; take a different angle or stay silent.'
        : 'This topic is still on cooldown; pick another topic or stay silent.';
  }

  /** Commits deferred state only when `pushDeferred`'s `render()` actually emits the proactive turn. */
  commitDeferredProactive(candidate: ProactiveCandidate, nowMs = this.now()): void {
    this.pendingQueuedUntil = 0;
    this.pendingProactiveTopic = { topicKey: candidate.topicKey, topicCooldownMs: candidate.topicCooldownMs };
    if (candidate.kind === 'startup_greeting') this.startupGreeted = true;
    if (candidate.isTransition) this.pendingTransition = null;
    this.lastProactiveAt = nowMs;
    this.unansweredStreak += 1;
    this.rollJitter();
    const director = this.deps.petDirector?.() ?? null;
    if (director && candidate.petMove && candidate.petMove !== 'stay') {
      try {
        void Promise.resolve(director.performReaction({ move: candidate.petMove, vibe: candidate.petVibe })).catch((err) => {
          console.warn('[companion-proactive] follow-up reaction failed:', err instanceof Error ? err.message : String(err));
        });
      } catch (err) {
        console.warn('[companion-proactive] follow-up reaction threw:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  /** Clears deferred waiting state and patches decision log when `render()` drops a queued proactive turn. */
  abortDeferredProactive(logId?: string, reason = 'preempted_before_render'): void {
    this.pendingQueuedUntil = 0;
    this.pendingProactiveTopic = null;
    if (logId) {
      this.deps.client.decisionLog.patch(logId, { outcome: 'blocked', reason });
    }
  }

  /** Commits actually delivered proactive speech into the AntiRepeatLedger and clears pending state. */
  commitProactiveSpeech(deliveredText: string, nowMs = this.now()): void {
    const pending = this.pendingProactiveTopic;
    if (!pending) return;
    this.pendingProactiveTopic = null;
    const clean = deliveredText.trim();
    if (!clean) return;
    this.antiRepeat.recordDelivered({
      text: clean,
      topicKey: pending.topicKey,
      deliveredAt: new Date(nowMs).toISOString(),
    });
  }

  /** Clears pending proactive topic at end of batch/turn (prevents stale topic blocking later user replies). */
  clearPendingProactive(): void {
    this.pendingProactiveTopic = null;
  }

  getBudgetStatus(nowMs = this.now()): ProactiveBudgetSnapshot {
    this.pruneBudget(nowMs);
    return {
      usedLastHour: this.decisionCallTimestamps.length,
      limit: this.cfgStore.get().decision.hourlyBudget,
      modelReady: this.deps.client.hasDecisionModel(),
      visualAvailable: Boolean(this.deps.isScreenshotAvailable?.() || this.deps.isRollingVideoEnabled?.()),
      activeDriver: this.getActiveDriver(),
    };
  }

  private computeCountdown(nowMs: number, scene: SceneAssessment): ProactiveCountdownSnapshot {
    const cfg = this.cfgStore.get();
    const effMin = computeEffectiveCooldownMinutes({
      rule: cfg.rule,
      scene: scene.scene,
      unansweredStreak: this.unansweredStreak,
      cycleJitterFactor: this.cycleJitterFactor,
    });
    const cooldownRem = Math.max(0, effMin * 60_000 - (nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt)));
    const recRem = Math.max(0, this.recoveryUntil - nowMs);
    const backoffRem = Math.max(0, this.nextAttemptAt - nowMs);
    const base = {
      cooldownRemainingMs: cooldownRem,
      effectiveCooldownMinutes: effMin,
      recoveryRemainingMs: recRem,
      backoffRemainingMs: backoffRem,
      computedAtMs: nowMs,
    };
    if (!cfg.enabled) return { ...base, kind: 'disabled', remainingMs: 0 };
    if (this.inFlight) return { ...base, kind: 'in_flight', remainingMs: 0 };
    if (this.isPrivacyActive() || this.isQuietHoursNow(nowMs)) return { ...base, kind: 'quiet_hours', remainingMs: 0 };
    if (scene.scene === 'away') return { ...base, kind: 'away', remainingMs: 0 };
    if (this.deps.canDeliver && !this.deps.canDeliver()) return { ...base, kind: 'delivery_unavailable', remainingMs: 0 };
    if (this.getActiveDriver() === 'decision') {
      if (backoffRem > 0) return { ...base, kind: 'backoff', remainingMs: backoffRem };
      const highActivity = scene.scene === 'entertainment_game' || this.deps.isFullscreenActive?.() === true;
      const hb = this.triggerBus.nextHeartbeatInMs(nowMs, highActivity, cfg.decision);
      return { ...base, kind: hb > 0 ? 'cooldown' : 'ready', remainingMs: hb };
    }
    if (cfg.rule.workQuietEnabled && scene.scene === 'deep_work') return { ...base, kind: 'deep_work_quiet', remainingMs: 0 };
    if (recRem > 0) return { ...base, kind: 'recovery_buffer', remainingMs: recRem };
    if (backoffRem > 0) return { ...base, kind: 'backoff', remainingMs: backoffRem };
    if (cfg.startupGreeting && !this.startupGreeted) {
      const warm = Math.max(0, 15_000 - (nowMs - this.launchedAt));
      return { ...base, kind: warm > 0 ? 'startup_warmup' : 'ready', remainingMs: warm };
    }
    return { ...base, kind: cooldownRem > 0 ? 'cooldown' : 'ready', remainingMs: cooldownRem };
  }

  /** Periodic tick (called every ~2–3s). Routes cleanly to the SINGLE active driver. */
  async tick(nowMs = this.now()): Promise<ProactiveOutcome | null> {
    const cfg = this.cfgStore.get();
    const dtMs = Math.max(0, Math.min(120_000, nowMs - this.lastTickAt));
    this.lastTickAt = nowMs;

    const scene = this.assessScene(nowMs);
    if (scene.scene === 'away') {
      this.awayAccumMs += dtMs;
      if (this.awayAccumMs >= cfg.breakResetAwayMinutes * 60_000) {
        this.continuousActiveMs = 0;
      }
    } else {
      if (this.prevScene === 'away' && cfg.rule.recoveryBufferEnabled) {
        const lo = cfg.rule.recoveryBufferMinSeconds * 1000;
        const hi = Math.max(lo, cfg.rule.recoveryBufferMaxSeconds * 1000);
        this.recoveryUntil = nowMs + lo + this.rng() * (hi - lo);
      }
      this.awayAccumMs = 0;
      this.continuousActiveMs += dtMs;
    }
    this.prevScene = scene.scene;

    if (!cfg.enabled) return null;
    if (this.inFlight || nowMs < this.pendingQueuedUntil) return null;
    if (this.isPrivacyActive() || this.isQuietHoursNow(nowMs)) {
      this.triggerBus.clearPending();
      return null;
    }
    if (scene.scene === 'away') return null;
    if (this.deps.isVoiceActive?.() || this.deps.isUserBusy?.()) return null;
    if (this.deps.canDeliver && !this.deps.canDeliver()) return null;
    if (nowMs < this.nextAttemptAt) return null;

    const driver = this.getActiveDriver();
    if (driver === 'decision') {
      return this.tickDecisionDriver(cfg, scene, nowMs);
    }
    return this.tickRuleDriver(cfg, scene, nowMs);
  }

  private async tickDecisionDriver(
    cfg: ProactiveConfig,
    scene: SceneAssessment,
    nowMs: number,
  ): Promise<ProactiveOutcome | null> {
    const highActivity = scene.scene === 'entertainment_game' || this.deps.isFullscreenActive?.() === true;
    const peeked = this.triggerBus.peekDue({ nowMs, highActivity, cfg: cfg.decision });
    if (!peeked) return null;
    const due = peeked.event;

    const sinceLastMs = nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt);
    if (sinceLastMs < cfg.decision.minSilenceSeconds * 1000) {
      this.logLocalGate(due.reason, 'min_silence');
      return null;
    }
    this.pruneBudget(nowMs);
    if (cfg.decision.hourlyBudget > 0 && this.decisionCallTimestamps.length >= cfg.decision.hourlyBudget) {
      this.logLocalGate(due.reason, 'budget_exhausted');
      return null;
    }
    this.triggerBus.consumeDue(peeked, nowMs);
    this.lastLocalGateKey = '';

    const expectedSeq = this.engagementSeq;
    this.inFlight = true;
    try {
      const frames = this.deps.readDualScaleFrames
        ? await this.deps.readDualScaleFrames({
          nowMs,
          longCount: cfg.decision.longFrameCount,
          shortCount: cfg.decision.shortFrameCount,
          longSpanMinutes: cfg.decision.longSpanMinutes,
          dryRun: false,
        })
        : null;

      if (this.engagementSeq !== expectedSeq || this.isPrivacyActive() || this.isQuietHoursNow(this.now())) {
        this.logLocalGate(due.reason, 'preempted_or_blocked');
        return { ok: false, reasonCode: 'preempted_by_user' };
      }

      const ctx = await (this.deps.readAuthorizedContext?.(nowMs) ?? Promise.resolve<AuthorizedContextSnapshotInput>({
        foreground: scene.title || scene.processName ? `[Foreground] ${scene.title ?? ''} ${scene.processName ? `(${scene.processName})` : ''}`.trim() : null,
        timeline: null,
        media: null,
        hardware: null,
        notifications: null,
        clipboard: null,
      }));
      const dialogue = this.deps.readRecentDialogue?.(18, 1800) ?? [];
      const outreach = this.readRecentOutreachSummary(6);
      const director = this.deps.petDirector?.() ?? null;
      const petState = director?.getState();
      const inHotChatWindow = nowMs - this.lastUserActivityAt <= HOT_CHAT_WINDOW_MS && this.lastProactiveAt > 0;

      const evalSnap = await runProactiveDecision({
        client: this.deps.client,
        cfg: cfg.decision,
        allowMicroReactions: cfg.allowMicroReactions,
        triggerReason: due.reason,
        triggerSummary: due.summary,
        ctx,
        recentDialogue: dialogue,
        recentOutreach: outreach,
        frames,
        sinceLastSec: Math.max(0, Math.round(sinceLastMs / 1000)),
        unansweredStreak: this.unansweredStreak,
        inHotChatWindow,
        canScreenshot: this.deps.isScreenshotAvailable?.() === true,
        canRecentVideo: this.deps.isRollingVideoEnabled?.() === true,
        petOnWindow: petState?.onWindowSurface === true,
        nowMs: this.now(),
      });
      if (evalSnap.logId) {
        this.decisionCallTimestamps.push(this.now());
      }
      this.lastDecisionEval = evalSnap;

      if (this.engagementSeq !== expectedSeq || this.isPrivacyActive() || this.isQuietHoursNow(this.now())) {
        if (evalSnap.logId) {
          this.deps.client.decisionLog.patch(evalSnap.logId, { outcome: 'blocked', reason: 'preempted_by_user' });
        }
        return { ok: false, reasonCode: 'preempted_by_user' };
      }

      if (evalSnap.action === 'react_only') {
        const reactCdMs = cfg.decision.microReactionCooldownSeconds * 1000;
        if (!cfg.allowMicroReactions || nowMs - this.lastMicroReactionAt < reactCdMs) {
          if (evalSnap.logId) {
            this.deps.client.decisionLog.patch(evalSnap.logId, { outcome: 'blocked', reason: 'micro_reaction_cooldown' });
          }
          return { ok: false, reasonCode: 'cooldown_active' };
        }
        if (director) {
          let res: { ok: boolean; reason?: string };
          try {
            res = await director.performReaction({ move: evalSnap.petMove, vibe: evalSnap.petVibe });
          } catch (err) {
            if (evalSnap.logId) {
              this.deps.client.decisionLog.patch(evalSnap.logId, {
                outcome: 'error',
                reason: 'director_error',
                error: err instanceof Error ? err.message : String(err),
              });
            }
            return { ok: false, reasonCode: 'delivery_failed' };
          }
          if (res.ok) {
            this.lastMicroReactionAt = this.now();
            this.recentReactions.push({
              at: new Date(this.lastMicroReactionAt).toISOString(),
              move: evalSnap.petMove ?? 'stay',
              vibe: evalSnap.petVibe ?? 'curious',
              reason: due.reason,
            });
            if (this.recentReactions.length > MAX_RECENT_REACTIONS) {
              this.recentReactions = this.recentReactions.slice(-MAX_RECENT_REACTIONS);
            }
            return { ok: true, reasonCode: 'reacted', scene: scene.scene };
          }
          if (evalSnap.logId) {
            this.deps.client.decisionLog.patch(evalSnap.logId, { outcome: 'blocked', reason: `react_skipped:${res.reason ?? 'unknown'}` });
          }
          return { ok: false, reasonCode: 'delivery_failed' };
        }
        if (evalSnap.logId) {
          this.deps.client.decisionLog.patch(evalSnap.logId, { outcome: 'blocked', reason: 'director_unavailable' });
        }
        return { ok: false, reasonCode: 'delivery_failed' };
      }

      if (evalSnap.action !== 'speak') {
        return { ok: false, reasonCode: 'no_candidate' };
      }

      const candidate: ProactiveCandidate = {
        kind: 'decision_companion',
        topicKey: `decision:${due.reason}:${Math.floor(nowMs / 600_000)}`,
        topicCooldownMs: 0,
        contextHint: [
          `Trigger: ${due.reason}${due.summary ? ` (${due.summary})` : ''}`,
          evalSnap.momentValue !== undefined ? `Value ${evalSnap.momentValue}/5 · Interrupt ${evalSnap.interruptCost}/5` : '',
        ].filter(Boolean).join(' · '),
        visualChoice: evalSnap.visualForMain ?? 'none',
        selectedBlocks: evalSnap.selectedBlocks ?? [],
        dualScaleFrames: frames,
        logId: evalSnap.logId,
        petMove: evalSnap.petMove,
        petVibe: evalSnap.petVibe,
      };
      const outcome = await this.deps.deliverCandidate(candidate, scene, expectedSeq);
      if (outcome.reasonCode === 'queued' && outcome.ok) {
        this.pendingQueuedUntil = this.now() + 15_000;
      } else if (outcome.ok) {
        this.lastProactiveAt = this.now();
        this.unansweredStreak += 1;
        this.rollJitter();
        if (outcome.text) {
          this.antiRepeat.recordDelivered({
            text: outcome.text,
            topicKey: candidate.topicKey,
            deliveredAt: new Date(this.lastProactiveAt).toISOString(),
          });
        }
        if (director && evalSnap.petMove && evalSnap.petMove !== 'stay') {
          try {
            void Promise.resolve(director.performReaction({ move: evalSnap.petMove, vibe: evalSnap.petVibe })).catch((err) => {
              console.warn('[companion-proactive] follow-up reaction failed:', err instanceof Error ? err.message : String(err));
            });
          } catch (err) {
            console.warn('[companion-proactive] follow-up reaction threw:', err instanceof Error ? err.message : String(err));
          }
        }
      } else {
        if (evalSnap.logId) {
          this.deps.client.decisionLog.patch(evalSnap.logId, { outcome: 'blocked', reason: outcome.reasonCode });
        }
        if (outcome.reasonCode === 'delivery_failed' || outcome.reasonCode === 'blocked_anti_repeat') {
          this.nextAttemptAt = this.now() + BACKOFF_MS;
        }
      }
      return outcome;
    } finally {
      this.inFlight = false;
    }
  }

  private async tickRuleDriver(
    cfg: ProactiveConfig,
    scene: SceneAssessment,
    nowMs: number,
  ): Promise<ProactiveOutcome | null> {
    if (cfg.rule.workQuietEnabled && scene.scene === 'deep_work') return null;
    if (nowMs < this.recoveryUntil) return null;

    const cand = pickRuleCandidate({
      cfg,
      scene,
      nowMs,
      launchedAt: this.launchedAt,
      startupGreeted: this.startupGreeted,
      continuousActiveMs: this.continuousActiveMs,
      lastUserActivityAt: this.lastUserActivityAt,
      lastProactiveAt: this.lastProactiveAt,
      unansweredStreak: this.unansweredStreak,
      cycleJitterFactor: this.cycleJitterFactor,
      pendingTransition: this.pendingTransition,
      isTopicOnCooldown: (k, cd, t) => this.antiRepeat.isTopicOnCooldown(k, cd, t),
    });
    if (!cand) return null;

    const expectedSeq = this.engagementSeq;
    this.inFlight = true;
    try {
      const candidate: ProactiveCandidate = {
        kind: cand.kind,
        topicKey: cand.topicKey,
        topicCooldownMs: cand.topicCooldownMs,
        contextHint: cand.contextHint,
        visualChoice: cfg.rule.visualMode === 'off' ? 'none' : cfg.rule.visualMode,
        isTransition: cand.isTransition,
      };
      const outcome = await this.deps.deliverCandidate(candidate, scene, expectedSeq);
      if (outcome.reasonCode === 'queued' && outcome.ok) {
        this.pendingQueuedUntil = this.now() + 15_000;
      } else if (outcome.ok) {
        if (cand.kind === 'startup_greeting') this.startupGreeted = true;
        if (cand.isTransition) this.pendingTransition = null;
        this.lastProactiveAt = this.now();
        this.unansweredStreak += 1;
        this.rollJitter();
        if (outcome.text) {
          this.antiRepeat.recordDelivered({
            text: outcome.text,
            topicKey: cand.topicKey,
            deliveredAt: new Date(this.lastProactiveAt).toISOString(),
          });
        }
      } else if (outcome.reasonCode === 'delivery_failed' || outcome.reasonCode === 'blocked_anti_repeat') {
        this.nextAttemptAt = this.now() + BACKOFF_MS;
      }
      return outcome;
    } finally {
      this.inFlight = false;
    }
  }

  /** Manual dry-run preview from the UI ("立刻试看当前屏幕") — burns zero hourly budget and never speaks. */
  async previewDecisionNow(signal?: AbortSignal): Promise<DecisionEvalSnapshot> {
    const nowMs = this.now();
    const cfg = this.cfgStore.get();
    if (this.isPrivacyActive()) {
      return {
        at: new Date(nowMs).toISOString(),
        triggerReason: 'manual_preview',
        action: 'silent',
        reason: 'privacy_mode',
        longFrameCount: 0,
        shortFrameCount: 0,
        visualDelta: 0,
        dryRun: true,
      };
    }
    if (!this.deps.client.hasDecisionModel()) {
      this.deps.client.decisionLog.record({
        source: 'diagnostic',
        triggerReason: 'manual_preview',
        stage: 'local_gate',
        outcome: 'blocked',
        reason: 'no_decision_model',
      });
      return {
        at: new Date(nowMs).toISOString(),
        triggerReason: 'manual_preview',
        action: 'silent',
        reason: 'no_decision_model',
        longFrameCount: 0,
        shortFrameCount: 0,
        visualDelta: 0,
        dryRun: true,
      };
    }
    const frames = this.deps.readDualScaleFrames
      ? await this.deps.readDualScaleFrames({
        nowMs,
        longCount: cfg.decision.longFrameCount,
        shortCount: cfg.decision.shortFrameCount,
        longSpanMinutes: cfg.decision.longSpanMinutes,
        dryRun: true,
      })
      : null;
    const ctx = await (this.deps.readAuthorizedContext?.(nowMs) ?? Promise.resolve<AuthorizedContextSnapshotInput>({
      foreground: null,
      timeline: null,
      media: null,
      hardware: null,
      notifications: null,
      clipboard: null,
    }));
    const snap = await runProactiveDecision({
      client: this.deps.client,
      cfg: cfg.decision,
      allowMicroReactions: cfg.allowMicroReactions,
      triggerReason: 'manual_preview',
      triggerSummary: 'Manual screen inspection preview',
      ctx,
      recentDialogue: this.deps.readRecentDialogue?.(18, 1800) ?? [],
      recentOutreach: this.readRecentOutreachSummary(6),
      frames,
      sinceLastSec: Math.max(0, Math.round((nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt)) / 1000)),
      unansweredStreak: this.unansweredStreak,
      inHotChatWindow: false,
      canScreenshot: this.deps.isScreenshotAvailable?.() === true,
      canRecentVideo: this.deps.isRollingVideoEnabled?.() === true,
      petOnWindow: this.deps.petDirector?.()?.getState().onWindowSurface === true,
      nowMs,
      dryRun: true,
      signal,
    });
    this.lastDecisionEval = snap;
    return snap;
  }

  getStatus() {
    const nowMs = this.now();
    const scene = this.assessScene(nowMs);
    const countdown = this.computeCountdown(nowMs, scene);
    return {
      config: this.getConfig(),
      activeDriver: this.getActiveDriver(),
      unansweredStreak: this.unansweredStreak,
      effectiveCooldownMinutes: countdown.effectiveCooldownMinutes,
      countdown,
      currentScene: scene,
      recentOutreach: this.antiRepeat.getRecent(20),
      recentReactions: this.recentReactions.slice(-12),
      budget: this.getBudgetStatus(nowMs),
      lastDecisionEval: this.lastDecisionEval,
      loadBlocked: this.isLoadBlocked(),
    };
  }
}
