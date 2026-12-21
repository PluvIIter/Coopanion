import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorldHost } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopContextEngine, type DesktopSensorProvider } from 'companion-context';
import { createInternalCompanionBus } from '../src/internal-bus.ts';
import {
  COMPANION_EVENT_POLL_MS,
  DesktopContextWorld,
  WINDOW_SWITCH_DWELL_MS,
} from '../src/context/desktop-context-module.ts';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('cortico-world-desktop-context', () => {
  it('registers desktop.foreground and desktop.timeline blocks and publishes desktopContext on the bus', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-dc-world-'));
    dirs.push(dir);
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const sensors: DesktopSensorProvider = {
      start: () => {},
      stop: () => {},
      readForegroundWindow: () => ({ title: 'main.ts', processName: 'Code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }),
      readInputActivity: () => ({ idleMs: 1000, keyboardMouseIdleMs: 1000, gamepadIdleMs: null, gamepadActive: false, intensity: 'medium', activeTicksInWindow: 3, windowSec: 30 }),
      isFullscreenActive: () => false,
      getSystemIdleMs: () => 1000,
    };
    const engine = new DesktopContextEngine({ dir, sensors, isPrivacyMode: () => false });
    const world = new DesktopContextWorld({ engine, sensors, bus });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);

    expect(bus.desktopContext?.isAvailable()).toBe(true);
    expect(world.formatForegroundBlock()).toContain('main.ts');
    expect(world.tools().map((t) => t.name)).toContain('desktop_get_timeline');

    await world.stop();
    expect(bus.desktopContext).toBeNull();
  });

  it('suppresses burst_pause and window_switch when raw foreground window matches sensitivePatterns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-dc-sens-'));
    dirs.push(dir);
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    let fg = { title: 'KeePass Vault', processName: 'keepass.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
    let intensity: 'intense' | 'low' = 'intense';
    const sensors: DesktopSensorProvider = {
      start: () => {},
      stop: () => {},
      readForegroundWindow: () => fg,
      readInputActivity: () => ({ idleMs: 100, keyboardMouseIdleMs: 100, gamepadIdleMs: null, gamepadActive: false, intensity, activeTicksInWindow: 20, windowSec: 30 }),
      isFullscreenActive: () => false,
      getSystemIdleMs: () => 100,
    };
    const engine = new DesktopContextEngine({ dir, sensors, isPrivacyMode: () => false });
    engine.policy.update({ sensitivePatterns: ['keepass'] });
    const world = new DesktopContextWorld({ engine, sensors, bus });
    const emitted: string[] = [];
    bus.onCompanionEvent((ev) => emitted.push(`${ev.kind}:${ev.summary}`));
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);

    const sample = (world as unknown as { sampleCompanionEvents: (ms: number) => void }).sampleCompanionEvents.bind(world);
    sample(1_000);
    intensity = 'low';
    sample(2_000);
    sample(5_000);
    expect(emitted).toEqual([]);

    // Switching away from sensitive window establishes a fresh baseline instead of firing spurious window_switch
    fg = { title: 'Notes', processName: 'notepad.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    sample(6_000);
    sample(9_000);
    expect(emitted).toEqual([]);

    await world.stop();
  });

  it('emits window_switch on Edge tab change after dwell and ignores background tab-count churn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-dc-tabs-'));
    dirs.push(dir);
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    let fg = {
      title: 'Tab A 和另外 3 个页面 - 个人 - Microsoft\u200B Edge',
      processName: 'msedge.exe',
      processPath: null,
      fullscreen: false,
      fullscreenKind: 'none' as const,
    };
    const sensors: DesktopSensorProvider = {
      start: () => {},
      stop: () => {},
      readForegroundWindow: () => fg,
      readInputActivity: () => ({ idleMs: 100, keyboardMouseIdleMs: 100, gamepadIdleMs: null, gamepadActive: false, intensity: 'low', activeTicksInWindow: 1, windowSec: 30 }),
      isFullscreenActive: () => false,
      getSystemIdleMs: () => 100,
    };
    const engine = new DesktopContextEngine({ dir, sensors, isPrivacyMode: () => false });
    const world = new DesktopContextWorld({ engine, sensors, bus });
    const emitted: Array<{ kind: string; summary: string }> = [];
    bus.onCompanionEvent((ev) => emitted.push({ kind: ev.kind, summary: ev.summary }));

    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);

      // Establish initial baseline on Tab A via 500ms engine tick + 1000ms companion event poll under fake timers
      vi.advanceTimersByTime(COMPANION_EVENT_POLL_MS * 3);
      expect(emitted).toEqual([]);

      // Transient switch shorter than WINDOW_SWITCH_DWELL_MS must NOT emit window_switch
      fg = { ...fg, title: 'Tab X 和另外 3 个页面 - 个人 - Microsoft\u200B Edge' };
      vi.advanceTimersByTime(COMPANION_EVENT_POLL_MS);
      fg = { ...fg, title: 'Tab A 和另外 3 个页面 - 个人 - Microsoft\u200B Edge' };
      vi.advanceTimersByTime(COMPANION_EVENT_POLL_MS * 2);
      expect(emitted).toEqual([]);

      // Sustained switch to Tab B emits clean summary once WINDOW_SWITCH_DWELL_MS elapses
      fg = { ...fg, title: 'Tab B 和另外 3 个页面 - 个人 - Microsoft\u200B Edge' };
      vi.advanceTimersByTime(COMPANION_EVENT_POLL_MS * 2);
      expect(emitted).toEqual([]);
      vi.advanceTimersByTime(Math.max(COMPANION_EVENT_POLL_MS, WINDOW_SWITCH_DWELL_MS));
      expect(emitted).toEqual([{ kind: 'window_switch', summary: 'Edge · Tab B' }]);

      // Background tab count change on the same active tab must NOT emit window_switch
      fg = { ...fg, title: 'Tab B 和另外 4 个页面 - 个人 - Microsoft\u200B Edge' };
      vi.advanceTimersByTime(COMPANION_EVENT_POLL_MS * 4);
      expect(emitted).toHaveLength(1);
    } finally {
      await world.stop();
      vi.useRealTimers();
    }
  });
});
