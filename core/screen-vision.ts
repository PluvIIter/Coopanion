/**
 * Read-only Screen Vision & Memory Rolling Video Buffer controller (Phase 2B).
 *
 * Strictly decoupled from CUA mouse/keyboard control:
 * - `screenVisionEnabled` (default false): exposes read-only `look_screen` tool so the model can see
 *   the current screen on demand (with sensitive-window auto-skip).
 * - `rollingVideoEnabled` (default false): maintains a RAM-only rolling video + keyframe ring buffer
 *   in Electron (`app/vision-capture.cjs`), auto-paused when AFK or on sensitive windows.
 *   Exposes `look_recent_video` tool: delivers native `video/webm` to video-capable models (Gemini),
 *   and automatically degrades to 4–6 evenly spaced JPEG keyframes for image-only models (OpenAI/Claude/DeepSeek).
 * Pure visual capability controller — exposes read-only tools and guarded capture helpers;
 * consumer behavior policies (touch visual attach, proactive visual attach, foreground text) live in their owning modules.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SerializedJsonStore } from 'companion-runtime';
import {
  findSensitiveWindow,
  isSensitiveWindow,
  sanitizeSensitivePatterns,
  type ForegroundWindowInfo,
} from 'companion-context';

export { findSensitiveWindow, isSensitiveWindow };

export interface ScreenVisionConfig {
  /** Master switch for read-only on-demand screen perception (`look_screen`). */
  screenVisionEnabled: boolean;
  /** Master switch for background RAM rolling video ring buffer (`look_recent_video`). */
  rollingVideoEnabled: boolean;
  /** Master switch for disk-backed periodic screen snapshot archive (`look_screen_archive`). */
  snapshotArchiveEnabled: boolean;
  /** Interval in seconds between archived screenshots (10–600). */
  snapshotIntervalSec: number;
  /** Maximum number of archived screenshots kept on disk (10–500). */
  snapshotMaxCount: number;
  /** Rolling clip duration in seconds (10–30). */
  videoDurationSec: number;
  /** Total rolling history kept in RAM for lookback queries in seconds (30–180). */
  videoRetentionSec: number;
  /** Rolling buffer frame rate in fps (1–15). */
  videoFps: number;
  /** Max captured width in pixels (640–1920). */
  maxWidth: number;
  /** Max captured height in pixels (360–1080). */
  maxHeight: number;
  /** JPEG compression quality (40–95). */
  jpegQuality: number;
  /** Extra case-insensitive sensitive window/process keywords to skip capture. */
  sensitivePatterns: string[];
}

export interface LegacyVisionPolicyFlags {
  foregroundContextEnabled?: boolean;
  touchAttachVisual?: boolean;
  proactiveAttachVisual?: boolean;
}

export const VIDEO_FPS_MIN = 1;
export const VIDEO_FPS_MAX = 15;
export const VIDEO_RETENTION_MIN = 30;
export const VIDEO_RETENTION_MAX = 180;
export const VIDEO_RETENTION_DEFAULT = 60;

export function defaultScreenVisionConfig(): ScreenVisionConfig {
  return {
    screenVisionEnabled: false,
    rollingVideoEnabled: false,
    snapshotArchiveEnabled: false,
    snapshotIntervalSec: 60,
    snapshotMaxCount: 120,
    videoDurationSec: 15,
    videoRetentionSec: VIDEO_RETENTION_DEFAULT,
    videoFps: 2,
    maxWidth: 1280,
    maxHeight: 720,
    jpegQuality: 75,
    sensitivePatterns: [],
  };
}

export interface ScreenshotCaptureResult {
  ok: boolean;
  jpegBase64?: string;
  width?: number;
  height?: number;
  lumaGridBase64?: string;
  error?: string;
}

export interface VisualPulseFrame {
  at: number;
  jpegBase64: string;
  width: number;
  height: number;
}

/**
 * Computes mean normalized absolute luma difference (`0..1`) between two
 * base64-encoded grayscale grids. Returns `1` when either grid is absent or mismatched.
 */
export function computeLumaDelta(prevBase64: string | undefined, nextBase64: string | undefined): number {
  if (!prevBase64 || !nextBase64) return 1;
  const a = Buffer.from(prevBase64, 'base64');
  const b = Buffer.from(nextBase64, 'base64');
  if (a.length === 0 || a.length !== b.length) return 1;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += Math.abs(a[i]! - b[i]!);
  }
  return sum / (a.length * 255);
}

