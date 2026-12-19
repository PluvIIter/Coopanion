import { describe, expect, it } from 'vitest';
import {
  ContextBlockRegistry,
  createCompanionServiceBus,
  sanitizeTriggerRecipe,
  type ContextBlockCollectRequest,
} from 'companion-runtime';

const baseReq: ContextBlockCollectRequest = {
  triggerId: 'user_message',
  nowMs: 1_000_000,
  acceptsImage: true,
  acceptsVideo: false,
};

describe('companion-sdk ContextBlockRegistry & TriggerRecipe', () => {
  it('supports register/unregister lifecycle, deduplication, error isolation, and privacy gating', async () => {
    let privacy = false;
    const bus = createCompanionServiceBus({
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const registry: ContextBlockRegistry = bus.blocks;
    let changes = 0;
    const unsub = registry.onChange(() => { changes += 1; });

    const disposeA = registry.register({
      id: 'desktop.foreground',
      label: '当前前台',
      kind: 'text',
      pluginId: 'desktop-context',
      isAvailable: () => true,
      collect: () => ({ text: '[当前前台] VS Code' }),
    });
    const disposeBad = registry.register({
      id: 'broken.block',
      label: '损坏积木',
      kind: 'text',
      pluginId: 'broken',
      isAvailable: () => true,
      collect: () => { throw new Error('boom'); },
    });
    const disposeOff = registry.register({
      id: 'os.media',
      label: '正在播放',
      kind: 'text',
      pluginId: 'os-sensors',
      isAvailable: () => false,
      collect: () => ({ text: 'should skip' }),
    });

    expect(changes).toBe(3);
    expect(registry.listAvailable('text').map((b) => b.id)).toEqual(['desktop.foreground', 'broken.block']);

    const collected = await registry.collectBlocks(
      ['desktop.foreground', 'desktop.foreground', 'broken.block', 'os.media', 'missing.block'],
      baseReq,
    );
    expect(collected.text).toBe('[当前前台] VS Code');
    expect(collected.includedIds).toEqual(['desktop.foreground']);

    // Privacy mode blocks all block collection
    privacy = true;
    expect(await registry.collectBlocks(['desktop.foreground'], baseReq)).toEqual({
      text: '',
      blobs: [],
      includedIds: [],
    });

    privacy = false;
    disposeA();
    disposeA(); // idempotent
    disposeBad();
    disposeOff();
    unsub();
    expect(changes).toBe(6);
    expect(registry.list()).toEqual([]);
  });

  it('sanitizes TriggerRecipe strictly against allowed visual modes', () => {
    const fallback = { enabled: true, contextBlocks: ['desktop.foreground'], visualMode: 'off' as const };
    expect(sanitizeTriggerRecipe({
      enabled: false,
      contextBlocks: ['desktop.foreground', ' desktop.foreground ', '', 123, 'os.media'],
      visualMode: 'pulse_frames',
      promptKey: 'proactive.custom',
    }, fallback, ['off', 'screenshot'])).toEqual({
      enabled: false,
      contextBlocks: ['desktop.foreground', 'os.media'],
      visualMode: 'off',
      promptKey: 'proactive.custom',
    });
  });
});
