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
  type AuthorizedContextBlockInput,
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

export type ProactiveScenarioKind = 'startup_greeting' | 'break_reminder' | 'decision_companion' | 'gentle_checkin' | 'companion_wait';
export type ProactiveDriverActive = 'decision' | 'rule';

export type ProactiveReasonCode =
  | 'delivered'
  | 'queued'
  | 'disabled'
  | 'quiet_hours'
  | 'user_away'
  | 'fullscreen_active'
  | 'user_busy'
  | 'cooldown_active'
  | 'in_flight'
  | 'no_candidate'
  | 'preempted_by_user'
  | 'delivery_failed'
  | 'reacted';

export type ProactiveCountdownKind =
  | 'disabled'
  | 'paused'
  | 'in_flight'
  | 'away'
  | 'quiet_hours'
  | 'delivery_unavailable'
  | 'fullscreen_active'
  | 'user_busy'
  | 'backoff'
  | 'cooldown'
  | 'startup_warmup'
  | 'ready';

export interface ProactiveCountdownSnapshot {
  kind: ProactiveCountdownKind;
  remainingMs: number;
  cooldownRemainingMs: number;
  effectiveCooldownMinutes: number;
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
  authorizedContext?: AuthorizedContextSnapshotInput;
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
  readActivePromises?: (nowMs: number) => string[];
  readDualScaleFrames?: (opts: {
    nowMs: number;
    longCount: number;
    shortCount: number;
    longSpanMinutes: number;
    dryRun?: boolean;
  }) => Promise<DualScaleFramesInput | null>;
  isScreenshotAvailable?: () => boolean;
  isRollingVideoEnabled?: () => boolean;
  getVideoDurationSec?: () => number;
  getInputIntensityPolicy?: () => { intensityWindowSeconds: number; intenseThresholdPct: number };
  mainModelAcceptsImage?: () => boolean;
  mainModelAcceptsVideo?: () => boolean;
  isFullscreenActive?: () => boolean;
  getSystemIdleMs?: () => number | null;
  isUserAway?: () => boolean | undefined;
  readForegroundWindow?: () => ForegroundWindowInfo;
  readInputActivity?: (windowSec: number, intenseThresholdPct?: number) => InputActivitySnapshot;
  getAfkPolicy?: () => {
    afkDeferEnabled: boolean;
    afkMinutes: number;
    afkVideoExtendEnabled?: boolean;
    afkVideoMinutes?: number;
  };
  readVideoActivity?: () => { displayKeepAwake?: boolean; mediaPlaying?: boolean; sessionLocked?: boolean };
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
const DISMISS_COOLDOWN_MS = 45_000;
const BREAK_RETRY_COOLDOWN_MS = 10 * 60_000;
const PENDING_QUEUED_SAFETY_MS = 60_000;
const PENDING_TURN_SAFETY_MS = 180_000;

function formatLocalClock(nowMs: number): string {
  const d = new Date(nowMs);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${days[d.getDay()]} ${hh}:${mm}`;
}

function formatRelativeAge(tsMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.round((nowMs - tsMs) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.round(min / 60)}h ago`;
}

export class ProactiveEngine {
  readonly focusBus: FocusSignalBus;
  readonly antiRepeat: AntiRepeatLedger;
  private readonly cfgStore: SerializedJsonStore<ProactiveConfig>;
  private readonly triggerBus = new ProactiveTriggerBus();
  private readonly now: () => number;
  private readonly rng: () => number;
  private readonly launchedAt: number;
  private startupGreeted = false;
  private startupGreetingAttempted = false;
  private lastBreakAttemptAt = 0;
  private lastUserActivityAt: number;
  private lastRealChatAt = 0;
  private lastProactiveAt = 0;
  private lastMicroReactionAt = 0;
  private inFlight = false;
  private nextAttemptAt = 0;
  private pausedUntilMs = 0;
  private pauseReason: string | null = null;
  private onPauseCallback: (() => void) | null = null;
  private cycleJitterFactor = 1;
  private continuousActiveMs = 0;
  private awayAccumMs = 0;
  private lastTickAt: number;
  private engagementSeq = 0;
  private decisionCallTimestamps: number[] = [];
  private recentReactions: MicroReactionRecord[] = [];
  private lastDecisionEval: DecisionEvalSnapshot | null = null;
  private pendingTransition: DesktopTransitionEvent | null = null;
  private pendingProactiveTopic: { topicKey: string; topicCooldownMs: number } | null = null;
  private pendingProactiveTurn: { candidate: ProactiveCandidate; deliveredAt: number; spoke: boolean } | null = null;
  private pendingQueued = false;
  private pendingQueuedSetAt = 0;
  private lastLocalGateKey = '';
  private lastInjectedClipboardKey = '';

  private clipboardKey(clip: AuthorizedContextBlockInput | null | undefined): string {
    return clip ? `${clip.updatedAt}|${clip.text}` : '';
  }

  private filterAlreadyInjectedClipboard(ctx: AuthorizedContextSnapshotInput): AuthorizedContextSnapshotInput {
    return ctx.clipboard && this.clipboardKey(ctx.clipboard) === this.lastInjectedClipboardKey
      ? { ...ctx, clipboard: null }
      : ctx;
  }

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

  private isDecisionConfigured(): boolean {
    const c = this.deps.client as Partial<AuxiliaryModelClient>;
    return typeof c.isDecisionConfigured === 'function'
      ? c.isDecisionConfigured()
      : Boolean(c.hasDecisionModel?.());
  }

  private isDecisionCircuitOpen(): boolean {
    const c = this.deps.client as Partial<AuxiliaryModelClient>;
    return typeof c.isDecisionCircuitOpen === 'function' ? c.isDecisionCircuitOpen() : false;
  }