export interface RollingClipResult {
  ok: boolean;
  videoBase64?: string;
  videoMime?: string;
  durationSec?: number;
  clipStartAt?: number;
  clipEndAt?: number;
  historySpanSec?: number;
  frames?: Array<{ jpegBase64: string; offsetSec: number }>;
  error?: string;
}

export interface VisionRecorderStateEvent {
  running: boolean;
  error: string | null;
}

export interface ScreenVisionTransport {
  captureScreenshot(opts: { maxWidth: number; maxHeight: number; quality: number; includeLumaGrid?: boolean }): Promise<ScreenshotCaptureResult>;
  configureRecorder(cfg: {
    enabled: boolean;
    durationSec: number;
    retentionSec?: number;
    fps: number;
    maxWidth: number;
    maxHeight: number;
    jpegQuality: number;
    /** When false (image-only model), only captures periodic JPEG keyframes without running dual MediaRecorders. */
    recordVideo?: boolean;
  }): void;
  captureClip(opts: { wantVideo: boolean; maxFrames: number; targetEndAt?: number; bookmarkId?: string }): Promise<RollingClipResult>;
  pinBookmark?(opts: { id: string; anchorAt: number; ttlMs?: number }): void;
  clearBookmark?(id?: string): void;
  onStateChange?(listener: (state: VisionRecorderStateEvent) => void): () => void;
  dispose(): void;
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' && typeof val !== 'string') return fallback;
  if (typeof val === 'string' && val.trim() === '') return fallback;
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizePatterns(raw: unknown): string[] {
  return sanitizeSensitivePatterns(raw);
}

/** Electron parent-process IPC transport for screenshots & rolling video capture. */
export function createElectronVisionTransport(): ScreenVisionTransport {
  let seq = 0;
  let disposed = false;
  const pendingShot = new Map<number, { resolve: (r: ScreenshotCaptureResult) => void; timer: ReturnType<typeof setTimeout> }>();
  const pendingClip = new Map<number, { resolve: (r: RollingClipResult) => void; timer: ReturnType<typeof setTimeout> }>();
  const stateListeners = new Set<(state: VisionRecorderStateEvent) => void>();

  const onMessage = (msg: Record<string, unknown>) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'companion:vision-state') {
      const ev: VisionRecorderStateEvent = {
        running: Boolean(msg.running),
        error: typeof msg.error === 'string' && msg.error.trim() ? msg.error.trim() : null,
      };
      for (const fn of stateListeners) {
        try { fn(ev); } catch { /* ignore */ }
      }
      return;
    }
    const id = typeof msg.id === 'number' ? msg.id : -1;
    if (msg.type === 'companion:vision-screenshot' && pendingShot.has(id)) {
      const entry = pendingShot.get(id)!;
      pendingShot.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({
        ok: Boolean(msg.ok),
        jpegBase64: typeof msg.jpegBase64 === 'string' ? msg.jpegBase64 : undefined,
        width: typeof msg.width === 'number' ? msg.width : undefined,
        height: typeof msg.height === 'number' ? msg.height : undefined,
        lumaGridBase64: typeof msg.lumaGridBase64 === 'string' ? msg.lumaGridBase64 : undefined,
        error: typeof msg.error === 'string' ? msg.error : undefined,
      });
    } else if (msg.type === 'companion:vision-clip' && pendingClip.has(id)) {
      const entry = pendingClip.get(id)!;
      pendingClip.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({
        ok: Boolean(msg.ok),
        videoBase64: typeof msg.videoBase64 === 'string' ? msg.videoBase64 : undefined,
        videoMime: typeof msg.videoMime === 'string' ? msg.videoMime : undefined,
        durationSec: typeof msg.durationSec === 'number' ? msg.durationSec : undefined,
        clipStartAt: typeof msg.clipStartAt === 'number' ? msg.clipStartAt : undefined,
        clipEndAt: typeof msg.clipEndAt === 'number' ? msg.clipEndAt : undefined,
        historySpanSec: typeof msg.historySpanSec === 'number' ? msg.historySpanSec : undefined,
        frames: Array.isArray(msg.frames) ? (msg.frames as Array<{ jpegBase64: string; offsetSec: number }>) : undefined,
        error: typeof msg.error === 'string' ? msg.error : undefined,
      });
    }
  };

  process.on('message', onMessage);

  return {
    captureScreenshot(opts) {
      if (disposed || !process.send) {
        return Promise.resolve({ ok: false, error: '当前运行在无桌面宿主模式下，无法采集屏幕画面' });
      }
      return new Promise((resolve) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pendingShot.delete(id);
          resolve({ ok: false, error: '截屏超时，请重试' });
        }, 8_000);
        pendingShot.set(id, { resolve, timer });
        try {
          process.send!({ type: 'companion:vision-screenshot', id, ...opts });
        } catch (err) {
          clearTimeout(timer);
          pendingShot.delete(id);
          resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      });
    },

    configureRecorder(cfg) {
      if (disposed || !process.send) return;
      try {
        process.send({ type: 'companion:vision-recorder', config: cfg });
      } catch { /* channel closing */ }
    },

    captureClip(opts) {
      if (disposed || !process.send) {
        return Promise.resolve({ ok: false, error: '当前运行在无桌面宿主模式下，无法读取环形录屏' });
      }
      return new Promise((resolve) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pendingClip.delete(id);
          resolve({ ok: false, error: '读取环形录屏缓冲超时（宿主进程未响应）' });
        }, 10_000);
        pendingClip.set(id, { resolve, timer });
        try {
          process.send!({ type: 'companion:vision-clip', id, ...opts });
        } catch (err) {
          clearTimeout(timer);
          pendingClip.delete(id);
          resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      });
    },

    pinBookmark(opts) {
      if (disposed || !process.send) return;
      try {
        process.send({ type: 'companion:vision-bookmark', action: 'pin', ...opts });
      } catch { /* channel closing */ }
    },

    clearBookmark(id) {
      if (disposed || !process.send) return;
      try {
        process.send({ type: 'companion:vision-bookmark', action: 'clear', ...(id ? { id } : {}) });
      } catch { /* channel closing */ }
    },

    onStateChange(listener) {
      stateListeners.add(listener);
      return () => { stateListeners.delete(listener); };
    },

    dispose() {
      disposed = true;
      process.off('message', onMessage);
      stateListeners.clear();
      for (const [, e] of pendingShot) { clearTimeout(e.timer); e.resolve({ ok: false, error: '已关闭' }); }
      for (const [, e] of pendingClip) { clearTimeout(e.timer); e.resolve({ ok: false, error: '已关闭' }); }
      pendingShot.clear();
      pendingClip.clear();
    },
  };
}

