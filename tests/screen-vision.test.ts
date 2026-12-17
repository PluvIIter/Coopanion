import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolDef, WorldHost } from 'cortico/core/types.ts';
import { AuxiliaryModelClient, CompanionEnvStore, FileWriteQueue, TierSettingsStore } from 'companion-runtime';
import { ExpressionGuard } from 'companion-expression';
import { MemoryEngine } from 'companion-memory';
import { ProactiveEngine } from 'companion-proactive';
import { CompanionBrainWorld } from '../core/companion-world.ts';
import { ScreenVisionWorld, screenVisionWorldDefinition } from '../core/plugins/screen-vision-world.ts';
import { TtsWorld, ttsWorldDefinition } from '../core/plugins/tts-world.ts';
import { isSensitiveWindow, ScreenVisionController, type ScreenVisionTransport } from '../core/screen-vision.ts';
import { TtsEngine, type TtsPlaybackTransport } from '../core/tts-engine.ts';

type DeliveredEvent = Parameters<CompanionBrainWorld['handleDelivery']>[0][number];

function makeWorldHost(accepts: (mime: string) => boolean): WorldHost {
  return {
    push: () => {},
    pushDeferred: () => {},
    modelFacts: { model: () => 'test-model', contextWindow: () => 128_000, accepts },
  } as Partial<WorldHost> as WorldHost;
}

type ToolCtx = Parameters<ToolDef['handler']>[1];
function makeToolCtx(): ToolCtx {
  return {} as Partial<NonNullable<ToolCtx>> as ToolCtx;
}

