/**
 * High-signal desktop state transition detector.
 *
 * Emits meaningful inflection points (leaving a long focus stretch, ending a game session,
 * returning after AFK, sustained late-night activity) rather than raw alt-tab churn.
 */
import type { ActivityScene, DesktopContextConfig, DesktopTransitionEvent } from './types.ts';

const LONG_FOCUS_MIN_MS = 45 * 60_000;
const GAME_SESSION_MIN_MS = 15 * 60_000;
const LEAVE_CONFIRM_MS = 15_000;
const LATE_NIGHT_ACTIVE_MS = 20 * 60_000;
const TRANSITION_COOLDOWN_MS = 20 * 60_000;

function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function resolveAwayBaseIdleMs(idleMs: number | null, afkMinutes: number): number {
  const minMs = afkMinutes * 60_000;
  return typeof idleMs === 'number' && Number.isFinite(idleMs) ? Math.max(minMs, idleMs) : minMs;
}

export class TransitionDetector {
  private currentScene: ActivityScene | null = null;
  private sceneEnteredAt = 0;
  private pendingExit: {
    fromScene: ActivityScene;
    fromDurationMs: number;
    toScene: ActivityScene;
    sinceMs: number;
    processName: string | null;
    title: string | null;
  } | null = null;

  private lastFocusProc: string | null = null;
  private lastGameProc: string | null = null;
  private lastFocusEndAt = 0;
  private lastGameEndAt = 0;
  private lastReturnAt = 0;
  private awayEnteredIdleMs = 0;
  private lateNightStartAt: number | null = null;
  private lastLateNightDate: string | null = null;

  reset(): void {
    this.currentScene = null;
    this.sceneEnteredAt = 0;
    this.pendingExit = null;
    this.lastFocusProc = null;
    this.lastGameProc = null;
    this.awayEnteredIdleMs = 0;
    this.lateNightStartAt = null;
  }