  /** Resolves the single active driver — NEVER runs both simultaneously or flips to rule on transient breaker trips. */
  getActiveDriver(): ProactiveDriverActive {
    const cfg = this.cfgStore.get();
    if (cfg.driverMode === 'rule') return 'rule';
    return this.isDecisionConfigured() ? 'decision' : 'rule';
  }

  /** Registers a listener fired whenever `pauseProactive` activates (e.g., to cancel pending `companion_wait`). */
  setOnPauseCallback(cb: (() => void) | null): void {
    this.onPauseCallback = cb;
  }

  /** Pauses all proactive logic for `minutes` (clamped 1..1440); pass `<= 0` to resume immediately. */
  pauseProactive(minutes: number, reason?: string, nowMs = this.now()): {
    active: boolean;
    untilMs: number;
    remainingMs: number;
    reason: string | null;
  } {
    if (!Number.isFinite(minutes) || minutes <= 0) {
      this.pausedUntilMs = 0;
      this.pauseReason = null;
      this.lastLocalGateKey = '';
      return { active: false, untilMs: 0, remainingMs: 0, reason: null };
    }
    const clampedMin = Math.max(1, Math.min(1440, Math.round(minutes)));
    this.pausedUntilMs = nowMs + clampedMin * 60_000;
    this.pauseReason = typeof reason === 'string' && reason.trim() ? reason.replace(/\s+/g, ' ').trim().slice(0, 120) : null;
    this.triggerBus.clearPending();
    this.engagementSeq += 1;
    this.pendingQueued = false;
    this.lastLocalGateKey = '';
    try { this.onPauseCallback?.(); } catch { /* isolate callback failure */ }
    return this.getPauseState(nowMs);
  }

  isPausedByUser(nowMs = this.now()): boolean {
    if (this.pausedUntilMs <= 0) return false;
    if (nowMs >= this.pausedUntilMs) {
      this.pausedUntilMs = 0;
      this.pauseReason = null;
      return false;
    }
    return true;
  }

  getPauseState(nowMs = this.now()): {
    active: boolean;
    untilMs: number;
    remainingMs: number;
    reason: string | null;
  } {
    if (!this.isPausedByUser(nowMs)) {
      return { active: false, untilMs: 0, remainingMs: 0, reason: null };
    }
    const privacy = this.isPrivacyActive();
    return {
      active: true,
      untilMs: this.pausedUntilMs,
      remainingMs: Math.max(0, this.pausedUntilMs - nowMs),
      reason: privacy ? null : this.pauseReason,
    };
  }

  /** Returns true when a proactive evaluation, queued delivery, or active turn is in progress. */
  isTurnActive(): boolean {
    return this.inFlight || this.pendingQueued || Boolean(this.pendingProactiveTurn);
  }

  /** Registers a direct proactive turn (e.g., `companion_wait`) so silent exit tracking stays consistent. */
  registerDirectProactiveTurn(candidate: ProactiveCandidate, nowMs = this.now()): void {
    this.pendingQueued = false;
    this.pendingProactiveTopic = { topicKey: candidate.topicKey, topicCooldownMs: candidate.topicCooldownMs };
    this.pendingProactiveTurn = { candidate, deliveredAt: nowMs, spoke: false };
  }

  notifyUserActivity(at = this.now(), isRealChat = true): void {
    this.lastUserActivityAt = at;
    if (isRealChat) this.lastRealChatAt = at;
    this.engagementSeq += 1;
    this.nextAttemptAt = 0;
    this.lastLocalGateKey = '';
    this.pendingQueued = false;
    if (this.pendingProactiveTurn && !this.pendingProactiveTurn.spoke && this.pendingProactiveTurn.candidate.logId) {
      this.deps.client.decisionLog.patch(this.pendingProactiveTurn.candidate.logId, {
        outcome: 'blocked',
        reason: 'preempted_by_user',
      });
    }
    this.pendingProactiveTopic = null;
    this.pendingProactiveTurn = null;
    this.triggerBus.markDispatched(at);
  }

  /** Applies a short cooldown when the user skips a proactive bubble or dismisses an ask card. */
  notifyUserDismissed(at = this.now()): void {
    this.engagementSeq += 1;
    this.triggerBus.clearPending();
    this.nextAttemptAt = Math.max(this.nextAttemptAt, at + DISMISS_COOLDOWN_MS);
    this.lastLocalGateKey = '';
  }

  notifySpeechStart(at = this.now()): void {
    this.notifyUserActivity(at, true);
  }

  notifyTransition(ev: DesktopTransitionEvent): void {
    const cfg = this.cfgStore.get();
    if (!cfg.enabled || !cfg.transitionTriggersEnabled || this.isPrivacyActive()) return;
    this.pendingTransition = ev;
    if (
      ev.kind === 'long_focus_ended'
      || ev.kind === 'game_session_ended'
      || ev.kind === 'returned_from_away'
      || ev.kind === 'late_night_active'
    ) {
      this.triggerBus.enqueue(ev.kind, ev.summary, ev.at);
    }
  }

  notifyFastEvent(reason: ProactiveTriggerReason, summary: string, at = this.now()): void {
    if (!this.cfgStore.get().enabled || this.isPrivacyActive()) return;
    this.triggerBus.enqueue(reason, summary, at);
  }

  resetTransientOnGuardrails(): void {
    if (this.isPrivacyActive() || this.isQuietHoursNow(this.now())) {
      this.triggerBus.clearPending();
      if (this.isPrivacyActive()) {
        this.pendingTransition = null;
        this.lastInjectedClipboardKey = '';
      }
      this.engagementSeq += 1;
      this.lastLocalGateKey = '';
      this.pendingQueued = false;
    }
  }

  private isPrivacyActive(): boolean {
    return this.deps.guardrails?.isPrivacyMode() === true;
  }