const WORLD_DISABLED_REASON = '屏幕视觉扩展已停用';

export class ScreenVisionController {
  private readonly cfgStore: SerializedJsonStore<ScreenVisionConfig>;
  private get config(): ScreenVisionConfig {
    return this.cfgStore.get();
  }
  private set config(next: ScreenVisionConfig) {
    this.cfgStore.set(next);
  }
  private legacyPolicyFlags: LegacyVisionPolicyFlags = {};
  private lastRecorderKey = '';
  private pausedReason: string | null = null;
  private recorderRunning = false;
  private recorderError: string | null = null;
  private consecutiveErrors = 0;
  private retryAfterMs = 0;
  private worldEnabled = true;
  private unsubState: (() => void) | null = null;
  private pulseRing: VisualPulseFrame[] = [];
  private lastPulseLuma: string | undefined;
  private pulseClearEpoch = 0;

  private readonly getExternalSensitivePatterns?: () => string[];

  constructor(
    dir: string,
    private readonly transport: ScreenVisionTransport,
    opts?: { getSensitivePatterns?: () => string[] },
  ) {
    mkdirSync(dir, { recursive: true });
    this.getExternalSensitivePatterns = opts?.getSensitivePatterns;
    const def = defaultScreenVisionConfig();
    this.cfgStore = new SerializedJsonStore<ScreenVisionConfig>({
      file: join(dir, 'vision_config.json'),
      label: 'screen-vision',
      createDefault: () => defaultScreenVisionConfig(),
      parse: (raw) => {
        const parsed = raw as Partial<ScreenVisionConfig & LegacyVisionPolicyFlags>;
        this.legacyPolicyFlags = {
          ...(typeof parsed.foregroundContextEnabled === 'boolean' ? { foregroundContextEnabled: parsed.foregroundContextEnabled } : {}),
          ...(typeof parsed.touchAttachVisual === 'boolean' ? { touchAttachVisual: parsed.touchAttachVisual } : {}),
          ...(typeof parsed.proactiveAttachVisual === 'boolean' ? { proactiveAttachVisual: parsed.proactiveAttachVisual } : {}),
        };
        return {
          screenVisionEnabled: typeof parsed.screenVisionEnabled === 'boolean' ? parsed.screenVisionEnabled : def.screenVisionEnabled,
          rollingVideoEnabled: typeof parsed.rollingVideoEnabled === 'boolean' ? parsed.rollingVideoEnabled : def.rollingVideoEnabled,
          snapshotArchiveEnabled: typeof parsed.snapshotArchiveEnabled === 'boolean' ? parsed.snapshotArchiveEnabled : def.snapshotArchiveEnabled,
          snapshotIntervalSec: clampInt(parsed.snapshotIntervalSec, 10, 600, def.snapshotIntervalSec),
          snapshotMaxCount: clampInt(parsed.snapshotMaxCount, 10, 500, def.snapshotMaxCount),
          videoDurationSec: clampInt(parsed.videoDurationSec, 10, 30, def.videoDurationSec),
          videoRetentionSec: clampInt(parsed.videoRetentionSec, VIDEO_RETENTION_MIN, VIDEO_RETENTION_MAX, def.videoRetentionSec),
          videoFps: clampInt(parsed.videoFps, VIDEO_FPS_MIN, VIDEO_FPS_MAX, def.videoFps),
          maxWidth: clampInt(parsed.maxWidth, 640, 1920, def.maxWidth),
          maxHeight: clampInt(parsed.maxHeight, 360, 1080, def.maxHeight),
          jpegQuality: clampInt(parsed.jpegQuality, 40, 95, def.jpegQuality),
          sensitivePatterns: sanitizePatterns(parsed.sensitivePatterns),
        };
      },
      serialize: (cfg) => `${JSON.stringify(cfg, null, 2)}\n`,
    });
    this.unsubState = transport.onStateChange?.((st) => {
      this.recorderRunning = st.running;
      this.recorderError = st.error;
      if (st.running) {
        this.consecutiveErrors = 0;
        this.retryAfterMs = 0;
      } else if (st.error) {
        // Exponential backoff (5s -> 15s -> 60s, max 3 automatic retries) prevents 1 Hz respawn storms
        this.consecutiveErrors += 1;
        const backoffMs = this.consecutiveErrors === 1 ? 5_000 : this.consecutiveErrors === 2 ? 15_000 : 60_000;
        this.retryAfterMs = Date.now() + backoffMs;
      }
    }) ?? null;
  }

