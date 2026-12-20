import type { WorldHost } from 'cortico/core/types.ts';
import { describe, expect, it } from 'vitest';
import { createInternalCompanionBus } from '../src/internal-bus.ts';
import { ScreenVisionWorld, type ScreenVisionBackend } from '../src/vision/screen-vision-module.ts';

describe('cortico-world-screen-vision', () => {
  it('registers visual blocks and extracts anchored single frame when rolling video is enabled', async () => {
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const replayCalls: Array<{ maxFrames?: number; targetEndAt?: number; bookmarkId?: string }> = [];
    const cfg = {
      screenVisionEnabled: true,
      rollingVideoEnabled: true,
      videoDurationSec: 15,
      videoRetentionSec: 60,
      videoFps: 2,
      snapshotArchiveEnabled: false,
      snapshotIntervalSec: 60,
      snapshotMaxCount: 100,
      maxWidth: 1280,
      maxHeight: 720,
      jpegQuality: 75,
    };
    const backend: ScreenVisionBackend = {
      getConfig: () => ({ ...cfg }),
      saveConfig: async (patch) => { Object.assign(cfg, patch); return { config: { ...cfg }, toolsChanged: true }; },
      getStatus: () => ({ config: { ...cfg } }),
      isWorldEnabled: () => true,
      setWorldEnabled: () => {},
      isRecorderNeededOrRunning: () => false,
      syncRecorderState: () => {},
      captureScreen: async () => ({ ok: true, bytes: Buffer.from([1]), width: 640, height: 360 }),
      captureRecentReplay: async (opts) => {
        replayCalls.push({ maxFrames: opts.maxFrames, targetEndAt: opts.targetEndAt, bookmarkId: opts.bookmarkId });
        return { ok: true, mode: 'keyframes', frames: [{ bytes: Buffer.from([9, 8, 7]), offsetSec: 0 }] };
      },
      sampleVisualPulse: async () => ({ ok: true, frames: [], visualDelta: 0 }),
      clearVisualPulse: () => {},
      pinBookmark: () => {},
      clearBookmark: () => {},
      flush: async () => {},
    };
    const world = new ScreenVisionWorld({ vision: backend, bus });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);

    expect(bus.visualPulse?.isScreenshotAvailable()).toBe(true);
    expect(bus.visualPulse?.isRollingVideoEnabled()).toBe(true);
    const shot = await world.captureScreenshot('[画面]', { anchorAt: 5555, bookmarkId: 'turn_9' });
    expect(shot?.blobs[0]?.name).toBe('screen_anchored.jpg');
    expect(replayCalls[0]).toEqual({ maxFrames: 1, targetEndAt: 5555, bookmarkId: 'turn_9' });

    await world.stop();
    expect(bus.visualPulse).toBeNull();
  });

  it('redacts raw browser tab title in look_screen when trackBrowserTitles is false', async () => {
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.desktopContext = {
      isAvailable: () => true,
      getAfkPolicy: () => ({ afkDeferEnabled: false, afkMinutes: 10 }),
      getSceneRules: () => [],
      readSanitizedForegroundWindow: () => ({ title: null, processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }),
      readSanitizedActivitySummary: () => 'Chrome',
      readSanitizedTimelineSummary: () => null,
      readInputActivity: () => ({ idleMs: 0, keyboardMouseIdleMs: 0, gamepadIdleMs: null, gamepadActive: false, intensity: 'low', activeTicksInWindow: 1, windowSec: 30 }),
      isFullscreenActive: () => false,
      getSystemIdleMs: () => 0,
      isSensitiveForeground: () => false,
      isTrackWindowsEnabled: () => true,
      isTrackBrowserTitlesEnabled: () => false,
      isGamepadActive: () => false,
      onTransition: () => () => {},
    };
    const backend: ScreenVisionBackend = {
      getConfig: () => ({
        screenVisionEnabled: true,
        rollingVideoEnabled: false,
        videoDurationSec: 15,
        videoRetentionSec: 60,
        videoFps: 2,
        snapshotArchiveEnabled: false,
        snapshotIntervalSec: 60,
        snapshotMaxCount: 100,
        maxWidth: 1280,
        maxHeight: 720,
        jpegQuality: 75,
      }),
      saveConfig: async () => { throw new Error('unused'); },
      getStatus: () => ({ config: backend.getConfig() }),
      isWorldEnabled: () => true,
      setWorldEnabled: () => {},
      isRecorderNeededOrRunning: () => false,
      syncRecorderState: () => {},
      captureScreen: async () => ({ ok: true, bytes: Buffer.from([1]), width: 640, height: 360 }),
      captureRecentReplay: async () => ({ ok: false }),
      sampleVisualPulse: async () => ({ ok: true, frames: [], visualDelta: 0 }),
      clearVisualPulse: () => {},
      pinBookmark: () => {},
      clearBookmark: () => {},
      flush: async () => {},
    };
    const world = new ScreenVisionWorld({
      vision: backend,
      readForegroundWindowFresh: async () => ({
        title: 'Private Tab Title - Google Chrome',
        processName: 'chrome.exe',
        processPath: null,
        fullscreen: false,
        fullscreenKind: 'none',
      }),
      bus,
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    const look = world.tools().find((t) => t.name === 'look_screen')!;
    const out = await look.handler({}, {} as never) as { text: string };
    expect(out.text).not.toContain('Private Tab Title');
    expect(out.text).toContain('Chrome');
    await world.stop();
  });

  it('passes raw foreground window from readForegroundWindowSync into syncRecorderState for sensitive checks', async () => {
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const seenWins: Array<{ processName: string | null; title: string | null }> = [];
    const cfg = {
      screenVisionEnabled: true,
      rollingVideoEnabled: true,
      videoDurationSec: 15,
      videoRetentionSec: 60,
      videoFps: 10,
      snapshotArchiveEnabled: false,
      snapshotIntervalSec: 60,
      snapshotMaxCount: 100,
      maxWidth: 1280,
      maxHeight: 720,
      jpegQuality: 75,
    };
    const backend: ScreenVisionBackend = {
      getConfig: () => ({ ...cfg }),
      saveConfig: async () => { throw new Error('unused'); },
      getStatus: () => ({ config: { ...cfg } }),
      isWorldEnabled: () => true,
      setWorldEnabled: () => {},
      isRecorderNeededOrRunning: () => true,
      syncRecorderState: (opts) => { seenWins.push({ processName: opts.windowInfo.processName, title: opts.windowInfo.title }); },
      captureScreen: async () => ({ ok: false }),
      captureRecentReplay: async () => ({ ok: false }),
      sampleVisualPulse: async () => ({ ok: true, frames: [], visualDelta: 0 }),
      clearVisualPulse: () => {},
      pinBookmark: () => {},
      clearBookmark: () => {},
      flush: async () => {},
    };
    const world = new ScreenVisionWorld({
      vision: backend,
      readForegroundWindowSync: () => ({
        title: '1Password Vault',
        processName: '1Password.exe',
        processPath: null,
        fullscreen: false,
        fullscreenKind: 'none',
      }),
      bus,
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    expect(seenWins.at(-1)).toEqual({ processName: '1Password.exe', title: '1Password Vault' });
    await world.stop();
  });
});
