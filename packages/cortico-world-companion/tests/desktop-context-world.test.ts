import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorldHost } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopContextEngine, type DesktopSensorProvider } from 'companion-context';
import { createInternalCompanionBus } from '../src/internal-bus.ts';
import { DesktopContextWorld } from '../src/context/desktop-context-module.ts';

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
    expect(bus.blocks.listAvailable('text').map((b) => b.id)).toEqual(['desktop.foreground', 'desktop.timeline']);
    const collected = await bus.blocks.collectBlocks(['desktop.foreground'], {
      triggerId: 'test',
      nowMs: Date.now(),
      acceptsImage: true,
      acceptsVideo: false,
    });
    expect(collected.text).toContain('main.ts');
    expect(world.tools().map((t) => t.name)).toContain('desktop_get_timeline');

    await world.stop();
    expect(bus.desktopContext).toBeNull();
    expect(bus.blocks.list()).toEqual([]);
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
});