  isConfigLoadBlocked(): boolean {
    return this.cfgStore.isLoadBlocked();
  }

  /** Tracks whether the owning `world:environment` plugin is active; disabling immediately destroys the recorder. */
  setWorldEnabled(enabled: boolean): void {
    this.worldEnabled = enabled;
    if (!enabled) {
      this.pausedReason = WORLD_DISABLED_REASON;
      this.lastRecorderKey = '';
      this.recorderRunning = false;
      this.recorderError = null;
      this.consecutiveErrors = 0;
      this.retryAfterMs = 0;
      this.clearVisualPulse();
      this.transport.configureRecorder({
        enabled: false,
        durationSec: this.config.videoDurationSec,
        retentionSec: this.config.videoRetentionSec,
        fps: this.config.videoFps,
        maxWidth: this.config.maxWidth,
        maxHeight: this.config.maxHeight,
        jpegQuality: this.config.jpegQuality,
      });
    } else if (this.pausedReason === WORLD_DISABLED_REASON) {
      this.pausedReason = null;
    }
  }

  isWorldEnabled(): boolean {
    return this.worldEnabled;
  }

  /** Returns legacy consumer-policy flags read from pre-refactor `vision_config.json`, if any. */
  getLegacyPolicyFlags(): LegacyVisionPolicyFlags {
    return { ...this.legacyPolicyFlags };
  }

  getConfig(): ScreenVisionConfig {
    return {
      ...this.config,
      sensitivePatterns: [...this.config.sensitivePatterns],
    };
  }

  /** True when rolling video is configured ON or a recorder state transition is still active (avoids idle polling when OFF). */
  isRecorderNeededOrRunning(): boolean {
    return this.config.rollingVideoEnabled || this.recorderRunning || this.lastRecorderKey !== '';
  }

  private resolveSensitivePatterns(): string[] {
    return this.getExternalSensitivePatterns
      ? this.getExternalSensitivePatterns()
      : this.config.sensitivePatterns;
  }

