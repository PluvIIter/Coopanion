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
  /** User-configured app/window classification rules (highest priority after AFK and plugin focus locks). */
  sceneRules: SceneAppRule[];
}

export function defaultProactiveConfig(): ProactiveConfig {
  return {
    enabled: true,
    privacyMode: false,
    intervalMinutes: 45,
    quietStartHour: 23,
    quietEndHour: 8,
    startupGreeting: true,
    breakReminder: true,
    breakMinutes: 90,
    afkDeferEnabled: true,
    afkMinutes: 3,
    sceneAwareEnabled: true,
    gameCompanionEnabled: true,
    gameCooldownMultiplier: 0.4,
    gameMinIntervalMinutes: 8,
    workQuietEnabled: true,
    intensityWindowSeconds: 30,
    aiSceneClassifierEnabled: false,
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
  | 'draft_empty'
  | 'blocked_directive'
  | 'blocked_anti_repeat'
  | 'preempted_by_user'
  | 'delivery_failed';

export interface ProactiveOutcome {
  ok: boolean;
  reasonCode: ProactiveReasonCode;
  text?: string;
  topicKey?: string;
  directiveHitCount?: number;
  scene?: ActivityScene;
}

export interface ProactiveCandidate {
  kind: 'startup_greeting' | 'pinned_followup' | 'break_reminder' | 'gentle_checkin' | 'game_companion';
  topicKey: string;
  /** Topic cooldown used consistently by BOTH `selectCandidate` and Hard Gate 2 (`undefined` = ledger 12h default). */
  topicCooldownMs?: number;
  angle?: string;
  contextHint: string;
}

export type DeliverResult = boolean | 'queued';

export interface ProactiveEngineDeps {
  dir: string;
  memory: MemoryEngine;
  expression: ExpressionGuard;
  client: AuxiliaryModelClient;
  /**
   * Delivers an approved proactive prompt/message to the user.
   * Return `true` if immediately displayed, `'queued'` if enqueued for `pet_say` (call `confirmPendingDelivery`
   * on actual speech or `abortPendingDelivery` on silence/failure), or `false` if rejected.
   */
  deliver: (payload: { text: string; kind: ProactiveCandidate['kind']; topicKey: string }) => Promise<DeliverResult> | DeliverResult;
  /** Optional pre-check before calling the draft LLM (e.g. pet hidden, disconnected, or Core paused) to avoid burning tokens when undeliverable. */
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
  now?: () => number;
}

const GREETING_ANGLES = ['warm_hello', 'day_curiosity', 'gentle_checkin', 'light_mood'] as const;

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(val: unknown, min: number, max: number, fallback: number): number {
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
  private config: ProactiveConfig;
  readonly ledger: AntiRepeatLedger;
  readonly focusBus: FocusSignalBus;
  private readonly now: () => number;
  private readonly unsubFocusBus: () => void;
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
  private pendingDelivery: { candidate: ProactiveCandidate; draft: string; queuedAt: number } | null = null;

  constructor(private readonly deps: ProactiveEngineDeps) {
    mkdirSync(deps.dir, { recursive: true });
    this.now = deps.now ?? Date.now;
    this.cfgFile = join(deps.dir, 'proactive_config.json');
    this.config = this.loadConfig();
    this.ledger = new AntiRepeatLedger(deps.dir);
    this.focusBus = deps.focusBus ?? new FocusSignalBus();
    this.unsubFocusBus = this.focusBus.onEvent((event) => {
      if (event.kind === 'break_started') {
        this.nextAttemptAt = 0;
      }
    });
    const startMs = this.now();
    this.launchedAt = startMs;
    this.lastUserActivityAt = startMs;
    this.sessionStartAt = startMs;
  }

  private sanitizeConfig(base: ProactiveConfig, patch?: Partial<ProactiveConfig>): ProactiveConfig {
    if (!patch) return { ...base, sceneRules: base.sceneRules.map((r) => ({ ...r })) };
    return {
      ...base,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch.privacyMode === 'boolean' ? { privacyMode: patch.privacyMode } : {}),
      ...(typeof patch.startupGreeting === 'boolean' ? { startupGreeting: patch.startupGreeting } : {}),
      ...(typeof patch.breakReminder === 'boolean' ? { breakReminder: patch.breakReminder } : {}),
      ...(typeof patch.afkDeferEnabled === 'boolean' ? { afkDeferEnabled: patch.afkDeferEnabled } : {}),
      ...(typeof patch.sceneAwareEnabled === 'boolean' ? { sceneAwareEnabled: patch.sceneAwareEnabled } : {}),
      ...(typeof patch.gameCompanionEnabled === 'boolean' ? { gameCompanionEnabled: patch.gameCompanionEnabled } : {}),
      ...(typeof patch.workQuietEnabled === 'boolean' ? { workQuietEnabled: patch.workQuietEnabled } : {}),
      ...(typeof patch.aiSceneClassifierEnabled === 'boolean' ? { aiSceneClassifierEnabled: patch.aiSceneClassifierEnabled } : {}),
      intervalMinutes: clampInt(patch.intervalMinutes, 5, 480, base.intervalMinutes),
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
      if (res.readError) throw res.readError;
      if (!res.exists || res.content === null) return def;
      const parsed = JSON.parse(res.content) as Partial<ProactiveConfig>;
      return this.sanitizeConfig(def, parsed);
    } catch (err) {
      console.warn('[companion-proactive] failed to load proactive_config.json; using defaults:', err instanceof Error ? err.message : String(err));
      return def;
    }
  }

  getConfig(): ProactiveConfig {
    return {
      ...this.config,
      sceneRules: this.config.sceneRules.map((r) => ({ ...r })),
    };
  }

  updateConfig(patch: Partial<ProactiveConfig>): ProactiveConfig {
    const next = this.sanitizeConfig(this.config, patch);
    void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`).catch((err) => {
      console.warn('[companion-proactive] failed to write proactive_config.json:', err instanceof Error ? err.message : String(err));
    });
    this.config = next;
    return this.getConfig();
  }

  /** Flushes pending async config & ledger writes to disk (non-throwing, for shutdown). */
  async flush(): Promise<void> {
    await Promise.all([this.writer.flush(), this.ledger.flush()]);
  }

  /** Flushes pending disk writes and rejects if any write failed (for explicit user config saves). */
  async flushStrict(): Promise<void> {
    await Promise.all([this.writer.flushStrict(), this.ledger.flushStrict()]);
  }

  /** Detaches FocusSignalBus listeners cleanly when the hosting World stops or restarts. */
  dispose(): void {
    this.unsubFocusBus();
  }

  /** Validates final speech text before display on a proactive turn (prevents main-LLM rewrite bypass). */
  validateOutboundSpeech(text: string): { ok: true } | { ok: false; reason: 'blocked_directive' | 'blocked_anti_repeat' } {
    const nowMs = this.now();
    if (this.deps.expression.checkProactiveDirectives(text, nowMs).blocked) {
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
    if (!pending) return false;
    this.pendingDelivery = null;
    const nowMs = this.now();
    const spoken = (actualText?.trim() || pending.draft).trim();
    this.lastProactiveAt = nowMs;
    this.unansweredStreak += 1;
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
    // Once the user initiates conversation on their own, never send a delayed "just opened the app" startup greeting later
    this.greetingSentThisSession = true;
    this.pendingDelivery = null;
  }

  private readWindowInfo(): ForegroundWindowInfo {
    if (this.deps.readForegroundWindow) {
      return this.deps.readForegroundWindow(!this.config.privacyMode);
    }
    const fullscreen = this.deps.isFullscreenActive?.() ?? false;
    const title = this.config.privacyMode ? null : (this.deps.readActivitySummary?.() ?? null);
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
    return classifyScene({
      windowInfo: this.readWindowInfo(),
      input: this.readInputSnapshot(),
      afkDeferEnabled: this.config.afkDeferEnabled,
      afkMinutes: this.config.afkMinutes,
      privacyMode: this.config.privacyMode,
      rules: this.config.sceneRules,
      focusLock: this.focusBus.getActiveLock(nowMs),
      aiCache: this.aiSceneCache,
      nowMs,
    });
  }

  private computeEffectiveCooldownMinutes(scene?: SceneAssessment): number {
    const mult = Math.min(4, 2 ** this.unansweredStreak);
    let mins = this.config.intervalMinutes * mult;
    if (
      this.config.sceneAwareEnabled
      && this.config.gameCompanionEnabled
      && scene?.scene === 'entertainment_game'
    ) {
      mins = Math.round(mins * this.config.gameCooldownMultiplier);
      if (scene.intensity === 'intense') {
        mins = Math.round(mins * 0.75);
      }
      const gameFloor = Math.min(this.config.intervalMinutes, this.config.gameMinIntervalMinutes);
      mins = Math.max(gameFloor, mins);
    }
    return mins;
  }

  getStatus(): {
    config: ProactiveConfig;
    unansweredStreak: number;
    effectiveCooldownMinutes: number;
    currentScene: SceneAssessment;
    recentOutreach: ReturnType<AntiRepeatLedger['getRecent']>;
  } {
    const currentScene = this.assessCurrentScene();
    return {
      config: this.getConfig(),
      unansweredStreak: this.unansweredStreak,
      effectiveCooldownMinutes: this.computeEffectiveCooldownMinutes(currentScene),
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
    // 1. Startup greeting (once per day/session; check ledger FIRST so relaunch within 12h never starves other candidates)
    if (this.config.startupGreeting && !this.greetingSentThisSession) {
      const localDay = new Intl.DateTimeFormat('en-CA').format(new Date(nowMs));
      const greetKey = `greeting:${localDay}`;
      if (!this.isTopicRejected(greetKey, nowMs, force) && this.ledger.check('greeting', greetKey, nowMs).allowed) {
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
      if (!this.ledger.check('greeting', greetKey, nowMs).allowed) {
        this.greetingSentThisSession = true;
      }
    }

    // 2. Live Pinned Commitments / Upcoming Plans (honors explicit YYYY-MM-DD date in text if present, else expiresAt)
    const livePinned = this.deps.memory.store.getLivePinned(nowMs);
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
      return rem >= -12 * 3600_000 && rem <= 48 * 3600_000 && this.ledger.check(p.text, pinKey, nowMs).allowed;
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
      if (!this.isTopicRejected('break:reminder', nowMs, force) && this.ledger.check('break', 'break:reminder', nowMs, breakCooldownMs).allowed) {
        return {
          kind: 'break_reminder',
          topicKey: 'break:reminder',
          topicCooldownMs: breakCooldownMs,
          contextHint: `对方已经在电脑前连续待了大约 ${Math.round(continuousMin)} 分钟。用自然、不唠叨的语气提醒活动一下或喝口水。`,
        };
      }
    }

    // 3.5 Game / Entertainment Companion Check-in (faster lively pacing when gaming/watching)
    if (
      this.config.sceneAwareEnabled
      && this.config.gameCompanionEnabled
      && scene?.scene === 'entertainment_game'
    ) {
      const gameCooldownMs = force ? 0 : this.config.gameMinIntervalMinutes * 60_000;
      if (!this.isTopicRejected('companion:game', nowMs, force) && this.ledger.check('game', 'companion:game', nowMs, gameCooldownMs).allowed) {
        const what = scene.title || scene.processName || '正在玩游戏或看娱乐内容';
        const paceNote = scene.intensity === 'intense'
          ? '对方此刻操作非常密集，像在激战或关键时刻。说一句很短、轻快、不挡视线也不打断节奏的陪玩鼓励或自然吐槽。'
          : '对方正在轻松娱乐或打游戏。用陪玩伴侣的口吻顺口搭一句简短有趣的话，不要说教、不要催休息。';
        return {
          kind: 'game_companion',
          topicKey: 'companion:game',
          topicCooldownMs: gameCooldownMs,
          contextHint: `当前娱乐场景：${what}${scene.gamepadActive ? '（使用手柄中）' : ''}。${paceNote}`,
        };
      }
    }

    // 4. Gentle Check-in (reads activity summary ONLY when privacyMode === false; stable key with 2h cooldown unless forced)
    const checkinCooldown = force ? 0 : 2 * 3600_000;
    const activity = this.config.privacyMode ? null : (this.deps.readActivitySummary?.() ?? null);
    if ((activity || force) && !this.isTopicRejected('checkin:gentle', nowMs, force) && this.ledger.check('checkin', 'checkin:gentle', nowMs, checkinCooldown).allowed) {
      return {
        kind: 'gentle_checkin',
        topicKey: 'checkin:gentle',
        topicCooldownMs: checkinCooldown,
        contextHint: activity
          ? `对方此刻桌面活动简述：${activity}。轻轻搭一句自然的话，不打扰也不要查户口。`
          : '空闲时间轻轻问候一句或找个轻松简短的小话题。',
      };
    }

    // Fallback check-in using durable persona/reflections even in privacy mode (read-only so lastRenderedIds is untouched)
    const rendered = this.deps.memory.renderPrefixReadOnly(nowMs);
    if (rendered && !this.isTopicRejected('checkin:gentle', nowMs, force) && this.ledger.check('checkin', 'checkin:gentle', nowMs, checkinCooldown).allowed) {
      return {
        kind: 'gentle_checkin',
        topicKey: 'checkin:gentle',
        topicCooldownMs: checkinCooldown,
        contextHint: '在空闲时基于你们过往的默契轻轻聊一句（一两句即可，不要说教）。',
      };
    }
    return null;
  }

  /**
   * Evaluates the complete gate chain and delivers at most one proactive message.
   * `force = true` bypasses quiet-hours & cooldown (for manual "test proactive now" button in Settings),
   * while STILL enforcing User Directives, Anti-Repeat, and Preemption!
   */
  async maybeTrigger(opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<ProactiveOutcome> {
    const nowMs = this.now();
    if (this.inFlight || this.hasPendingDelivery()) return { ok: false, reasonCode: 'in_flight' };
    if (!this.config.enabled && !opts.force) return { ok: false, reasonCode: 'disabled' };

    const windowInfo = this.readWindowInfo();
    const inputSnap = this.readInputSnapshot();
    let scene = classifyScene({
      windowInfo,
      input: inputSnap,
      afkDeferEnabled: this.config.afkDeferEnabled,
      afkMinutes: this.config.afkMinutes,
      privacyMode: this.config.privacyMode,
      rules: this.config.sceneRules,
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
      if (this.config.afkDeferEnabled && scene.scene === 'away') {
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
      if (
        this.config.sceneAwareEnabled
        && this.config.aiSceneClassifierEnabled
        && !this.config.privacyMode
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
        const mayTriggerSoon = nowMs >= this.nextAttemptAt && (sinceLastAny >= earliestCooldownMs || (this.config.startupGreeting && !this.greetingSentThisSession && this.engagementSeq === 0 && this.lastProactiveAt === 0 && nowMs - this.launchedAt >= 15_000));
        if (key && negUntil <= nowMs && mayTriggerSoon) {
          this.aiClassifyInFlight = true;
          try {
            const aiScene = await classifyUnknownAppWithAi(this.deps.client, windowInfo, opts.signal);
            const curNow = this.now();
            if (aiScene) {
              this.aiSceneNegativeCache.delete(key);
              this.pruneAiCache(curNow);
              this.aiSceneCache.set(key, { scene: aiScene, expiresAtMs: curNow + 6 * 3600_000 });
              scene = { ...scene, scene: aiScene, source: 'ai_cache', reason: `AI 智能归类（${windowInfo.processName}）` };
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

      // 0d. Scene-aware admission vs legacy fullscreen/busy rules
      if (this.config.sceneAwareEnabled) {
        if (scene.scene === 'deep_work' && this.config.workQuietEnabled) {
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
          if (this.ledger.check('greeting', greetKey, nowMs).allowed) {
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
    this.inFlight = true;
    const expectedSeq = this.engagementSeq;
    try {
      // Generate a concise candidate draft with directives & avoid-list injected (read-only render!)
      const memoryBlock = this.deps.memory.renderPrefixReadOnly(nowMs);
      const exprBlock = this.deps.expression.renderPrefixBlock(nowMs);
      const draftRes = await this.deps.client.chat({
        tier: 'recognition',
        messages: [
          {
            role: 'system',
            content: [
              '你是桌宠伴侣的主动搭话起草器。只写 1~2 句简短、自然、口语化的主动搭话正文，直接输出台词本身，不要解释、不要加引号、不要客服腔。',
              memoryBlock,
              exprBlock,
            ].filter(Boolean).join('\n\n'),
          },
          { role: 'user', content: candidate.contextHint },
        ],
        maxCompletionTokens: 120,
        timeoutMs: 12_000,
        signal: opts.signal,
      });

      const draft = draftRes?.text.trim() ?? '';
      if (!draft) {
        if (!opts.force) this.nextAttemptAt = this.now() + 15 * 60_000;
        return { ok: false, reasonCode: 'draft_empty' };
      }

      // HARD GATE 1: User Directives (BEFORE any anti-repeat or logging; silent drop + topic backoff to prevent 60s spin)
      const dirCheck = this.deps.expression.checkProactiveDirectives(draft, this.now());
      if (dirCheck.blocked) {
        if (!opts.force) {
          const t = this.now();
          this.rejectedUntilByTopic.set(candidate.topicKey, t + 2 * 3600_000);
          this.nextAttemptAt = t + 10 * 60_000;
        }
        return { ok: false, reasonCode: 'blocked_directive', directiveHitCount: dirCheck.hitCount };
      }

      // HARD GATE 2: 3-Layer Anti-Repeat (uses the EXACT same `topicCooldownMs` as `selectCandidate`!)
      const topicCooldown = opts.force ? 0 : candidate.topicCooldownMs;
      const repeatCheck = this.ledger.check(draft, candidate.topicKey, this.now(), topicCooldown);
      if (!repeatCheck.allowed) {
        if (!opts.force) {
          const t = this.now();
          this.rejectedUntilByTopic.set(candidate.topicKey, t + 60 * 60_000);
          this.nextAttemptAt = t + 15 * 60_000;
        }
        return { ok: false, reasonCode: 'blocked_anti_repeat', topicKey: candidate.topicKey };
      }

      // HARD GATE 3: Atomic Round Preemption check
      if (this.engagementSeq !== expectedSeq) {
        return { ok: false, reasonCode: 'preempted_by_user' };
      }

      // Pre-arm `pendingDelivery` BEFORE calling `deliver()` so any synchronous or immediate `render()` sees it reliably
      const queuedEntry = { candidate, draft, queuedAt: this.now() };
      this.pendingDelivery = queuedEntry;
      let delivered: DeliverResult;
      try {
        delivered = await this.deps.deliver({
          text: draft,
          kind: candidate.kind,
          topicKey: candidate.topicKey,
        });
      } catch (err) {
        if (this.pendingDelivery === queuedEntry) this.pendingDelivery = null;
        console.warn('[companion-proactive] deliver() failed:', err instanceof Error ? err.message : String(err));
        if (!opts.force) this.nextAttemptAt = this.now() + 5 * 60_000;
        return { ok: false, reasonCode: 'delivery_failed', topicKey: candidate.topicKey };
      }

      if (this.engagementSeq !== expectedSeq) {
        if (this.pendingDelivery === queuedEntry) this.pendingDelivery = null;
        return { ok: false, reasonCode: 'preempted_by_user' };
      }
      if (!delivered) {
        if (this.pendingDelivery === queuedEntry) this.pendingDelivery = null;
        if (!opts.force) this.nextAttemptAt = this.now() + 5 * 60_000;
        return { ok: false, reasonCode: 'delivery_failed', topicKey: candidate.topicKey };
      }

      if (delivered === 'queued') {
        // Hold accounting until `pet_say` / `pet_ask` actually succeeds (prevents false cooldown burn on silence/failure)
        return { ok: true, reasonCode: 'queued', text: draft, topicKey: candidate.topicKey };
      }

      // Direct-delivery hosts: clear queued hold & commit accounting immediately
      if (this.pendingDelivery === queuedEntry) this.pendingDelivery = null;
      const deliveredAt = new Date(this.now()).toISOString();
      this.lastProactiveAt = this.now();
      this.nextAttemptAt = 0;
      this.unansweredStreak += 1;
      if (candidate.kind === 'startup_greeting') this.greetingSentThisSession = true;
      this.ledger.recordDelivered({
        text: draft,
        topicKey: candidate.topicKey,
        ...(candidate.angle ? { angle: candidate.angle } : {}),
        deliveredAt,
      });

      return { ok: true, reasonCode: 'delivered', text: draft, topicKey: candidate.topicKey };
    } catch (err) {
      console.warn('[companion-proactive] draft generation failed:', err instanceof Error ? err.message : String(err));
      if (!opts.force) this.nextAttemptAt = this.now() + 15 * 60_000;
      return { ok: false, reasonCode: 'draft_empty' };
    } finally {
      this.inFlight = false;
    }
  }
}
