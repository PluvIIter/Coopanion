/**
 * Layer-0 global companion guardrails (`companion.privacyMode`, `companion.quietHoursEnabled`,
 * `companion.quietStartHour`, `companion.quietEndHour`) backed directly by Cortico's live `config.json` `companion` group,
 * plus ephemeral owner-keyed temporary DND locks (`HostGuardrails`).
 *
 * Every World reads this single source of truth via `HostGuardrails` so disabling any individual
 * extension never removes privacy or quiet-hours protection and unrelated plugins (e.g. Pomodoro,
 * Proactive) never depend on each other.
 */
import {
  isWithinQuietHours,
  type CompanionGuardrailsSnapshot,
  type HostGuardrails,
  type HostTemporaryDndEndedEvent,
  type HostTemporaryDndSnapshot,
} from 'companion-runtime';

export const DEFAULT_PRIVACY_MODE = false;
export const DEFAULT_QUIET_HOURS_ENABLED = true;
export const DEFAULT_QUIET_START_HOUR = 23;
export const DEFAULT_QUIET_END_HOUR = 8;

export const PRIVACY_MODE_KEY = 'companion.privacyMode';
export const QUIET_HOURS_ENABLED_KEY = 'companion.quietHoursEnabled';
export const QUIET_START_HOUR_KEY = 'companion.quietStartHour';
export const QUIET_END_HOUR_KEY = 'companion.quietEndHour';

export interface CompanionGuardrailsConfigSlice {
  privacyMode?: unknown;
  quietHoursEnabled?: unknown;
  quietStartHour?: unknown;
  quietEndHour?: unknown;
}

/** Accepts strictly boolean `true`; any other value evaluates to `false`. */
export function parseStrictPrivacyMode(raw: unknown): boolean {
  return raw === true;
}

/** Accepts strictly finite integers in `[0, 23]`; rejects `null`, `NaN`, strings, and floats. */
export function parseStrictHour(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 23) {
    return raw;
  }
  return fallback;
}

interface TemporaryDndEntry {
  ownerId: string;
  label?: string;
  expiresAtMs?: number;
}

export class CompanionGuardrails implements HostGuardrails {
  private privacyMode: boolean;
  private quietHoursEnabled: boolean;
  private quietStartHour: number;
  private quietEndHour: number;
  private readonly listeners = new Set<(snap: CompanionGuardrailsSnapshot) => void>();
  private readonly dndEndedListeners = new Set<(ev: HostTemporaryDndEndedEvent) => void>();
  private readonly dndLocks = new Map<string, TemporaryDndEntry>();

  constructor(initial?: CompanionGuardrailsConfigSlice) {
    this.privacyMode = parseStrictPrivacyMode(initial?.privacyMode);
    this.quietStartHour = parseStrictHour(initial?.quietStartHour, DEFAULT_QUIET_START_HOUR);
    this.quietEndHour = parseStrictHour(initial?.quietEndHour, DEFAULT_QUIET_END_HOUR);
    this.quietHoursEnabled = typeof initial?.quietHoursEnabled === 'boolean'
      ? initial.quietHoursEnabled
      : this.quietStartHour !== this.quietEndHour;
  }

  isPrivacyMode(): boolean {
    return this.privacyMode;
  }

  isQuietHours(hour = new Date().getHours()): boolean {
    if (!this.quietHoursEnabled) return false;
    return isWithinQuietHours(hour, this.quietStartHour, this.quietEndHour);
  }

  getSnapshot(): CompanionGuardrailsSnapshot {
    return {
      privacyMode: this.privacyMode,
      quietHoursEnabled: this.quietHoursEnabled,
      quietStartHour: this.quietStartHour,
      quietEndHour: this.quietEndHour,
    };
  }

  private pruneExpiredDnd(nowMs = Date.now()): void {
    for (const [ownerId, entry] of this.dndLocks) {
      if (entry.expiresAtMs !== undefined && nowMs >= entry.expiresAtMs) {
        this.dndLocks.delete(ownerId);
      }
    }
  }

  private readFirstRawDnd(): HostTemporaryDndSnapshot {
    const first = this.dndLocks.values().next().value;
    if (!first) return { active: false };
    return {
      active: true,
      ownerId: first.ownerId,
      ...(first.label ? { label: first.label } : {}),
      ...(first.expiresAtMs !== undefined ? { expiresAtMs: first.expiresAtMs } : {}),
    };
  }

  setTemporaryDnd(ownerId: string, active: boolean, detail?: { label?: string; expiresAtMs?: number }): void {
    const key = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!key) return;
    if (active && detail?.expiresAtMs !== undefined && (typeof detail.expiresAtMs !== 'number' || !Number.isFinite(detail.expiresAtMs))) {
      console.warn(`[guardrails] ignoring temporary DND lock "${key}" with non-finite expiresAtMs`);
      return;
    }
    const nowMs = Date.now();
    const prev = this.readFirstRawDnd();
    this.pruneExpiredDnd(nowMs);
    if (!active) {
      this.dndLocks.delete(key);
    } else {
      let expiresAtMs: number | undefined;
      if (detail?.expiresAtMs !== undefined) {
        if (detail.expiresAtMs <= nowMs) {
          this.dndLocks.delete(key);
          const nextAfterDrop = this.readFirstRawDnd();
          if (
            prev.active !== nextAfterDrop.active
            || prev.ownerId !== nextAfterDrop.ownerId
            || prev.label !== nextAfterDrop.label
            || prev.expiresAtMs !== nextAfterDrop.expiresAtMs
          ) {
            this.notifyListeners();
          }
          return;
        }
        expiresAtMs = detail.expiresAtMs;
      }
      const label = typeof detail?.label === 'string' && detail.label.trim()
        ? detail.label.trim().slice(0, 120)
        : undefined;
      this.dndLocks.set(key, {
        ownerId: key,
        ...(label ? { label } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      });
    }
    const next = this.readFirstRawDnd();
    if (
      prev.active !== next.active
      || prev.ownerId !== next.ownerId
      || prev.label !== next.label
      || prev.expiresAtMs !== next.expiresAtMs
    ) {
      this.notifyListeners();
    }
  }