  getStatus(): {
    config: ScreenVisionConfig;
    recorderActive: boolean;
    recorderRunning: boolean;
    recorderError: string | null;
    pausedReason: string | null;
    sensitivePatternCount: number;
    policyManagedExternally: boolean;
  } {
    return {
      config: this.getConfig(),
      recorderActive: this.worldEnabled && this.config.rollingVideoEnabled && this.pausedReason === null && !this.recorderError,
      recorderRunning: this.recorderRunning,
      recorderError: this.recorderError,
      pausedReason: this.pausedReason,
      sensitivePatternCount: this.resolveSensitivePatterns().length,
      policyManagedExternally: Boolean(this.getExternalSensitivePatterns),
    };
  }

  updateConfig(patch: Partial<ScreenVisionConfig>): { config: ScreenVisionConfig; toolsChanged: boolean } {
    if (this.cfgStore.isLoadBlocked()) {
      console.error('[screen-vision] refused to overwrite vision_config.json because startup read failed');
      return { config: this.getConfig(), toolsChanged: false };
    }
    const prevTools = `${this.config.screenVisionEnabled}|${this.config.rollingVideoEnabled}|${this.config.snapshotArchiveEnabled}`;
    const next = this.applyNormalizedConfig(patch);
    void this.cfgStore.enqueueSave(next).catch(() => {});
    const nextTools = `${next.screenVisionEnabled}|${next.rollingVideoEnabled}|${next.snapshotArchiveEnabled}`;
    return { config: this.getConfig(), toolsChanged: prevTools !== nextTools };
  }

  private applyNormalizedConfig(patch: Partial<ScreenVisionConfig>): ScreenVisionConfig {
    const next: ScreenVisionConfig = {
      ...this.config,
      ...(typeof patch.screenVisionEnabled === 'boolean' ? { screenVisionEnabled: patch.screenVisionEnabled } : {}),
      ...(typeof patch.rollingVideoEnabled === 'boolean' ? { rollingVideoEnabled: patch.rollingVideoEnabled } : {}),
      ...(typeof patch.snapshotArchiveEnabled === 'boolean' ? { snapshotArchiveEnabled: patch.snapshotArchiveEnabled } : {}),
      snapshotIntervalSec: clampInt(patch.snapshotIntervalSec, 10, 600, this.config.snapshotIntervalSec),
      snapshotMaxCount: clampInt(patch.snapshotMaxCount, 10, 500, this.config.snapshotMaxCount),
      videoDurationSec: clampInt(patch.videoDurationSec, 10, 30, this.config.videoDurationSec),
      videoRetentionSec: clampInt(patch.videoRetentionSec, VIDEO_RETENTION_MIN, VIDEO_RETENTION_MAX, this.config.videoRetentionSec),
      videoFps: clampInt(patch.videoFps, VIDEO_FPS_MIN, VIDEO_FPS_MAX, this.config.videoFps),
      maxWidth: clampInt(patch.maxWidth, 640, 1920, this.config.maxWidth),
      maxHeight: clampInt(patch.maxHeight, 360, 1080, this.config.maxHeight),
      jpegQuality: clampInt(patch.jpegQuality, 40, 95, this.config.jpegQuality),
      sensitivePatterns: patch.sensitivePatterns !== undefined ? sanitizePatterns(patch.sensitivePatterns) : this.config.sensitivePatterns,
    };
    this.config = next;
    const shouldForceResync = !this.recorderRunning || this.recorderError !== null;
    this.consecutiveErrors = 0;
    this.retryAfterMs = 0;
    this.recorderError = null;
    if (shouldForceResync && next.rollingVideoEnabled) {
      this.lastRecorderKey = '';
    }
    return next;
  }

