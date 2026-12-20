/**
 * Dual-track trigger coalescer & adaptive heartbeat scheduler for `companion-proactive`.
 *
 * - Fast track: coalesces burst desktop/OS/visual events (`window_switch`, `media_changed`,
 *   `notification_arrived`, `clipboard_updated`, `burst_pause`, `visual_spike`) so rapid
 *   flips do not spam the Decision Model.
 * - Steady track: adaptive heartbeat choosing `gameHeartbeatSeconds` during high-activity
 *   game/video/fullscreen states and `normalHeartbeatSeconds` during regular desktop states.
 */
import type { ProactiveDecisionConfig } from './config.ts';

export type ProactiveTriggerReason =
  | 'window_switch'
  | 'media_changed'
  | 'notification_arrived'
  | 'clipboard_updated'
  | 'burst_pause'
  | 'visual_spike'
  | 'long_focus_ended'
  | 'game_session_ended'
  | 'returned_from_away'
  | 'late_night_active'
  | 'break_reminder'
  | 'startup_greeting'
  | 'heartbeat_game'
  | 'heartbeat_normal'
  | 'manual_trigger'
  | 'manual_preview';

export interface QueuedTriggerEvent {
  reason: ProactiveTriggerReason;
  at: number;
  summary: string;
}

const EVENT_PRIORITY: Readonly<Record<ProactiveTriggerReason, number>> = {
  manual_preview: 100,
  manual_trigger: 95,
  visual_spike: 80,
  break_reminder: 78,
  burst_pause: 75,
  long_focus_ended: 72,
  game_session_ended: 72,
  returned_from_away: 70,
  late_night_active: 65,
  window_switch: 60,
  startup_greeting: 55,
  media_changed: 50,
  notification_arrived: 50,
  clipboard_updated: 45,
  heartbeat_game: 20,
  heartbeat_normal: 10,
};

export const FAST_EVENT_MIN_GAP_MS = 8_000;
export const PENDING_EVENT_TTL_MS = 90_000;

export class ProactiveTriggerBus {
  private pending: QueuedTriggerEvent | null = null;
  private lastDispatchedAt = 0;
  private lastHeartbeatAt = 0;

  private pruneExpired(nowMs: number): void {
    if (this.pending && nowMs - this.pending.at > PENDING_EVENT_TTL_MS) {
      this.pending = null;
    }
  }

  /** Queues a fast-track event, keeping the highest-priority summary when multiple arrive close together. */
  enqueue(reason: ProactiveTriggerReason, summary: string, at: number): void {
    this.pruneExpired(at);
    const incoming: QueuedTriggerEvent = { reason, at, summary };
    if (!this.pending) {
      this.pending = incoming;
      return;
    }
    if (EVENT_PRIORITY[reason] >= EVENT_PRIORITY[this.pending.reason]) {
      this.pending = incoming;
    }
  }

  /** Peeks the next due trigger without advancing timers or clearing the pending event. */
  peekDue(opts: {
    nowMs: number;
    highActivity: boolean;
    cfg: ProactiveDecisionConfig;
  }): { event: QueuedTriggerEvent; fromPending: boolean; isHeartbeat: boolean } | null {
    const { nowMs, highActivity, cfg } = opts;
    this.pruneExpired(nowMs);
    if (this.pending && nowMs - this.lastDispatchedAt >= FAST_EVENT_MIN_GAP_MS) {
      return { event: this.pending, fromPending: true, isHeartbeat: false };
    }
    const hbEnabled = highActivity ? cfg.gameHeartbeatEnabled !== false : cfg.normalHeartbeatEnabled !== false;
    if (!hbEnabled) return null;
    const hbSec = highActivity ? cfg.gameHeartbeatSeconds : cfg.normalHeartbeatSeconds;
    const hbMs = Math.max(10, hbSec) * 1000;
    if (this.lastHeartbeatAt === 0 || nowMs - this.lastHeartbeatAt >= hbMs) {
      // Never discard a higher-priority fast event when the heartbeat fires simultaneously.
      if (this.pending) {
        return { event: this.pending, fromPending: true, isHeartbeat: true };
      }
      return {
        event: {
          reason: highActivity ? 'heartbeat_game' : 'heartbeat_normal',
          at: nowMs,
          summary: highActivity ? 'Adaptive high-activity heartbeat' : 'Adaptive desktop heartbeat',
        },
        fromPending: false,
        isHeartbeat: true,
      };
    }
    return null;
  }

  /** Commits a peeked trigger after all local gates (min_silence, hourlyBudget) pass. */
  consumeDue(
    peeked: { event: QueuedTriggerEvent; fromPending: boolean; isHeartbeat: boolean },
    nowMs: number,
  ): void {
    if (peeked.fromPending && this.pending === peeked.event) {
      this.pending = null;
    }
    this.lastDispatchedAt = nowMs;
    if (peeked.isHeartbeat || peeked.fromPending) {
      this.lastHeartbeatAt = nowMs;
    }
  }

  /** Computes and consumes the next due trigger, or returns `null` when idle. */
  pollDue(opts: {
    nowMs: number;
    highActivity: boolean;
    cfg: ProactiveDecisionConfig;
  }): QueuedTriggerEvent | null {
    const peeked = this.peekDue(opts);
    if (!peeked) return null;
    this.consumeDue(peeked, opts.nowMs);
    return peeked.event;
  }

  /** Records that a manual or external evaluation occurred so heartbeats wait a full cycle. */
  markDispatched(nowMs: number): void {
    this.pending = null;
    this.lastDispatchedAt = nowMs;
    this.lastHeartbeatAt = nowMs;
  }

  /** Clears queued fast-track events (e.g. on privacy toggle, quiet hours, or stop). */
  clearPending(): void {
    this.pending = null;
  }

  /** Resets all timers and pending events. */
  reset(): void {
    this.pending = null;
    this.lastDispatchedAt = 0;
    this.lastHeartbeatAt = 0;
  }

  hasPending(): boolean {
    return this.pending !== null;
  }

  nextHeartbeatInMs(nowMs: number, highActivity: boolean, cfg: ProactiveDecisionConfig): number | null {
    const hbEnabled = highActivity ? cfg.gameHeartbeatEnabled !== false : cfg.normalHeartbeatEnabled !== false;
    if (!hbEnabled) return null;
    const hbMs = Math.max(10, highActivity ? cfg.gameHeartbeatSeconds : cfg.normalHeartbeatSeconds) * 1000;
    if (this.lastHeartbeatAt === 0) return 0;
    return Math.max(0, hbMs - (nowMs - this.lastHeartbeatAt));
  }

  /** Returns live queue and timer state for the Debug tab. */
  getDebugState(nowMs: number): {
    pending: (QueuedTriggerEvent & { ttlRemainingMs: number }) | null;
    lastDispatchedAt: number;
    lastHeartbeatAt: number;
  } {
    this.pruneExpired(nowMs);
    return {
      pending: this.pending
        ? { ...this.pending, ttlRemainingMs: Math.max(0, PENDING_EVENT_TTL_MS - (nowMs - this.pending.at)) }
        : null,
      lastDispatchedAt: this.lastDispatchedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
    };
  }
}