  notifyTemporaryDndEnded(ownerId: string, label?: string): void {
    const key = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!key) return;
    const had = this.dndLocks.delete(key);
    if (had) this.notifyListeners();
    const ev: HostTemporaryDndEndedEvent = {
      ownerId: key,
      ...(typeof label === 'string' && label.trim() ? { label: label.trim().slice(0, 120) } : {}),
    };
    for (const listener of this.dndEndedListeners) {
      try {
        listener(ev);
      } catch (err) {
        console.warn('[guardrails] onTemporaryDndEnded listener failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  getTemporaryDnd(nowMs = Date.now()): HostTemporaryDndSnapshot {
    this.pruneExpiredDnd(nowMs);
    const first = this.dndLocks.values().next().value;
    if (!first) return { active: false };
    return {
      active: true,
      ownerId: first.ownerId,
      ...(first.label ? { label: first.label } : {}),
      ...(first.expiresAtMs !== undefined ? { expiresAtMs: first.expiresAtMs } : {}),
    };
  }

  onChange(listener: (snap: CompanionGuardrailsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onTemporaryDndEnded(listener: (ev: HostTemporaryDndEndedEvent) => void): () => void {
    this.dndEndedListeners.add(listener);
    return () => {
      this.dndEndedListeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    const next = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch (err) {
        console.warn('[guardrails] onChange listener failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  private emitIfChanged(prev: CompanionGuardrailsSnapshot): void {
    if (
      prev.privacyMode === this.privacyMode
      && prev.quietHoursEnabled === this.quietHoursEnabled
      && prev.quietStartHour === this.quietStartHour
      && prev.quietEndHour === this.quietEndHour
    ) {
      return;
    }
    this.notifyListeners();
  }

  /**
   * Binds reactive property accessors onto the live `config.companion` object so hot updates
   * from `/api/config` take effect immediately and notify subscribers without restarting Core.
   */
  attachConfig(companion: CompanionGuardrailsConfigSlice): void {
    this.privacyMode = parseStrictPrivacyMode(companion.privacyMode);
    this.quietStartHour = parseStrictHour(companion.quietStartHour, DEFAULT_QUIET_START_HOUR);
    this.quietEndHour = parseStrictHour(companion.quietEndHour, DEFAULT_QUIET_END_HOUR);
    this.quietHoursEnabled = typeof companion.quietHoursEnabled === 'boolean'
      ? companion.quietHoursEnabled
      : this.quietStartHour !== this.quietEndHour;

    Object.defineProperty(companion, 'privacyMode', {
      enumerable: true,
      configurable: true,
      get: () => this.privacyMode,
      set: (next: unknown) => {
        const prev = this.getSnapshot();
        if (next !== undefined && typeof next !== 'boolean') {
          console.warn(`[guardrails] 忽略非布尔 privacyMode 值：${String(next)}`);
          return;
        }
        this.privacyMode = parseStrictPrivacyMode(next);
        this.emitIfChanged(prev);
      },
    });

    Object.defineProperty(companion, 'quietHoursEnabled', {
      enumerable: true,
      configurable: true,
      get: () => this.quietHoursEnabled,
      set: (next: unknown) => {
        const prev = this.getSnapshot();
        if (next !== undefined && typeof next !== 'boolean') {
          console.warn(`[guardrails] 忽略非布尔 quietHoursEnabled 值：${String(next)}`);
          return;
        }
        this.quietHoursEnabled = typeof next === 'boolean' ? next : this.quietStartHour !== this.quietEndHour;
        this.emitIfChanged(prev);
      },
    });

    Object.defineProperty(companion, 'quietStartHour', {
      enumerable: true,
      configurable: true,
      get: () => this.quietStartHour,
      set: (next: unknown) => {
        const prev = this.getSnapshot();
        if (typeof next !== 'number' || !Number.isInteger(next) || next < 0 || next > 23) {
          console.warn(`[guardrails] 忽略无效 quietStartHour 值：${String(next)}（需为 0-23 整数）`);
          return;
        }
        this.quietStartHour = next;
        this.emitIfChanged(prev);
      },
    });

    Object.defineProperty(companion, 'quietEndHour', {
      enumerable: true,
      configurable: true,
      get: () => this.quietEndHour,
      set: (next: unknown) => {
        const prev = this.getSnapshot();
        if (typeof next !== 'number' || !Number.isInteger(next) || next < 0 || next > 23) {
          console.warn(`[guardrails] 忽略无效 quietEndHour 值：${String(next)}（需为 0-23 整数）`);
          return;
        }
        this.quietEndHour = next;
        this.emitIfChanged(prev);
      },
    });
  }
}
