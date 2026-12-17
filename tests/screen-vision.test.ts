import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuxiliaryModelClient, TierSettingsStore } from 'companion-runtime';
import { CompanionBrainWorld } from '../core/companion-world.ts';
import { isSensitiveWindow, ScreenVisionController, type ScreenVisionTransport } from '../core/screen-vision.ts';

describe('Phase 2B: ScreenVisionController & CompanionBrainWorld visual tools', () => {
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

    // Active game -> recorder starts
    ctrl.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    expect(ctrl.getStatus().recorderActive).toBe(true);
    expect(recorderCalls.at(-1)?.enabled).toBe(true);

    // AFK -> recorder auto-pauses
    ctrl.syncRecorderState({ privacyMode: false, isAway: true, windowInfo: gameWin });
    expect(ctrl.getStatus().recorderActive).toBe(false);
    expect(recorderCalls.at(-1)?.enabled).toBe(false);

    // Sensitive window -> screenshot refused & recorder paused
    ctrl.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: bankWin });
    expect(ctrl.getStatus().recorderActive).toBe(false);
    const blockedShot = await ctrl.captureScreen(bankWin, false);
    expect(blockedShot.ok).toBe(false);
    expect(blockedShot.error).toContain('敏感窗口');

    // Back to game -> native video for Gemini vs automatic keyframe fallback for image-only models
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

  it('dynamically exposes look_screen & look_recent_video only when enabled and injects foreground context on user turns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-vision-world-'));
    dirs.push(dir);
    const { transport } = makeTransport();
    const vision = new ScreenVisionController(join(dir, 'vision'), transport);
    const tiers = new TierSettingsStore(dir);
    const client = new AuxiliaryModelClient({ store: tiers });

    const world = new CompanionBrainWorld({
      deployDir: dir,
      getWorkspaceDir: () => join(dir, 'ws'),
      client,
      vision,
      reloadPrefix: async () => {},
      readForegroundWindow: () => ({
        title: 'ELDEN RING',
        processName: 'eldenring.exe',
        processPath: 'D:\\Steam\\steamapps\\common\\ELDEN RING\\eldenring.exe',
        fullscreen: true,
        fullscreenKind: 'd3d_game',
      }),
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

    // Default OFF -> zero visual tool tokens injected!
    expect(world.tools().map((t) => t.name)).toEqual(['recall_memory']);

    // Enable both -> both read-only tools appear
    vision.updateConfig({ screenVisionEnabled: true, rollingVideoEnabled: true });
    expect(world.tools().map((t) => t.name)).toEqual(['recall_memory', 'look_screen', 'look_recent_video']);

    // Start world & test tool execution + foreground context injection
    const injected: Array<{ text: string; kind?: string }> = [];
    await world.start({
      push: () => {},
      pushDeferred: () => {},
      modelFacts: { accepts: (mime: string) => mime === 'video/webm' || mime.startsWith('image/') },
    } as never);

    await world.handleDelivery(
      [{ id: 'e1', type: 'desktop-pet.message', origin: 'external', text: '帮我看看这里怎么过', meta: { text: '帮我看看这里怎么过' }, ts: Date.now() } as never],
      (text, kind) => injected.push({ text, kind }),
    );
    expect(injected.some((i) => i.kind === 'foreground_context' && i.text.includes('ELDEN RING') && i.text.includes('游戏/娱乐'))).toBe(true);

    const lookTool = world.tools().find((t) => t.name === 'look_screen')!;
    const shotOut = await lookTool.handler({}, {} as never) as { text: string; blobs?: Array<{ mime: string }> };
    expect(shotOut.text).toContain('ELDEN RING');
    expect(shotOut.blobs?.[0]?.mime).toBe('image/jpeg');

    const videoTool = world.tools().find((t) => t.name === 'look_recent_video')!;
    const vidOut = await videoTool.handler({}, {} as never) as { text: string; blobs?: Array<{ mime: string }> };
    expect(vidOut.blobs?.[0]?.mime).toBe('video/webm');

    await world.stop();
    vision.stop();
    await tiers.flush();
  });

  it('never leaks sensitive window titles in [当前前台] injection and surfaces recorder errors cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-vision-priv-'));
    dirs.push(dir);
    const stateHolder: { cb: ((st: { running: boolean; error: string | null }) => void) | null } = { cb: null };
    const transport: ScreenVisionTransport = {
      captureScreenshot: async () => ({ ok: false, error: 'none' }),
      configureRecorder: () => {},
      captureClip: async () => ({ ok: false, error: 'none' }),
      onStateChange: (cb) => { stateHolder.cb = cb; return () => { stateHolder.cb = null; }; },
      dispose: () => {},
    };
    const vision = new ScreenVisionController(join(dir, 'vision'), transport);
    const tiers = new TierSettingsStore(dir);
    const client = new AuxiliaryModelClient({ store: tiers });
    const world = new CompanionBrainWorld({
      deployDir: dir,
      getWorkspaceDir: () => join(dir, 'ws'),
      client,
      vision,
      reloadPrefix: async () => {},
      readForegroundWindow: () => ({
        title: '1Password Vault - Bank Credentials',
        processName: '1Password.exe',
        processPath: null,
        fullscreen: false,
        fullscreenKind: 'none',
      }),
    });
    await world.start({ push: () => {}, pushDeferred: () => {}, modelFacts: { accepts: () => false } } as never);
    const injected: Array<{ text: string; kind?: string }> = [];
    await world.handleDelivery(
      [{ id: 'e2', type: 'desktop-pet.message', origin: 'external', text: '在吗', meta: { text: '在吗' }, ts: Date.now() } as never],
      (text, kind) => injected.push({ text, kind }),
    );
    expect(injected.some((i) => i.kind === 'foreground_context')).toBe(false);

    // Recorder error state propagates to getStatus() and does NOT trigger an immediate 1 Hz restart storm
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
    // Immediate re-sync inside backoff window must NOT spam configureRecorder
    stormVision.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    expect(configureCalls).toBe(1);

    // Explicit user config save after recorder error clears lastRecorderKey so next sync retries configureRecorder
    stormVision.updateConfig({ screenVisionEnabled: true });
    stormVision.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    expect(configureCalls).toBe(2);

    // Disabling rollingVideoEnabled sends `enabled: false` once and clears `isRecorderNeededOrRunning()` so 1 Hz polling stops
    stormVision.updateConfig({ rollingVideoEnabled: false });
    stormVision.syncRecorderState({ privacyMode: false, isAway: false, windowInfo: gameWin });
    expect(stormVision.isRecorderNeededOrRunning()).toBe(false);
    stormVision.stop();

    await world.stop();
    vision.stop();
    await tiers.flush();
  });
});
