import { describe, expect, it, vi } from 'vitest';
import {
  CompanionGuardrails,
  DEFAULT_PRIVACY_MODE,
  DEFAULT_QUIET_END_HOUR,
  DEFAULT_QUIET_HOURS_ENABLED,
  DEFAULT_QUIET_START_HOUR,
  parseStrictHour,
  parseStrictPrivacyMode,
} from '../core/guardrails.ts';
import { isWithinQuietHours } from 'companion-runtime';

describe('CompanionGuardrails', () => {
  it('enforces strict boolean privacyMode and integer 0..23 hours', () => {
    expect(parseStrictPrivacyMode(true)).toBe(true);
    expect(parseStrictPrivacyMode(false)).toBe(false);
    expect(parseStrictPrivacyMode('true')).toBe(false);
    expect(parseStrictPrivacyMode(1)).toBe(false);
    expect(parseStrictPrivacyMode(null)).toBe(false);

    expect(parseStrictHour(0, 23)).toBe(0);
    expect(parseStrictHour(23, 8)).toBe(23);
    expect(parseStrictHour(null, 23)).toBe(23);
    expect(parseStrictHour(NaN, 23)).toBe(23);
    expect(parseStrictHour(12.5, 23)).toBe(23);
    expect(parseStrictHour(-1, 23)).toBe(23);
    expect(parseStrictHour(24, 23)).toBe(23);
    expect(parseStrictHour('8', 23)).toBe(23);
  });

  it('handles quiet hours including midnight wrap-around and disabled equal hours', () => {
    expect(isWithinQuietHours(23, 23, 8)).toBe(true);
    expect(isWithinQuietHours(2, 23, 8)).toBe(true);
    expect(isWithinQuietHours(8, 23, 8)).toBe(false);
    expect(isWithinQuietHours(15, 23, 8)).toBe(false);
    expect(isWithinQuietHours(10, 9, 17)).toBe(true);
    expect(isWithinQuietHours(17, 9, 17)).toBe(false);
    expect(isWithinQuietHours(12, 5, 5)).toBe(false);
  });

  it('attaches reactive accessors and rejects invalid runtime mutations', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const raw: Record<string, unknown> = { privacyMode: false, quietHoursEnabled: true, quietStartHour: 22, quietEndHour: 7 };
    const guardrails = new CompanionGuardrails();
    guardrails.attachConfig(raw);

    const events: Array<{ privacyMode: boolean; quietHoursEnabled: boolean; quietStartHour: number; quietEndHour: number }> = [];
    guardrails.onChange((snap) => events.push(snap));

    raw.privacyMode = true;
    expect(guardrails.isPrivacyMode()).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ privacyMode: true, quietHoursEnabled: true, quietStartHour: 22, quietEndHour: 7 });
    expect(guardrails.isQuietHours(23)).toBe(true);

    raw.quietHoursEnabled = false;
    expect(guardrails.isQuietHours(23)).toBe(false);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ privacyMode: true, quietHoursEnabled: false, quietStartHour: 22, quietEndHour: 7 });

    // Invalid types are ignored without corrupting state or notifying listeners.
    raw.privacyMode = 'yes';
    raw.quietHoursEnabled = 'no';
    raw.quietStartHour = null;
    raw.quietEndHour = 25;
    expect(guardrails.getSnapshot()).toEqual({ privacyMode: true, quietHoursEnabled: false, quietStartHour: 22, quietEndHour: 7 });
    expect(events).toHaveLength(2);

    // Defaults when initial values absent.
    const empty = new CompanionGuardrails();
    expect(empty.getSnapshot()).toEqual({
      privacyMode: DEFAULT_PRIVACY_MODE,
      quietHoursEnabled: DEFAULT_QUIET_HOURS_ENABLED,
      quietStartHour: DEFAULT_QUIET_START_HOUR,
      quietEndHour: DEFAULT_QUIET_END_HOUR,
    });

    // Backward-compatibility default: equal start/end implies disabled when quietHoursEnabled is omitted or reset to undefined.
    const equalHours = new CompanionGuardrails({ quietStartHour: 5, quietEndHour: 5 });
    expect(equalHours.getSnapshot().quietHoursEnabled).toBe(false);
    expect(equalHours.isQuietHours(5)).toBe(false);
    const equalRaw: Record<string, unknown> = { privacyMode: false, quietStartHour: 5, quietEndHour: 5 };
    equalHours.attachConfig(equalRaw);
    equalRaw.quietHoursEnabled = true;
    expect(equalHours.getSnapshot().quietHoursEnabled).toBe(true);
    equalRaw.quietHoursEnabled = undefined;
    expect(equalHours.getSnapshot().quietHoursEnabled).toBe(false);

    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('tracks temporary DND locks, auto-expires them, and notifies when ended', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const guardrails = new CompanionGuardrails();
      const ended: Array<{ ownerId: string; label?: string }> = [];
      const changes: number[] = [];
      guardrails.onChange(() => changes.push(Date.now()));
      guardrails.onTemporaryDndEnded((ev) => ended.push(ev));

      expect(guardrails.getTemporaryDnd(1000)).toEqual({ active: false });

      guardrails.setTemporaryDnd('pomodoro', true, { label: '专注中', expiresAtMs: 5000 });
      expect(guardrails.getTemporaryDnd(2000)).toEqual({ active: true, ownerId: 'pomodoro', label: '专注中', expiresAtMs: 5000 });
      expect(changes).toHaveLength(1);

      // Non-finite and already-expired timestamps are rejected without creating unbounded or stale locks.
      guardrails.setTemporaryDnd('bad-nan', true, { label: '无效', expiresAtMs: Number.NaN });
      guardrails.setTemporaryDnd('bad-inf', true, { label: '无效', expiresAtMs: Number.POSITIVE_INFINITY });
      guardrails.setTemporaryDnd('already-past', true, { label: '过期', expiresAtMs: 500 });
      expect(guardrails.getTemporaryDnd(2000)).toEqual({ active: true, ownerId: 'pomodoro', label: '专注中', expiresAtMs: 5000 });
      expect(changes).toHaveLength(1);

      // Expired lock reports inactive automatically.
      expect(guardrails.getTemporaryDnd(5000)).toEqual({ active: false });

      // Extending expiresAtMs notifies listeners so downstream DND consumers stay in sync.
      vi.setSystemTime(6000);
      guardrails.setTemporaryDnd('pomodoro', true, { label: '专注中', expiresAtMs: 66_000 });
      const countAfterStart = changes.length;
      guardrails.setTemporaryDnd('pomodoro', true, { label: '专注中', expiresAtMs: 126_000 });
      expect(changes.length).toBe(countAfterStart + 1);

      // Removing a different key after the front lock expires still notifies listeners.
      vi.setSystemTime(130_000);
      guardrails.setTemporaryDnd('other', false);
      expect(changes.length).toBe(countAfterStart + 2);

      guardrails.setTemporaryDnd('pomodoro', true, { label: '专注中', expiresAtMs: 140_000 });
      guardrails.notifyTemporaryDndEnded('pomodoro', '短休息');
      expect(guardrails.getTemporaryDnd(135_000)).toEqual({ active: false });
      expect(ended).toEqual([{ ownerId: 'pomodoro', label: '短休息' }]);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