  private isQuietHoursNow(nowMs: number): boolean {
    if (this.deps.guardrails?.isQuietHours(new Date(nowMs).getHours())) return true;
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
    const policy = this.deps.getInputIntensityPolicy?.() ?? { intensityWindowSeconds: 15, intenseThresholdPct: 75 };
    return this.deps.readInputActivity?.(policy.intensityWindowSeconds, policy.intenseThresholdPct) ?? {
      idleMs: this.deps.getSystemIdleMs?.() ?? null,
      keyboardMouseIdleMs: this.deps.getSystemIdleMs?.() ?? null,
      gamepadIdleMs: null,
      gamepadActive: false,
      intensity: 'low',
      activeTicksInWindow: 0,
      windowSec: policy.intensityWindowSeconds,
    };
  }

  private assessScene(nowMs: number): SceneAssessment {
    const afk = this.deps.getAfkPolicy?.() ?? { afkDeferEnabled: true, afkMinutes: 10 };
    const busLock = this.focusBus.getActiveLock(nowMs);
    const dnd = (this.deps.guardrails as { getTemporaryDnd?: (ms?: number) => { active: boolean; ownerId?: string; label?: string; expiresAtMs?: number } } | undefined)?.getTemporaryDnd?.(nowMs);
    const focusLock = busLock?.locked
      ? busLock
      : dnd?.active
        ? {
          locked: true,
          source: dnd.ownerId ?? 'host_dnd',
          label: dnd.label ?? 'Focus',
          expiresAtMs: dnd.expiresAtMs ?? (nowMs + 60_000),
        }
        : null;
    const privacy = this.isPrivacyActive();
    const externalAway = this.deps.isUserAway?.();
    if (typeof externalAway === 'boolean') {
      const res = classifyScene({
        windowInfo: this.readWindowInfo(),
        input: this.readInputSnapshot(),
        afkDeferEnabled: false,
        afkMinutes: afk.afkMinutes,
        privacyMode: privacy,
        rules: this.deps.getSceneRules?.() ?? [],
        focusLock,
        nowMs,
      });
      if (externalAway) {
        return {
          ...res,
          scene: 'away',
          source: 'afk',
          reason: res.idleMs !== null ? `idle ${Math.floor(res.idleMs / 60_000)}m` : 'away',
        };
      }
      return res;
    }
    const video = this.deps.readVideoActivity?.();
    return classifyScene({
      windowInfo: this.readWindowInfo(),
      input: this.readInputSnapshot(),
      afkDeferEnabled: afk.afkDeferEnabled,
      afkMinutes: afk.afkMinutes,
      afkVideoExtendEnabled: afk.afkVideoExtendEnabled,
      afkVideoMinutes: afk.afkVideoMinutes,
      displayKeepAwake: privacy ? false : video?.displayKeepAwake === true,
      mediaPlaying: privacy ? false : video?.mediaPlaying === true,
      sessionLocked: video?.sessionLocked === true,
      privacyMode: privacy,
      rules: this.deps.getSceneRules?.() ?? [],
      focusLock,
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
    if (this.isPrivacyActive()) return [];
    const nowMs = this.now();
    const items: Array<{ ms: number; line: string }> = [];
    for (const r of this.antiRepeat.getRecent(limit)) {
      const ms = Date.parse(r.deliveredAt) || nowMs;
      items.push({ ms, line: `[Proactive ${formatRelativeAge(ms, nowMs)}] ${r.text.slice(0, 80)}` });
    }
    for (const r of this.recentReactions.slice(-Math.max(1, limit))) {
      const ms = Date.parse(r.at) || nowMs;
      items.push({ ms, line: `[Reaction ${formatRelativeAge(ms, nowMs)}] ${r.vibe}/${r.move}` });
    }
    items.sort((a, b) => a.ms - b.ms);
    return items.slice(-limit).map((i) => i.line);
  }

  /** Returns current engagement/guardrail sequence so async delivery checks cannot bypass privacy/quiet bumps. */
  getEngagementSeq(): number {
    return this.engagementSeq;
  }

  /** Registers the topic key for an in-flight proactive turn awaiting commit. */
  recordPendingProactiveTopic(topicKey: string, topicCooldownMs: number): void {
    this.pendingProactiveTopic = { topicKey, topicCooldownMs };
  }

  /** Registers an emitted deferred proactive turn; final streak/startup/reaction commit happens only when the LLM actually speaks. */
  commitDeferredProactive(candidate: ProactiveCandidate, nowMs = this.now()): void {
    this.pendingQueued = false;
    this.pendingProactiveTopic = { topicKey: candidate.topicKey, topicCooldownMs: candidate.topicCooldownMs };
    this.pendingProactiveTurn = { candidate, deliveredAt: nowMs, spoke: false };
    if (candidate.selectedBlocks?.includes('os.clipboard') && candidate.authorizedContext?.clipboard) {
      this.lastInjectedClipboardKey = this.clipboardKey(candidate.authorizedContext.clipboard);
    }
  }

  /** Clears deferred waiting state and patches decision log when `render()` drops a queued proactive turn. */
  abortDeferredProactive(logId?: string, reason = 'preempted_before_render'): void {
    this.pendingQueued = false;
    this.pendingProactiveTopic = null;
    this.pendingProactiveTurn = null;
    if (logId) {
      this.deps.client.decisionLog.patch(logId, { outcome: 'blocked', reason });
    }
  }

  /** Commits actually delivered proactive speech into the AntiRepeatLedger (keeps topic active until turn end). */
  commitProactiveSpeech(deliveredText: string, nowMs = this.now()): void {
    const pending = this.pendingProactiveTopic;
    if (!pending) return;
    const clean = deliveredText.trim();
    if (!clean) return;
    this.antiRepeat.recordDelivered({
      text: clean,
      topicKey: pending.topicKey,
      deliveredAt: new Date(nowMs).toISOString(),
    });
    const turn = this.pendingProactiveTurn;
    if (turn && !turn.spoke) {
      turn.spoke = true;
      if (turn.candidate.kind === 'startup_greeting') {
        this.startupGreeted = true;
        this.startupGreetingAttempted = true;
      }
      if (turn.candidate.kind === 'break_reminder') this.lastBreakAttemptAt = nowMs;
      if (turn.candidate.isTransition) this.pendingTransition = null;
      this.lastProactiveAt = nowMs;
      this.rollJitter();
      this.triggerBus.markDispatched(nowMs);
      const director = this.deps.petDirector?.() ?? null;
      if (director && turn.candidate.petMove && turn.candidate.petMove !== 'stay') {
        try {
          void Promise.resolve(director.performReaction({
            move: turn.candidate.petMove,
            vibe: turn.candidate.petVibe,
          })).catch((err) => {
            console.warn('[companion-proactive] follow-up reaction failed:', err instanceof Error ? err.message : String(err));
          });
        } catch (err) {
          console.warn('[companion-proactive] follow-up reaction threw:', err instanceof Error ? err.message : String(err));
        }
      }
    }
  }

  /** Clears pending proactive turn state at end of batch/turn and settles cooldowns on silent LLM exits. */
  clearPendingProactive(nowMs = this.now(), reason = 'llm_chose_silence'): void {
    const turn = this.pendingProactiveTurn;
    if (turn && !turn.spoke) {
      if (turn.candidate.logId) {
        this.deps.client.decisionLog.patch(turn.candidate.logId, { outcome: 'silent', reason });
      }
      if (turn.candidate.kind === 'startup_greeting') {
        this.startupGreeted = true;
        this.startupGreetingAttempted = true;
      }
      if (turn.candidate.kind === 'break_reminder') this.lastBreakAttemptAt = nowMs;
      if (turn.candidate.isTransition) this.pendingTransition = null;
      // Only advance lastProactiveAt for rule-mode gentle_checkin so it waits intervalMinutes without spinning;
      // Decision-mode silent exits must NOT inflate earlyDecay for 3 minutes.
      if (turn.candidate.kind === 'gentle_checkin') this.lastProactiveAt = nowMs;
      this.rollJitter();
      this.triggerBus.markDispatched(nowMs);
    }
    this.pendingProactiveTopic = null;
    this.pendingProactiveTurn = null;
    this.pendingQueued = false;
  }

  getBudgetStatus(nowMs = this.now()): ProactiveBudgetSnapshot {
    this.pruneBudget(nowMs);
    return {
      usedLastHour: this.decisionCallTimestamps.length,
      limit: this.cfgStore.get().decision.hourlyBudget,
      modelReady: this.isDecisionConfigured(),
      visualAvailable: Boolean(this.deps.isScreenshotAvailable?.() || this.deps.isRollingVideoEnabled?.()),
      activeDriver: this.getActiveDriver(),
    };
  }

  private computeCountdown(nowMs: number, scene: SceneAssessment): ProactiveCountdownSnapshot {
    const cfg = this.cfgStore.get();
    const effMin = computeEffectiveCooldownMinutes({
      rule: cfg.rule,
      scene: scene.scene,
      cycleJitterFactor: this.cycleJitterFactor,
    });
    const cooldownRem = Math.max(0, effMin * 60_000 - (nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt)));
    const backoffRem = Math.max(0, this.nextAttemptAt - nowMs);
    const base = {
      cooldownRemainingMs: cooldownRem,
      effectiveCooldownMinutes: effMin,
      backoffRemainingMs: backoffRem,
      computedAtMs: nowMs,
    };
    if (!cfg.enabled) return { ...base, kind: 'disabled', remainingMs: 0 };
    if (this.isPausedByUser(nowMs)) return { ...base, kind: 'paused', remainingMs: Math.max(0, this.pausedUntilMs - nowMs) };
    if (this.inFlight || this.pendingQueued || this.pendingProactiveTurn) return { ...base, kind: 'in_flight', remainingMs: 0 };
    if (this.isPrivacyActive() || this.isQuietHoursNow(nowMs)) return { ...base, kind: 'quiet_hours', remainingMs: 0 };
    if (scene.scene === 'away') return { ...base, kind: 'away', remainingMs: 0 };
    if (this.deps.canDeliver && !this.deps.canDeliver()) return { ...base, kind: 'delivery_unavailable', remainingMs: 0 };
    if (this.getActiveDriver() === 'decision') {
      if (backoffRem > 0) return { ...base, kind: 'backoff', remainingMs: backoffRem };
      const highActivity = scene.scene === 'entertainment_game' || this.deps.isFullscreenActive?.() === true;
      const hb = this.triggerBus.nextHeartbeatInMs(nowMs, highActivity, cfg.decision);
      return { ...base, kind: hb !== null && hb > 0 ? 'cooldown' : 'ready', remainingMs: hb ?? 0 };
    }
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
      this.awayAccumMs = 0;
      this.continuousActiveMs += dtMs;
    }

    if (!cfg.enabled) return null;
    if (this.isPausedByUser(nowMs)) {
      this.triggerBus.clearPending();
      return null;
    }
    if (this.pendingQueued && nowMs - this.pendingQueuedSetAt > PENDING_QUEUED_SAFETY_MS) {
      this.pendingQueued = false;
    }
    if (this.pendingProactiveTurn && nowMs - this.pendingProactiveTurn.deliveredAt > PENDING_TURN_SAFETY_MS) {
      this.clearPendingProactive(nowMs, 'pending_turn_timeout');
    }
    if (this.inFlight || this.pendingQueued || this.pendingProactiveTurn) return null;
    if (this.isPrivacyActive() || this.isQuietHoursNow(nowMs)) {
      this.triggerBus.clearPending();
      return null;
    }
    if (scene.scene === 'away') {
      this.triggerBus.clearPending();
      return null;
    }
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
    const dateKey = new Date(nowMs).toISOString().slice(0, 10);
    if (
      cfg.breakReminder
      && this.continuousActiveMs >= cfg.breakMinutes * 60_000
      && nowMs - this.lastBreakAttemptAt >= BREAK_RETRY_COOLDOWN_MS
      && !this.antiRepeat.isTopicOnCooldown(`break:${dateKey}`, cfg.breakMinutes * 60_000, nowMs)
    ) {
      const mins = Math.round(this.continuousActiveMs / 60_000);
      this.triggerBus.enqueue('break_reminder', `Continuously active at the computer for ~${mins} minutes`, nowMs);
    } else if (
      cfg.startupGreeting
      && !this.startupGreeted
      && !this.startupGreetingAttempted
      && nowMs - this.launchedAt >= 15_000
      && !this.triggerBus.hasPending()
    ) {
      this.triggerBus.enqueue('startup_greeting', `App just started; current scene: ${scene.scene}`, nowMs);
    }

    const highActivity = scene.scene === 'entertainment_game' || this.deps.isFullscreenActive?.() === true;
    const peeked = this.triggerBus.peekDue({ nowMs, highActivity, cfg: cfg.decision });
    if (!peeked) return null;
    const due = peeked.event;

    if (this.isDecisionCircuitOpen()) {
      this.logLocalGate(due.reason, 'circuit_open');
      return null;
    }
    const directorCheck = this.deps.petDirector?.() ?? null;
    if (directorCheck?.getState().quietActive === true) {
      this.logLocalGate(due.reason, 'pet_quiet');
      return null;
    }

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
      const { outcome } = await this.executeDecisionFlow({
        cfg,
        scene,
        due,
        nowMs,
        sinceLastMs,
        expectedSeq,
      });
      return outcome;
    } finally {
      this.inFlight = false;
    }
  }