  /** Serialized, targeted rollback-safe persistence for RPC saves (throws when startup read failed or disk write fails). */
  saveConfig(patch: Partial<ScreenVisionConfig>): Promise<{ config: ScreenVisionConfig; toolsChanged: boolean }> {
    return this.cfgStore.transact((cur) => {
      const prev = { ...cur, sensitivePatterns: [...cur.sensitivePatterns] };
      const prevTools = `${cur.screenVisionEnabled}|${cur.rollingVideoEnabled}|${cur.snapshotArchiveEnabled}`;
      const prevRecorderKey = this.lastRecorderKey;
      const prevConsecutiveErrors = this.consecutiveErrors;
      const prevRetryAfterMs = this.retryAfterMs;
      const prevRecorderError = this.recorderError;
      const next = this.applyNormalizedConfig(patch);
      const nextTools = `${next.screenVisionEnabled}|${next.rollingVideoEnabled}|${next.snapshotArchiveEnabled}`;
      return {
        result: { config: this.getConfig(), toolsChanged: prevTools !== nextTools },
        snapshot: () => next,
        rollback: () => {
          this.config = prev;
          this.lastRecorderKey = prevRecorderKey;
          this.consecutiveErrors = prevConsecutiveErrors;
          this.retryAfterMs = prevRetryAfterMs;
          this.recorderError = prevRecorderError;
        },
      };
    });
  }

  /** Synchronizes background rolling recorder with AFK, privacy, and sensitive-window state. */
  syncRecorderState(opts: {
    privacyMode: boolean;
    isAway: boolean;
    windowInfo: ForegroundWindowInfo;
    visibleWindows?: readonly ForegroundWindowInfo[];
    recordVideo?: boolean;
  }): void {
    if (!this.worldEnabled) {
      this.pausedReason = WORLD_DISABLED_REASON;
      if (this.lastRecorderKey !== '' || this.recorderRunning) {
        this.lastRecorderKey = '';
        this.recorderRunning = false;
        this.recorderError = null;
        this.consecutiveErrors = 0;
        this.retryAfterMs = 0;
        this.transport.configureRecorder({
          enabled: false,
          durationSec: this.config.videoDurationSec,
          retentionSec: this.config.videoRetentionSec,
          fps: this.config.videoFps,
          maxWidth: this.config.maxWidth,
          maxHeight: this.config.maxHeight,
          jpegQuality: this.config.jpegQuality,
          recordVideo: opts.recordVideo ?? true,
        });
      }
      return;
    }
    let reason: string | null = null;
    if (this.config.rollingVideoEnabled || this.config.screenVisionEnabled) {
      if (opts.privacyMode) {
        if (this.config.rollingVideoEnabled) reason = '隐私模式已开启，已自动暂停后台录屏';
        this.clearVisualPulse();
      } else if (opts.isAway) {
        if (this.config.rollingVideoEnabled) reason = '检测到已离席，已自动暂停后台录屏省电';
        this.clearVisualPulse();
      } else {
        const sensitive = findSensitiveWindow(opts.windowInfo, this.resolveSensitivePatterns(), opts.visibleWindows);
        if (sensitive) {
          if (this.config.rollingVideoEnabled) reason = `检测到敏感窗口（${sensitive}），已自动暂停后台录屏`;
          this.clearVisualPulse();
        }
      }
    }
    this.pausedReason = reason;
    const shouldRun = this.config.rollingVideoEnabled && reason === null;
    const payload = {
      enabled: shouldRun,
      durationSec: this.config.videoDurationSec,
      retentionSec: this.config.videoRetentionSec,
      fps: this.config.videoFps,
      maxWidth: this.config.maxWidth,
      maxHeight: this.config.maxHeight,
      jpegQuality: this.config.jpegQuality,
      recordVideo: opts.recordVideo ?? true,
    };
    if (!this.config.rollingVideoEnabled) {
      // Master switch is OFF: send `enabled: false` once if previously active, then reset `lastRecorderKey = ''` so 1 Hz polling stops immediately!
      if (this.lastRecorderKey !== '' || this.recorderRunning) {
        this.lastRecorderKey = '';
        this.recorderRunning = false;
        this.recorderError = null;
        this.consecutiveErrors = 0;
        this.retryAfterMs = 0;
        this.transport.configureRecorder(payload);
      }
      return;
    }
    if (shouldRun && this.recorderError) {
      // Respect exponential retry backoff & cap (<= 3 automatic retries until explicit config toggle)
      if (this.consecutiveErrors > 3 || Date.now() < this.retryAfterMs) {
        return;
      }
      this.lastRecorderKey = '';
      this.recorderError = null;
    }
    const key = JSON.stringify(payload);
    if (key !== this.lastRecorderKey) {
      this.lastRecorderKey = key;
      if (!shouldRun) {
        this.recorderRunning = false;
        this.recorderError = null;
      }
      this.transport.configureRecorder(payload);
    }
  }

