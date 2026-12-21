import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlobInput, EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { AuxiliaryModelClient, DecisionLogStore, ModelPoolStore } from 'companion-runtime';
import { CONTEXT_ROUTER_TIMEOUT_MS, ContextRouterWorld } from '../src/attach/context-router.ts';
import { createInternalCompanionBus } from '../src/internal-bus.ts';

describe('cortico-world-companion ContextRouterWorld', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('logs loud blocked warning when decision_auto is active with no Decision Model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-router-nomodel-'));
    dirs.push(dir);
    const modelPool = new ModelPoolStore(dir);
    const decisionLog = new DecisionLogStore();
    const auxClient = new AuxiliaryModelClient({ store: modelPool, decisionLog });
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.modelPool = modelPool;
    bus.decisionLog = decisionLog;
    bus.auxClient = auxClient;
    bus.visualPulse = {
      isScreenshotAvailable: () => true,
      isAnyVisualAvailable: () => true,
      isRollingVideoEnabled: () => false,
      isSnapshotArchiveEnabled: () => false,
      sampleVisualPulse: async () => null,
      readDualScaleFrames: async () => null,
      clearVisualPulse: () => {},
      captureScreenshot: async () => ({ text: '[shot]', blobs: [{ bytes: Buffer.from([1]), mime: 'image/jpeg', name: 's.jpg', fallbackText: 's' }] }),
      captureRecentReplay: async () => null,
      getTurnAnchor: () => null,
      recordUserTurnAnchor: () => null,
    };

    const router = new ContextRouterWorld({ deployDir: dir, bus });
    await router.start({ modelFacts: { accepts: () => true } } as unknown as WorldHost);

    const injected: Array<{ text: string; kind?: string; blobs?: BlobInput[] }> = [];
    const ev: EventEnvelope = {
      cursor: 1,
      source: 'pet',
      type: 'desktop-pet.message',
      origin: 'external',
      ts: new Date().toISOString(),
      text: '帮我看看这个报错',
      contextDelivery: 'deliver',
    };
    await router.handleDelivery([ev], (text, kind, blobs) => { injected.push({ text, kind, blobs }); });
    expect(decisionLog.list({ source: 'context-router', outcome: 'blocked' })[0]?.reason).toBe('no_decision_model');
    expect(injected.some((i) => i.kind === 'context_visual')).toBe(false);
    await router.stop();
  });

  it('uses single Decision Model to multi-select noul context blocks and screenshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-router-auto-'));
    dirs.push(dir);
    const modelPool = new ModelPoolStore(dir);
    await modelPool.upsertProfile({
      id: 'dec-r',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const decisionLog = new DecisionLogStore();
    let seenTimeoutMs = 0;
    let seenInputText = '';
    const auxClient = new AuxiliaryModelClient({
      store: modelPool,
      decisionLog,
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input?: Array<{ type?: string; text?: string }> };
        seenInputText = (body.input ?? []).map((b) => b.text ?? '').join('\n');
        return new Response(JSON.stringify({
          answers: {
            visual_need: { type: 'choice', choice: 'screenshot', confidence: 0.91 },
            need_timeline: { type: 'noul', noul: 0.8, confidence: 0.85 },
            need_clipboard: { type: 'noul', noul: 0.72, confidence: 0.8 },
            need_notifications: { type: 'noul', noul: 0.1, confidence: 0.9 },
          },
          usage: { inputTokens: 60 },
        }), { status: 200 });
      }) as typeof fetch,
    });
    const origDecide = auxClient.decide.bind(auxClient);
    auxClient.decide = (opts) => {
      seenTimeoutMs = opts.timeoutMs;
      return origDecide(opts);
    };

    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.modelPool = modelPool;
    bus.decisionLog = decisionLog;
    bus.auxClient = auxClient;
    bus.readAuthorizedContextSnapshot = async (nowMs = Date.now()) => ({
      foreground: '[当前前台] Code.exe',
      timeline: { text: '[近期轨迹] Browser -> Code.exe', updatedAt: nowMs, fresh: true },
      media: { text: '[当前媒体] Lo-fi', updatedAt: nowMs, fresh: true },
      hardware: null,
      notifications: { text: '[系统通知] unrelated ping', updatedAt: nowMs, fresh: true },
      clipboard: { text: '[剪贴板摘录] TypeError: undefined', updatedAt: nowMs - 45_000, fresh: true },
    });
    bus.visualPulse = {
      isScreenshotAvailable: () => true,
      isAnyVisualAvailable: () => true,
      isRollingVideoEnabled: () => false,
      isSnapshotArchiveEnabled: () => false,
      sampleVisualPulse: async () => null,
      readDualScaleFrames: async () => null,
      clearVisualPulse: () => {},
      captureScreenshot: async () => ({ text: '[当前屏幕画面]', blobs: [{ bytes: Buffer.from([1, 2]), mime: 'image/jpeg', name: 's.jpg', fallbackText: 's' }] }),
      captureRecentReplay: async () => null,
      getTurnAnchor: () => null,
      recordUserTurnAnchor: () => null,
    };

    const router = new ContextRouterWorld({ deployDir: dir, bus });
    await router.start({ modelFacts: { accepts: (m: string) => m.startsWith('image/') } } as unknown as WorldHost);

    const injected: Array<{ text: string; kind?: string; blobs?: BlobInput[] }> = [];
    const ev: EventEnvelope = {
      cursor: 1,
      source: 'pet',
      type: 'desktop-pet.message',
      origin: 'external',
      ts: new Date().toISOString(),
      text: '帮我看看刚才复制的报错',
      contextDelivery: 'deliver',
    };
    await router.handleDelivery([ev], (text, kind, blobs) => { injected.push({ text, kind, blobs }); });
    const ctxMsg = injected.find((i) => i.kind === 'context_blocks')!;
    expect(ctxMsg.text).toContain('Code.exe');
    expect(ctxMsg.text).toContain('TypeError: undefined');
    expect(ctxMsg.text).not.toContain('unrelated ping');
    expect(injected.find((i) => i.kind === 'context_visual')?.blobs).toHaveLength(1);

    const log = decisionLog.list({ source: 'context-router' })[0]!;
    expect(log.outcome).toBe('routed');
    expect(log.routeSelected?.visual).toBe('screenshot');
    expect(log.routeSelected?.blocks).toEqual(['desktop.timeline', 'os.clipboard']);
    expect(CONTEXT_ROUTER_TIMEOUT_MS).toBe(5_000);
    expect(seenTimeoutMs).toBe(CONTEXT_ROUTER_TIMEOUT_MS);
    expect(seenInputText).toMatch(/\(copied \d+[sm] ago\)/);

    await router.stop();
    await modelPool.flush();
  });

  it('attaches watch screenshot based on watchVisualPolicy even when ev.meta.attachScreenshot is false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-router-watch-'));
    dirs.push(dir);
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.visualPulse = {
      isScreenshotAvailable: () => true,
      isAnyVisualAvailable: () => true,
      isRollingVideoEnabled: () => false,
      isSnapshotArchiveEnabled: () => false,
      sampleVisualPulse: async () => null,
      readDualScaleFrames: async () => null,
      clearVisualPulse: () => {},
      captureScreenshot: async () => ({ text: '[watch shot]', blobs: [{ bytes: Buffer.from([1, 2]), mime: 'image/jpeg', name: 'w.jpg', fallbackText: 'w' }] }),
      captureRecentReplay: async () => null,
      getTurnAnchor: () => null,
      recordUserTurnAnchor: () => null,
    };
    const router = new ContextRouterWorld({ deployDir: dir, bus });
    await router.start({ modelFacts: { accepts: () => true } } as unknown as WorldHost);
    await router.saveConfig({ watchVisualPolicy: 'screenshot', contextOverride: 'none' });
    const injected: Array<{ kind?: string; blobCount: number }> = [];
    const ev: EventEnvelope = {
      cursor: 1,
      source: 'companion',
      type: 'desktop-context.watch',
      origin: 'internal',
      ts: new Date().toISOString(),
      text: 'watch fired',
      meta: { attachScreenshot: false },
      contextDelivery: 'deliver',
    };
    await router.handleDelivery([ev], (_t, kind, blobs) => { injected.push({ kind, blobCount: blobs?.length ?? 0 }); });
    expect(injected).toContainEqual({ kind: 'context_visual', blobCount: 1 });
    await router.stop();
  });

  it('supports manual 6-block selection, none mode, and migrates legacy foreground_only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-router-manual-'));
    dirs.push(dir);
    const modelPool = new ModelPoolStore(dir);
    const decisionLog = new DecisionLogStore();
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.modelPool = modelPool;
    bus.decisionLog = decisionLog;
    bus.auxClient = new AuxiliaryModelClient({ store: modelPool, decisionLog });
    bus.readAuthorizedContextSnapshot = async (nowMs = Date.now()) => ({
      foreground: '[FG] Code.exe',
      timeline: { text: '[TL] A -> B', updatedAt: nowMs, fresh: true },
      media: { text: '[MEDIA] Track', updatedAt: nowMs, fresh: true },
      hardware: { text: '[HW] 50%', updatedAt: nowMs, fresh: true },
      notifications: { text: '[NOTIF] Ping', updatedAt: nowMs, fresh: true },
      clipboard: { text: '[CLIP] Snippet', updatedAt: nowMs, fresh: true },
    });

    const router = new ContextRouterWorld({ deployDir: dir, bus });
    await router.start({ modelFacts: { accepts: () => true } } as unknown as WorldHost);

    const msg: EventEnvelope = {
      cursor: 1,
      source: 'pet',
      type: 'desktop-pet.message',
      origin: 'external',
      ts: new Date().toISOString(),
      text: 'hi',
      contextDelivery: 'deliver',
    };

    // Legacy foreground_only migrates to manual ['desktop.foreground']
    await router.saveConfig({ contextOverride: 'foreground_only' as never, chatVisualPolicy: 'off' });
    expect(router.getConfig().contextOverride).toBe('manual');
    expect(router.getConfig().manualBlocks).toEqual(['desktop.foreground']);

    // Manual mode injects only selected blocks (even omitting foreground/media when unchecked)
    await router.saveConfig({ contextOverride: 'manual', manualBlocks: ['os.clipboard', 'os.hardware'] });
    const injManual: Array<{ text: string; kind?: string }> = [];
    await router.handleDelivery([msg], (text, kind) => { injManual.push({ text, kind }); });
    const blockText = injManual.find((i) => i.kind === 'context_blocks')?.text ?? '';
    expect(blockText).toContain('[CLIP] Snippet');
    expect(blockText).toContain('[HW] 50%');
    expect(blockText).not.toContain('[FG] Code.exe');
    expect(blockText).not.toContain('[MEDIA] Track');

    // None mode injects zero text context
    await router.saveConfig({ contextOverride: 'none' });
    const injNone: Array<{ text: string; kind?: string }> = [];
    await router.handleDelivery([msg], (text, kind) => { injNone.push({ text, kind }); });
    expect(injNone.some((i) => i.kind === 'context_blocks')).toBe(false);

    await router.stop();
  });
});
