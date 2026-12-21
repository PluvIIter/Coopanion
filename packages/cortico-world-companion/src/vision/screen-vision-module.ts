import { createInternalCompanionBus, type InternalCompanionBus, type InternalVisualPulseService } from '../internal-bus.ts';
/**
 * Standalone Cortico World Plugin: `cortico-world-screen-vision` (屏幕视觉)
 *
 * Owns read-only screen capture (`look_screen`), rolling RAM video buffer with
 * turn-start anchor freezing (`look_recent_video`), periodic screenshot archive
 * (`look_screen_archive`), and RAM-only pulse delta frames.
 *
 * Registers:
 * - `bus.visualPulse` (`InternalVisualPulseService`)
 * - `bus.blocks`: `vision.screenshot` (anchored when rolling video is on),
 *   `vision.recent_video`, and `vision.pulse_frames`
 * Zero upward imports into `core/`.
 */
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import {
  findSensitiveWindow,
  formatClockHM,
  formatRelativeAgeZh,
  parseBrowserTitle,
  type ActivityScene,
  type ForegroundWindowInfo,
} from 'companion-context';
import { type ContextBlockBlob } from 'companion-runtime';
import {
  type InternalDualScaleFramesResult,
  type InternalTimedFrame,
  type InternalTurnAnchor as SharedTurnAnchor,
  type InternalVisualPulseFrame as SharedVisualPulseFrame,
} from '../internal-bus.ts';
import { computeLumaDelta } from './screen-vision.ts';

export const SCREEN_VISION_WORLD_ID = 'screen-vision';

export interface ScreenVisionConfigShape {
  screenVisionEnabled: boolean;
  rollingVideoEnabled: boolean;
  videoDurationSec: number;
  videoRetentionSec: number;
  videoFps: number;
  snapshotArchiveEnabled: boolean;
  snapshotIntervalSec: number;
  snapshotMaxCount: number;
  maxWidth: number;
  maxHeight: number;
  jpegQuality: number;
  captureSystemAudio?: boolean;
}

export interface ScreenVisionBackend {
  getConfig(): ScreenVisionConfigShape;
  saveConfig(patch: Partial<ScreenVisionConfigShape>): Promise<{ config: ScreenVisionConfigShape; toolsChanged: boolean }>;
  getStatus(): Record<string, unknown> & { config: ScreenVisionConfigShape };
  isWorldEnabled(): boolean;
  setWorldEnabled(enabled: boolean): void;
  isRecorderNeededOrRunning(): boolean;
  syncRecorderState(opts: {
    privacyMode: boolean;
    isAway: boolean;
    windowInfo: ForegroundWindowInfo;
    visibleWindows?: readonly ForegroundWindowInfo[];
    recordVideo?: boolean;
  }): void;
  captureScreen(
    winInfo: ForegroundWindowInfo,
    privacyMode: boolean,
    visibleWindows?: readonly ForegroundWindowInfo[],
    opts?: { allowWhenOnDemandOff?: boolean },
  ): Promise<{ ok: boolean; bytes?: Buffer; width?: number; height?: number; error?: string }>;
  captureRecentReplay(opts: {
    windowInfo: ForegroundWindowInfo;
    visibleWindows?: readonly ForegroundWindowInfo[];
    privacyMode: boolean;
    modelAcceptsVideo: boolean;
    maxFrames?: number;
    targetEndAt?: number;
    bookmarkId?: string;
    latestOnly?: boolean;
    omitJpeg?: boolean;
    thumb?: boolean;
  }): Promise<{
    ok: boolean;
    mode?: 'video' | 'keyframes';
    videoBytes?: Buffer;
    videoMime?: string;
    durationSec?: number;
    clipStartAt?: number;
    clipEndAt?: number;
    historySpanSec?: number;
    frames?: Array<{ bytes: Buffer; offsetSec: number; lumaGridBase64?: string }>;
    error?: string;
  }>;
  sampleVisualPulse(opts: {
    windowInfo: ForegroundWindowInfo;
    visibleWindows?: readonly ForegroundWindowInfo[];
    privacyMode: boolean;
    nowMs?: number;
    dryRun?: boolean;
  }): Promise<{ ok: true; frames: SharedVisualPulseFrame[]; visualDelta: number; hasBaseline?: boolean } | { ok: false; error: string }>;
  getMacroFrames?(maxCount: number, nowMs: number, maxSpanMs: number): SharedVisualPulseFrame[];
  needsMacroFrame?(nowMs?: number): boolean;
  hasVisualBaseline?(): boolean;
  getPulseClearEpoch?(): number;
  recordExternalVisualPulse?(opts: {
    lumaGridBase64?: string;
    macroFrame?: SharedVisualPulseFrame;
    dryRun?: boolean;
    epochBefore?: number;
    capturedAtMs?: number;
  }): number;
  clearVisualPulse(): void;
  pinBookmark(id: string, anchorAt: number, ttlMs?: number): void;
  clearBookmark(id?: string): void;
  getDebugStats?(): {
    pulseRingCount: number;
    macroRingCount: number;
    lastVisualDelta: number;
    lastPulseAt: number | null;
    recorderRunning: boolean;
    recorderError: string | null;
    pausedReason: string | null;
  };
  flush(): Promise<void>;
}

export interface SnapshotEntryShape {
  id: string;
  ts: number;
  file: string;
  bytes: number;
  processName: string | null;
  title: string | null;
  browserPageTitle: string | null;
  appLabel: string;
  scene: ActivityScene;
  width: number;
  height: number;
}

export interface ScreenSnapshotBackend {
  getStats(): { count: number; totalBytes: number; oldestAt: number | null; newestAt: number | null };
  append(
    meta: Omit<SnapshotEntryShape, 'id' | 'file' | 'bytes'>,
    jpegBytes: Buffer,
    maxCount: number,
  ): Promise<SnapshotEntryShape | null>;
  query(opts: {
    minutesAgo?: number;
    startTimeMs?: number;
    endTimeMs?: number;
    processPattern?: string;
    titlePattern?: string;
    sensitivePatterns?: readonly string[];
    trackBrowserTitles?: boolean;
    nowMs?: number;
  }): SnapshotEntryShape[];
  loadFrames(matched: readonly SnapshotEntryShape[], limit: number, frameId?: string): Array<{ entry: SnapshotEntryShape; bytes: Buffer }>;
  pruneToCount(maxCount: number): Promise<number>;
  clearAll(): Promise<number>;
}

export const LOOK_SCREEN_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'look_screen',
  tags: ['read', 'snapshot'],
  description: 'Capture one read-only screenshot of the user\'s current screen along with the foreground window title and app name. Never moves or clicks the mouse.',
  parameters: { type: 'object', properties: {}, required: [] },
};