  async captureScreen(
    windowInfo: ForegroundWindowInfo,
    privacyMode: boolean,
    visibleWindows?: readonly ForegroundWindowInfo[],
    opts?: { allowWhenOnDemandOff?: boolean },
  ): Promise<{
    ok: boolean;
    bytes?: Buffer;
    width?: number;
    height?: number;
    error?: string;
  }> {
    if (!this.worldEnabled) {
      return { ok: false, error: WORLD_DISABLED_REASON };
    }
    if (!this.config.screenVisionEnabled && !opts?.allowWhenOnDemandOff) {
      return { ok: false, error: '屏幕视觉感知开关未开启' };
    }
    if (privacyMode) {
      return { ok: false, error: '隐私模式已开启，已拒绝截屏' };
    }
    const sensitive = findSensitiveWindow(windowInfo, this.resolveSensitivePatterns(), visibleWindows);
    if (sensitive) {
      return { ok: false, error: `当前检测到敏感窗口（命中「${sensitive}」），已自动跳过截屏保护隐私` };
    }
    const res = await this.transport.captureScreenshot({
      maxWidth: this.config.maxWidth,
      maxHeight: this.config.maxHeight,
      quality: this.config.jpegQuality,
    });
    if (!res.ok || !res.jpegBase64) {
      return { ok: false, error: res.error ?? '截屏失败' };
    }
    return {
      ok: true,
      bytes: Buffer.from(res.jpegBase64, 'base64'),
      width: res.width,
      height: res.height,
    };
  }

  /**
   * Captures a low-resolution RAM-only pulse frame (never written to disk),
   * updates a 3-frame rolling ring, and returns normalized frame-to-frame luma delta.
   */
  async sampleVisualPulse(opts: {
    windowInfo: ForegroundWindowInfo;
    privacyMode: boolean;
    visibleWindows?: readonly ForegroundWindowInfo[];
    nowMs?: number;
    dryRun?: boolean;
  }): Promise<{ ok: true; frames: VisualPulseFrame[]; visualDelta: number } | { ok: false; error: string }> {
    const dryRun = opts.dryRun === true;
    if (!this.worldEnabled) { this.clearVisualPulse(); return { ok: false, error: WORLD_DISABLED_REASON }; }
    if (!this.config.screenVisionEnabled) { this.clearVisualPulse(); return { ok: false, error: '屏幕视觉感知开关未开启' }; }
    if (opts.privacyMode) { this.clearVisualPulse(); return { ok: false, error: '隐私模式已开启，已拒绝采样' }; }
    const sensitive = findSensitiveWindow(opts.windowInfo, this.resolveSensitivePatterns(), opts.visibleWindows);
    if (sensitive) {
      this.clearVisualPulse();
      return { ok: false, error: `当前检测到敏感窗口（命中「${sensitive}」）` };
    }
    const epochBefore = this.pulseClearEpoch;
    const res = await this.transport.captureScreenshot({
      maxWidth: 640,
      maxHeight: 360,
      quality: 65,
      includeLumaGrid: true,
    });
    if (!this.worldEnabled || !this.config.screenVisionEnabled) {
      this.clearVisualPulse();
      return { ok: false, error: '采样期间屏幕视觉已关闭' };
    }
    if (this.pulseClearEpoch !== epochBefore) {
      return { ok: false, error: '采样期间画面缓存已清空' };
    }
    if (!res.ok || !res.jpegBase64) {
      return { ok: false, error: res.error ?? '采样截屏失败' };
    }
    const delta = computeLumaDelta(this.lastPulseLuma, res.lumaGridBase64);
    const frame: VisualPulseFrame = {
      at: opts.nowMs ?? Date.now(),
      jpegBase64: res.jpegBase64,
      width: res.width ?? 640,
      height: res.height ?? 360,
    };
    if (dryRun) {
      return {
        ok: true,
        frames: [...this.pulseRing.map((f) => ({ ...f })), frame].slice(-3),
        visualDelta: delta,
      };
    }
    this.lastPulseLuma = res.lumaGridBase64;
    this.pulseRing.push(frame);
    if (this.pulseRing.length > 3) {
      this.pulseRing = this.pulseRing.slice(-3);
    }
    return {
      ok: true,
      frames: this.pulseRing.map((f) => ({ ...f })),
      visualDelta: delta,
    };
  }

  /** Clears the RAM-only visual pulse ring (e.g. on privacy toggle or stop). */
  clearVisualPulse(): void {
    this.pulseClearEpoch += 1;
    this.pulseRing = [];
    this.lastPulseLuma = undefined;
  }

