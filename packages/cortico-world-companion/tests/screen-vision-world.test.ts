import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorldHost } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { createInternalCompanionBus } from '../src/internal-bus.ts';
import { ScreenVisionController } from '../src/vision/screen-vision.ts';
import { ScreenVisionWorld, type ScreenVisionBackend } from '../src/vision/screen-vision-module.ts';

describe('cortico-world-screen-vision', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });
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

  it('syncs external visual pulse baseline on live readDualScaleFrames but not on dryRun', async () => {
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const gridA = Buffer.alloc(16 * 9, 10).toString('base64');
    const gridB = Buffer.alloc(16 * 9, 200).toString('base64');
    let lastGrid: string | undefined = gridA;
    let currentGrid = gridB;
    const recorded: Array<{ lumaGridBase64?: string; dryRun?: boolean; capturedAtMs?: number; hasMacro?: boolean }> = [];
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
      saveConfig: async () => { throw new Error('unused'); },
      getStatus: () => ({ config: { ...cfg } }),
      isWorldEnabled: () => true,
      setWorldEnabled: () => {},
      isRecorderNeededOrRunning: () => true,
      syncRecorderState: () => {},
      captureScreen: async () => ({ ok: false }),
      captureRecentReplay: async () => ({
        ok: true,
        mode: 'keyframes',
        frames: [
          { bytes: Buffer.from('f1'), offsetSec: 2, lumaGridBase64: gridA },
          { bytes: Buffer.from('f2'), offsetSec: 0, lumaGridBase64: currentGrid },
        ],
      }),
      sampleVisualPulse: async () => ({ ok: true, frames: [], visualDelta: 0 }),
      hasVisualBaseline: () => lastGrid !== undefined,
      needsMacroFrame: () => true,
      getPulseClearEpoch: () => 0,
      recordExternalVisualPulse: (opts) => {
        recorded.push({
          lumaGridBase64: opts.lumaGridBase64,
          dryRun: opts.dryRun,
          capturedAtMs: opts.capturedAtMs,
          hasMacro: Boolean(opts.macroFrame),
        });
        const prev = lastGrid;
        if (!opts.dryRun && opts.lumaGridBase64) lastGrid = opts.lumaGridBase64;
        if (!prev || !opts.lumaGridBase64) return 1;
        const a = Buffer.from(prev, 'base64');
        const b = Buffer.from(opts.lumaGridBase64, 'base64');
        let sum = 0;
        for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i]! - b[i]!);
        return sum / (a.length * 255);
      },
      clearVisualPulse: () => { lastGrid = undefined; },
      pinBookmark: () => {},
      clearBookmark: () => {},
      flush: async () => {},
    };
    const world = new ScreenVisionWorld({
      vision: backend,
      readForegroundWindowSync: () => ({
        title: 'Game',
        processName: 'Game.exe',
        processPath: null,
        fullscreen: false,
        fullscreenKind: 'none',
      }),
      bus,
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);

    // dryRun must NOT mutate baseline
    const dryRes = await world.readDualScaleFrames({ nowMs: 1000, longCount: 0, shortCount: 2, longSpanMinutes: 4, dryRun: true });
    expect(dryRes?.shortFrames).toHaveLength(2);
    expect(recorded).toHaveLength(0);
    expect(lastGrid).toBe(gridA);

    // Live readDualScaleFrames aligns baseline to gridB, populates macroFrame, and passes capturedAtMs
    const liveRes = await world.readDualScaleFrames({ nowMs: 2000, longCount: 0, shortCount: 2, longSpanMinutes: 4, dryRun: false });
    expect(liveRes?.shortFrames).toHaveLength(2);
    expect(lastGrid).toBe(gridB);
    expect(recorded[0]).toMatchObject({ dryRun: false, capturedAtMs: 2000, hasMacro: true });
    const pulseAfter = await world.sampleVisualPulse(3000);
    expect(pulseAfter?.hasBaseline).toBe(true);
    expect(pulseAfter?.visualDelta).toBe(0);

    // Subsequent screen change to gridA reports real non-zero delta
    currentGrid = gridA;
    const pulseChanged = await world.sampleVisualPulse(4000);
    expect(pulseChanged?.visualDelta).toBeGreaterThan(0.5);
    await world.stop();
  });

  it('rejects stale external visual pulse updates older than the current baseline timestamp', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-sv-mono-'));
    dirs.push(dir);
    const ctrl = new ScreenVisionController(dir, {
      captureScreenshot: async () => ({ ok: false }),
      configureRecorder: () => {},
      captureClip: async () => ({ ok: false }),
      dispose: () => {},
    });
    const gridA = Buffer.alloc(16 * 9, 10).toString('base64');
    const gridB = Buffer.alloc(16 * 9, 200).toString('base64');
    ctrl.recordExternalVisualPulse({ lumaGridBase64: gridB, capturedAtMs: 5_000 });
    expect(ctrl.getDebugStats().lastPulseAt).toBe(5_000);
    // Older capture arriving late must NOT overwrite baseline or timestamp backward
    ctrl.recordExternalVisualPulse({ lumaGridBase64: gridA, capturedAtMs: 4_000 });
    expect(ctrl.getDebugStats().lastPulseAt).toBe(5_000);
    // Same-screen newer frame confirms gridB is still the active baseline (delta = 0)
    const deltaSame = ctrl.recordExternalVisualPulse({ lumaGridBase64: gridB, capturedAtMs: 6_000 });
    expect(deltaSame).toBe(0);
    expect(ctrl.getDebugStats().lastPulseAt).toBe(6_000);
  });
});
