/**
 * Multi-stage Proactive Companion Engine with strict ordered gates:
 * 0. Admission Gate: master switch, quiet hours, idle cooldown * exponential backoff, privacy boundary.
 * 1. Candidate Selection: startup greeting (angle rotation) / pinned commitments / break reminder / gentle check-in.
 * 2. Hard Gate 1 — User Directives (runs BEFORE any anti-repeat persistence or logging; drops silently on hit).
 * 3. Hard Gate 2 — 3-Layer Anti-Repeat (exact + BM25 + topic cooldown).
 * 4. Hard Gate 3 — Atomic Round Preemption (aborts immediately if user interacted during generation).
 * 5. Commit-on-Delivery Accounting (writes anti-repeat ledger & increments unanswered streak ONLY on success).
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FileWriteQueue, type AuxiliaryModelClient } from 'companion-runtime';
import type { ExpressionGuard } from 'companion-expression';
import type { MemoryEngine } from 'companion-memory';
import { AntiRepeatLedger } from './anti-repeat.ts';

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
  };
}

export type ProactiveReasonCode =
  | 'delivered'
  | 'queued'
  | 'disabled'
  | 'quiet_hours'
  | 'fullscreen_active'
  | 'user_busy'
  | 'cooldown_active'
  | 'in_flight'
  | 'no_candidate'
  | 'draft_empty'
  | 'blocked_directive'
  | 'blocked_anti_repeat'
  | 'preempted_by_user';

export interface ProactiveOutcome {
  ok: boolean;
  reasonCode: ProactiveReasonCode;
  text?: string;
  topicKey?: string;
  directiveHitCount?: number;
}

export interface ProactiveCandidate {
  kind: 'startup_greeting' | 'pinned_followup' | 'break_reminder' | 'gentle_checkin';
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
  /** Optional desktop activity snapshot reader — called ONLY when `privacyMode === false`. */
  readActivitySummary?: () => string | null;
  /** Optional check returning true when a fullscreen app/game is currently focused (suppresses proactive outreach). */
  isFullscreenActive?: () => boolean;
  /** Optional OS keyboard/mouse idle duration in ms (resets continuous desk timer after AFK >= 15 min). */
  getSystemIdleMs?: () => number | null;
  /** Optional check returning true when the user is currently typing or speaking into the mic (suppresses outreach). */
  isUserBusy?: () => boolean;
  now?: () => number;
}

const GREETING_ANGLES = ['warm_hello', 'day_curiosity', 'gentle_checkin', 'light_mood'] as const;

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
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
  private readonly now: () => number;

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
    const startMs = this.now();
    this.launchedAt = startMs;
    this.lastUserActivityAt = startMs;
    this.sessionStartAt = startMs;
  }

  private loadConfig(): ProactiveConfig {
    const def = defaultProactiveConfig();
    if (!existsSync(this.cfgFile)) return def;
    try {
      return { ...def, ...(JSON.parse(readFileSync(this.cfgFile, 'utf8')) as Partial<ProactiveConfig>) };
    } catch {
      return def;
    }
  }

  getConfig(): ProactiveConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<ProactiveConfig>): ProactiveConfig {
    const next: ProactiveConfig = {
      ...this.config,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch.privacyMode === 'boolean' ? { privacyMode: patch.privacyMode } : {}),
      ...(typeof patch.startupGreeting === 'boolean' ? { startupGreeting: patch.startupGreeting } : {}),
      ...(typeof patch.breakReminder === 'boolean' ? { breakReminder: patch.breakReminder } : {}),
      intervalMinutes: clampInt(patch.intervalMinutes, 5, 480, this.config.intervalMinutes),
      breakMinutes: clampInt(patch.breakMinutes, 20, 360, this.config.breakMinutes),
      quietStartHour: clampInt(patch.quietStartHour, 0, 23, this.config.quietStartHour),
      quietEndHour: clampInt(patch.quietEndHour, 0, 23, this.config.quietEndHour),
    };
    void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`);
    this.config = next;
    return this.getConfig();
  }

  /** Flushes pending async config & ledger writes to disk. */
  async flush(): Promise<void> {
    await Promise.all([this.writer.flush(), this.ledger.flush()]);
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

  /** Clears a queued proactive delivery that ended silently or failed, WITHOUT burning cooldown or streak. */
  abortPendingDelivery(): void {
    this.pendingDelivery = null;
  }

  /** Returns whether a queued proactive outreach is currently awaiting final speech confirmation. */
  hasPendingDelivery(): boolean {
    if (this.pendingDelivery && this.now() - this.pendingDelivery.queuedAt > 5 * 60_000) {
      this.pendingDelivery = null;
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

  getStatus(): {
    config: ProactiveConfig;
    unansweredStreak: number;
    effectiveCooldownMinutes: number;
    recentOutreach: ReturnType<AntiRepeatLedger['getRecent']>;
  } {
    const mult = Math.min(4, 2 ** this.unansweredStreak);
    return {
      config: this.getConfig(),
      unansweredStreak: this.unansweredStreak,
      effectiveCooldownMinutes: this.config.intervalMinutes * mult,
      recentOutreach: this.ledger.getRecent(10),
    };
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

  /** Picks the highest-value proactive candidate right now, strictly honoring privacyMode & topic cooldowns. */
  selectCandidate(nowMs: number, force = false): ProactiveCandidate | null {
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

    if (!opts.force) {
      // Sync AFK state: if the OS has been idle >= 15 min (away/overnight), reset continuous desk session timer
      const osIdleMs = this.deps.getSystemIdleMs?.() ?? null;
      if (osIdleMs !== null && osIdleMs >= 15 * 60_000) {
        this.sessionStartAt = nowMs;
      }
      if (this.deps.isFullscreenActive?.()) {
        return { ok: false, reasonCode: 'fullscreen_active' };
      }
      if (this.deps.isUserBusy?.()) {
        return { ok: false, reasonCode: 'user_busy' };
      }
      const hour = new Date(nowMs).getHours();
      if (isWithinQuietHours(hour, this.config.quietStartHour, this.config.quietEndHour)) {
        return { ok: false, reasonCode: 'quiet_hours' };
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
          return { ok: false, reasonCode: 'cooldown_active' };
        }
        const mult = Math.min(4, 2 ** this.unansweredStreak);
        const cooldownMs = this.config.intervalMinutes * mult * 60_000;
        const sinceLast = nowMs - Math.max(this.lastUserActivityAt, this.lastProactiveAt);
        if (sinceLast < cooldownMs) {
          return { ok: false, reasonCode: 'cooldown_active' };
        }
      }
    }

    const candidate = this.selectCandidate(nowMs, opts.force);
    if (!candidate) return { ok: false, reasonCode: 'no_candidate' };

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
        throw err;
      }

      if (!delivered || this.engagementSeq !== expectedSeq) {
        if (this.pendingDelivery === queuedEntry) this.pendingDelivery = null;
        return { ok: false, reasonCode: 'preempted_by_user' };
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
    } catch {
      if (!opts.force) this.nextAttemptAt = this.now() + 15 * 60_000;
      return { ok: false, reasonCode: 'draft_empty' };
    } finally {
      this.inFlight = false;
    }
  }
}
