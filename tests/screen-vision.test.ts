import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import type { ToolDef, WorldHost } from 'cortico/core/types.ts';
import { AuxiliaryModelClient, CompanionEnvStore, FileWriteQueue, ModelPoolStore } from 'companion-runtime';
import { createInternalCompanionBus } from 'cortico-world-companion';
import { ExpressionGuard } from 'companion-expression';
import { DesktopContextEngine, type DesktopSensorProvider, type ForegroundWindowInfo } from 'companion-context';
import { ProactiveEngine } from 'companion-proactive';
import { DesktopContextWorld } from 'cortico-world-companion';
import { ScreenSnapshotArchive, ScreenVisionWorld, screenVisionWorldDefinition } from 'cortico-world-companion';
import { CompanionGuardrails } from '../core/guardrails.ts';
import { ExpressionWorld } from 'cortico-world-expression';
import { ProactiveWorld, PROACTIVE_EVENT_TYPE } from 'cortico-world-companion';
import { TtsEngine, TtsWorld, ttsWorldDefinition, type TtsPlaybackTransport } from 'cortico-world-tts';
import {
  computeLumaDelta,
  isSensitiveWindow,
  ScreenVisionController,
  VIDEO_FPS_MAX,
  VIDEO_RETENTION_DEFAULT,
  VIDEO_RETENTION_MAX,
  VIDEO_RETENTION_MIN,
  type ScreenVisionTransport,
} from 'cortico-world-companion';
import { createElectronScreenCapture as createElectronVisionTransport } from '../core/host-capabilities.ts';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

function makeTestGuardrails(opts: { privacyMode?: boolean; quietStartHour?: number; quietEndHour?: number } = {}) {
  const cfg = {
    privacyMode: opts.privacyMode ?? false,
    quietStartHour: opts.quietStartHour ?? 0,
    quietEndHour: opts.quietEndHour ?? 0,
  };
  const guardrails = new CompanionGuardrails(cfg);
  guardrails.attachConfig(cfg);
  return { guardrails, cfg };
}

function makeSensors(
  getFg: () => ForegroundWindowInfo,
  getVisible?: () => ForegroundWindowInfo[],
): DesktopSensorProvider {
  return {
    start() {},
    stop() {},
    readForegroundWindow: () => getFg(),
    readForegroundWindowFresh: async () => getFg(),
    readVisibleWindows: () => (getVisible ? getVisible() : [getFg()]),
    isFullscreenActive: () => getFg().fullscreen,
    getSystemIdleMs: () => 1000,
    readInputActivity: () => ({
      idleMs: 1000,
      keyboardMouseIdleMs: 1000,
      gamepadIdleMs: null,
      gamepadActive: false,
      intensity: 'medium',
      activeTicksInWindow: 5,
      windowSec: 30,
    }),
  };
}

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