export const LOOK_RECENT_VIDEO_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'look_recent_video',
  tags: ['read', 'snapshot'],
  description: 'Fetch a screen replay clip from the rolling RAM video buffer. On user turns, omitting `secondsAgo` automatically anchors to when the user started speaking/typing. Pass `secondsAgo: 0` for the latest live seconds.',
  parameters: {
    type: 'object',
    properties: {
      secondsAgo: { type: 'number', minimum: 0, maximum: 180, description: 'Optional end-time lookback offset in seconds from now.' },
      maxFrames: { type: 'integer', minimum: 2, maximum: 6, description: 'Max keyframe images when falling back on non-video models (default 5).' },
    },
    required: [],
  },
};

export const LOOK_SCREEN_ARCHIVE_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'look_screen_archive',
  tags: ['read', 'snapshot'],
  description: 'Query archived periodic screenshots saved on disk by time range, app/process, or window title. Use mode "list" to browse cheaply, or mode "frames" to load 1-6 frames.',
  parameters: {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['list', 'frames'] },
      frameId: { type: 'string' },
      minutesAgo: { type: 'integer', minimum: 1, maximum: 1440 },
      startTime: { type: 'string' },
      endTime: { type: 'string' },
      processPattern: { type: 'string' },
      titlePattern: { type: 'string' },
      maxFrames: { type: 'integer', minimum: 1, maximum: 40 },
    },
    required: [],
  },
};

const SCENE_LABELS_ZH: Readonly<Record<ActivityScene, string>> = {
  deep_work: '专注/工作',
  entertainment_game: '游戏/娱乐',
  casual: '日常',
  away: '离席',
};

const SCREEN_VISION_ENV_PATH = fileURLToPath(new URL('../companion-env.md', import.meta.url));

const LABELS: Readonly<Record<Language, string>> = {
  zh: '屏幕视觉',
  'zh-Hant': '螢幕視覺',
  en: 'Screen Vision',
  ja: 'Screen Vision',
  ko: 'Screen Vision',
  fr: 'Screen Vision',
  de: 'Screen Vision',
  'es-419': 'Screen Vision',
  'pt-BR': 'Screen Vision',
  it: 'Screen Vision',
  ru: 'Screen Vision',
};

function parseTimeFilter(raw: unknown, nowMs: number): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  const hhmm = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (hhmm) {
    const h = Number(hhmm[1]);
    const m = Number(hhmm[2]);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      const d = new Date(nowMs);
      d.setHours(h, m, 0, 0);
      if (d.getTime() > nowMs + 60_000) d.setDate(d.getDate() - 1);
      return d.getTime();
    }
    return undefined;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function formatSnapTime(ts: number, nowMs = Date.now()): string {
  return `${formatRelativeAgeZh(nowMs - ts)} (${formatClockHM(ts)})`;
}

export interface ScreenVisionWorldAssembly {
  vision: ScreenVisionBackend;
  snapshots?: ScreenSnapshotBackend;
  readVisibleWindows?: (includeTitle: boolean) => ForegroundWindowInfo[];
  readForegroundWindowSync?: (includeTitle: boolean) => ForegroundWindowInfo;
  readForegroundWindowFresh?: (includeTitle: boolean) => Promise<ForegroundWindowInfo>;
  bus?: InternalCompanionBus;
  language?: () => Language;
  reloadPrefix?: () => Promise<void>;
  onActiveChange?: (world: ScreenVisionWorld | null) => void;
}

export class ScreenVisionWorld implements World {
  readonly id = SCREEN_VISION_WORLD_ID;
  private readonly bus: InternalCompanionBus;
  private host: WorldHost | null = null;
  private running = false;
  private loopIdle = true;
  private turnAnchor: SharedTurnAnchor | null = null;
  private pendingSpeechStarts: number[] = [];
  private bookmarkSeq = 0;
  private lastSnapshotAt = 0;
  private snapshotInFlight = false;
  private snapshotClearEpoch = 0;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private serviceInstance: InternalVisualPulseService | null = null;
  private disposers: Array<() => void> = [];

  constructor(private readonly a: ScreenVisionWorldAssembly) {
    this.bus = a.bus ?? createInternalCompanionBus();
    this.a.vision.setWorldEnabled(false);
  }

  get isRunning(): boolean {
    return this.running;
  }

  private isPrivacy(): boolean {
    return Boolean(this.bus.guardrails?.isPrivacyMode());
  }

  private readSensitivePatterns(): string[] {
    return [...(this.bus.desktopContext?.getSensitivePatterns?.() ?? [])];
  }