  observe(sample: {
    nowMs: number;
    scene: ActivityScene;
    idleMs: number | null;
    processName: string | null;
    title: string | null;
    policy: DesktopContextConfig;
    /** Global Layer-0 privacy mode flag. */
    privacyMode?: boolean;
    /** Explicit upstream sensitivity flag (pauses transition detection without resetting focus/game duration). */
    sensitive?: boolean;
  }): DesktopTransitionEvent[] {
    const { nowMs, scene, idleMs, policy } = sample;
    if (!policy.enabled || sample.privacyMode === true) {
      this.reset();
      return [];
    }
    if (sample.sensitive) {
      this.pendingExit = null;
      return [];
    }

    const proc = policy.trackWindows ? (sample.processName?.trim() || null) : null;
    const title = policy.trackWindows ? (sample.title?.trim() || null) : null;
    const out: DesktopTransitionEvent[] = [];

    if (this.currentScene === null) {
      this.currentScene = scene;
      this.sceneEnteredAt = nowMs;
      this.awayEnteredIdleMs = scene === 'away' ? resolveAwayBaseIdleMs(idleMs, policy.afkMinutes) : 0;
      if (scene === 'deep_work') this.lastFocusProc = proc;
      if (scene === 'entertainment_game') this.lastGameProc = proc;
      return out;
    }

    if (scene === this.currentScene) {
      this.pendingExit = null;
      if (scene === 'deep_work' && proc) this.lastFocusProc = proc;
      if (scene === 'entertainment_game' && proc) this.lastGameProc = proc;
    } else {
      const fromScene = this.currentScene;
      const fromDurationMs = Math.max(0, nowMs - this.sceneEnteredAt);

      // Returning from away triggers immediately once user activity resumes.
      // `fromDurationMs` starts AFTER entering `away` (already idle >= afkMinutes), so floor extra away time to 1..5m.
      if (fromScene === 'away' && scene !== 'away' && (idleMs === null || idleMs < 15_000)) {
        const extraAwayMs = Math.max(1, Math.min(5, policy.afkMinutes)) * 60_000;
        if (fromDurationMs >= extraAwayMs && nowMs - this.lastReturnAt >= TRANSITION_COOLDOWN_MS) {
          this.lastReturnAt = nowMs;
          const baseIdleMs = this.awayEnteredIdleMs || policy.afkMinutes * 60_000;
          const mins = Math.max(1, Math.round((fromDurationMs + baseIdleMs) / 60_000));
          out.push({
            kind: 'returned_from_away',
            at: nowMs,
            summary: `用户离席约 ${mins} 分钟后刚刚回到电脑前`,
            durationMinutes: mins,
            fromScene,
            toScene: scene,
            processName: proc,
            title,
          });
        }
        this.currentScene = scene;
        this.sceneEnteredAt = nowMs;
        this.awayEnteredIdleMs = 0;
        this.pendingExit = null;
        this.lastFocusProc = scene === 'deep_work' ? proc : null;
        this.lastGameProc = scene === 'entertainment_game' ? proc : null;
      } else if (!this.pendingExit || this.pendingExit.toScene !== scene || this.pendingExit.fromScene !== fromScene) {
        this.pendingExit = { fromScene, fromDurationMs, toScene: scene, sinceMs: nowMs, processName: proc, title };
      } else if (nowMs - this.pendingExit.sinceMs >= LEAVE_CONFIRM_MS) {
        const { fromDurationMs: confirmedDur } = this.pendingExit;
        this.pendingExit = null;
        this.currentScene = scene;
        this.sceneEnteredAt = nowMs;
        this.awayEnteredIdleMs = scene === 'away' ? resolveAwayBaseIdleMs(idleMs, policy.afkMinutes) : 0;
        const prevFocusProc = this.lastFocusProc;
        const prevGameProc = this.lastGameProc;
        this.lastFocusProc = scene === 'deep_work' ? proc : null;
        this.lastGameProc = scene === 'entertainment_game' ? proc : null;

        if (fromScene === 'deep_work' && scene === 'casual' && confirmedDur >= LONG_FOCUS_MIN_MS && nowMs - this.lastFocusEndAt >= TRANSITION_COOLDOWN_MS) {
          this.lastFocusEndAt = nowMs;
          const mins = Math.round(confirmedDur / 60_000);
          const label = policy.trackWindows && prevFocusProc ? `（${prevFocusProc.replace(/\.exe$/i, '')}）` : '';
          out.push({
            kind: 'long_focus_ended',
            at: nowMs,
            summary: `用户刚刚结束了持续约 ${mins} 分钟的专注工作${label}，切换到日常状态`,
            durationMinutes: mins,
            fromScene,
            toScene: scene,
            processName: proc,
            title,
          });
        } else if (
          fromScene === 'entertainment_game'
          && (scene === 'casual' || scene === 'deep_work')
          && confirmedDur >= GAME_SESSION_MIN_MS
          && nowMs - this.lastGameEndAt >= TRANSITION_COOLDOWN_MS
        ) {
          this.lastGameEndAt = nowMs;
          const mins = Math.round(confirmedDur / 60_000);
          const label = policy.trackWindows && prevGameProc ? `（${prevGameProc.replace(/\.exe$/i, '')}）` : '';
          out.push({
            kind: 'game_session_ended',
            at: nowMs,
            summary: `用户刚刚结束了持续约 ${mins} 分钟的游戏/娱乐${label}`,
            durationMinutes: mins,
            fromScene,
            toScene: scene,
            processName: proc,
            title,
          });
        }
      }
    }

    // Late-night continuous activity check (00:00–04:59, >= 20 min active, once per night)
    const hour = new Date(nowMs).getHours();
    const todayKey = localDateKey(nowMs);
    if (hour >= 0 && hour < 5 && scene !== 'away') {
      if (this.lateNightStartAt === null) {
        this.lateNightStartAt = nowMs;
      } else if (nowMs - this.lateNightStartAt >= LATE_NIGHT_ACTIVE_MS && this.lastLateNightDate !== todayKey) {
        this.lastLateNightDate = todayKey;
        const mins = Math.round((nowMs - this.lateNightStartAt) / 60_000);
        out.push({
          kind: 'late_night_active',
          at: nowMs,
          summary: `现在是深夜 ${hour} 点多，用户已连续活跃约 ${mins} 分钟`,
          durationMinutes: mins,
          fromScene: scene,
          toScene: scene,
          processName: proc,
          title,
        });
      }
    } else {
      this.lateNightStartAt = null;
    }

    return out;
  }
}