  private async executeDecisionFlow(opts: {
    cfg: ProactiveConfig;
    scene: SceneAssessment;
    due: { reason: ProactiveTriggerReason; at: number; summary: string };
    nowMs: number;
    sinceLastMs: number;
    expectedSeq: number;
    signal?: AbortSignal;
  }): Promise<{ evalSnap: DecisionEvalSnapshot | null; outcome: ProactiveOutcome | null }> {
    const { cfg, scene, due, nowMs, sinceLastMs, expectedSeq, signal } = opts;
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
      return { evalSnap: null, outcome: { ok: false, reasonCode: 'preempted_by_user' } };
    }

    const ctx = await (this.deps.readAuthorizedContext?.(nowMs) ?? Promise.resolve<AuthorizedContextSnapshotInput>({
      foreground: scene.title || scene.processName ? `[Foreground] ${scene.title ?? ''} ${scene.processName ? `(${scene.processName})` : ''}`.trim() : null,
      timeline: null,
      media: null,
      hardware: null,
      notifications: null,
      clipboard: null,
    }));
    if (this.engagementSeq !== expectedSeq || this.isPrivacyActive() || this.isQuietHoursNow(this.now())) {
      this.logLocalGate(due.reason, 'preempted_or_blocked');
      return { evalSnap: null, outcome: { ok: false, reasonCode: 'preempted_by_user' } };
    }
    const dialogue = this.deps.readRecentDialogue?.(18, 1800) ?? [];
    const outreach = this.readRecentOutreachSummary(6);
    const activePromises = this.isPrivacyActive() ? [] : (this.deps.readActivePromises?.(nowMs) ?? []);
    const director = this.deps.petDirector?.() ?? null;
    const petState = director?.getState();
    const inHotChatWindow = this.lastRealChatAt > 0 && nowMs - this.lastRealChatAt <= HOT_CHAT_WINDOW_MS;
    const inMicroCooldown = due.reason !== 'manual_trigger'
      && this.lastMicroReactionAt > 0
      && nowMs - this.lastMicroReactionAt < cfg.decision.microReactionCooldownSeconds * 1000;