describe('Plan A & Phase 2B: independent ScreenVisionWorld, TtsWorld & CompanionBrainWorld', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeTransport() {
    const recorderCalls: Array<{ enabled: boolean; durationSec: number; fps: number }> = [];
    const transport: ScreenVisionTransport = {
      captureScreenshot: async () => ({
        ok: true,
        jpegBase64: Buffer.from('FAKE_JPEG_FRAME').toString('base64'),
        width: 1280,
        height: 720,
      }),
      configureRecorder: (cfg) => {
        recorderCalls.push({ enabled: cfg.enabled, durationSec: cfg.durationSec, fps: cfg.fps });
      },
      captureClip: async ({ wantVideo }) => ({
        ok: true,
        ...(wantVideo ? { videoBase64: Buffer.from('FAKE_WEBM_CLIP').toString('base64'), videoMime: 'video/webm', durationSec: 15 } : {}),
        frames: [
          { jpegBase64: Buffer.from('F1').toString('base64'), offsetSec: 12 },
          { jpegBase64: Buffer.from('F2').toString('base64'), offsetSec: 6 },
          { jpegBase64: Buffer.from('F3').toString('base64'), offsetSec: 0 },
        ],
      }),
      dispose: () => {},
    };
    return { transport, recorderCalls };
  }

  it('blocks sensitive windows (built-in & custom) and auto-pauses rolling video on AFK/privacy/sensitive windows', async () => {
    expect(isSensitiveWindow({ title: '1Password Vault', processName: '1Password.exe' })).toBeTruthy();
    expect(isSensitiveWindow({ title: '支付宝 - 收银台', processName: 'msedge.exe' })).toBeTruthy();
    expect(isSensitiveWindow({ title: 'InPrivate - Edge', processName: 'msedge.exe' })).toBeTruthy();
    expect(isSensitiveWindow({ title: '公司工资表.xlsx', processName: 'excel.exe' }, ['工资表'])).toBe('工资表');
    expect(isSensitiveWindow({ title: 'ELDEN RING', processName: 'eldenring.exe' })).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'companion-vision-'));
    dirs.push(dir);
    const { transport, recorderCalls } = makeTransport();
    const ctrl = new ScreenVisionController(dir, transport);
    const gameWin = { title: 'ELDEN RING', processName: 'eldenring.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' as const };
    const bankWin = { title: '网上银行登录', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' as const };

    ctrl.updateConfig({ screenVisionEnabled: true, rollingVideoEnabled: true, videoDurationSec: 15, videoFps: 2 });

    ctrl.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    expect(ctrl.getStatus().recorderActive).toBe(true);
    expect(recorderCalls.at(-1)?.enabled).toBe(true);

    ctrl.syncRecorderState({ privacyMode: false, isAway: true, windowInfo: gameWin });
    expect(ctrl.getStatus().recorderActive).toBe(false);
    expect(recorderCalls.at(-1)?.enabled).toBe(false);

    ctrl.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: bankWin });
    expect(ctrl.getStatus().recorderActive).toBe(false);
    const blockedShot = await ctrl.captureScreen(bankWin, false);
    expect(blockedShot.ok).toBe(false);
    expect(blockedShot.error).toContain('敏感窗口');

    ctrl.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    const geminiClip = await ctrl.captureRecentReplay({ windowInfo: gameWin, privacyMode: false, modelAcceptsVideo: true });
    expect(geminiClip.ok).toBe(true);
    expect(geminiClip.mode).toBe('video');
    expect(geminiClip.videoMime).toBe('video/webm');

    const openaiClip = await ctrl.captureRecentReplay({ windowInfo: gameWin, privacyMode: false, modelAcceptsVideo: false });
    expect(openaiClip.ok).toBe(true);
    expect(openaiClip.mode).toBe('keyframes');
    expect(openaiClip.frames).toHaveLength(3);

    ctrl.stop();
    await ctrl.flush();
  });

  it('isolates look_screen & look_recent_video in ScreenVisionWorld, stops recorder on disable, and keeps CompanionBrainWorld pure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-vision-world-'));
    dirs.push(dir);
    const { transport, recorderCalls } = makeTransport();
    const vision = new ScreenVisionController(join(dir, 'vision'), transport);
    const tiers = new TierSettingsStore(dir);
    const client = new AuxiliaryModelClient({ store: tiers });

    const gameWin = {
      title: 'ELDEN RING',
      processName: 'eldenring.exe',
      processPath: 'D:\\Steam\\steamapps\\common\\ELDEN RING\\eldenring.exe',
      fullscreen: true,
      fullscreenKind: 'd3d_game' as const,
    };

    const brain = new CompanionBrainWorld({
      deployDir: dir,
      getWorkspaceDir: () => join(dir, 'ws'),
      client,
      vision,
      reloadPrefix: async () => {},
      readForegroundWindow: () => gameWin,
      readInputActivity: () => ({
        idleMs: 200,
        keyboardMouseIdleMs: 200,
        gamepadIdleMs: 200,
        gamepadActive: true,
        intensity: 'intense',
        activeTicksInWindow: 25,
        windowSec: 30,
      }),
    });

    const visionWorld = new ScreenVisionWorld({
      vision,
      reloadPrefix: async () => {},
      readForegroundWindow: () => gameWin,
      isPrivacyMode: () => false,
      getAfkThresholdMs: () => 180_000,
    });

    // CompanionBrainWorld owns ONLY recall_memory (zero vision/tts coupling)
    expect(brain.tools().map((t) => t.name)).toEqual(['recall_memory']);
    // ScreenVisionWorld starts OFF -> zero visual tools
    expect(visionWorld.tools()).toEqual([]);

    // Enable both vision toggles -> tools appear exclusively on ScreenVisionWorld
    vision.updateConfig({ screenVisionEnabled: true, rollingVideoEnabled: true });
    expect(visionWorld.tools().map((t) => t.name)).toEqual(['look_screen', 'look_recent_video']);
    expect(brain.tools().map((t) => t.name)).toEqual(['recall_memory']);

    const host = makeWorldHost((mime) => mime === 'video/webm' || mime.startsWith('image/'));
    await brain.start(host);
    await visionWorld.start(host);

    const injected: Array<{ text: string; kind?: string }> = [];
    const userEvent: DeliveredEvent = { cursor: 1, source: 'desktop-pet', type: 'desktop-pet.message', origin: 'external', text: '帮我看看这里怎么过', meta: { text: '帮我看看这里怎么过' }, ts: new Date().toISOString() };
    await brain.handleDelivery([userEvent], (text, kind) => injected.push({ text, kind }));
    expect(injected.some((i) => i.kind === 'foreground_context' && i.text.includes('ELDEN RING') && i.text.includes('游戏/娱乐'))).toBe(true);

    const lookTool = visionWorld.tools().find((t) => t.name === 'look_screen')!;
    const shotOut = await lookTool.handler({}, makeToolCtx()) as { text: string; blobs?: Array<{ mime: string }> };
    expect(shotOut.text).toContain('ELDEN RING');
    expect(shotOut.blobs?.[0]?.mime).toBe('image/jpeg');

    const videoTool = visionWorld.tools().find((t) => t.name === 'look_recent_video')!;
    const vidOut = await videoTool.handler({}, makeToolCtx()) as { text: string; blobs?: Array<{ mime: string }> };
    expect(vidOut.blobs?.[0]?.mime).toBe('video/webm');

    // Panel RPC testShot & testClip work end-to-end
    const shotRpc = await visionWorld.webUi().invoke!('vision', 'testShot', []) as { ok: boolean };
    expect(shotRpc.ok).toBe(true);
    const clipRpc = await visionWorld.webUi().invoke!('vision', 'testClip', []) as { ok: boolean; mode?: string };
    expect(clipRpc.ok).toBe(true);
    expect(clipRpc.mode).toBe('video');

    // Stopping ScreenVisionWorld immediately tears down Electron's recorder (`enabled: false`)
    await visionWorld.stop();
    expect(vision.isWorldEnabled()).toBe(false);
    expect(recorderCalls.at(-1)?.enabled).toBe(false);

    await brain.stop();
    vision.stop();
    await tiers.flush();
  });

  it('toggles TtsWorld independently via start/stop and exposes strict persistence flush', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-tts-world-'));
    dirs.push(dir);
    let stopCalls = 0;
    const playback: TtsPlaybackTransport = {
      enqueueChunk: () => {},
      stop: () => { stopCalls += 1; },
      dispose: () => {},
    };
    const envStore = new CompanionEnvStore(dir);
    const engine = new TtsEngine({ deployDir: dir, envStore, transport: playback });
    let petRefreshes = 0;
    const ttsWorld = new TtsWorld({
      tts: engine,
      onConfigChange: () => { petRefreshes += 1; },
    });

    await ttsWorld.start(makeWorldHost(() => false));
    expect(engine.isWorldEnabled()).toBe(true);
    await ttsWorld.webUi().invoke!('tts', 'save', [{ mode: 'edge_tts', edge: { voice: 'zh-CN-YunxiNeural', pitch: '+0Hz' } }]);
    expect(engine.getStatus().config.mode).toBe('edge_tts');
    expect(engine.getStatus().config.edge.voice).toBe('zh-CN-YunxiNeural');
    expect(petRefreshes).toBeGreaterThanOrEqual(2);

    await ttsWorld.stop();
    expect(engine.isWorldEnabled()).toBe(false);
    expect(stopCalls).toBeGreaterThanOrEqual(1);
    expect(engine.isExternalSpeechActive()).toBe(false);

    // FileWriteQueue.flushStrict rejects on unwritable target (e.g., an existing directory path) instead of faking success
    const writer = new FileWriteQueue();
    void writer.writeAtomic(dir, '{}');
    await expect(writer.flushStrict()).rejects.toThrow();

    await engine.stop();
    await envStore.flush();
  });

  it('never leaks sensitive window titles in [当前前台] injection and surfaces recorder errors cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-vision-priv-'));
    dirs.push(dir);
    const stateHolder: { cb: ((st: { running: boolean; error: string | null }) => void) | null } = { cb: null };
    const tiers = new TierSettingsStore(dir);
    const client = new AuxiliaryModelClient({ store: tiers });
    const { transport: privTransport } = makeTransport();
    const privVision = new ScreenVisionController(join(dir, 'vision-priv'), privTransport);
    privVision.setWorldEnabled(true);
    const brain = new CompanionBrainWorld({
      deployDir: dir,
      getWorkspaceDir: () => join(dir, 'ws'),
      client,
      vision: privVision,
      reloadPrefix: async () => {},
      readForegroundWindow: () => ({
        title: '1Password Vault - Bank Credentials',
        processName: '1Password.exe',
        processPath: null,
        fullscreen: false,
        fullscreenKind: 'none',
      }),
    });
    await brain.start(makeWorldHost(() => false));
    const injected: Array<{ text: string; kind?: string }> = [];
    const ev: DeliveredEvent = { cursor: 2, source: 'desktop-pet', type: 'desktop-pet.message', origin: 'external', text: '在吗', meta: { text: '在吗' }, ts: new Date().toISOString() };
    await brain.handleDelivery([ev], (text, kind) => injected.push({ text, kind }));
    expect(injected.some((i) => i.kind === 'foreground_context')).toBe(false);

    let configureCalls = 0;
    const stormTransport: ScreenVisionTransport = {
      captureScreenshot: async () => ({ ok: false, error: 'none' }),
      configureRecorder: () => { configureCalls += 1; },
      captureClip: async () => ({ ok: false, error: 'none' }),
      onStateChange: (cb) => { stateHolder.cb = cb; return () => { stateHolder.cb = null; }; },
      dispose: () => {},
    };
    const stormVision = new ScreenVisionController(join(dir, 'vision2'), stormTransport);
    const gameWin = { title: 'ELDEN RING', processName: 'eldenring.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' as const };
    stormVision.updateConfig({ rollingVideoEnabled: true });
    stormVision.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    expect(configureCalls).toBe(1);
    stateHolder.cb?.({ running: false, error: '录屏权限被拒绝' });
    expect(stormVision.getStatus().recorderError).toBe('录屏权限被拒绝');
    expect(stormVision.getStatus().recorderActive).toBe(false);
    stormVision.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    expect(configureCalls).toBe(1);

    stormVision.updateConfig({ screenVisionEnabled: true });
    stormVision.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    expect(configureCalls).toBe(2);

    stormVision.updateConfig({ rollingVideoEnabled: false });
    stormVision.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    expect(stormVision.isRecorderNeededOrRunning()).toBe(false);
    stormVision.stop();
    await stormVision.flush();

    await brain.stop();
    privVision.stop();
    await privVision.flush();
    await tiers.flush();
  });

  it('keeps disabled ScreenVisionWorld/TtsWorld disabled across Core restart, isolates FileWriteQueue errors, preserves Tier mode, and guards ProactiveEngine delivery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-audit-reg-'));
    dirs.push(dir);

    // 1. Disabled-at-boot / deactivated Worlds stay disabled (never spawn recorder or leak hidden TTS player)
    const { transport, recorderCalls } = makeTransport();
    const vision = new ScreenVisionController(join(dir, 'v'), transport);
    vision.setWorldEnabled(true);
    vision.updateConfig({ screenVisionEnabled: true, rollingVideoEnabled: true });
    let releaseCalls = 0;
    const envStore = new CompanionEnvStore(dir);
    const tts = new TtsEngine({
      deployDir: dir,
      envStore,
      transport: {
        enqueueChunk: () => {},
        stop: () => {},
        release: () => { releaseCalls += 1; },
        dispose: () => {},
      },
    });
    tts.setWorldEnabled(true);

    const visionDef = screenVisionWorldDefinition({
      vision,
      isPrivacyMode: () => false,
      getAfkThresholdMs: () => 3 * 60_000,
      readForegroundWindow: () => ({ title: '', processName: '', processPath: null, fullscreen: false, fullscreenKind: 'none' }),
      reloadPrefix: async () => {},
    });
    const ttsDef = ttsWorldDefinition({ tts });
    // Even if Cortico calls create() inside deactivateNow() while ctx.cfg.enabled is still true, controllers stay disabled until start()
    visionDef.create({ cfg: { enabled: true } } as Parameters<typeof visionDef.create>[0]);
    ttsDef.create({ cfg: { enabled: true } } as Parameters<typeof ttsDef.create>[0]);
    expect(vision.isWorldEnabled()).toBe(false);
    expect(tts.isWorldEnabled()).toBe(false);
    expect(releaseCalls).toBeGreaterThanOrEqual(1);
    const callsBeforeSync = recorderCalls.length;
    vision.syncRecorderState({
      privacyMode: false,
      isAway: false,
      windowInfo: { title: 'Game', processName: 'game.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    expect(recorderCalls.length).toBe(callsBeforeSync);
    expect(vision.getStatus().recorderActive).toBe(false);

    // 2. Concurrent FileWriteQueue.flushStrict isolates per-caller failure window
    const writer = new FileWriteQueue();
    const okFile = join(dir, 'ok.json');
    void writer.writeAtomic(okFile, '{"ok":1}');
    const flushOk = writer.flushStrict();
    void writer.writeAtomic(dir, '{}'); // directory path -> fails
    const flushBad = writer.flushStrict();
    await expect(flushOk).resolves.toBeUndefined();
    await expect(flushBad).rejects.toThrow();

    // 3. CompanionEnvStore retry after a failed write still re-enqueues and fails strictly instead of faking success
    const badEnvDir = join(dir, 'env-dir-block');
    const badEnv = new CompanionEnvStore(badEnvDir);
    expect(badEnv.has('TEST_RETRY_KEY')).toBe(false); // initializes empty cache before blocking disk write
    const { mkdirSync } = await import('node:fs');
    mkdirSync(badEnv.filePath, { recursive: true }); // blocks rename onto `.env.companion`
    expect(badEnv.setMany({ TEST_RETRY_KEY: 'secret-1' })).toBe(true);
    await expect(badEnv.flushStrict()).rejects.toThrow();
    // Retry with the exact same value MUST still attempt disk write and reject
    expect(badEnv.setMany({ TEST_RETRY_KEY: 'secret-1' })).toBe(true);
    await expect(badEnv.flushStrict()).rejects.toThrow();

    // 4. TierSettingsStore preserves mode when patch omits/undefines mode
    const tiers = new TierSettingsStore(dir, () => ({ available: true, model: 'test-model', kind: 'coo', providerName: 'test' }));
    tiers.update({ memory: { mode: 'custom', model: 'gpt-4o-mini', baseUrl: 'https://example.com/v1', thinking: true } });
    tiers.update({ memory: { mode: undefined, thinking: false } });
    expect(tiers.getSettings().memory.mode).toBe('custom');
    expect(tiers.getSettings().memory.thinking).toBe(false);
    await tiers.flush();

    // 5. ProactiveEngine canDeliver pre-check + abortPendingDelivery backoff prevent LLM spin loops (real AuxiliaryModelClient, zero `as unknown as`)
    let llmCalls = 0;
    const realClient = new AuxiliaryModelClient({
      store: tiers,
      primaryInvoker: async () => {
        llmCalls += 1;
        return { text: '你好呀，今天怎么样？', model: 'test-model', promptTokens: 10, completionTokens: 10 };
      },
    });
    const mem = new MemoryEngine({ engineDir: join(dir, 'mem'), workspaceDir: join(dir, 'ws'), client: realClient });
    const expr = new ExpressionGuard(join(dir, 'expr'));
    let deliverable = false;
    let fakeNow = Date.now();
    const proactive = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      memory: mem,
      expression: expr,
      client: realClient,
      canDeliver: () => deliverable,
      deliver: () => 'queued',
      now: () => fakeNow,
    });
    proactive.updateConfig({ enabled: true, quietStartHour: 0, quietEndHour: 0 });
    const blocked = await proactive.maybeTrigger({ force: true });
    expect(blocked.ok).toBe(false);
    expect(blocked.reasonCode).toBe('delivery_failed');
    expect(llmCalls).toBe(0);

    // Once deliverable, queuing and aborting sets backoff so an immediate non-forced tick does NOT spin-loop
    deliverable = true;
    const queued = await proactive.maybeTrigger({ force: true });
    expect(queued.ok).toBe(true);
    expect(queued.reasonCode).toBe('queued');
    expect(llmCalls).toBe(1);
    proactive.abortPendingDelivery();
    fakeNow += 60_000;
    const backedOff = await proactive.maybeTrigger({ force: false });
    expect(backedOff.ok).toBe(false);
    expect(backedOff.reasonCode).toBe('cooldown_active');
    expect(llmCalls).toBe(1);

    proactive.dispose();
    await proactive.flush();
    await mem.store.flush();
    await expr.flush();
    vision.stop();
    await vision.flush();
    await tts.stop();
    await envStore.flush();
  });
});