describe('Atomic EnvironmentWorld, MemoryWorld, ExpressionWorld & TtsWorld', () => {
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

  it('isolates look_screen & look_recent_video in EnvironmentWorld, stops recorder on disable, and keeps MemoryWorld/ExpressionWorld pure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-env-world-'));
    dirs.push(dir);
    const { transport, recorderCalls } = makeTransport();
    const vision = new ScreenVisionController(join(dir, 'vision'), transport);
    const tiers = new ModelPoolStore(dir);
    const client = new AuxiliaryModelClient({ store: tiers });

    const gameWin: ForegroundWindowInfo = {
      title: 'ELDEN RING',
      processName: 'eldenring.exe',
      processPath: 'D:\\Steam\\steamapps\\common\\ELDEN RING\\eldenring.exe',
      fullscreen: true,
      fullscreenKind: 'd3d_game',
    };
    const { guardrails } = makeTestGuardrails();
    const sensors = makeSensors(() => gameWin);
    const engine = new DesktopContextEngine({
      dir: join(dir, 'context'),
      sensors,
      isPrivacyMode: () => guardrails.isPrivacyMode(),
    });

    const expressionWorld = new ExpressionWorld({
      deployDir: dir,
      getWorkspaceDir: () => join(dir, 'ws'),
      client,
      reloadPrefix: async () => {},
    });

    const bus = createInternalCompanionBus({ guardrails });
    const dcWorld = new DesktopContextWorld({ engine, sensors, bus, reloadPrefix: async () => {} });
    const visWorld = new ScreenVisionWorld({
      vision,
      readVisibleWindows: (i) => sensors.readVisibleWindows?.(i) ?? [],
      readForegroundWindowFresh: (i) => sensors.readForegroundWindowFresh!(i),
      bus,
      reloadPrefix: async () => {},
    });

    // ExpressionWorld owns zero tools
    expect(expressionWorld.tools()).toEqual([]);
    const host = makeWorldHost((mime) => mime === 'video/webm' || mime.startsWith('image/'));
    await expressionWorld.start(host);
    await dcWorld.start(host);
    await visWorld.start(host);

    // When both vision toggles are turned OFF, no look_screen / look_recent_video tools are exposed
    vision.updateConfig({ screenVisionEnabled: false, rollingVideoEnabled: false, snapshotArchiveEnabled: false });
    expect(visWorld.tools().map((t) => t.name)).toEqual([]);
    expect(dcWorld.tools().map((t) => t.name)).toContain('desktop_get_timeline');

    // Enable both vision toggles -> visual tools appear exclusively on ScreenVisionWorld
    vision.updateConfig({ screenVisionEnabled: true, rollingVideoEnabled: true, videoFps: 15 });
    expect(vision.getConfig().videoFps).toBe(VIDEO_FPS_MAX);
    vision.updateConfig({ videoFps: 99 });
    expect(vision.getConfig().videoFps).toBe(VIDEO_FPS_MAX);
    expect([...dcWorld.tools(), ...visWorld.tools()].map((t) => t.name).sort()).toEqual([
      'desktop_get_timeline',
      'desktop_watch_add',
      'desktop_watch_cancel',
      'desktop_watch_list',
      'look_recent_video',
      'look_screen',
    ]);

    const lookTool = visWorld.tools().find((t) => t.name === 'look_screen')!;
    const shotOut = await lookTool.handler({}, makeToolCtx()) as { text: string; blobs?: Array<{ mime: string }> };
    expect(shotOut.text).toContain('ELDEN RING');
    expect(shotOut.blobs?.[0]?.mime).toBe('image/jpeg');

    const videoTool = visWorld.tools().find((t) => t.name === 'look_recent_video')!;
    const vidOut = await videoTool.handler({}, makeToolCtx()) as { text: string; blobs?: Array<{ mime: string }> };
    expect(vidOut.blobs?.[0]?.mime).toBe('video/webm');

    // Panel RPC testShot & testClip work end-to-end
    const shotRpc = await visWorld.webUi().invoke!('screen-vision', 'testShot', []) as { ok: boolean };
    expect(shotRpc.ok).toBe(true);
    const clipRpc = await visWorld.webUi().invoke!('screen-vision', 'testClip', []) as { ok: boolean; mode?: string };
    expect(clipRpc.ok).toBe(true);
    expect(clipRpc.mode).toBe('video');

    // Stopping ScreenVisionWorld immediately tears down Electron's recorder (`enabled: false`)
    await visWorld.stop();
    await dcWorld.stop();
    expect(vision.isWorldEnabled()).toBe(false);
    expect((await visWorld.webUi().invoke!('screen-vision', 'status', []) as { worldRunning?: boolean }).worldRunning).toBe(false);
    expect(recorderCalls.at(-1)?.enabled).toBe(false);
    // Re-enabling after syncRecorderState while disabled clears pausedReason cleanly
    vision.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    vision.setWorldEnabled(true);
    expect(vision.getStatus().pausedReason).toBeNull();

    await expressionWorld.stop();
    vision.stop();
    await vision.flush();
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
    const privVision = new ScreenVisionController(join(dir, 'vision-priv'), privTransport, {
      getSensitivePatterns: () => ['1password'],
    });
    privVision.updateConfig({ screenVisionEnabled: true });
    const sensitiveWin = {
      title: '1Password Vault - Bank Credentials',
      processName: '1Password.exe',
      processPath: null,
      fullscreen: false,
      fullscreenKind: 'none' as const,
    };
    expect(isSensitiveWindow(sensitiveWin, ['1password'])).toBeTruthy();
    const { guardrails: privG } = makeTestGuardrails();
    const privSensors = makeSensors(() => sensitiveWin);
    const privEngine = new DesktopContextEngine({ dir: join(dir, 'ctx-priv'), sensors: privSensors, isPrivacyMode: () => privG.isPrivacyMode() });
    const privBus = createInternalCompanionBus({ guardrails: privG });
    const privDc = new DesktopContextWorld({ engine: privEngine, sensors: privSensors, bus: privBus, reloadPrefix: async () => {} });
    const privVis = new ScreenVisionWorld({
      vision: privVision,
      readVisibleWindows: (i) => privSensors.readVisibleWindows?.(i) ?? [],
      readForegroundWindowFresh: (i) => privSensors.readForegroundWindowFresh!(i),
      bus: privBus,
      reloadPrefix: async () => {},
    });
    const privHost = makeWorldHost((m) => m.startsWith('image/'));
    await privDc.start(privHost);
    await privVis.start(privHost);
    expect(await privVis.captureScreenshot('test')).toBeNull();
    await privVis.stop();
    await privDc.stop();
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

    const { guardrails: defG } = makeTestGuardrails();
    const defSensors = makeSensors(() => ({ title: '', processName: '', processPath: null, fullscreen: false, fullscreenKind: 'none' }));
    const defBus = createInternalCompanionBus({ guardrails: defG });
    const envDef = screenVisionWorldDefinition({
      vision,
      readVisibleWindows: (i) => defSensors.readVisibleWindows?.(i) ?? [],
      readForegroundWindowFresh: (i) => defSensors.readForegroundWindowFresh!(i),
      bus: defBus,
      reloadPrefix: async () => {},
    });
    const ttsDef = ttsWorldDefinition({ tts });
    // Even if Cortico calls create() inside deactivateNow() while ctx.cfg.enabled is still true, controllers stay disabled until start()
    envDef.create({ cfg: { enabled: true } } as Parameters<typeof envDef.create>[0]);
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

    // 4. ModelPoolStore v4 preserves existing profile fields when upsert omits optional flags
    const tiers = new ModelPoolStore(dir);
    const { profile } = await tiers.upsertProfile({
      id: 'fast-dec',
      name: 'Fast Decision',
      capability: 'decision',
      model: 'gemini-decision-2',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      imageResolution: 'medium',
      activate: true,
    });
    await tiers.upsertProfile({ id: 'fast-dec', capability: 'decision', imageResolution: 'low' });
    expect(tiers.getProfile('fast-dec')?.imageResolution).toBe('low');
    expect(tiers.getProfile('fast-dec')?.model).toBe('gemini-decision-2');
    expect(tiers.getActiveDecisionProfileId()).toBe(profile.id);
    await tiers.flush();

    // 5. ProactiveEngine canDeliver pre-check + backoff prevent LLM spin loops (real AuxiliaryModelClient)
    const realClient = new AuxiliaryModelClient({ store: tiers });
    const expr = new ExpressionGuard(join(dir, 'expr'));
    let deliverable = false;
    let fakeNow = Date.now();
    const proactive = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeTestGuardrails({ quietStartHour: 0, quietEndHour: 0 }).guardrails,
      client: realClient,
      canDeliver: () => deliverable,
      deliverCandidate: async (cand) => ({ ok: true, reasonCode: 'queued', topicKey: cand.topicKey }),
      now: () => fakeNow,
    });
    await proactive.saveConfig({ enabled: true, driverMode: 'rule', startupGreeting: true });
    fakeNow += 20_000;
    expect(await proactive.tick(fakeNow)).toBeNull();

    deliverable = true;
    const queued = await proactive.tick(fakeNow);
    expect(queued?.ok).toBe(true);
    expect(queued?.reasonCode).toBe('queued');

    await proactive.flush();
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
    let visibleList: ForegroundWindowInfo[] = [safeWin];
    let freshCalls = 0;
    const { guardrails: g2 } = makeTestGuardrails();
    const sensors2: DesktopSensorProvider = {
      ...makeSensors(() => safeWin, () => visibleList),
      readForegroundWindowFresh: async () => { freshCalls += 1; return safeWin; },
    };
    const eng2 = new DesktopContextEngine({ dir: join(dir, 'ctx-priv2'), sensors: sensors2, isPrivacyMode: () => g2.isPrivacyMode() });
    const bus2 = createInternalCompanionBus({ guardrails: g2 });
    const dc2 = new DesktopContextWorld({ engine: eng2, sensors: sensors2, bus: bus2, reloadPrefix: async () => {} });
    const envWorld = new ScreenVisionWorld({
      vision,
      readVisibleWindows: (i) => sensors2.readVisibleWindows?.(i) ?? [],
      readForegroundWindowFresh: (i) => sensors2.readForegroundWindowFresh!(i),
      bus: bus2,
      reloadPrefix: async () => {},
    });

    // Image-only model: syncRecorder sends recordVideo: false so dual MediaRecorders stay off
    const h2 = makeWorldHost((mime) => mime === 'image/jpeg');
    await dc2.start(h2);
    await envWorld.start(h2);
    expect(recorderCalls.at(-1)?.enabled).toBe(true);
    expect(recorderCalls.at(-1)?.recordVideo).toBe(false);

    // Keyframe fallback computes actual keyframe span (12s for offsets [12, 6, 0]) instead of videoDurationSec (20s)
    const clipOk = await envWorld.webUi().invoke!('screen-vision', 'testClip', []) as { ok: boolean; mode?: string; durationSec?: number };
    expect(clipOk.ok).toBe(true);
    expect(clipOk.mode).toBe('keyframes');
    expect(clipOk.durationSec).toBe(12);
    expect(freshCalls).toBe(1);

    // Sensitive window visible behind pet / on another monitor blocks look_screen, testShot, testClip & pauses recorder
    visibleList = [safeWin, hiddenSensitive];
    envWorld.syncRecorder();
    expect(recorderCalls.at(-1)?.enabled).toBe(false);
    expect(vision.getStatus().pausedReason).toContain('敏感窗口');

    const lookTool = envWorld.tools().find((t) => t.name === 'look_screen')!;
    const blockedLook = await lookTool.handler({}, makeToolCtx()) as { failed?: boolean; text: string };
    expect(blockedLook.failed).toBe(true);
    expect(blockedLook.text).toContain('敏感窗口');

    const blockedShot = await envWorld.webUi().invoke!('screen-vision', 'testShot', []) as { ok: boolean; error?: string };
    expect(blockedShot.ok).toBe(false);
    expect(blockedShot.error).toContain('敏感窗口');

    const blockedClip = await envWorld.webUi().invoke!('screen-vision', 'testClip', []) as { ok: boolean; error?: string };
    expect(blockedClip.ok).toBe(false);
    expect(blockedClip.error).toContain('敏感窗口');
    expect(freshCalls).toBe(5);

    // Localized webUi labels for ScreenVisionWorld, DesktopContextWorld & TtsWorld
    expect(envWorld.webUi('zh').label).toBe('屏幕视觉');
    expect(envWorld.webUi('en').label).toBe('Screen Vision');
    expect(dc2.webUi('zh').label).toBe('桌面感知');
    expect(dc2.webUi('en').label).toBe('Desktop Context');

    const envStore = new CompanionEnvStore(dir);
    const tts = new TtsEngine({ deployDir: dir, envStore, transport: { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} } });
    const ttsWorld = new TtsWorld({ tts });
    expect(ttsWorld.webUi('en').label).toBe('Voice Output');
    expect(ttsWorld.webUi('ko').label).toBe('음성 출력');

    await envWorld.stop();
    await dc2.stop();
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

    const tierStore = new ModelPoolStore(dir);
    const auxClient = new AuxiliaryModelClient({ store: tierStore });

    const gameWin: ForegroundWindowInfo = { title: 'Elden Ring', processName: 'eldenring.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' };
    const sensitiveWin: ForegroundWindowInfo = { title: '1Password - Vault', processName: '1Password.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    let visibleList: ForegroundWindowInfo[] = [gameWin];
    let acceptsImage = true;
    const { guardrails, cfg: guardCfg } = makeTestGuardrails();
    const envSensors = makeSensors(() => gameWin, () => visibleList);
    const envEngine = new DesktopContextEngine({ dir: join(dir, 'ctx-touch'), sensors: envSensors, isPrivacyMode: () => guardrails.isPrivacyMode() });

    const touchBus = createInternalCompanionBus({ guardrails });
    const touchDc = new DesktopContextWorld({ engine: envEngine, sensors: envSensors, bus: touchBus, reloadPrefix: async () => {} });
    const envWorld = new ScreenVisionWorld({
      vision,
      readVisibleWindows: (i) => envSensors.readVisibleWindows?.(i) ?? [],
      readForegroundWindowFresh: (i) => envSensors.readForegroundWindowFresh?.(i) ?? Promise.resolve(envSensors.readForegroundWindow(i)),
      bus: touchBus,
      reloadPrefix: async () => {},
    });
    const touchHost = makeWorldHost((mime) => (mime === 'image/jpeg' ? acceptsImage : false));
    await touchDc.start(touchHost);
    await envWorld.start(touchHost);

    // 1. Direct screenshot succeeds when ScreenVisionWorld is active and model accepts images
    const shot1 = await envWorld.captureScreenshot('[当前屏幕画面]');
    expect(shotCount).toBe(1);
    const firstBlob = shot1?.blobs[0];
    expect(firstBlob && 'mime' in firstBlob ? firstBlob.mime : null).toBe('image/jpeg');

    // 2. Sensitive window visible on screen blocks direct capture cleanly
    visibleList = [gameWin, sensitiveWin];
    expect(await envWorld.captureScreenshot('[当前屏幕画面]')).toBeNull();
    expect(shotCount).toBe(1);

    // 3. Text-only model skips direct capture cleanly
    visibleList = [gameWin];
    acceptsImage = false;
    expect(await envWorld.captureScreenshot('[当前屏幕画面]')).toBeNull();
    expect(shotCount).toBe(1);

    // 4. Privacy mode suppresses direct capture cleanly
    acceptsImage = true;
    guardCfg.privacyMode = true;
    expect(await envWorld.captureScreenshot('[当前屏幕画面]')).toBeNull();
    expect(shotCount).toBe(1);
    guardCfg.privacyMode = false;

    // 5. Independent ProactiveWorld runs cleanly via InternalCompanionBus and attaches direct visual on rule game companion
    const pushedEvents: Array<{ type: string; blobs?: unknown[]; outerHasBlobs: boolean }> = [];
    const proHost = {
      ...makeWorldHost((mime) => mime === 'image/jpeg'),
      pushDeferred: (ev: { type: string; blobs?: unknown[]; render?: () => string | { text: string; blobs?: unknown[] } | null }) => {
        const outerHasBlobs = 'blobs' in ev && ev.blobs !== undefined;
        const rendered = ev.render?.();
        const blobs = rendered && typeof rendered === 'object' ? rendered.blobs : undefined;
        pushedEvents.push({ type: ev.type, blobs, outerHasBlobs });
      },
    } as unknown as WorldHost;
    touchBus.auxClient = auxClient;
    const proactiveWorld = new ProactiveWorld({
      deployDir: dir,
      bus: touchBus,
      canDeliver: () => true,
    });
    await proactiveWorld.start(proHost);
    await proactiveWorld.engine.saveConfig({
      enabled: true,
      driverMode: 'rule',
      startupGreeting: false,
      rule: { gameCompanionEnabled: true, visualMode: 'screenshot' },
    });
    const farNow = Date.now() + 60 * 60_000;
    const trig = await proactiveWorld.engine.tick(farNow);
    expect(trig?.ok).toBe(true);
    expect(shotCount).toBe(2);
    expect(pushedEvents.at(-1)?.type).toBe(PROACTIVE_EVENT_TYPE);
    expect(pushedEvents.at(-1)?.outerHasBlobs).toBe(false);
    expect(pushedEvents.at(-1)?.blobs?.length).toBeGreaterThan(0);

    // Turning rule visualMode off skips direct capture
    pushedEvents.length = 0;
    await proactiveWorld.engine.saveConfig({ rule: { visualMode: 'off' } });
    const farNow2 = farNow + 60 * 60_000;
    await proactiveWorld.engine.tick(farNow2);
    expect(shotCount).toBe(2);
    expect(pushedEvents.at(-1)?.blobs ?? []).toHaveLength(0);

    await proactiveWorld.stop();

    // Legacy v1 proactive/proactive_config.json migrates one-way to v2 config
    const migDir = mkdtempSync(join(tmpdir(), 'companion-pro-mig-'));
    dirs.push(migDir);
    const { mkdirSync: mkd, writeFileSync: wfs } = await import('node:fs');
    mkd(join(migDir, 'proactive'), { recursive: true });
    wfs(join(migDir, 'proactive', 'config.json'), JSON.stringify({ enabled: true, intervalMinutes: 40, attachVisual: false }), 'utf8');
    const migBus = createInternalCompanionBus({ guardrails });
    migBus.auxClient = auxClient;
    const migWorld = new ProactiveWorld({ deployDir: migDir, bus: migBus });
    expect(migWorld.engine.getConfig().rule.intervalMinutes).toBe(40);
    expect(migWorld.engine.getConfig().rule.visualMode).toBe('off');
    await migWorld.engine.saveConfig({ rule: { visualMode: 'screenshot' } });
    await migWorld.engine.flush();
    const migWorld2 = new ProactiveWorld({ deployDir: migDir, bus: migBus });
    expect(migWorld2.engine.getConfig().rule.visualMode).toBe('screenshot');

    await envWorld.stop();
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

  it('clamps videoRetentionSec, forwards bookmark & targetEndAt IPC, and verifies segmented history + freeze bookmarks in vision-recorder.html', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-vid-ret-'));
    dirs.push(dir);
    const seenConfigs: Array<Record<string, unknown>> = [];
    const seenClips: Array<Record<string, unknown>> = [];
    const seenBookmarks: Array<Record<string, unknown>> = [];
    const ctrl = new ScreenVisionController(dir, {
      captureScreenshot: async () => ({ ok: false }),
      configureRecorder: (c) => { seenConfigs.push({ ...c }); },
      captureClip: async (o) => {
        seenClips.push({ ...o });
        return { ok: true, videoBase64: Buffer.from('V').toString('base64'), videoMime: 'video/webm', durationSec: 12, clipStartAt: 1000, clipEndAt: 13000, historySpanSec: 60 };
      },
      pinBookmark: (b) => { seenBookmarks.push({ action: 'pin', ...b }); },
      clearBookmark: (id) => { seenBookmarks.push({ action: 'clear', id }); },
      dispose: () => {},
    });
    expect(ctrl.getConfig().videoRetentionSec).toBe(VIDEO_RETENTION_DEFAULT);
    expect(ctrl.updateConfig({ videoRetentionSec: 5 }).config.videoRetentionSec).toBe(VIDEO_RETENTION_MIN);
    expect(ctrl.updateConfig({ videoRetentionSec: 999 }).config.videoRetentionSec).toBe(VIDEO_RETENTION_MAX);
    ctrl.updateConfig({ rollingVideoEnabled: true, videoDurationSec: 12, videoRetentionSec: 60 });
    ctrl.syncRecorderState({
      privacyMode: false,
      isAway: false,
      windowInfo: { title: 'Game', processName: 'game.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    expect(seenConfigs.at(-1)?.retentionSec).toBe(60);
    ctrl.pinBookmark('speech_1', 10_000, 180_000);
    ctrl.clearBookmark('speech_1');
    expect(seenBookmarks).toEqual([
      { action: 'pin', id: 'speech_1', anchorAt: 10_000, ttlMs: 180_000 },
      { action: 'clear', id: 'speech_1' },
    ]);
    await ctrl.captureRecentReplay({
      windowInfo: { title: 'Game', processName: 'game.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
      privacyMode: false,
      modelAcceptsVideo: true,
      targetEndAt: 15_000,
      bookmarkId: 'turn_2',
    });
    expect(seenClips.at(-1)).toMatchObject({ wantVideo: true, targetEndAt: 15_000, bookmarkId: 'turn_2' });
    ctrl.stop();
    await ctrl.flush();

    // Verify vision-capture.cjs forwards targetEndAt, bookmarkId, and bookmark IPC messages
    const req = createRequire(import.meta.url);
    const ipcMain = new EventEmitter();
    const sent: Array<{ ch: string; payload: Record<string, unknown> }> = [];
    class FakeBrowserWindow extends EventEmitter {
      destroyed = false;
      webContents: EventEmitter & { send: (ch: string, payload: Record<string, unknown>) => void; setWindowOpenHandler: () => void };
      constructor() {
        super();
        const wc = Object.assign(new EventEmitter(), {
          setWindowOpenHandler: () => {},
          send: (ch: string, payload: Record<string, unknown>) => {
            sent.push({ ch, payload });
            if (ch === 'vision:config') {
              ipcMain.emit('vision:state', { sender: wc }, { running: true, error: null });
            } else if (ch === 'vision:capture-clip') {
              ipcMain.emit('vision:clip-reply', { sender: wc }, { id: payload.id, ok: true, clipStartAt: 1000, clipEndAt: 11000, historySpanSec: 40, frames: [] });
            }
          },
        });
        this.webContents = wc;
      }
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; }
      async loadFile() { queueMicrotask(() => this.webContents.emit('did-finish-load')); }
    }
    const Module = req('node:module');
    const origLoad = Module._load;
    Module._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          BrowserWindow: FakeBrowserWindow,
          ipcMain,
          desktopCapturer: { getSources: async () => [{ id: 'screen:0', display_id: '1', thumbnail: { isEmpty: () => false, getSize: () => ({ width: 1280, height: 720 }), toJPEG: () => Buffer.from('J') } }] },
          screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ id: 1 }), getPrimaryDisplay: () => ({ id: 1 }), getAllDisplays: () => [{ id: 1 }] },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };
    const capturePath = req.resolve('../app/vision-capture.cjs');
    delete req.cache[capturePath];
    let vc: { configureRecorder: (c: Record<string, unknown>) => Promise<unknown>; captureClip: (o: Record<string, unknown>) => Promise<Record<string, unknown>>; bookmark: (b: Record<string, unknown>) => boolean; dispose: () => void } | null = null;
    try {
      const { createVisionCapture } = req(capturePath);
      vc = createVisionCapture();
      await vc!.configureRecorder({ enabled: true, durationSec: 10, retentionSec: 60, fps: 2, maxWidth: 1280, maxHeight: 720, jpegQuality: 75, recordVideo: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(vc!.bookmark({ action: 'pin', id: 'bm1', anchorAt: 5000, ttlMs: 120000 })).toBe(true);
      await vc!.captureClip({ wantVideo: true, maxFrames: 5, targetEndAt: 8000, bookmarkId: 'bm1' });
      expect(sent.find((m) => m.ch === 'vision:bookmark')?.payload).toMatchObject({ action: 'pin', id: 'bm1', anchorAt: 5000, ttlMs: 120000 });
      expect(sent.find((m) => m.ch === 'vision:capture-clip')?.payload).toMatchObject({ targetEndAt: 8000, bookmarkId: 'bm1' });
    } finally {
      vc?.dispose();
      delete req.cache[capturePath];
      Module._load = origLoad;
    }

    // Evaluate real app/vision-recorder.html script with controllable clock & fake MediaRecorder
    const html = readFileSync(join(process.cwd(), 'app', 'vision-recorder.html'), 'utf8');
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch).not.toBeNull();
    let now = 1_000_000;
    let onConfigCb: ((cfg: Record<string, unknown>) => void) | null = null;
    let onBookmarkCb: ((req: Record<string, unknown>) => void) | null = null;
    let onCaptureClipCb: ((req: Record<string, unknown>) => void) | null = null;
    const replies: Array<{ id: number; payload: Record<string, unknown> }> = [];
    const reportedStates: Array<Record<string, unknown>> = [];
    const intervals: Array<{ fn: () => void; ms: number }> = [];
    const timeouts: Array<{ fn: () => void; ms: number; at: number; fired?: boolean }> = [];
    let activeRecorders = 0;
    let recStopCount = 0;
    let frameSeq = 0;

    class FakeBlob {
      bytes: Uint8Array;
      size: number;
      type: string;
      constructor(parts: FakeBlob[] = [], opts: { type?: string } = {}) {
        const bufs = parts.map((p) => p.bytes);
        const total = bufs.reduce((s, b) => s + b.byteLength, 0);
        this.bytes = new Uint8Array(total);
        let off = 0;
        for (const b of bufs) { this.bytes.set(b, off); off += b.byteLength; }
        this.size = total;
        this.type = opts.type || 'video/webm';
      }
      async arrayBuffer() { return this.bytes.buffer.slice(this.bytes.byteOffset, this.bytes.byteOffset + this.bytes.byteLength); }
    }
    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state = 'inactive';
      mimeType = 'video/webm';
      ondataavailable: ((ev: { data: FakeBlob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      label: string;
      constructor() {
        this.label = `clip@${now}`;
      }
      start() {
        this.state = 'recording';
        activeRecorders += 1;
      }
      stop() {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        activeRecorders -= 1;
        recStopCount += 1;
        const b = new FakeBlob();
        b.bytes = new TextEncoder().encode(this.label);
        b.size = b.bytes.byteLength;
        this.ondataavailable?.({ data: b });
        this.onstop?.();
      }
    }

    const fakeDate = Object.assign(function FakeDate() { return new Date(now); }, { now: () => now });
    const fakeTrack: { readyState: string; onended: (() => void) | null; stop: () => void } = {
      readyState: 'live',
      onended: null,
      stop: () => { fakeTrack.readyState = 'ended'; },
    };
    const fakeStream = { getTracks: () => [fakeTrack], getVideoTracks: () => [fakeTrack] };
    const sandbox = {
      Date: fakeDate,
      Blob: FakeBlob,
      MediaRecorder: FakeMediaRecorder,
      Uint8Array,
      btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
      setTimeout: (fn: () => void, ms = 0) => { const t = { fn, ms, at: now + ms }; timeouts.push(t); return t; },
      clearTimeout: (t: { fired?: boolean }) => { if (t) t.fired = true; },
      setInterval: (fn: () => void, ms = 1000) => { const e = { fn, ms }; intervals.push(e); return e; },
      clearInterval: (e: { fn: () => void; ms: number }) => { const i = intervals.indexOf(e); if (i >= 0) intervals.splice(i, 1); },
      document: {
        body: { appendChild: () => {} },
        createElement: (tag: string) => (tag === 'canvas'
          ? { width: 0, height: 0, getContext: () => ({ drawImage: () => {} }), toDataURL: () => `data:image/jpeg;base64,${Buffer.from(`F${++frameSeq}@${now}`).toString('base64')}` }
          : { muted: false, playsInline: false, autoplay: false, style: {}, readyState: 4, videoWidth: 1280, videoHeight: 720, srcObject: null, play: async () => {}, remove: () => {} }),
      },
      navigator: { mediaDevices: { getUserMedia: async () => fakeStream } },
      window: {
        visionRecorder: {
          onConfig: (cb: (cfg: Record<string, unknown>) => void) => { onConfigCb = cb; },
          onBookmark: (cb: (req: Record<string, unknown>) => void) => { onBookmarkCb = cb; },
          onCaptureClip: (cb: (req: Record<string, unknown>) => void) => { onCaptureClipCb = cb; },
          replyClip: (id: number, payload: Record<string, unknown>) => { replies.push({ id, payload }); },
          reportState: (st: Record<string, unknown>) => { reportedStates.push(st); },
        },
      },
    };
    vm.runInNewContext(scriptMatch![1]!, sandbox);

    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    const advanceTo = async (target: number) => {
      now = target;
      for (const t of timeouts) {
        if (!t.fired && t.at <= now) { t.fired = true; t.fn(); }
      }
      for (const iv of intervals.slice()) { iv.fn(); }
      await flush();
    };

    // Start recorder: 10s clips, 30s retention
    onConfigCb!({ enabled: true, sourceId: 'screen:0', durationSec: 10, retentionSec: 30, fps: 2, maxWidth: 1280, maxHeight: 720, jpegQuality: 75, recordVideo: true, hostSeq: 1 });
    await flush();

    // Advance in 5s steps: rotate segments and capture frames across 70s
    await advanceTo(1_005_000); // stagger slot 1 starts
    await advanceTo(1_010_000); // slot 0 rotates -> saves clip@1_000_000 (0..10s)
    // Use anchorAt = 1_010_000 (boundary where 5th post-anchor clip arrives) to verify overlap-based eviction keeps pre-anchor clip!
    const anchorAt = 1_010_000;
    onBookmarkCb!({ action: 'pin', id: 'speech_1', anchorAt, ttlMs: 180_000 });
    await flush();
    // Upgrade bookmark speech_1 -> turn_2 must carry over clip@1_000_000
    await advanceTo(1_015_000); // slot 1 rotates -> saves clip@1_005_000 (5..15s)
    onBookmarkCb!({ action: 'pin', id: 'turn_2', anchorAt, ttlMs: 180_000 });
    await flush();
    // Roll forward past 30s retention so clipHistory drops clip@1_000_000 completely
    for (let t = 1_020_000; t <= 1_060_000; t += 5_000) {
      await advanceTo(t);
    }

    // Fast-path: retentionSec-only config update preserves stream, clipHistory, activeBookmark, AND keeps timers/rotation alive
    const stopsBeforeRetChange = recStopCount;
    onConfigCb!({ enabled: true, sourceId: 'screen:0', durationSec: 10, retentionSec: 45, fps: 2, maxWidth: 1280, maxHeight: 720, jpegQuality: 75, recordVideo: true, hostSeq: 2 });
    await flush();
    expect(recStopCount).toBe(stopsBeforeRetChange);
    // Advance one rotation step and verify a new segment still rotates under the preserved streamSeq
    await advanceTo(1_065_000);
    expect(recStopCount).toBe(stopsBeforeRetChange + 1);

    // Historical capture using bookmarkId=turn_2:
    // - at anchorAt (1_010_000), clip@1_000_000 (10s overlap) survived overlap-based eviction WITHOUT stopping live slot
    // - at anchorAt + 3_000 (1_013_000), clip@1_005_000 (8s vs 7s overlap) wins optimal overlap selection
    const stopsBefore = recStopCount;
    onCaptureClipCb!({ id: 1, wantVideo: true, maxFrames: 4, targetEndAt: anchorAt, bookmarkId: 'turn_2' });
    await flush();
    expect(recStopCount).toBe(stopsBefore); // live recording untouched
    const histReply = replies.find((r) => r.id === 1)!.payload;
    expect(histReply.ok).toBe(true);
    expect(Buffer.from(String(histReply.videoBase64), 'base64').toString()).toBe('clip@1000000');
    expect(histReply.clipStartAt).toBe(1_000_000);
    expect(histReply.clipEndAt).toBe(1_010_000);
    expect(Number(histReply.historySpanSec)).toBeGreaterThanOrEqual(50);

    onCaptureClipCb!({ id: 8, wantVideo: true, maxFrames: 4, targetEndAt: anchorAt + 3_000, bookmarkId: 'turn_2' });
    await flush();
    expect(recStopCount).toBe(stopsBefore);
    const shiftedReply = replies.find((r) => r.id === 8)!.payload;
    expect(shiftedReply.ok).toBe(true);
    expect(Buffer.from(String(shiftedReply.videoBase64), 'base64').toString()).toBe('clip@1005000');

    // Explicit secondsAgo (no bookmarkId) does NOT merge activeBookmark into historySpanSec
    onCaptureClipCb!({ id: 5, wantVideo: true, maxFrames: 3, targetEndAt: now - 15_000 });
    await flush();
    const explicitReply = replies.find((r) => r.id === 5)!.payload;
    expect(explicitReply.ok).toBe(true);
    expect(Number(explicitReply.historySpanSec)).toBeLessThanOrEqual(45);

    // Keyframe-only fallback filters around targetEndAt
    onCaptureClipCb!({ id: 2, wantVideo: false, maxFrames: 3, targetEndAt: anchorAt + 3_000, bookmarkId: 'turn_2' });
    await flush();
    const kfReply = replies.find((r) => r.id === 2)!.payload;
    const kfOffsets = (kfReply.frames as Array<{ offsetSec: number }>).map((f) => f.offsetSec);
    expect(kfOffsets.length).toBeGreaterThan(0);
    expect(Math.max(...kfOffsets)).toBeGreaterThanOrEqual(45);

    // Historical capture far outside buffer does NOT stop live recording slot
    const stopsBeforeFar = recStopCount;
    onCaptureClipCb!({ id: 6, wantVideo: true, maxFrames: 3, targetEndAt: now - 150_000 });
    await flush();
    expect(recStopCount).toBe(stopsBeforeFar);

    // blobToBase64 throw degrades gracefully to frames instead of returning ok: false
    const origArrayBuffer = FakeBlob.prototype.arrayBuffer;
    FakeBlob.prototype.arrayBuffer = async function boom() { throw new Error('OOM'); };
    try {
      onCaptureClipCb!({ id: 7, wantVideo: true, maxFrames: 3, targetEndAt: anchorAt + 3_000, bookmarkId: 'turn_2' });
      await flush();
      const degraded = replies.find((r) => r.id === 7)!.payload;
      expect(degraded.ok).toBe(true);
      expect(degraded.videoBase64).toBeUndefined();
      expect((degraded.frames as unknown[]).length).toBeGreaterThan(0);
    } finally {
      FakeBlob.prototype.arrayBuffer = origArrayBuffer;
    }

    // Live edge capture (no targetEndAt) still reads active slot
    onCaptureClipCb!({ id: 3, wantVideo: true, maxFrames: 4 });
    await flush();
    expect(recStopCount).toBe(stopsBefore + 1);
    const liveReply = replies.find((r) => r.id === 3)!.payload;
    expect(liveReply.ok).toBe(true);
    expect(Number(liveReply.clipEndAt)).toBe(now);

    // track.onended emits current hostSeq (2) after retention-only fast-path update (not stale 1)
    fakeTrack.onended?.();
    await flush();
    expect(reportedStates.at(-1)).toMatchObject({ running: false, hostSeq: 2 });

    // Disabling clears clipHistory, keyframes, and activeBookmark immediately
    onConfigCb!({ enabled: false, hostSeq: 3 });
    await flush();
    onCaptureClipCb!({ id: 4, wantVideo: true, maxFrames: 4, targetEndAt: anchorAt + 3_000, bookmarkId: 'turn_2' });
    await flush();
    expect(replies.find((r) => r.id === 4)!.payload.ok).toBe(false);
    expect(activeRecorders).toBe(0);
  });

  it('computes luma delta, maintains a RAM-only 3-frame pulse ring, and clears it on stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-pulse-ring-'));
    dirs.push(dir);
    const gridA = Buffer.alloc(16 * 9, 10).toString('base64');
    const gridB = Buffer.alloc(16 * 9, 10).toString('base64');
    const gridC = Buffer.alloc(16 * 9, 138).toString('base64');
    expect(computeLumaDelta(undefined, gridA)).toBe(1);
    expect(computeLumaDelta(gridA, gridB)).toBe(0);
    expect(computeLumaDelta(gridA, gridC)).toBeCloseTo(128 / 255, 4);

    const grids = [gridA, gridB, gridC, gridA, gridA, gridA, gridA, gridC, gridA, gridB];
    let idx = 0;
    const vision = new ScreenVisionController(join(dir, 'v'), {
      captureScreenshot: async (opts) => {
        expect(opts.includeLumaGrid).toBe(true);
        const cur = idx++;
        return {
          ok: true,
          jpegBase64: Buffer.from([0xff, 0xd8, cur]).toString('base64'),
          width: 640,
          height: 360,
          lumaGridBase64: grids[cur],
        };
      },
      configureRecorder: () => {},
      captureClip: async () => ({ ok: false }),
      dispose: () => {},
    });
    vision.updateConfig({ screenVisionEnabled: true });
    const win: ForegroundWindowInfo = { title: 'Game', processName: 'game.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' };

    const s1 = await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 1000 });
    expect(s1.ok && s1.visualDelta).toBe(1);
    expect(s1.ok && s1.frames).toHaveLength(1);

    const s2 = await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 2000 });
    expect(s2.ok && s2.visualDelta).toBe(0);
    expect(s2.ok && s2.frames).toHaveLength(2);

    const s3 = await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 3000 });
    expect(s3.ok && s3.visualDelta).toBeCloseTo(128 / 255, 4);
    expect(s3.ok && s3.frames).toHaveLength(3);

    const s4 = await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 4000 });
    expect(s4.ok && s4.frames.map((f) => f.at)).toEqual([1000, 2000, 3000, 4000]);
    const s4b = await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 4500 });
    expect(s4b.ok && s4b.frames.map((f) => f.at)).toEqual([2000, 3000, 4000, 4500]);

    vision.stop();
    const s5 = await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 5000 });
    expect(s5.ok && s5.frames).toHaveLength(1);
    expect(s5.ok && s5.visualDelta).toBe(1);

    // setWorldEnabled(false) clears pulse ring
    vision.setWorldEnabled(false);
    expect((await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 6000 })).ok).toBe(false);
    vision.setWorldEnabled(true);
    const s6 = await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 7000 });
    expect(s6.ok && s6.frames).toHaveLength(1);

    // dryRun sample does not mutate pulseRing or lastPulseLuma
    const dryRes = await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 7500, dryRun: true });
    expect(dryRes.ok && dryRes.frames).toHaveLength(2);
    expect(dryRes.ok && dryRes.visualDelta).toBeCloseTo(128 / 255, 4);
    const afterDry = await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 8000 });
    expect(afterDry.ok && afterDry.frames).toHaveLength(2);
    expect(afterDry.ok && afterDry.visualDelta).toBe(0);

    // syncRecorderState clears pulse ring on away even when rollingVideoEnabled is false
    vision.syncRecorderState({ privacyMode: false, isAway: true, windowInfo: win });
    const afterAway = await vision.sampleVisualPulse({ windowInfo: win, privacyMode: false, nowMs: 9000 });
    expect(afterAway.ok && afterAway.frames).toHaveLength(1);
    expect(afterAway.ok && afterAway.visualDelta).toBe(1);

    // createElectronVisionTransport forwards lumaGridBase64 from IPC reply
    const origSend = process.send;
    let sentId = -1;
    (process as { send?: (msg: unknown) => boolean }).send = (msg: unknown) => {
      const m = msg as { type?: string; id?: number };
      if (m.type === 'companion:vision-screenshot' && typeof m.id === 'number') {
        sentId = m.id;
        queueMicrotask(() => (process as unknown as { emit: (ev: string, msg: unknown) => boolean }).emit('message', {
          type: 'companion:vision-screenshot',
          id: sentId,
          ok: true,
          jpegBase64: 'AAAA',
          width: 640,
          height: 360,
          lumaGridBase64: gridC,
        }));
      }
      return true;
    };
    const transport = createElectronVisionTransport();
    try {
      const ipcShot = await transport.captureScreenshot({ maxWidth: 640, maxHeight: 360, quality: 65, includeLumaGrid: true });
      expect(ipcShot.ok).toBe(true);
      expect(ipcShot.lumaGridBase64).toBe(gridC);
    } finally {
      transport.dispose();
      (process as { send?: typeof origSend }).send = origSend;
    }
  });

  it('reuses rollingVideo and snapshotArchive in readDualScaleFrames, falls back to RAM rings, and clears on privacy/sensitive hot-toggle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-dual-scale-'));
    dirs.push(dir);
    const baseNow = Date.now();
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);
    const fakeJpegB64 = fakeJpeg.toString('base64');
    const gameWin: ForegroundWindowInfo = { title: 'Arena', processName: 'game.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    const sensitiveWin: ForegroundWindowInfo = { title: 'KeePass Vault', processName: 'keepass.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    let currentWin = gameWin;
    let clipCalls = 0;

    const transport: ScreenVisionTransport = {
      captureScreenshot: async () => ({ ok: true, jpegBase64: fakeJpegB64, width: 640, height: 360 }),
      configureRecorder: () => {},
      captureClip: async () => {
        clipCalls += 1;
        return {
          ok: true,
          frames: [
            { jpegBase64: fakeJpegB64, offsetSec: -4 },
            { jpegBase64: fakeJpegB64, offsetSec: -1 },
          ],
          frameCount: 2,
          actualSpanSec: 3,
        };
      },
      dispose: () => {},
    };
    const vision = new ScreenVisionController(join(dir, 'v'), transport, {
      getSensitivePatterns: () => ['keepass'],
    });
    vision.updateConfig({ screenVisionEnabled: true, rollingVideoEnabled: true, snapshotArchiveEnabled: true });

    const snapshots = new ScreenSnapshotArchive(join(dir, 'snaps'));
    await snapshots.append(
      { ts: baseNow - 600_000, width: 640, height: 360, processName: 'game.exe', title: 'Arena', browserPageTitle: null, appLabel: 'game.exe', scene: 'entertainment_game' },
      fakeJpeg,
      10,
    );
    await snapshots.append(
      { ts: baseNow - 120_000, width: 640, height: 360, processName: 'game.exe', title: 'Arena', browserPageTitle: null, appLabel: 'game.exe', scene: 'entertainment_game' },
      fakeJpeg,
      10,
    );

    const { guardrails, cfg: guardCfg } = makeTestGuardrails();
    const sensors = makeSensors(() => currentWin, () => [currentWin]);
    const bus = createInternalCompanionBus({ guardrails });
    const world = new ScreenVisionWorld({
      vision,
      snapshots,
      readVisibleWindows: (i) => sensors.readVisibleWindows?.(i) ?? [],
      readForegroundWindowFresh: async (i) => sensors.readForegroundWindow(i),
      bus,
    });
    await world.start(makeWorldHost((mime) => mime === 'image/jpeg'));

    try {
      // 1. Reuses rollingVideo (short) + snapshotArchive (long)
      const reused = await world.readDualScaleFrames({
        nowMs: baseNow,
        longCount: 2,
        shortCount: 2,
        longSpanMinutes: 15,
      });
      expect(reused).not.toBeNull();
      expect(reused!.sources.short).toBe('rolling_video');
      expect(reused!.sources.long).toBe('archive');
      expect(reused!.shortFrames.length).toBeGreaterThanOrEqual(1);
      expect(reused!.longFrames).toHaveLength(2);
      expect(clipCalls).toBeGreaterThanOrEqual(1);

      // 2. Falls back to RAM pulse/macro rings when rolling video & archive are off
      vision.updateConfig({ rollingVideoEnabled: false, snapshotArchiveEnabled: false });
      await world.sampleVisualPulse(baseNow + 1_000);
      const fallback = await world.readDualScaleFrames({
        nowMs: baseNow + 20_000,
        longCount: 2,
        shortCount: 2,
        longSpanMinutes: 15,
        dryRun: true,
      });
      expect(fallback).not.toBeNull();
      expect(fallback!.sources.short).toBe('pulse');
      expect(fallback!.sources.long).toBe('memory');

      // 3. Sensitive window returns null and clears RAM pulse/macro rings
      currentWin = sensitiveWin;
      expect(await world.readDualScaleFrames({
        nowMs: baseNow + 25_000,
        longCount: 2,
        shortCount: 2,
        longSpanMinutes: 15,
      })).toBeNull();
      expect(vision.getMacroFrames(4, baseNow + 25_000, 15 * 60_000)).toHaveLength(0);

      // 4. Privacy hot-toggle returns null and clears RAM rings
      currentWin = gameWin;
      await world.sampleVisualPulse(baseNow + 30_000);
      expect(vision.getMacroFrames(4, baseNow + 50_000, 15 * 60_000).length).toBeGreaterThanOrEqual(1);
      guardCfg.privacyMode = true;
      world.onGuardrailsChanged();
      expect(vision.getMacroFrames(4, baseNow + 55_000, 15 * 60_000)).toHaveLength(0);
      expect(await world.readDualScaleFrames({
        nowMs: baseNow + 60_000,
        longCount: 2,
        shortCount: 2,
        longSpanMinutes: 15,
      })).toBeNull();
    } finally {
      await world.stop();
      vision.stop();
      await vision.flush();
    }
  });

  it('reuses rolling-video latest luma grid for 12s delta, populates macroRing, and survives audio track onended', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-roll-luma-'));
    dirs.push(dir);
    let seq = 0;
    const makeFakeJpeg = (val: number) => Buffer.from(`JPEG_${val}`).toString('base64');
    const makeGrid = (val: number) => Buffer.alloc(16 * 9, val).toString('base64');
    let gridValues = [10, 10, 200];
    const clipReqs: Array<{ latestOnly?: boolean; omitJpeg?: boolean; thumb?: boolean }> = [];
    const vision = new ScreenVisionController(
      dir,
      {
        captureScreenshot: async () => ({ ok: true, jpegBase64: makeFakeJpeg(10), width: 640, height: 360 }),
        configureRecorder: () => {},
        captureClip: async (opts) => {
          clipReqs.push({ latestOnly: opts.latestOnly, omitJpeg: opts.omitJpeg, thumb: opts.thumb });
          const val = gridValues[Math.min(seq++, gridValues.length - 1)]!;
          return {
            ok: true,
            frames: [{
              jpegBase64: opts.omitJpeg ? '' : makeFakeJpeg(val),
              offsetSec: 0,
              lumaGridBase64: makeGrid(val),
            }],
          };
        },
        dispose: () => {},
      },
      { getSensitivePatterns: () => [] },
    );
    vision.setWorldEnabled(true);
    await vision.saveConfig({ screenVisionEnabled: true, rollingVideoEnabled: true, snapshotArchiveEnabled: false });
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const world = new ScreenVisionWorld({ vision, bus });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    try {
      const t0 = 1_000_000;
      const p1 = await world.sampleVisualPulse(t0);
      expect(p1?.visualDelta).toBe(1);
      expect(clipReqs[0]).toEqual({ latestOnly: true, omitJpeg: undefined, thumb: true });
      // Second probe 12s later compares against previous 12s probe (both val 10 -> delta 0) and omits JPEG
      const p2 = await world.sampleVisualPulse(t0 + 12_000);
      expect(p2?.visualDelta).toBe(0);
      expect(clipReqs[1]).toEqual({ latestOnly: true, omitJpeg: true, thumb: undefined });
      expect(p2?.frames).toHaveLength(0);
      // Third probe sees real jump 10 -> 200
      const p3 = await world.sampleVisualPulse(t0 + 24_000);
      expect(p3?.visualDelta).toBeGreaterThan(0.5);
      // macroRing was populated by probe 1, so readDualScaleFrames returns sources.long === 'memory'
      const dual = await world.readDualScaleFrames({
        nowMs: t0 + 30_000,
        longCount: 2,
        shortCount: 1,
        longSpanMinutes: 15,
      });
      expect(dual?.sources.long).toBe('memory');
      expect(dual?.sources.short).toBe('rolling_video');
    } finally {
      await world.stop();
      vision.stop();
      await vision.flush();
    }

    // Verify vision-recorder.html degrades cleanly to video-only when audio track ends
    const html = readFileSync(join(process.cwd(), 'app', 'vision-recorder.html'), 'utf8');
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch).not.toBeNull();
    let onConfigCb: ((cfg: Record<string, unknown>) => void) | null = null;
    const states: Array<Record<string, unknown>> = [];
    const videoTrack = { readyState: 'live', onended: null as (() => void) | null, stop: () => { videoTrack.readyState = 'ended'; } };
    const audioTrack = { readyState: 'live', onended: null as (() => void) | null, stop: () => { audioTrack.readyState = 'ended'; } };
    let audioList = [audioTrack];
    const fakeStream = {
      getTracks: () => [videoTrack, ...audioList],
      getVideoTracks: () => [videoTrack],
      getAudioTracks: () => audioList.slice(),
      removeTrack: (t: unknown) => { audioList = audioList.filter((x) => x !== t); },
    };
    class FakeBlob {
      size = 4;
      type = 'video/webm';
      async arrayBuffer() { return new ArrayBuffer(4); }
    }
    class FakeRec {
      static isTypeSupported = () => true;
      state = 'inactive';
      mimeType = 'video/webm';
      ondataavailable: ((ev: { data: FakeBlob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.onstop?.(); }
    }
    const sandbox = {
      Date,
      Blob: FakeBlob,
      MediaRecorder: FakeRec,
      Uint8Array,
      btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
      setTimeout: (fn: () => void) => { void fn; return {}; },
      clearTimeout: () => {},
      setInterval: () => ({}),
      clearInterval: () => {},
      document: {
        body: { appendChild: () => {} },
        createElement: (tag: string) => (tag === 'canvas'
          ? { width: 0, height: 0, getContext: () => ({ drawImage: () => {} }), toDataURL: () => 'data:image/jpeg;base64,AA==' }
          : { muted: false, playsInline: false, autoplay: false, style: {}, readyState: 4, videoWidth: 1280, videoHeight: 720, srcObject: null, play: async () => {}, remove: () => {} }),
      },
      navigator: { mediaDevices: { getUserMedia: async () => fakeStream } },
      window: {
        visionRecorder: {
          onConfig: (cb: (cfg: Record<string, unknown>) => void) => { onConfigCb = cb; },
          onCaptureClip: () => {},
          reportState: (st: Record<string, unknown>) => { states.push(st); },
        },
      },
    };
    vm.runInNewContext(scriptMatch![1]!, sandbox);
    onConfigCb!({ enabled: true, sourceId: 'screen:1', durationSec: 15, retentionSec: 60, fps: 2, maxWidth: 1280, maxHeight: 720, jpegQuality: 75, recordVideo: true, captureSystemAudio: true, hostSeq: 1 });
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(states.at(-1)).toMatchObject({ running: true });
    audioTrack.readyState = 'ended';
    audioTrack.onended?.();
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(audioList).toHaveLength(0);
    expect(states.some((s) => Boolean(s.error))).toBe(false);
    expect(videoTrack.readyState).toBe('live');
  });
});