    const effectiveCtx = this.filterAlreadyInjectedClipboard(ctx);
    const evalSnap = await runProactiveDecision({
      client: this.deps.client,
      cfg: cfg.decision,
      allowMicroReactions: cfg.allowMicroReactions,
      microReactionOnCooldown: inMicroCooldown,
      triggerReason: due.reason,
      triggerSummary: due.summary,
      ctx: effectiveCtx,
      recentDialogue: dialogue,
      recentOutreach: outreach,
      activePromises,
      frames,
      sinceLastSec: Math.max(0, Math.round(sinceLastMs / 1000)),
      inHotChatWindow,
      canScreenshot: this.deps.isScreenshotAvailable?.() === true,
      canRecentVideo: this.deps.isRollingVideoEnabled?.() === true,
      acceptsImage: this.deps.mainModelAcceptsImage?.() !== false,
      acceptsVideo: this.deps.mainModelAcceptsVideo?.() === true,
      petOnWindow: petState?.onWindowSurface === true,
      canWindowPlay: petState?.windowPlay !== false,
      roamOff: petState?.roamOff === true,
      localClock: formatLocalClock(this.now()),
      continuousActiveMin: Math.round(this.continuousActiveMs / 60_000),
      videoDurationSec: this.deps.getVideoDurationSec?.(),
      nowMs: this.now(),
      signal,
    });
    if (evalSnap.logId) {
      this.decisionCallTimestamps.push(this.now());
    }
    if (this.engagementSeq !== expectedSeq || this.isPrivacyActive() || this.isQuietHoursNow(this.now())) {
      if (evalSnap.logId) {
        this.deps.client.decisionLog.patch(evalSnap.logId, { outcome: 'blocked', reason: 'preempted_by_user' });
      }
      return { evalSnap: null, outcome: { ok: false, reasonCode: 'preempted_by_user' } };
    }
    if (due.reason === 'startup_greeting') this.startupGreetingAttempted = true;
    if (due.reason === 'break_reminder') this.lastBreakAttemptAt = this.now();
    this.lastDecisionEval = evalSnap;