  private async readCaptureWindows(privacy: boolean): Promise<{
    winInfo: ForegroundWindowInfo;
    visibleWindows: ForegroundWindowInfo[] | undefined;
  }> {
    const dc = this.bus.desktopContext;
    const winInfo = this.a.readForegroundWindowFresh
      ? await this.a.readForegroundWindowFresh(!privacy)
      : dc
        ? dc.readSanitizedForegroundWindow(!privacy)
        : { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
    const visibleWindows = !privacy ? this.a.readVisibleWindows?.(true) : undefined;
    return { winInfo, visibleWindows };
  }

  private captureBlockedReason(): string | null {
    if (!this.running || !this.a.vision.isWorldEnabled()) return '屏幕视觉扩展已停用';
    if (this.isPrivacy()) return '全局隐私模式已开启，已跳过画面采集';
    return null;
  }

  isScreenshotAvailable(): boolean {
    return this.running && this.a.vision.isWorldEnabled() && this.a.vision.getConfig().screenVisionEnabled;
  }

  isAnyVisualAvailable(): boolean {
    if (!this.running || !this.a.vision.isWorldEnabled()) return false;
    const cfg = this.a.vision.getConfig();
    return cfg.screenVisionEnabled || cfg.rollingVideoEnabled;
  }

  isRollingVideoEnabled(): boolean {
    return this.running && this.a.vision.isWorldEnabled() && this.a.vision.getConfig().rollingVideoEnabled;
  }

  isSnapshotArchiveEnabled(): boolean {
    return this.running && this.a.vision.isWorldEnabled() && this.a.vision.getConfig().snapshotArchiveEnabled && Boolean(this.a.snapshots);
  }

  /**
   * Reuses existing visual foundations with zero redundant capture loops:
   * - Short-horizon (last few seconds): prefers `rollingVideo` RAM keyframes, falling back to `pulseRing`.
   * - Long-horizon (last few minutes): prefers `snapshotArchive` (with retroactive sensitive filtering),
   *   falling back to RAM-only `macroRing` collected alongside pulse sampling.
   */
  async readDualScaleFrames(opts: {
    nowMs: number;
    longCount: number;
    shortCount: number;
    longSpanMinutes: number;
    dryRun?: boolean;
  }): Promise<InternalDualScaleFramesResult | null> {
    if (!this.running || !this.a.vision.isWorldEnabled() || this.isPrivacy()) {
      this.a.vision.clearVisualPulse();
      return null;
    }
    const privacy = this.isPrivacy();
    const { winInfo, visibleWindows } = await this.readCaptureWindows(privacy);
    const sensitive = findSensitiveWindow(winInfo, this.readSensitivePatterns(), visibleWindows);
    if (sensitive || this.isPrivacy() || !this.running) {
      this.a.vision.clearVisualPulse();
      return null;
    }

    const visCfg = this.a.vision.getConfig();
    const wantShort = Math.max(1, Math.min(4, Math.trunc(opts.shortCount)));
    const wantLong = Math.max(0, Math.min(4, Math.trunc(opts.longCount)));
    const spanMs = Math.max(60_000, Math.trunc(opts.longSpanMinutes) * 60_000);

    let shortFrames: InternalTimedFrame[] = [];
    let shortSource: InternalDualScaleFramesResult['sources']['short'] = 'none';
    let visualDelta = 0;
    let latestShortLuma: string | undefined;
    let latestPicked: { bytes: Buffer; offsetSec: number; lumaGridBase64?: string } | undefined;
    const pulseEpochBefore = this.a.vision.getPulseClearEpoch?.();

    if (visCfg.rollingVideoEnabled) {
      const clip = await this.a.vision.captureRecentReplay({
        windowInfo: winInfo,
        visibleWindows,
        privacyMode: this.isPrivacy(),
        modelAcceptsVideo: false,
        maxFrames: wantShort,
        latestOnly: true,
        thumb: true,
      });
      if (clip.ok && clip.frames && clip.frames.length > 0) {
        const picked = clip.frames.slice(-wantShort);
        shortFrames = picked.map((f) => ({
          at: opts.nowMs - Math.max(0, Math.round(f.offsetSec * 1000)),
          ageSec: Math.max(0, Math.round(f.offsetSec)),
          jpegBase64: f.bytes.toString('base64'),
        }));
        latestPicked = picked[picked.length - 1];
        latestShortLuma = latestPicked?.lumaGridBase64;
        if (picked.length >= 2) {
          const prevGrid = picked[picked.length - 2]?.lumaGridBase64;
          const nextGrid = picked[picked.length - 1]?.lumaGridBase64;
          if (prevGrid && nextGrid) {
            visualDelta = computeLumaDelta(prevGrid, nextGrid);
          }
        }
        shortSource = 'rolling_video';
      }
    }

    if (shortFrames.length === 0 && visCfg.screenVisionEnabled) {
      const sampled = await this.sampleVisualPulse(opts.nowMs, { dryRun: opts.dryRun });
      if (sampled && sampled.frames.length > 0) {
        visualDelta = sampled.hasBaseline !== false ? sampled.visualDelta : 0;
        shortFrames = sampled.frames.slice(-wantShort).map((f) => ({
          at: f.at,
          ageSec: Math.max(0, Math.round((opts.nowMs - f.at) / 1000)),
          jpegBase64: f.jpegBase64,
          width: f.width,
          height: f.height,
        }));
        shortSource = 'pulse';
      }
    }

    // Re-check sensitivity & privacy after async capture before returning any cached/archived frames.
    const afterShort = await this.readCaptureWindows(this.isPrivacy());
    if (
      !this.running
      || this.isPrivacy()
      || findSensitiveWindow(afterShort.winInfo, this.readSensitivePatterns(), afterShort.visibleWindows)
    ) {
      this.a.vision.clearVisualPulse();
      return null;
    }
    if (!opts.dryRun && latestShortLuma) {
      const needMacro = this.a.vision.needsMacroFrame?.(opts.nowMs) ?? false;
      const macroFrame = needMacro && latestPicked && latestPicked.bytes.length > 0
        ? {
          at: opts.nowMs - Math.max(0, Math.round(latestPicked.offsetSec * 1000)),
          jpegBase64: latestPicked.bytes.toString('base64'),
          width: Math.min(960, visCfg.maxWidth),
          height: Math.min(540, visCfg.maxHeight),
        }
        : undefined;
      this.a.vision.recordExternalVisualPulse?.({
        lumaGridBase64: latestShortLuma,
        macroFrame,
        dryRun: false,
        epochBefore: pulseEpochBefore,
        capturedAtMs: opts.nowMs,
      });
    }

    let longFrames: InternalTimedFrame[] = [];
    let longSource: InternalDualScaleFramesResult['sources']['long'] = 'none';
    if (wantLong > 0) {
      if (visCfg.snapshotArchiveEnabled && this.a.snapshots) {
        const dc = this.bus.desktopContext;
        const matched = this.a.snapshots.query({
          minutesAgo: Math.max(1, Math.trunc(opts.longSpanMinutes)),
          sensitivePatterns: this.readSensitivePatterns(),
          trackBrowserTitles: dc?.isTrackBrowserTitlesEnabled?.() !== false,
          nowMs: opts.nowMs,
        }).filter((e) => opts.nowMs - e.ts >= 15_000);
        if (matched.length > 0) {
          const loaded = this.a.snapshots.loadFrames(matched, wantLong);
          if (loaded.length > 0) {
            longFrames = loaded.map(({ entry, bytes }) => ({
              at: entry.ts,
              ageSec: Math.max(0, Math.round((opts.nowMs - entry.ts) / 1000)),
              jpegBase64: bytes.toString('base64'),
              width: entry.width,
              height: entry.height,
            }));
            longSource = 'archive';
          }
        }
      }
      if (longFrames.length === 0 && this.a.vision.getMacroFrames) {
        const mem = this.a.vision.getMacroFrames(wantLong, opts.nowMs, spanMs);
        if (mem.length > 0) {
          longFrames = mem.map((f) => ({
            at: f.at,
            ageSec: Math.max(0, Math.round((opts.nowMs - f.at) / 1000)),
            jpegBase64: f.jpegBase64,
            width: f.width,
            height: f.height,
          }));
          longSource = 'memory';
        }
      }
    }

    if (shortFrames.length === 0 && longFrames.length === 0) return null;
    const finalCheck = await this.readCaptureWindows(this.isPrivacy());
    if (
      !this.running
      || this.isPrivacy()
      || findSensitiveWindow(finalCheck.winInfo, this.readSensitivePatterns(), finalCheck.visibleWindows)
    ) {
      this.a.vision.clearVisualPulse();
      return null;
    }
    return {
      longFrames,
      shortFrames,
      visualDelta,
      sources: { long: longSource, short: shortSource },
    };
  }

  getTurnAnchor(): SharedTurnAnchor | null {
    return this.turnAnchor ? { ...this.turnAnchor } : null;
  }

  recordUserTurnAnchor(anchorAt: number): SharedTurnAnchor | null {
    if (!this.running || this.isPrivacy()) return null;
    const bookmarkId = `turn_${++this.bookmarkSeq}`;
    this.turnAnchor = { anchorAt, bookmarkId };
    if (this.a.vision.getConfig().rollingVideoEnabled) {
      this.a.vision.pinBookmark(bookmarkId, anchorAt, 180_000);
    }
    return { ...this.turnAnchor };
  }

  onSpeechStart(at = Date.now()): void {
    if (!this.running || this.isPrivacy() || !this.a.vision.getConfig().rollingVideoEnabled) return;
    if (this.pendingSpeechStarts.length === 0) {
      this.pendingSpeechStarts.push(at);
    } else if (at - this.pendingSpeechStarts[this.pendingSpeechStarts.length - 1]! > 500) {
      this.pendingSpeechStarts.push(at);
    }
    if (this.pendingSpeechStarts.length > 6) {
      this.pendingSpeechStarts = this.pendingSpeechStarts.slice(-6);
    }
    if (!this.turnAnchor) {
      this.a.vision.pinBookmark(`speech_${++this.bookmarkSeq}`, this.pendingSpeechStarts[0]!, 180_000);
    }
  }

  clearReplayAnchor(clearPendingSpeech = true): void {
    this.turnAnchor = null;
    if (clearPendingSpeech) this.pendingSpeechStarts = [];
    this.a.vision.clearBookmark();
  }

  onRunPhase(phase: RunPhase): void {
    const wasIdle = this.loopIdle;
    this.loopIdle = phase.state === 'idle';
    if (!wasIdle && this.loopIdle) {
      const now = Date.now();
      if (this.bus.isVoiceActive?.() !== true) {
        this.pendingSpeechStarts = this.pendingSpeechStarts.filter((t) => now - t <= 15_000);
      }
      this.turnAnchor = null;
      if (this.pendingSpeechStarts.length === 0) {
        this.a.vision.clearBookmark();
      } else if (this.a.vision.getConfig().rollingVideoEnabled && !this.isPrivacy()) {
        this.a.vision.pinBookmark(`speech_${++this.bookmarkSeq}`, this.pendingSpeechStarts[0]!, 180_000);
      }
    }
  }

  onGuardrailsChanged(): void {
    if (this.isPrivacy()) {
      this.clearReplayAnchor(true);
      this.a.vision.clearVisualPulse();
    }
    this.syncRecorder();
    void this.a.reloadPrefix?.().catch(() => {});
  }

  syncRecorder(): void {
    if (!this.running) return;
    if (!this.a.vision.isRecorderNeededOrRunning() && !this.a.vision.getConfig().screenVisionEnabled) return;
    const privacy = this.isPrivacy();
    const dc = this.bus.desktopContext;
    const winInfo = !privacy && this.a.readForegroundWindowSync
      ? this.a.readForegroundWindowSync(true)
      : dc
        ? dc.readSanitizedForegroundWindow(!privacy)
        : { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
    const visibleWindows = !privacy ? this.a.readVisibleWindows?.(true) : undefined;
    const isAway = dc?.isUserAway
      ? dc.isUserAway()
      : (() => {
        const idleMs = dc?.getSystemIdleMs() ?? this.bus.getSystemIdleMs?.() ?? null;
        const afk = dc?.getAfkPolicy() ?? { afkDeferEnabled: false, afkMinutes: 10 };
        const afkMs = afk.afkDeferEnabled ? afk.afkMinutes * 60_000 : 0;
        return afkMs > 0 && idleMs !== null && idleMs >= afkMs;
      })();
    const recordVideo = this.host?.modelFacts?.accepts?.('video/webm') === true;
    this.a.vision.syncRecorderState({
      privacyMode: privacy,
      isAway,
      windowInfo: winInfo,
      visibleWindows,
      recordVideo,
    });
  }

  async maybeCaptureArchiveSnapshot(nowMs = Date.now()): Promise<boolean> {
    if (!this.running || !this.a.snapshots || this.snapshotInFlight) return false;
    const visCfg = this.a.vision.getConfig();
    if (!visCfg.snapshotArchiveEnabled || this.isPrivacy()) return false;
    const intervalMs = Math.max(10, visCfg.snapshotIntervalSec) * 1000;
    if (this.lastSnapshotAt > 0 && nowMs - this.lastSnapshotAt < intervalMs) return false;

    const dc = this.bus.desktopContext;
    const isAway = dc?.isUserAway
      ? dc.isUserAway()
      : (() => {
        const afk = dc?.getAfkPolicy() ?? { afkDeferEnabled: false, afkMinutes: 10 };
        const idleMs = dc?.getSystemIdleMs() ?? this.bus.getSystemIdleMs?.() ?? null;
        return Boolean(afk.afkDeferEnabled && idleMs !== null && idleMs >= afk.afkMinutes * 60_000);
      })();
    if (isAway) return false;

    this.snapshotInFlight = true;
    const epochBefore = this.snapshotClearEpoch;
    try {
      const { winInfo, visibleWindows } = await this.readCaptureWindows(this.isPrivacy());
      if (this.captureBlockedReason() || !this.a.vision.getConfig().snapshotArchiveEnabled) return false;
      if (findSensitiveWindow(winInfo, this.readSensitivePatterns(), visibleWindows)) {
        this.lastSnapshotAt = nowMs;
        return false;
      }
      const res = await this.a.vision.captureScreen(winInfo, this.isPrivacy(), visibleWindows, { allowWhenOnDemandOff: true });
      if (epochBefore !== this.snapshotClearEpoch || this.captureBlockedReason() || !res.ok || !res.bytes) {
        this.lastSnapshotAt = nowMs;
        return false;
      }
      const after = await this.readCaptureWindows(this.isPrivacy());
      if (
        epochBefore !== this.snapshotClearEpoch
        || this.captureBlockedReason()
        || !this.a.vision.getConfig().snapshotArchiveEnabled
        || findSensitiveWindow(after.winInfo, this.readSensitivePatterns(), after.visibleWindows)
      ) {
        this.lastSnapshotAt = nowMs;
        return false;
      }
      const trackTitles = dc?.isTrackBrowserTitlesEnabled?.() ?? true;
      const parsed = parseBrowserTitle(winInfo.processName, winInfo.title);
      const appLabel = parsed.isBrowser
        ? (parsed.browserName ?? winInfo.processName ?? 'Browser')
        : (winInfo.processName ?? winInfo.title ?? 'Window');
      await this.a.snapshots.append(
        {
          ts: nowMs,
          width: res.width ?? 1280,
          height: res.height ?? 720,
          processName: winInfo.processName,
          title: !trackTitles && parsed.isBrowser ? null : winInfo.title,
          browserPageTitle: trackTitles && parsed.isBrowser ? parsed.pageTitle : null,
          appLabel,
          scene: dc?.getCurrentScene?.() ?? 'casual',
        },
        res.bytes,
        visCfg.snapshotMaxCount,
      );
      this.lastSnapshotAt = nowMs;
      return true;
    } catch {
      this.lastSnapshotAt = nowMs;
      return false;
    } finally {
      this.snapshotInFlight = false;
    }
  }

  /**
   * Captures a single screenshot. When `rollingVideoEnabled` is true and an `anchorAt` /
   * `bookmarkId` is supplied, extracts the anchored frame from the rolling ring buffer first
   * (avoiding capture lag after user speech/typing), falling back to a live screenshot.
   */
  async captureScreenshot(
    captionPrefix = '[当前屏幕画面] 已附带当前屏幕截图',
    opts?: { anchorAt?: number; bookmarkId?: string },
  ): Promise<{ text: string; blobs: ContextBlockBlob[] } | null> {
    if (!this.isScreenshotAvailable() || this.isPrivacy()) return null;
    if (this.host?.modelFacts?.accepts?.('image/jpeg') === false) return null;

    // Anchored frame extraction from rolling ring buffer when available
    if (this.a.vision.getConfig().rollingVideoEnabled && (opts?.anchorAt || opts?.bookmarkId)) {
      try {
        const { winInfo, visibleWindows } = await this.readCaptureWindows(this.isPrivacy());
        if (this.captureBlockedReason()) return null;
        const anchored = await this.a.vision.captureRecentReplay({
          windowInfo: winInfo,
          visibleWindows,
          privacyMode: this.isPrivacy(),
          modelAcceptsVideo: false,
          maxFrames: 1,
          targetEndAt: opts.anchorAt,
          bookmarkId: opts.bookmarkId,
        });
        if (!this.captureBlockedReason() && anchored.ok && anchored.frames && anchored.frames.length > 0) {
          const after = await this.readCaptureWindows(this.isPrivacy());
          if (this.captureBlockedReason() || findSensitiveWindow(after.winInfo, this.readSensitivePatterns(), after.visibleWindows)) {
            return null;
          }
          const f = anchored.frames[0]!;
          const text = `${captionPrefix}（锚定开口时刻）。`;
          return {
            text,
            blobs: [{ bytes: f.bytes, mime: 'image/jpeg', name: 'screen_anchored.jpg', fallbackText: '开口时刻屏幕截图' }],
          };
        }
      } catch { /* fall back to live screenshot */ }
    }

    try {
      const { winInfo, visibleWindows } = await this.readCaptureWindows(this.isPrivacy());
      if (this.captureBlockedReason()) return null;
      const res = await this.a.vision.captureScreen(winInfo, this.isPrivacy(), visibleWindows, { allowWhenOnDemandOff: true });
      if (this.captureBlockedReason() || !res.ok || !res.bytes) return null;
      const after = await this.readCaptureWindows(this.isPrivacy());
      if (this.captureBlockedReason() || findSensitiveWindow(after.winInfo, this.readSensitivePatterns(), after.visibleWindows)) {
        return null;
      }
      const text = `${captionPrefix}（${res.width ?? '?'}×${res.height ?? '?'}）。`;
      return {
        text,
        blobs: [{ bytes: res.bytes, mime: 'image/jpeg', name: 'screen.jpg', fallbackText: `当前屏幕截图（${res.width ?? '?'}×${res.height ?? '?'}）` }],
      };
    } catch {
      return null;
    }
  }

  async captureRecentReplay(
    captionPrefix = '[近期屏幕回放] 已附带近期画面',
    opts?: { anchorAt?: number; bookmarkId?: string; maxFrames?: number; acceptsVideo?: boolean; acceptsImage?: boolean },
  ): Promise<{ text: string; blobs: ContextBlockBlob[] } | null> {
    const cfg = this.a.vision.getConfig();
    if (!cfg.rollingVideoEnabled || !this.running || !this.a.vision.isWorldEnabled() || this.isPrivacy()) return null;
    const acceptsVideo = opts?.acceptsVideo ?? (this.host?.modelFacts?.accepts?.('video/webm') === true);
    const acceptsImage = opts?.acceptsImage ?? (this.host?.modelFacts?.accepts?.('image/jpeg') !== false);
    if (!acceptsVideo && !acceptsImage) return null;
    try {
      const { winInfo, visibleWindows } = await this.readCaptureWindows(this.isPrivacy());
      if (this.captureBlockedReason()) return null;
      const clip = await this.a.vision.captureRecentReplay({
        windowInfo: winInfo,
        visibleWindows,
        privacyMode: this.isPrivacy(),
        modelAcceptsVideo: acceptsVideo,
        maxFrames: opts?.maxFrames ?? 4,
        ...(opts?.anchorAt ? { targetEndAt: opts.anchorAt } : {}),
        ...(opts?.bookmarkId ? { bookmarkId: opts.bookmarkId } : {}),
      });
      if (this.captureBlockedReason()) return null;
      const after = await this.readCaptureWindows(this.isPrivacy());
      if (this.captureBlockedReason() || findSensitiveWindow(after.winInfo, this.readSensitivePatterns(), after.visibleWindows)) {
        return null;
      }
      if (clip.ok && clip.mode === 'video' && clip.videoBytes && acceptsVideo) {
        const dur = clip.durationSec ?? cfg.videoDurationSec;
        const text = `${captionPrefix}（约 ${dur} 秒屏幕录像片段）。`;
        return {
          text,
          blobs: [{ bytes: clip.videoBytes, mime: clip.videoMime ?? 'video/webm', name: 'recent_screen.webm', fallbackText: `近期屏幕回放（约 ${Math.max(1, Math.round(dur))} 秒）` }],
        };
      }
      if (clip.ok && clip.frames && clip.frames.length > 0 && acceptsImage) {
        const text = `${captionPrefix}（约 ${clip.durationSec ?? cfg.videoDurationSec} 秒的 ${clip.frames.length} 张连续关键帧）。`;
        return {
          text,
          blobs: clip.frames.map((frame, i) => ({
            bytes: frame.bytes,
            mime: 'image/jpeg',
            name: `frame_${i + 1}.jpg`,
            fallbackText: `关键帧 ${i + 1} (${frame.offsetSec}s)`,
          })),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  async sampleVisualPulse(
    nowMs = Date.now(),
    opts?: { dryRun?: boolean },
  ): Promise<{ frames: SharedVisualPulseFrame[]; visualDelta: number; hasBaseline?: boolean } | null> {
    if (!this.running || !this.a.vision.isWorldEnabled()) return null;
    const cfg = this.a.vision.getConfig();
    if (this.isPrivacy() || (!cfg.screenVisionEnabled && !cfg.rollingVideoEnabled)) {
      this.a.vision.clearVisualPulse();
      return null;
    }
    try {
      const { winInfo, visibleWindows } = await this.readCaptureWindows(this.isPrivacy());
      if (this.captureBlockedReason()) {
        this.a.vision.clearVisualPulse();
        return null;
      }
      // Zero duplicate desktopCapturer polling: reuse live rolling video keyframes & 16x9 luma grids when available.
      if (cfg.rollingVideoEnabled) {
        const needMacro = !opts?.dryRun && (this.a.vision.needsMacroFrame?.(nowMs) ?? false);
        const epochBefore = this.a.vision.getPulseClearEpoch?.();
        const clip = await this.a.vision.captureRecentReplay({
          windowInfo: winInfo,
          visibleWindows,
          privacyMode: this.isPrivacy(),
          modelAcceptsVideo: false,
          maxFrames: 1,
          latestOnly: true,
          omitJpeg: !needMacro,
          thumb: needMacro,
        });
        if (clip.ok && clip.frames && clip.frames.length >= 1) {
          const latest = clip.frames[clip.frames.length - 1]!;
          if (latest.lumaGridBase64) {
            const afterRoll = await this.readCaptureWindows(this.isPrivacy());
            if (epochBefore !== undefined && this.a.vision.getPulseClearEpoch?.() !== epochBefore) {
              return null;
            }
            if (
              this.captureBlockedReason()
              || findSensitiveWindow(afterRoll.winInfo, this.readSensitivePatterns(), afterRoll.visibleWindows)
            ) {
              this.a.vision.clearVisualPulse();
              return null;
            }
            const frameAt = nowMs - Math.max(0, Math.round(latest.offsetSec * 1000));
            const macroFrame = needMacro && latest.bytes.length > 0
              ? {
                at: frameAt,
                jpegBase64: latest.bytes.toString('base64'),
                width: Math.min(960, cfg.maxWidth),
                height: Math.min(540, cfg.maxHeight),
              }
              : undefined;
            const hasBaseline = Boolean(this.a.vision.hasVisualBaseline?.() && latest.lumaGridBase64);
            const visualDelta = this.a.vision.recordExternalVisualPulse?.({
              lumaGridBase64: latest.lumaGridBase64,
              macroFrame,
              dryRun: opts?.dryRun,
              epochBefore,
              capturedAtMs: nowMs,
            }) ?? 0;
            return {
              frames: macroFrame ? [macroFrame] : [],
              visualDelta,
              hasBaseline,
            };
          }
        }
        if (!cfg.screenVisionEnabled) return null;
      }
      const fallbackEpochBefore = this.a.vision.getPulseClearEpoch?.();
      const res = await this.a.vision.sampleVisualPulse({
        windowInfo: winInfo,
        visibleWindows,
        privacyMode: this.isPrivacy(),
        nowMs,
        dryRun: opts?.dryRun,
      });
      if (!res.ok) return null;
      if (fallbackEpochBefore !== undefined && this.a.vision.getPulseClearEpoch?.() !== fallbackEpochBefore) {
        return null;
      }
      if (this.captureBlockedReason() || !this.a.vision.getConfig().screenVisionEnabled) {
        this.a.vision.clearVisualPulse();
        return null;
      }
      const after = await this.readCaptureWindows(this.isPrivacy());
      if (fallbackEpochBefore !== undefined && this.a.vision.getPulseClearEpoch?.() !== fallbackEpochBefore) {
        return null;
      }
      if (
        this.captureBlockedReason()
        || !this.a.vision.getConfig().screenVisionEnabled
        || findSensitiveWindow(after.winInfo, this.readSensitivePatterns(), after.visibleWindows)
      ) {
        this.a.vision.clearVisualPulse();
        return null;
      }
      return {
        frames: res.frames,
        visualDelta: res.visualDelta,
        hasBaseline: res.hasBaseline ?? res.frames.length >= 2,
      };
    } catch {
      return null;
    }
  }

  /** Tracks user message anchors so `look_recent_video` and anchored `vision.screenshot` target speech/typing start. */
  handleDelivery(events: readonly EventEnvelope[]): void {
    if (!this.running || this.isPrivacy() || events.length === 0) return;
    let voiceSpeechCount = 0;
    let sawUserInput = false;
    let earliestInputTs: number | null = null;
    for (const ev of events) {
      if (
        ev.type === 'desktop-pet.message'
        || ev.type === 'desktop-pet.speech'
        || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true)
      ) {
        sawUserInput = true;
        if (ev.type === 'desktop-pet.speech') voiceSpeechCount += 1;
        const parsed = typeof ev.ts === 'string' ? Date.parse(ev.ts) : NaN;
        if (Number.isFinite(parsed) && (earliestInputTs === null || parsed < earliestInputTs)) {
          earliestInputTs = parsed;
        }
      }
    }
    if (!sawUserInput) {
      if (this.pendingSpeechStarts.length > 0 && this.bus.isVoiceActive?.() !== true) {
        const now = Date.now();
        const prevHead = this.pendingSpeechStarts[0]!;
        this.pendingSpeechStarts = this.pendingSpeechStarts.filter((t) => now - t <= 15_000);
        if (this.pendingSpeechStarts.length === 0 && !this.turnAnchor) {
          this.a.vision.clearBookmark();
        } else if (this.pendingSpeechStarts[0] !== prevHead && !this.turnAnchor && this.a.vision.getConfig().rollingVideoEnabled) {
          this.a.vision.pinBookmark(`speech_${++this.bookmarkSeq}`, this.pendingSpeechStarts[0]!, 180_000);
        }
      }
      return;
    }
    const now = Date.now();
    let anchorAt: number;
    if (voiceSpeechCount > 0) {
      this.pendingSpeechStarts = this.pendingSpeechStarts.filter((t) => now - t <= 60_000);
      const queued = this.pendingSpeechStarts.shift();
      for (let i = 1; i < voiceSpeechCount && this.pendingSpeechStarts.length > 0; i += 1) {
        this.pendingSpeechStarts.shift();
      }
      anchorAt = queued ?? (earliestInputTs !== null ? Math.max(now - 60_000, Math.min(now, earliestInputTs)) : now);
    } else {
      this.pendingSpeechStarts = [];
      anchorAt = earliestInputTs !== null ? Math.max(now - 60_000, Math.min(now, earliestInputTs)) : now;
    }
    this.recordUserTurnAnchor(anchorAt);
  }

  envPromptVars(): Record<string, string> | null {
    if (!this.running || this.isPrivacy()) return null;
    const cfg = this.a.vision.getConfig();
    if (!cfg.screenVisionEnabled && !cfg.rollingVideoEnabled && !cfg.snapshotArchiveEnabled) return null;
    const lines: string[] = ['## Screen Vision'];
    if (cfg.screenVisionEnabled) {
      lines.push('- Call `look_screen` to inspect the user\'s current screen on demand.');
    }
    if (cfg.rollingVideoEnabled) {
      lines.push(`- Call \`look_recent_video\` for recent RAM screen replay (up to ${cfg.videoRetentionSec}s; omit \`secondsAgo\` on user turns to anchor to when the user started speaking/typing).`);
    }
    if (cfg.snapshotArchiveEnabled && this.a.snapshots) {
      lines.push('- Call `look_screen_archive` to browse archived periodic screenshots by time or app (`mode: "list"` then `"frames"`).');
    }
    return { 'vision.section': lines.join('\n') };
  }

  tools(): ToolDef[] {
    if (!this.running) return [];
    const cfg = this.a.vision.getConfig();
    const out: ToolDef[] = [];
    if (cfg.screenVisionEnabled) {
      out.push({
        ...LOOK_SCREEN_TOOL_DECL,
        handler: async () => {
          const blocked = this.captureBlockedReason();
          if (blocked) return { text: blocked, failed: true };
          const { winInfo, visibleWindows } = await this.readCaptureWindows(this.isPrivacy());
          if (this.captureBlockedReason()) return { text: this.captureBlockedReason()!, failed: true };
          const res = await this.a.vision.captureScreen(winInfo, this.isPrivacy(), visibleWindows, { allowWhenOnDemandOff: true });
          if (this.captureBlockedReason()) return { text: this.captureBlockedReason()!, failed: true };
          const after = await this.readCaptureWindows(this.isPrivacy());
          if (this.captureBlockedReason()) return { text: this.captureBlockedReason()!, failed: true };
          if (findSensitiveWindow(after.winInfo, this.readSensitivePatterns(), after.visibleWindows)) {
            return { text: '检测到敏感窗口，已跳过当前屏幕截图。', failed: true };
          }
          if (!res.ok || !res.bytes) return { text: res.error ?? '未能获取当前屏幕截图', failed: true };
          const trackTitles = this.bus.desktopContext?.isTrackBrowserTitlesEnabled?.() ?? true;
          const parsedWin = parseBrowserTitle(winInfo.processName, winInfo.title);
          const safeTitle = parsedWin.isBrowser && !trackTitles
            ? (parsedWin.browserName ?? winInfo.processName ?? '')
            : (winInfo.title ?? '');
          const fg = [safeTitle, winInfo.processName && safeTitle !== winInfo.processName ? `(${winInfo.processName})` : ''].filter(Boolean).join(' ');
          const text = `已截取当前屏幕（${res.width ?? '?'}×${res.height ?? '?'}）${fg ? `，前台窗口：${fg}` : ''}。`;
          return { text, blobs: [{ bytes: res.bytes, mime: 'image/jpeg', name: 'screen.jpg', fallbackText: `当前屏幕截图（${res.width ?? '?'}×${res.height ?? '?'}）` }] };
        },
      });
    }
    if (cfg.rollingVideoEnabled) {
      out.push({
        ...LOOK_RECENT_VIDEO_TOOL_DECL,
        handler: async (args) => {
          const blocked = this.captureBlockedReason();
          if (blocked) return { text: blocked, failed: true };
          const hasExplicit = typeof args.secondsAgo === 'number' && Number.isFinite(args.secondsAgo);
          const lookbackSec = hasExplicit ? Math.max(0, Math.min(180, args.secondsAgo as number)) : null;
          const now = Date.now();
          const targetEndAt = lookbackSec !== null
            ? now - lookbackSec * 1000
            : this.turnAnchor?.anchorAt;
          const bookmarkId = lookbackSec === null ? this.turnAnchor?.bookmarkId : undefined;
          const maxFrames = typeof args.maxFrames === 'number' && Number.isFinite(args.maxFrames)
            ? Math.max(2, Math.min(6, Math.round(args.maxFrames)))
            : 5;
          const prefix = lookbackSec === null
            ? (this.turnAnchor ? '[近期屏幕回放 · 已自动对齐至用户发言时刻]' : '[近期屏幕回放]')
            : (lookbackSec === 0 ? '[近期屏幕回放 · 实时最新]' : `[近期屏幕回放 · 回溯至约 ${Math.round(lookbackSec)} 秒前]`);
          const res = await this.captureRecentReplay(prefix, {
            anchorAt: targetEndAt,
            bookmarkId,
            maxFrames,
          });
          if (!res) return { text: '环形录屏尚未采集到可用画面', failed: true };
          return res as { text: string; blobs: BlobInput[] };
        },
      });
    }
    if (cfg.snapshotArchiveEnabled && this.a.snapshots) {
      out.push({
        ...LOOK_SCREEN_ARCHIVE_TOOL_DECL,
        handler: async (args) => {
          if (this.isPrivacy()) return '隐私模式已开启，已隐藏历史截图留档。';
          const mode = args.mode === 'list' ? 'list' : 'frames';
          const nowMs = Date.now();
          let startTimeMs: number | undefined;
          let endTimeMs: number | undefined;
          if (typeof args.startTime === 'string' && args.startTime.trim()) {
            startTimeMs = parseTimeFilter(args.startTime, nowMs);
            if (startTimeMs === undefined) {
              return { text: `Invalid startTime "${args.startTime}". Use HH:mm or ISO timestamp.`, failed: true };
            }
          }
          if (typeof args.endTime === 'string' && args.endTime.trim()) {
            endTimeMs = parseTimeFilter(args.endTime, nowMs);
            if (endTimeMs === undefined) {
              return { text: `Invalid endTime "${args.endTime}". Use HH:mm or ISO timestamp.`, failed: true };
            }
          }
          const matched = this.a.snapshots!.query({
            minutesAgo: typeof args.minutesAgo === 'number' && Number.isFinite(args.minutesAgo) ? args.minutesAgo : undefined,
            startTimeMs,
            endTimeMs,
            processPattern: typeof args.processPattern === 'string' ? args.processPattern : undefined,
            titlePattern: typeof args.titlePattern === 'string' ? args.titlePattern : undefined,
            sensitivePatterns: this.readSensitivePatterns(),
            trackBrowserTitles: this.bus.desktopContext?.isTrackBrowserTitlesEnabled?.() ?? true,
            nowMs,
          });
          if (matched.length === 0) return 'No archived screenshots matched the filter.';
          const fmt = (e: SnapshotEntryShape) => {
            const label = e.browserPageTitle ? `${e.appLabel} · "${e.browserPageTitle}"` : [e.appLabel, e.title && e.title !== e.appLabel ? `· ${e.title}` : ''].filter(Boolean).join(' ');
            return `- [${e.id}] ${formatSnapTime(e.ts, nowMs)} | ${label} (${SCENE_LABELS_ZH[e.scene]}, ${e.width}×${e.height})`;
          };
          if (mode === 'list') {
            const lim = typeof args.maxFrames === 'number' && Number.isFinite(args.maxFrames) ? Math.max(1, Math.min(40, Math.round(args.maxFrames))) : 20;
            const slice = matched.slice(-lim);
            return `Matched ${matched.length} snapshot(s) (latest ${slice.length}):\n${slice.map(fmt).join('\n')}`;
          }
          const frameLimit = typeof args.maxFrames === 'number' && Number.isFinite(args.maxFrames) ? Math.max(1, Math.min(6, Math.round(args.maxFrames))) : 4;
          const loaded = this.a.snapshots!.loadFrames(matched, frameLimit, typeof args.frameId === 'string' ? args.frameId : undefined);
          if (loaded.length === 0) return { text: 'Matching snapshot files are no longer available.', failed: true };
          return {
            text: `Loaded ${loaded.length} archived screenshot(s):\n${loaded.map((f) => fmt(f.entry)).join('\n')}`,
            blobs: loaded.map((f, i) => ({
              bytes: f.bytes,
              mime: 'image/jpeg',
              name: `archive-${i + 1}-${f.entry.id}.jpg`,
              fallbackText: fmt(f.entry),
            })),
          };
        },
      });
    }
    return out;
  }

  private buildStatus() {
    return {
      worldRunning: this.running,
      privacyMode: this.isPrivacy(),
      vision: this.a.vision.getStatus(),
      snapshots: this.a.snapshots?.getStats() ?? null,
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const label = LABELS[language] ?? LABELS.en;
    return {
      label,
      panels: [{ id: 'screen-vision', title: label, getMethods: ['status'] }],
      promptDocs: [{
        key: 'vision.env',
        role: 'envPrompt',
        title: language === 'zh' || language === 'zh-Hant' ? '屏幕视觉提示词' : 'Screen vision prompt',
        description: language === 'zh' || language === 'zh-Hant'
          ? '启用屏幕视觉工具后注入系统前缀的使用说明。'
          : 'Injected when screen vision tools are enabled.',
        path: SCREEN_VISION_ENV_PATH,
        vars: [{ name: 'vision.section', description: 'Active screen vision tool instructions.', multiline: true }],
      }],
      invoke: async (panel, method, args) => {
        if (panel !== 'screen-vision') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.buildStatus();
        if (method === 'save') {
          const patch = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Partial<ScreenVisionConfigShape>;
          const prevRetention = this.a.vision.getConfig().videoRetentionSec;
          const { config: nextVis, toolsChanged } = await this.a.vision.saveConfig(patch);
          if (patch.snapshotMaxCount !== undefined && this.a.snapshots) {
            await this.a.snapshots.pruneToCount(nextVis.snapshotMaxCount);
          }
          if (!nextVis.rollingVideoEnabled) this.clearReplayAnchor(true);
          if (!nextVis.screenVisionEnabled) this.a.vision.clearVisualPulse();
          this.syncRecorder();
          if (toolsChanged || (nextVis.rollingVideoEnabled && nextVis.videoRetentionSec !== prevRetention)) {
            void this.a.reloadPrefix?.().catch(() => {});
          }
          return this.buildStatus();
        }
        if (method === 'clearSnapshots') {
          this.snapshotClearEpoch += 1;
          if (this.a.snapshots) await this.a.snapshots.clearAll();
          return this.buildStatus();
        }
        if (method === 'testShot') {
          if (!this.running) return { ok: false, error: '屏幕视觉扩展已停用' };
          const { winInfo, visibleWindows } = await this.readCaptureWindows(this.isPrivacy());
          const res = await this.a.vision.captureScreen(winInfo, this.isPrivacy(), visibleWindows, { allowWhenOnDemandOff: true });
          if (!res.ok) return { ok: false, error: res.error };
          return { ok: true, width: res.width, height: res.height, bytes: res.bytes?.length ?? 0 };
        }
        if (method === 'testClip') {
          if (!this.running) return { ok: false, error: '屏幕视觉扩展已停用' };
          const { winInfo, visibleWindows } = await this.readCaptureWindows(this.isPrivacy());
          const clip = await this.a.vision.captureRecentReplay({
            windowInfo: winInfo,
            visibleWindows,
            privacyMode: this.isPrivacy(),
            modelAcceptsVideo: this.host?.modelFacts?.accepts?.('video/webm') === true,
            maxFrames: 4,
          });
          if (!clip.ok) return { ok: false, error: clip.error };
          return { ok: true, mode: clip.mode, durationSec: clip.durationSec, frameCount: clip.frames?.length ?? 0 };
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  getDebugSnapshot() {
    const st = this.buildStatus();
    const visionStatus = st.vision;
    const pausedReason = typeof visionStatus.pausedReason === 'string' ? visionStatus.pausedReason : null;
    const recorderError = typeof visionStatus.recorderError === 'string' ? visionStatus.recorderError : null;
    return {
      running: this.running,
      config: visionStatus.config,
      screenshotAvailable: this.isScreenshotAvailable(),
      rollingVideoEnabled: this.isRollingVideoEnabled(),
      snapshotArchiveEnabled: this.isSnapshotArchiveEnabled(),
      acceptsVideo: this.host?.modelFacts?.accepts?.('video/webm') === true,
      snapshots: st.snapshots ?? { count: 0, totalBytes: 0 },
      stats: this.a.vision.getDebugStats?.() ?? {
        pulseRingCount: 0,
        macroRingCount: 0,
        lastVisualDelta: 0,
        lastPulseAt: null,
        recorderRunning: false,
        recorderError,
        pausedReason,
      },
    };
  }

  private createVisualService(): InternalVisualPulseService {
    return {
      isScreenshotAvailable: () => this.isScreenshotAvailable(),
      isAnyVisualAvailable: () => this.isAnyVisualAvailable(),
      isRollingVideoEnabled: () => this.isRollingVideoEnabled(),
      isSnapshotArchiveEnabled: () => this.isSnapshotArchiveEnabled(),
      sampleVisualPulse: (nowMs, opts) => this.sampleVisualPulse(nowMs, opts),
      readDualScaleFrames: (opts) => this.readDualScaleFrames(opts),
      clearVisualPulse: () => this.a.vision.clearVisualPulse(),
      captureScreenshot: (prefix, opts) => this.captureScreenshot(prefix, opts),
      captureRecentReplay: (prefix, opts) => this.captureRecentReplay(prefix, opts),
      getTurnAnchor: () => this.getTurnAnchor(),
      recordUserTurnAnchor: (anchorAt) => this.recordUserTurnAnchor(anchorAt),
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.running = true;
    this.a.vision.setWorldEnabled(true);
    this.serviceInstance = this.createVisualService();
    this.bus.visualPulse = this.serviceInstance;
    this.disposers = [
      this.bus.onGuardrailsChange(() => this.onGuardrailsChanged()),
    ];
    this.syncRecorder();
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => {
      this.syncRecorder();
      void this.maybeCaptureArchiveSnapshot();
    }, 1000);
    this.syncTimer.unref?.();
    this.a.onActiveChange?.(this);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    for (const d of this.disposers.splice(0)) d();
    if (this.serviceInstance && this.bus.visualPulse === this.serviceInstance) {
      this.bus.visualPulse = null;
    }
    this.serviceInstance = null;
    this.clearReplayAnchor(true);
    this.a.vision.clearVisualPulse();
    this.a.vision.setWorldEnabled(false);
    this.host = null;
    this.a.onActiveChange?.(null);
  }
}

const DESCRIBE: WorldDescribe = {
  tools: describeTools(
    [LOOK_SCREEN_TOOL_DECL, LOOK_RECENT_VIDEO_TOOL_DECL, LOOK_SCREEN_ARCHIVE_TOOL_DECL],
    {
      look_screen: { zh: '截取当前屏幕单帧', en: 'Capture one screenshot' },
      look_recent_video: { zh: '读取近期内存环形回放', en: 'Fetch recent RAM screen replay' },
      look_screen_archive: { zh: '检索定时截图留档', en: 'Query archived periodic screenshots' },
    },
  ),
  events: [],
};

export function screenVisionWorldDefinition(assembly: ScreenVisionWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: SCREEN_VISION_WORLD_ID,
    get label() {
      const lang = assembly.language?.() ?? 'zh';
      return LABELS[lang] ?? LABELS.en;
    },
    defaults: () => ({ enabled: true }),
    create: () => new ScreenVisionWorld(assembly),
    describe: DESCRIBE,
  };
}
