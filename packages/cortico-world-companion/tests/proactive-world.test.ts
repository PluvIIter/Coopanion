import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlobInput, EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { createInternalCompanionBus } from '../src/internal-bus.ts';
import { PROACTIVE_EVENT_TYPE, ProactiveWorld } from '../src/proactive/proactive-module.ts';

describe('cortico-world-proactive', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('assembles TriggerRecipe text blocks across sensor plugins and attaches visual via service bus', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pro-world-'));
    dirs.push(dir);
    let privacy = false;
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.blocks.register({
      id: 'desktop.foreground',
      label: '前台',
      kind: 'text',
      pluginId: 'desktop-context',
      isAvailable: () => true,
      collect: () => ({ text: '[当前前台] Elden Ring' }),
    });
    bus.blocks.register({
      id: 'os.media',
      label: '媒体',
      kind: 'text',
      pluginId: 'os-sensors',
      isAvailable: () => true,
      collect: () => ({ text: '[当前媒体] Boss Theme' }),
    });
    bus.visualPulse = {
      isScreenshotAvailable: () => true,
      isAnyVisualAvailable: () => true,
      isRollingVideoEnabled: () => false,
      sampleVisualPulse: async () => null,
      clearVisualPulse: () => {},
      captureScreenshot: async (prefix = '[当前屏幕画面]') => ({
        text: prefix,
        blobs: [{ bytes: Buffer.from([1, 2, 3]), mime: 'image/jpeg', name: 's.jpg', fallbackText: 's' }],
      }),
      captureRecentReplay: async () => null,
      captureDirectProactiveVisual: async () => ({
        text: '[当前屏幕画面]',
        blobs: [{ bytes: Buffer.from([4, 5, 6]), mime: 'image/jpeg', name: 'g.jpg', fallbackText: 'g' }],
      }),
      getTurnAnchor: () => null,
      recordUserTurnAnchor: () => null,
    };

    const world = new ProactiveWorld({ deployDir: dir, bus });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: (m: string) => m.startsWith('image/') } } as unknown as WorldHost);
    world.proactive.updateConfig({
      enabled: true,
      recipes: {
        ...world.proactive.getConfig().recipes,
        game_companion: {
          enabled: true,
          contextBlocks: ['desktop.foreground', 'os.media'],
          visualMode: 'screenshot',
        },
      },
    });

    const injected: Array<{ text: string; kind?: string; blobs?: BlobInput[] }> = [];
    const ev: EventEnvelope = {
      cursor: 1,
      type: PROACTIVE_EVENT_TYPE,
      ts: new Date().toISOString(),
      source: 'proactive',
      origin: 'internal',
      meta: { kind: 'game_companion' },
      text: '[游戏陪玩]',
    };
    await world.handleDelivery([ev], (text, kind, blobs) => {
      injected.push({ text, kind, blobs });
    });

    expect(injected.some((i) => i.kind === 'proactive_context' && i.text.includes('Elden Ring') && i.text.includes('Boss Theme'))).toBe(true);
    expect(injected.some((i) => i.kind === 'proactive_visual' && (i.blobs?.length ?? 0) === 1)).toBe(true);

    // Privacy mode suppresses both blocks and visuals
    privacy = true;
    const privInjected: Array<{ kind?: string }> = [];
    await world.handleDelivery([ev], (_t, kind) => privInjected.push({ kind }));
    expect(privInjected).toHaveLength(0);

    await world.stop();
  });

  it('degrades gracefully when desktopContext and visualPulse are absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pro-solo-'));
    dirs.push(dir);
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const world = new ProactiveWorld({ deployDir: dir, bus });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => false } } as unknown as WorldHost);
    const status = await world.webUi('zh').invoke!('proactive', 'status', []) as { environmentAvailable: boolean; visionAvailable: boolean; availableBlocks: unknown[] };
    expect(status.environmentAvailable).toBe(false);
    expect(status.visionAvailable).toBe(false);
    expect(status.availableBlocks).toEqual([]);
    await world.stop();
  });

  it('re-checks privacyMode after async collectBlocks before attaching visuals', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pro-priv-race-'));
    dirs.push(dir);
    let privacy = false;
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.blocks.register({
      id: 'os.notifications',
      label: '通知',
      kind: 'text',
      pluginId: 'os-sensors',
      isAvailable: () => true,
      collect: async () => {
        // Privacy turns ON mid-await inside collectBlocks
        privacy = true;
        return { text: '[通知] x' };
      },
    });
    let captureCalls = 0;
    bus.visualPulse = {
      isScreenshotAvailable: () => true,
      isAnyVisualAvailable: () => true,
      isRollingVideoEnabled: () => false,
      sampleVisualPulse: async () => null,
      clearVisualPulse: () => {},
      captureScreenshot: async () => { captureCalls += 1; return { text: 's', blobs: [{ bytes: Buffer.from([1]), mime: 'image/jpeg', name: 's.jpg', fallbackText: 's' }] }; },
      captureRecentReplay: async () => null,
      captureDirectProactiveVisual: async () => { captureCalls += 1; return null; },
      getTurnAnchor: () => null,
      recordUserTurnAnchor: () => null,
    };
    const world = new ProactiveWorld({ deployDir: dir, bus });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    world.proactive.updateConfig({
      enabled: true,
      recipes: {
        ...world.proactive.getConfig().recipes,
        game_companion: { enabled: true, contextBlocks: ['os.notifications'], visualMode: 'screenshot' },
      },
    });
    const injected: Array<{ kind?: string }> = [];
    await world.handleDelivery([{
      cursor: 1,
      type: PROACTIVE_EVENT_TYPE,
      ts: new Date().toISOString(),
      source: 'proactive',
      origin: 'internal',
      meta: { kind: 'game_companion' },
      text: '[游戏陪玩]',
    }], (_t, kind) => injected.push({ kind }));
    expect(captureCalls).toBe(0);
    expect(injected).toHaveLength(0);
    await world.stop();
  });
});
