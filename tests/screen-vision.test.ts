import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolDef, WorldHost } from 'cortico/core/types.ts';
import { AuxiliaryModelClient, CompanionEnvStore, FileWriteQueue, TierSettingsStore } from 'companion-runtime';
import { ExpressionGuard } from 'companion-expression';
import { MemoryEngine } from 'companion-memory';
import { FocusSignalBus, ProactiveEngine } from 'companion-proactive';
import { CompanionBrainWorld } from '../core/companion-world.ts';
import { ProactiveWorld, PROACTIVE_EVENT_TYPE } from '../core/plugins/proactive-world.ts';
import { ScreenVisionWorld, screenVisionWorldDefinition } from '../core/plugins/screen-vision-world.ts';
import { TtsWorld, ttsWorldDefinition } from '../core/plugins/tts-world.ts';
import { isSensitiveWindow, ScreenVisionController, VIDEO_FPS_MAX, type ScreenVisionTransport } from '../core/screen-vision.ts';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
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
    const recorderCalls: Array<{ enabled: boolean; durationSec: number; fps: number; recordVideo?: boolean }> = [];
    const transport: ScreenVisionTransport = {
      captureScreenshot: async () => ({
        ok: true,
        jpegBase64: Buffer.from('FAKE_JPEG_FRAME').toString('base64'),
        width: 1280,
        height: 720,
      }),
      configureRecorder: (cfg) => {
        recorderCalls.push({ enabled: cfg.enabled, durationSec: cfg.durationSec, fps: cfg.fps, recordVideo: cfg.recordVideo });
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
      reloadPrefix: async () => {},
    });

    const visionWorld = new ScreenVisionWorld({
      vision,
      reloadPrefix: async () => {},
      readForegroundWindow: () => gameWin,
      isPrivacyMode: () => false,
      getAfkThresholdMs: () => 180_000,
    });

    // CompanionBrainWorld owns ONLY memory tools (zero vision/tts/proactive coupling)
    expect(brain.tools().map((t) => t.name)).toEqual(['recall_memory', 'manage_memory']);
    // ScreenVisionWorld starts OFF -> zero visual tools
    expect(visionWorld.tools()).toEqual([]);

    // Enable both vision toggles -> tools appear exclusively on ScreenVisionWorld
    vision.updateConfig({ screenVisionEnabled: true, rollingVideoEnabled: true, videoFps: 15 });
    expect(vision.getConfig().videoFps).toBe(VIDEO_FPS_MAX);
    vision.updateConfig({ videoFps: 99 });
    expect(vision.getConfig().videoFps).toBe(VIDEO_FPS_MAX);
    expect(visionWorld.tools().map((t) => t.name)).toEqual(['look_screen', 'look_recent_video']);
    expect(brain.tools().map((t) => t.name)).toEqual(['recall_memory', 'manage_memory']);

    const host = makeWorldHost((mime) => mime === 'video/webm' || mime.startsWith('image/'));
    await brain.start(host);
    await visionWorld.start(host);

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
    expect((await visionWorld.webUi().invoke!('vision', 'status', []) as { worldRunning?: boolean }).worldRunning).toBe(false);
    expect(recorderCalls.at(-1)?.enabled).toBe(false);
    // Re-enabling after syncRecorderState while disabled clears pausedReason cleanly
    vision.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    vision.setWorldEnabled(true);
    expect(vision.getStatus().pausedReason).toBeNull();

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
    expect(engine.getStatus().worldEnabled).toBe(true);
    await ttsWorld.webUi().invoke!('tts', 'save', [{ mode: 'edge_tts', edge: { voice: 'zh-CN-YunxiNeural', pitch: '+0Hz' } }]);
    expect(engine.getStatus().config.mode).toBe('edge_tts');
    expect(engine.getStatus().config.edge.voice).toBe('zh-CN-YunxiNeural');
    expect(petRefreshes).toBeGreaterThanOrEqual(2);

    await ttsWorld.stop();
    expect(engine.isWorldEnabled()).toBe(false);
    expect(engine.getStatus().worldEnabled).toBe(false);
    expect(stopCalls).toBeGreaterThanOrEqual(1);
    expect(engine.isExternalSpeechActive()).toBe(false);

    // FileWriteQueue.flushStrict rejects on unwritable target (e.g., an existing directory path) instead of faking success
    const writer = new FileWriteQueue();
    void writer.writeAtomic(dir, '{}');
    await expect(writer.flushStrict()).rejects.toThrow();

    await engine.stop();
    await envStore.flush();
  });

  it('skips direct capture on sensitive windows and surfaces recorder errors cleanly without restart storms', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-vision-priv-'));
    dirs.push(dir);
    const stateHolder: { cb: ((st: { running: boolean; error: string | null }) => void) | null } = { cb: null };
    const { transport: privTransport } = makeTransport();
    const privVision = new ScreenVisionController(join(dir, 'vision-priv'), privTransport);
    privVision.updateConfig({ screenVisionEnabled: true });
    const sensitiveWin = {
      title: '1Password Vault - Bank Credentials',
      processName: '1Password.exe',
      processPath: null,
      fullscreen: false,
      fullscreenKind: 'none' as const,
    };
    expect(isSensitiveWindow(sensitiveWin, privVision.getConfig().sensitivePatterns)).toBeTruthy();
    const privWorld = new ScreenVisionWorld({
      vision: privVision,
      reloadPrefix: async () => {},
      readForegroundWindow: () => sensitiveWin,
      isPrivacyMode: () => false,
      getAfkThresholdMs: () => 180_000,
    });
    await privWorld.start(makeWorldHost((m) => m.startsWith('image/')));
    expect(await privWorld.captureDirectScreenshot('test')).toBeNull();
    await privWorld.stop();
    privVision.stop();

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

    privVision.stop();
    await privVision.flush();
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

    // Once deliverable, queuing hands objective cues to the main model (zero small-model drafting calls) and aborting sets backoff so an immediate non-forced tick does NOT spin-loop
    deliverable = true;
    const queued = await proactive.maybeTrigger({ force: true });
    expect(queued.ok).toBe(true);
    expect(queued.reasonCode).toBe('queued');
    expect(llmCalls).toBe(0);
    proactive.abortPendingDelivery();
    fakeNow += 60_000;
    const backedOff = await proactive.maybeTrigger({ force: false });
    expect(backedOff.ok).toBe(false);
    expect(backedOff.reasonCode).toBe('cooldown_active');
    expect(llmCalls).toBe(0);

    proactive.dispose();
    await proactive.flush();
    await mem.store.flush();
    await expr.flush();
    vision.stop();
    await vision.flush();
    await tts.stop();
    await envStore.flush();
  });

  it('checks fresh foreground + visible background windows for sensitive privacy, passes recordVideo=false for image-only models, computes keyframe span, and localizes webUi', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-vision-priv2-'));
    dirs.push(dir);
    const { transport, recorderCalls } = makeTransport();
    const vision = new ScreenVisionController(join(dir, 'v'), transport);
    vision.updateConfig({ screenVisionEnabled: true, rollingVideoEnabled: true, videoDurationSec: 20 });

    const safeWin = { title: 'VS Code', processName: 'Code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
    const hiddenSensitive = { title: '1Password - Vault', processName: '1Password.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
    let visibleList = [safeWin];
    let freshCalls = 0;

    const visionWorld = new ScreenVisionWorld({
      vision,
      isPrivacyMode: () => false,
      getAfkThresholdMs: () => 180_000,
      readForegroundWindow: () => safeWin,
      readForegroundWindowFresh: async () => { freshCalls += 1; return safeWin; },
      readVisibleWindows: () => visibleList,
      reloadPrefix: async () => {},
    });

    // Image-only model: syncRecorder sends recordVideo: false so dual MediaRecorders stay off
    await visionWorld.start(makeWorldHost((mime) => mime === 'image/jpeg'));
    expect(recorderCalls.at(-1)?.enabled).toBe(true);
    expect(recorderCalls.at(-1)?.recordVideo).toBe(false);

    // Keyframe fallback computes actual keyframe span (12s for offsets [12, 6, 0]) instead of videoDurationSec (20s)
    const clipOk = await visionWorld.webUi().invoke!('vision', 'testClip', []) as { ok: boolean; mode?: string; durationSec?: number };
    expect(clipOk.ok).toBe(true);
    expect(clipOk.mode).toBe('keyframes');
    expect(clipOk.durationSec).toBe(12);
    expect(freshCalls).toBe(1);

    // Sensitive window visible behind pet / on another monitor blocks look_screen, testShot, testClip & pauses recorder
    visibleList = [safeWin, hiddenSensitive];
    visionWorld.syncRecorder();
    expect(recorderCalls.at(-1)?.enabled).toBe(false);
    expect(vision.getStatus().pausedReason).toContain('敏感窗口');

    const lookTool = visionWorld.tools().find((t) => t.name === 'look_screen')!;
    const blockedLook = await lookTool.handler({}, makeToolCtx()) as { failed?: boolean; text: string };
    expect(blockedLook.failed).toBe(true);
    expect(blockedLook.text).toContain('敏感窗口');

    const blockedShot = await visionWorld.webUi().invoke!('vision', 'testShot', []) as { ok: boolean; error?: string };
    expect(blockedShot.ok).toBe(false);
    expect(blockedShot.error).toContain('敏感窗口');

    const blockedClip = await visionWorld.webUi().invoke!('vision', 'testClip', []) as { ok: boolean; error?: string };
    expect(blockedClip.ok).toBe(false);
    expect(blockedClip.error).toContain('敏感窗口');
    expect(freshCalls).toBe(4);

    // Localized webUi labels for ScreenVisionWorld & TtsWorld
    expect(visionWorld.webUi('en').label).toBe('Screen Vision');
    expect(visionWorld.webUi('ja').label).toBe('画面認識');

    const envStore = new CompanionEnvStore(dir);
    const tts = new TtsEngine({ deployDir: dir, envStore, transport: { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} } });
    const ttsWorld = new TtsWorld({ tts });
    expect(ttsWorld.webUi('en').label).toBe('Voice Output');
    expect(ttsWorld.webUi('ko').label).toBe('음성 출력');

    await visionWorld.stop();
    vision.stop();
    await vision.flush();
    await tts.stop();
    await envStore.flush();
  });

  it('injects foreground environment (with Z-order fallback) on pure touch and attaches screenshot only when touchAttachVisual is enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-touch-env-'));
    dirs.push(dir);
    let shotCount = 0;
    const { transport } = makeTransport();
    const countedTransport: ScreenVisionTransport = {
      ...transport,
      async captureScreenshot(opts) {
        shotCount += 1;
        return transport.captureScreenshot(opts);
      },
    };
    const vision = new ScreenVisionController(join(dir, 'v'), countedTransport);
    vision.updateConfig({ screenVisionEnabled: true });

    const tierStore = new TierSettingsStore(dir);
    const auxClient = new AuxiliaryModelClient({ store: tierStore });
    const focusBus = new FocusSignalBus();

    const gameWin = { title: 'Elden Ring', processName: 'eldenring.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' as 'd3d_game' | 'none' };
    const sensitiveWin = { title: '1Password - Vault', processName: '1Password.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' as 'd3d_game' | 'none' };
    let visibleList = [gameWin];
    let acceptsImage = true;
    let privacy = false;

    const visionWorld = new ScreenVisionWorld({
      vision,
      reloadPrefix: async () => {},
      readForegroundWindow: () => gameWin,
      readForegroundWindowFresh: async () => gameWin,
      readVisibleWindows: () => visibleList,
      isPrivacyMode: () => privacy,
      getAfkThresholdMs: () => 180_000,
    });
    await visionWorld.start(makeWorldHost((mime) => (mime === 'image/jpeg' ? acceptsImage : false)));

    // 1. Direct screenshot succeeds when ScreenVisionWorld is active and model accepts images
    const shot1 = await visionWorld.captureDirectScreenshot('[当前屏幕画面]');
    expect(shotCount).toBe(1);
    const firstBlob = shot1?.blobs[0];
    expect(firstBlob && 'mime' in firstBlob ? firstBlob.mime : null).toBe('image/jpeg');

    // 2. Sensitive window visible on screen blocks direct capture cleanly
    visibleList = [gameWin, sensitiveWin];
    expect(await visionWorld.captureDirectScreenshot('[当前屏幕画面]')).toBeNull();
    expect(shotCount).toBe(1);

    // 3. Text-only model skips direct capture cleanly
    visibleList = [gameWin];
    acceptsImage = false;
    expect(await visionWorld.captureDirectScreenshot('[当前屏幕画面]')).toBeNull();
    expect(shotCount).toBe(1);

    // 4. Privacy mode suppresses direct capture cleanly
    acceptsImage = true;
    privacy = true;
    expect(await visionWorld.captureDirectScreenshot('[当前屏幕画面]')).toBeNull();
    expect(shotCount).toBe(1);
    privacy = false;

    // 5. Independent ProactiveWorld runs cleanly WITHOUT CompanionBrainWorld and attaches direct visual on game_companion
    const proactiveWorld = new ProactiveWorld({
      deployDir: dir,
      client: auxClient,
      focusBus,
      getMemory: () => null,
      getExpression: () => null,
      isPrivacyMode: () => privacy,
      isVisionAvailable: () => visionWorld.isAnyVisualAvailable(),
      captureProactiveVisual: () => visionWorld.captureDirectProactiveVisual(),
      readForegroundWindow: () => gameWin,
      readInputActivity: () => ({
        idleMs: 100,
        keyboardMouseIdleMs: 100,
        gamepadIdleMs: 100,
        gamepadActive: true,
        intensity: 'intense',
        activeTicksInWindow: 25,
        windowSec: 30,
      }),
    });
    await proactiveWorld.start(makeWorldHost((mime) => mime === 'image/jpeg'));
    proactiveWorld.proactive.updateConfig({ enabled: true, startupGreeting: false, gameCompanionEnabled: true, attachVisual: true });
    const trig = await proactiveWorld.proactive.maybeTrigger({ force: true });
    expect(trig.ok).toBe(true);
    expect(proactiveWorld.proactive.getPendingKind()).toBe('game_companion');
    const proBatch = [{
      cursor: 10,
      type: PROACTIVE_EVENT_TYPE,
      source: 'proactive',
      ts: new Date().toISOString(),
      text: '[主动陪伴提示]',
      origin: 'internal' as const,
    }];
    const proInjected: Array<{ text: string; kind?: string; blobs?: unknown[] }> = [];
    await proactiveWorld.handleDelivery(proBatch, (text, kind, blobs) => {
      proInjected.push({ text, kind, blobs });
    });
    expect(shotCount).toBe(2);
    expect(proInjected.some((e) => e.kind === 'proactive_visual' && (e.blobs?.length ?? 0) > 0)).toBe(true);
    proactiveWorld.onBatchOrTurnEnded();

    // Turning attachVisual off skips direct capture on game_companion
    proactiveWorld.proactive.updateConfig({ attachVisual: false });
    await proactiveWorld.proactive.maybeTrigger({ force: true });
    const proInjectedOff: Array<{ text: string; kind?: string; blobs?: unknown[] }> = [];
    await proactiveWorld.handleDelivery(proBatch, (text, kind, blobs) => {
      proInjectedOff.push({ text, kind, blobs });
    });
    expect(shotCount).toBe(2);
    expect(proInjectedOff).toHaveLength(0);
    proactiveWorld.onBatchOrTurnEnded();

    await proactiveWorld.stop();

    // Existing proactive_config.json without explicit attachVisual migrates legacyAttachVisual: false
    const migDir = mkdtempSync(join(tmpdir(), 'companion-pro-mig-'));
    dirs.push(migDir);
    const { mkdirSync: mkd, writeFileSync: wfs } = await import('node:fs');
    mkd(join(migDir, 'proactive'), { recursive: true });
    wfs(join(migDir, 'proactive', 'proactive_config.json'), JSON.stringify({ enabled: true, intervalMinutes: 40 }), 'utf8');
    const migWorld = new ProactiveWorld({
      deployDir: migDir,
      client: auxClient,
      legacyAttachVisual: false,
    });
    expect(migWorld.proactive.getConfig().attachVisual).toBe(false);
    await migWorld.proactive.flushStrict();
    // Explicit attachVisual: true saved on disk is never overwritten on restart by legacyAttachVisual: false
    migWorld.proactive.updateConfig({ attachVisual: true });
    await migWorld.proactive.flushStrict();
    const migWorld2 = new ProactiveWorld({
      deployDir: migDir,
      client: auxClient,
      legacyAttachVisual: false,
    });
    expect(migWorld2.proactive.getConfig().attachVisual).toBe(true);

    await visionWorld.stop();
    vision.stop();
    await vision.flush();
    await tierStore.flush();
  });

  it('strips internal clipSeq id in vision-capture so captureClip after captureScreenshot never drops IPC replies', async () => {
    const req = createRequire(import.meta.url);
    const ipcMain = new EventEmitter();
    let createdWin: { webContents: EventEmitter & { send: (ch: string, payload: Record<string, unknown>) => void; setWindowOpenHandler: () => void }; on: (ev: string, fn: () => void) => void; loadFile: () => Promise<void>; isDestroyed: () => boolean; destroy: () => void } | null = null;
    class FakeBrowserWindow extends EventEmitter {
      destroyed = false;
      webContents: EventEmitter & { send: (ch: string, payload: Record<string, unknown>) => void; setWindowOpenHandler: () => void };
      constructor() {
        super();
        const wc = Object.assign(new EventEmitter(), {
          setWindowOpenHandler: () => {},
          send: (ch: string, payload: Record<string, unknown>) => {
            if (ch === 'vision:config') {
              ipcMain.emit('vision:state', { sender: wc }, { running: true, error: null });
            } else if (ch === 'vision:capture-clip') {
              // Matches vision-recorder-preload.cjs: echoes internal clipSeq as `id`
              ipcMain.emit('vision:clip-reply', { sender: wc }, {
                id: payload.id,
                ok: true,
                frames: [{ jpegBase64: Buffer.from('F').toString('base64'), offsetSec: 0 }],
              });
            }
          },
        });
        this.webContents = wc;
        createdWin = this;
      }
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; }
      async loadFile() {
        queueMicrotask(() => this.webContents.emit('did-finish-load'));
      }
    }

    const fakeElectron = {
      BrowserWindow: FakeBrowserWindow,
      ipcMain,
      desktopCapturer: {
        getSources: async () => [{ id: 'screen:0:0', display_id: '1', thumbnail: { isEmpty: () => false, getSize: () => ({ width: 1280, height: 720 }), toJPEG: () => Buffer.from('JPG') } }],
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 0, y: 0 }),
        getDisplayNearestPoint: () => ({ id: 1 }),
        getPrimaryDisplay: () => ({ id: 1 }),
        getAllDisplays: () => [{ id: 1 }],
      },
    };

    const Module = req('node:module');
    const origLoad = Module._load;
    Module._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') return fakeElectron;
      return origLoad.call(this, request, parent, isMain);
    };
    const capturePath = req.resolve('../app/vision-capture.cjs');
    delete req.cache[capturePath];
    let vc: { configureRecorder: (cfg: Record<string, unknown>) => Promise<unknown>; captureClip: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>; dispose: () => void } | null = null;
    try {
      const { createVisionCapture } = req(capturePath);
      vc = createVisionCapture();
      await vc!.configureRecorder({ enabled: true, durationSec: 15, fps: 2, maxWidth: 1280, maxHeight: 720, jpegQuality: 75, recordVideo: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(createdWin).not.toBeNull();
      const clip = await vc!.captureClip({ wantVideo: true, maxFrames: 5 });
      expect(clip.ok).toBe(true);
      expect('id' in clip).toBe(false);
    } finally {
      vc?.dispose();
      delete req.cache[capturePath];
      Module._load = origLoad;
    }
  });
});