    if (evalSnap.action === 'react_only') {
      const reactCdMs = cfg.decision.microReactionCooldownSeconds * 1000;
      if (
        !cfg.allowMicroReactions
        || (due.reason !== 'manual_trigger' && this.lastMicroReactionAt > 0 && nowMs - this.lastMicroReactionAt < reactCdMs)
      ) {
        if (evalSnap.logId) {
          this.deps.client.decisionLog.patch(evalSnap.logId, { outcome: 'blocked', reason: 'micro_reaction_cooldown' });
        }
        return { evalSnap, outcome: { ok: false, reasonCode: 'cooldown_active' } };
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
          return { evalSnap, outcome: { ok: false, reasonCode: 'delivery_failed' } };
        }
        if (res.ok) {
          if (!this.isPrivacyActive()) {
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
          }
          return { evalSnap, outcome: { ok: true, reasonCode: 'reacted', scene: scene.scene } };
        }
        if (evalSnap.logId) {
          this.deps.client.decisionLog.patch(evalSnap.logId, { outcome: 'blocked', reason: `react_skipped:${res.reason ?? 'unknown'}` });
        }
        return { evalSnap, outcome: { ok: false, reasonCode: 'delivery_failed' } };
      }
      if (evalSnap.logId) {
        this.deps.client.decisionLog.patch(evalSnap.logId, { outcome: 'blocked', reason: 'director_unavailable' });
      }
      return { evalSnap, outcome: { ok: false, reasonCode: 'delivery_failed' } };
    }

    if (evalSnap.action !== 'speak') {
      return {
        evalSnap,
        outcome: {
          ok: false,
          reasonCode: evalSnap.reason === 'micro_reaction_cooldown' ? 'cooldown_active' : 'no_candidate',
        },
      };
    }

    const dateKey = new Date(nowMs).toISOString().slice(0, 10);
    const kind: ProactiveScenarioKind = due.reason === 'startup_greeting'
      ? 'startup_greeting'
      : due.reason === 'break_reminder'
        ? 'break_reminder'
        : 'decision_companion';
    const topicKey = kind === 'startup_greeting'
      ? `startup:${dateKey}`
      : kind === 'break_reminder'
        ? `break:${dateKey}`
        : `decision:${due.reason}:${(scene.processName || scene.scene || 'desktop').toLowerCase().slice(0, 32)}`;
    const topicCooldownMs = due.reason === 'manual_trigger'
      ? 0
      : kind === 'startup_greeting'
        ? 6 * 3600_000
        : kind === 'break_reminder'
          ? cfg.breakMinutes * 60_000
          : 0;
    const isTransition = due.reason === 'long_focus_ended'
      || due.reason === 'game_session_ended'
      || due.reason === 'returned_from_away'
      || due.reason === 'late_night_active';

    const candidate: ProactiveCandidate = {
      kind,
      topicKey,
      topicCooldownMs,
      contextHint: [
        `Trigger: ${due.reason}${due.summary ? ` (${due.summary})` : ''}`,
        evalSnap.petVibe ? `Suggested vibe: ${evalSnap.petVibe}` : '',
      ].filter(Boolean).join(' · '),
      visualChoice: evalSnap.visualForMain ?? 'none',
      selectedBlocks: evalSnap.selectedBlocks ?? [],
      dualScaleFrames: frames,
      authorizedContext: effectiveCtx,
      logId: evalSnap.logId,
      isTransition,
      petMove: evalSnap.petMove,
      petVibe: evalSnap.petVibe,
    };
    this.pendingQueued = true;
    this.pendingQueuedSetAt = this.now();
    let outcome: ProactiveOutcome;
    try {
      outcome = await this.deps.deliverCandidate(candidate, scene, expectedSeq);
    } catch (err) {
      this.pendingQueued = false;
      throw err;
    }
    if (outcome.reasonCode === 'queued' && outcome.ok) {
      // Keep pendingQueued as-is: if render() already ran in an earlier microtask, commit/abort cleared it.
    } else {
      this.pendingQueued = false;
      if (outcome.ok) {
        if (candidate.selectedBlocks?.includes('os.clipboard') && candidate.authorizedContext?.clipboard) {
          this.lastInjectedClipboardKey = this.clipboardKey(candidate.authorizedContext.clipboard);
        }
        if (kind === 'startup_greeting') {
          this.startupGreeted = true;
          this.startupGreetingAttempted = true;
        }
        if (kind === 'break_reminder') this.lastBreakAttemptAt = this.now();
        if (isTransition) this.pendingTransition = null;
        this.lastProactiveAt = this.now();
        this.rollJitter();
        this.triggerBus.markDispatched(this.lastProactiveAt);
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
        if (outcome.reasonCode === 'delivery_failed') {
          this.nextAttemptAt = this.now() + BACKOFF_MS;
        }
      }
    }
    return { evalSnap, outcome };
  }

  private async tickRuleDriver(
    cfg: ProactiveConfig,
    scene: SceneAssessment,
    nowMs: number,
  ): Promise<ProactiveOutcome | null> {
    const cand = pickRuleCandidate({
      cfg,
      scene,
      nowMs,
      launchedAt: this.launchedAt,
      startupGreeted: this.startupGreeted,
      continuousActiveMs: this.continuousActiveMs,
      lastUserActivityAt: this.lastUserActivityAt,
      lastProactiveAt: this.lastProactiveAt,
      cycleJitterFactor: this.cycleJitterFactor,
      pendingTransition: this.pendingTransition,
      lastBreakAttemptAt: this.lastBreakAttemptAt,
      breakRetryCooldownMs: BREAK_RETRY_COOLDOWN_MS,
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
      this.pendingQueued = true;
      this.pendingQueuedSetAt = this.now();
      let outcome: ProactiveOutcome;
      try {
        outcome = await this.deps.deliverCandidate(candidate, scene, expectedSeq);
      } catch (err) {
        this.pendingQueued = false;
        throw err;
      }
      if (outcome.reasonCode === 'queued' && outcome.ok) {
        // Keep pendingQueued as-is unless render() already settled it during await.
      } else {
        this.pendingQueued = false;
        if (outcome.ok) {
          if (cand.kind === 'startup_greeting') {
            this.startupGreeted = true;
            this.startupGreetingAttempted = true;
          }
          if (cand.kind === 'break_reminder') this.lastBreakAttemptAt = this.now();
          if (cand.isTransition) this.pendingTransition = null;
          this.lastProactiveAt = this.now();
          this.rollJitter();
          this.triggerBus.markDispatched(this.lastProactiveAt);
          if (outcome.text) {
            this.antiRepeat.recordDelivered({
              text: outcome.text,
              topicKey: cand.topicKey,
              deliveredAt: new Date(this.lastProactiveAt).toISOString(),
            });
          }
        } else if (outcome.reasonCode === 'delivery_failed') {
          this.nextAttemptAt = this.now() + BACKOFF_MS;
        }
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
    if (!this.isDecisionConfigured()) {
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
    if (this.isDecisionCircuitOpen()) {
      this.deps.client.decisionLog.record({
        source: 'diagnostic',
        triggerReason: 'manual_preview',
        stage: 'local_gate',
        outcome: 'blocked',
        reason: 'circuit_open',
      });
      return {
        at: new Date(nowMs).toISOString(),
        triggerReason: 'manual_preview',
        action: 'silent',
        reason: 'circuit_open',
        longFrameCount: 0,
        shortFrameCount: 0,
        visualDelta: 0,
        dryRun: true,
      };
    }
    const blockedPreview = (reason: string): DecisionEvalSnapshot => ({
      at: new Date(nowMs).toISOString(),
      triggerReason: 'manual_preview',
      action: 'silent',
      reason,
      longFrameCount: 0,
      shortFrameCount: 0,
      visualDelta: 0,
      dryRun: true,
    });
    const frames = this.deps.readDualScaleFrames
      ? await this.deps.readDualScaleFrames({
        nowMs,
        longCount: cfg.decision.longFrameCount,
        shortCount: cfg.decision.shortFrameCount,
        longSpanMinutes: cfg.decision.longSpanMinutes,
        dryRun: true,
      })
      : null;
    if (this.isPrivacyActive()) return blockedPreview('privacy_mode');
    const ctx = await (this.deps.readAuthorizedContext?.(nowMs) ?? Promise.resolve<AuthorizedContextSnapshotInput>({
      foreground: null,
      timeline: null,
      media: null,
      hardware: null,
      notifications: null,
      clipboard: null,
    }));
    if (this.isPrivacyActive()) return blockedPreview('privacy_mode');
    const effectiveCtx = this.filterAlreadyInjectedClipboard(ctx);
    const petState = this.deps.petDirector?.()?.getState();
    const snap = await runProactiveDecision({
      client: this.deps.client,
      cfg: cfg.decision,
      allowMicroReactions: cfg.allowMicroReactions,
      microReactionOnCooldown: false,
      triggerReason: 'manual_preview',
      triggerSummary: 'Manual screen inspection preview',
      ctx: effectiveCtx,
      recentDialogue: this.deps.readRecentDialogue?.(18, 1800) ?? [],
      recentOutreach: this.readRecentOutreachSummary(6),
      activePromises: this.isPrivacyActive() ? [] : (this.deps.readActivePromises?.(nowMs) ?? []),
      frames,
      sinceLastSec: Math.max(0, Math.round((nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt)) / 1000)),
      inHotChatWindow: false,
      canScreenshot: this.deps.isScreenshotAvailable?.() === true,
      canRecentVideo: this.deps.isRollingVideoEnabled?.() === true,
      acceptsImage: this.deps.mainModelAcceptsImage?.() !== false,
      acceptsVideo: this.deps.mainModelAcceptsVideo?.() === true,
      petOnWindow: petState?.onWindowSurface === true,
      canWindowPlay: petState?.windowPlay !== false,
      roamOff: petState?.roamOff === true,
      localClock: formatLocalClock(nowMs),
      continuousActiveMin: Math.round(this.continuousActiveMs / 60_000),
      videoDurationSec: this.deps.getVideoDurationSec?.(),
      nowMs,
      dryRun: true,
      signal,
    });
    if (this.isPrivacyActive()) {
      if (snap.logId) {
        this.deps.client.decisionLog.patch(snap.logId, { outcome: 'blocked', reason: 'privacy_mode' });
      }
      return blockedPreview('privacy_mode');
    }
    this.lastDecisionEval = snap;
    return snap;
  }

  /** Manual live trigger from the UI ("立即执行一次真实观察") — runs full Decision + reaction/speak pipeline immediately. */
  async triggerDecisionNow(signal?: AbortSignal): Promise<DecisionEvalSnapshot> {
    const nowMs = this.now();
    const cfg = this.cfgStore.get();
    const blocked = (reason: string): DecisionEvalSnapshot => ({
      at: new Date(nowMs).toISOString(),
      triggerReason: 'manual_trigger',
      action: 'silent',
      reason,
      longFrameCount: 0,
      shortFrameCount: 0,
      visualDelta: 0,
      dryRun: false,
    });
    if (this.isPrivacyActive()) return blocked('privacy_mode');
    if (this.isPausedByUser(nowMs)) return blocked('paused_by_user');
    if (this.isQuietHoursNow(nowMs)) return blocked('quiet_hours');
    if (this.inFlight) return blocked('in_flight');
    if (this.pendingQueued && nowMs - this.pendingQueuedSetAt < PENDING_QUEUED_SAFETY_MS) return blocked('pending_turn_queued');
    if (this.pendingProactiveTurn) {
      if (nowMs - this.pendingProactiveTurn.deliveredAt > PENDING_TURN_SAFETY_MS) {
        this.clearPendingProactive(nowMs, 'pending_turn_timeout');
      } else {
        return blocked('in_flight');
      }
    }
    if (!this.isDecisionConfigured()) return blocked('no_decision_model');
    if (this.isDecisionCircuitOpen()) return blocked('circuit_open');
    if (this.deps.canDeliver && !this.deps.canDeliver()) return blocked('delivery_unavailable');

    const scene = this.assessScene(nowMs);
    const expectedSeq = this.engagementSeq;
    this.inFlight = true;
    try {
      const { evalSnap } = await this.executeDecisionFlow({
        cfg,
        scene,
        due: { reason: 'manual_trigger', at: nowMs, summary: 'User requested a live observation now' },
        nowMs,
        sinceLastMs: Math.max(0, nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt)),
        expectedSeq,
        signal,
      });
      if (!evalSnap) {
        return blocked(
          this.isPrivacyActive()
            ? 'privacy_mode'
            : this.isQuietHoursNow(this.now())
              ? 'quiet_hours'
              : 'preempted_by_user',
        );
      }
      this.triggerBus.markDispatched(this.now());
      return evalSnap;
    } finally {
      this.inFlight = false;
    }
  }

  private readSceneForStatus(nowMs: number, privacy: boolean): SceneAssessment {
    if (!privacy) return this.assessScene(nowMs);
    return {
      scene: 'away',
      reason: 'privacy_mode',
      source: 'fallback',
      processName: null,
      title: null,
      fullscreen: false,
      gamepadActive: false,
      intensity: 'idle',
      idleMs: null,
    };
  }

  getStatus() {
    const nowMs = this.now();
    const privacy = this.isPrivacyActive();
    const scene = this.readSceneForStatus(nowMs, privacy);
    const countdown = this.computeCountdown(nowMs, scene);
    return {
      config: this.getConfig(),
      activeDriver: this.getActiveDriver(),
      effectiveCooldownMinutes: countdown.effectiveCooldownMinutes,
      countdown,
      currentScene: scene,
      recentOutreach: privacy ? [] : this.antiRepeat.getRecent(20),
      recentReactions: privacy ? [] : this.recentReactions.slice(-12),
      budget: this.getBudgetStatus(nowMs),
      lastDecisionEval: privacy ? null : this.lastDecisionEval,
      loadBlocked: this.isLoadBlocked(),
    };
  }

  /** Comprehensive live state & timers snapshot for the Debug tab. */
  getDebugSnapshot(nowMs = this.now()) {
    const cfg = this.cfgStore.get();
    const privacy = this.isPrivacyActive();
    const scene = this.readSceneForStatus(nowMs, privacy);
    const countdown = this.computeCountdown(nowMs, scene);
    const sinceLastMs = Math.max(0, nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt));
    const minSilenceMs = cfg.decision.minSilenceSeconds * 1000;
    const microCdMs = cfg.decision.microReactionCooldownSeconds * 1000;
    return {
      nowMs,
      enabled: cfg.enabled,
      activeDriver: this.getActiveDriver(),
      driverMode: cfg.driverMode,
      activityPreset: cfg.activityPreset,
      currentScene: scene,
      countdown,
      pause: this.getPauseState(nowMs),
      budget: this.getBudgetStatus(nowMs),
      flags: {
        inFlight: this.inFlight,
        pendingQueued: this.pendingQueued,
        pendingProactiveTurn: privacy || !this.pendingProactiveTurn
          ? null
          : {
            kind: this.pendingProactiveTurn.candidate.kind,
            topicKey: this.pendingProactiveTurn.candidate.topicKey,
            deliveredAt: this.pendingProactiveTurn.deliveredAt,
            ageMs: Math.max(0, nowMs - this.pendingProactiveTurn.deliveredAt),
            spoke: this.pendingProactiveTurn.spoke,
          },
        pendingTransition: privacy || !this.pendingTransition
          ? null
          : {
            kind: this.pendingTransition.kind,
            summary: this.pendingTransition.summary,
            at: this.pendingTransition.at,
            ageMs: Math.max(0, nowMs - this.pendingTransition.at),
          },
        startupGreeted: this.startupGreeted,
        startupGreetingAttempted: this.startupGreetingAttempted,
        inHotChatWindow: this.lastRealChatAt > 0 && nowMs - this.lastRealChatAt <= HOT_CHAT_WINDOW_MS,
      },
      timers: {
        sinceLastMs,
        lastUserActivityAt: this.lastUserActivityAt,
        lastRealChatAt: this.lastRealChatAt,
        lastProactiveAt: this.lastProactiveAt,
        lastBreakAttemptAt: this.lastBreakAttemptAt,
        lastMicroReactionAt: this.lastMicroReactionAt,
        minSilenceRemainingMs: Math.max(0, minSilenceMs - sinceLastMs),
        microReactionCooldownRemainingMs: this.lastMicroReactionAt > 0 ? Math.max(0, microCdMs - (nowMs - this.lastMicroReactionAt)) : 0,
        nextGameHeartbeatInMs: this.triggerBus.nextHeartbeatInMs(nowMs, true, cfg.decision),
        nextNormalHeartbeatInMs: this.triggerBus.nextHeartbeatInMs(nowMs, false, cfg.decision),
        continuousActiveMs: this.continuousActiveMs,
        breakTargetMs: cfg.breakMinutes * 60_000,
        awayAccumMs: this.awayAccumMs,
        backoffRemainingMs: Math.max(0, this.nextAttemptAt - nowMs),
      },
      triggerBus: privacy
        ? { ...this.triggerBus.getDebugState(nowMs), pending: null }
        : this.triggerBus.getDebugState(nowMs),
      lastDecisionEval: privacy ? null : this.lastDecisionEval,
      recentOutreach: privacy ? [] : this.antiRepeat.getRecent(20),
      recentReactions: privacy ? [] : this.recentReactions.slice(-MAX_RECENT_REACTIONS),
    };
  }
}