  pinBookmark(id: string, anchorAt: number, ttlMs?: number): void {
    if (!this.worldEnabled || !this.config.rollingVideoEnabled) return;
    this.transport.pinBookmark?.({ id, anchorAt, ttlMs });
  }

  clearBookmark(id?: string): void {
    this.transport.clearBookmark?.(id);
  }

  async captureRecentReplay(opts: {
    windowInfo: ForegroundWindowInfo;
    privacyMode: boolean;
    modelAcceptsVideo: boolean;
    maxFrames?: number;
    targetEndAt?: number;
    bookmarkId?: string;
    visibleWindows?: readonly ForegroundWindowInfo[];
  }): Promise<{
    ok: boolean;
    mode?: 'video' | 'keyframes';
    videoBytes?: Buffer;
    videoMime?: string;
    durationSec?: number;
    clipStartAt?: number;
    clipEndAt?: number;
    historySpanSec?: number;
    frames?: Array<{ bytes: Buffer; offsetSec: number }>;
    error?: string;
  }> {
    if (!this.worldEnabled) {
      return { ok: false, error: WORLD_DISABLED_REASON };
    }
    if (!this.config.rollingVideoEnabled) {
      return { ok: false, error: '后台环形录屏开关未开启' };
    }
    if (opts.privacyMode) {
      return { ok: false, error: '隐私模式已开启，已拒绝读取录屏回放' };
    }
    const sensitive = findSensitiveWindow(opts.windowInfo, this.resolveSensitivePatterns(), opts.visibleWindows);
    if (sensitive) {
      return { ok: false, error: `当前检测到敏感窗口（命中「${sensitive}」），已自动保护隐私跳过回放` };
    }
    const res = await this.transport.captureClip({
      wantVideo: opts.modelAcceptsVideo,
      maxFrames: opts.maxFrames ?? 5,
      ...(typeof opts.targetEndAt === 'number' && Number.isFinite(opts.targetEndAt) ? { targetEndAt: opts.targetEndAt } : {}),
      ...(opts.bookmarkId ? { bookmarkId: opts.bookmarkId } : {}),
    });
    if (!res.ok) {
      return { ok: false, error: res.error ?? '读取环形录屏失败' };
    }
    if (opts.modelAcceptsVideo && res.videoBase64) {
      return {
        ok: true,
        mode: 'video',
        videoBytes: Buffer.from(res.videoBase64, 'base64'),
        videoMime: res.videoMime || 'video/webm',
        durationSec: res.durationSec ?? this.config.videoDurationSec,
        clipStartAt: res.clipStartAt,
        clipEndAt: res.clipEndAt,
        historySpanSec: res.historySpanSec,
      };
    }
    const frames = (res.frames ?? []).map((f) => ({
      bytes: Buffer.from(f.jpegBase64, 'base64'),
      offsetSec: f.offsetSec,
    }));
    if (frames.length === 0) {
      return { ok: false, error: '环形录屏尚未采集到可用画面帧，请稍后再试' };
    }
    const offsets = frames.map((f) => f.offsetSec);
    const minOff = Math.min(...offsets);
    const maxOff = Math.max(...offsets);
    const actualSpanSec = frames.length > 1
      ? Math.max(1, Math.round(maxOff - minOff))
      : Math.max(1, Math.round(maxOff));
    return {
      ok: true,
      mode: 'keyframes',
      durationSec: res.durationSec ?? actualSpanSec,
      clipStartAt: res.clipStartAt,
      clipEndAt: res.clipEndAt,
      historySpanSec: res.historySpanSec,
      frames,
    };
  }

  stop(): void {
    this.unsubState?.();
    this.unsubState = null;
    this.lastRecorderKey = '';
    this.recorderRunning = false;
    this.recorderError = null;
    this.clearVisualPulse();
    this.transport.configureRecorder({
      enabled: false,
      durationSec: this.config.videoDurationSec,
      retentionSec: this.config.videoRetentionSec,
      fps: this.config.videoFps,
      maxWidth: this.config.maxWidth,
      maxHeight: this.config.maxHeight,
      jpegQuality: this.config.jpegQuality,
    });
    this.transport.dispose();
  }

  flush(): Promise<void> {
    return this.cfgStore.flush();
  }

  flushStrict(): Promise<void> {
    return this.cfgStore.flushStrict();
  }
}
