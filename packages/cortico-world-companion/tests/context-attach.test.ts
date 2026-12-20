import { createInternalCompanionBus } from '../src/internal-bus.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlobInput, EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuxiliaryModelClient,
  
  DEFAULT_DECISION_BASE_URL,
  ModelPoolStore,
} from 'companion-runtime';
import { ContextAttachWorld } from '../src/attach/context-attach-module.ts';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('cortico-world-context-attach', () => {
  it('migrates legacy context_config.json toggles and composes blocks + anchored Decisions visual attach', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-attach-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'context'), { recursive: true });
    writeFileSync(join(dir, 'context', 'context_config.json'), JSON.stringify({
      enabled: true,
      foregroundInjection: true,
      touchAttachVisual: true,
      smartVisualAttachEnabled: true,
    }));

    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.blocks.register({
      id: 'desktop.foreground',
      label: '当前前台',
      kind: 'text',
      pluginId: 'desktop-context',
      isAvailable: () => true,
      collect: () => ({ text: '[当前前台] Game.exe' }),
    });
    bus.blocks.register({
      id: 'os.media',
      label: '正在播放',
      kind: 'text',
      pluginId: 'os-sensors',
      isAvailable: () => true,
      collect: () => ({ text: '[正在播放] Song A' }),
    });

    const pool = new ModelPoolStore(dir);
    const dec = pool.upsertProfile({ id: 'd1', capability: 'decision', baseUrl: DEFAULT_DECISION_BASE_URL, model: 'gemini-decision-2', apiKey: 'k' }).profile;
    pool.bindSlot('context-attach.visual', dec.id);
    bus.modelPool = pool;
    bus.auxClient = new AuxiliaryModelClient({
      store: pool,
      fetchImpl: async () => new Response(JSON.stringify({
        answers: { visual_need: { type: 'choice', choice: 'screenshot', confidence: 0.9 } },
        usage: { inputTokens: 20 },
      }), { status: 200 }),
    });

    const seenAnchors: Array<number | undefined> = [];
    bus.visualPulse = {
      isScreenshotAvailable: () => true,
      isAnyVisualAvailable: () => true,
      isRollingVideoEnabled: () => true,
      sampleVisualPulse: async () => null,
      clearVisualPulse: () => {},
      captureScreenshot: async (prefix, opts) => {
        seenAnchors.push(opts?.anchorAt);
        return {
          text: `${prefix} (anchored)`,
          blobs: [{ bytes: new Uint8Array([1, 2, 3]), mime: 'image/jpeg', name: 's.jpg', fallbackText: 's' }],
        };
      },
      captureRecentReplay: async () => null,
      captureDirectProactiveVisual: async () => null,
      getTurnAnchor: () => ({ anchorAt: 123456, bookmarkId: 'turn_1' }),
      recordUserTurnAnchor: () => ({ anchorAt: 123456, bookmarkId: 'turn_1' }),
    };

    const world = new ContextAttachWorld({ deployDir: dir, bus });
    expect(world.getConfig().userMessage.visualMode).toBe('decision_auto');
    expect(world.getConfig().petTouch.visualMode).toBe('screenshot');

    await world.saveConfig({
      userMessage: {
        enabled: true,
        contextBlocks: ['desktop.foreground', 'os.media'],
        visualMode: 'decision_auto',
      },
    });
    await world.start({
      pushDeferred: () => {},
      modelFacts: { accepts: () => true },
    } as unknown as WorldHost);

    const injected: Array<{ text: string; kind?: string; blobs?: BlobInput[] }> = [];
    const msg: EventEnvelope = {
      cursor: 1,
      type: 'desktop-pet.message',
      ts: new Date().toISOString(),
      source: 'desktop-pet',
      origin: 'external',
      text: '你看这关怎么过',
    };
    await world.handleDelivery([msg], (text, kind, blobs) => injected.push({ text, kind, blobs }));
    expect(injected.find((i) => i.kind === 'context_blocks')?.text).toBe('[当前前台] Game.exe\n[正在播放] Song A');
    expect(injected.find((i) => i.kind === 'context_visual')?.blobs).toHaveLength(1);
    expect(seenAnchors).toEqual([123456]);

    await world.stop();
    await pool.flush();
  });
});
