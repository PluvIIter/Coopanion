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
 * - `foregroundContextEnabled` (default true): attaches a compact 1-line `[当前前台]` context on user turns
 *   when proactive `privacyMode === false`.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FileWriteQueue, readFileSafe } from 'companion-runtime';
import type { ForegroundWindowInfo } from 'companion-proactive';

export interface ScreenVisionConfig {
  /** Master switch for read-only on-demand screen perception (`look_screen`). */
  screenVisionEnabled: boolean;
  /** Attach a compact 1-line foreground app/window context on user turns (ignored when privacyMode is on). */
  foregroundContextEnabled: boolean;
  /** Master switch for background RAM rolling video ring buffer (`look_recent_video`). */
  rollingVideoEnabled: boolean;
  /** Rolling buffer duration in seconds (10–30). */
  videoDurationSec: number;
  /** Rolling buffer frame rate in fps (1–5). */
  videoFps: number;
  /** Max captured width in pixels (640–1920). */
  maxWidth: number;
  /** Max captured height in pixels (360–1080). */
  maxHeight: number;
  /** JPEG compression quality (40–95). */
  jpegQuality: number;
  /** Allow game-companion proactive triggers to hint/inspect the screen when vision is enabled. */
  proactiveAttachVisual: boolean;
  /** Extra case-insensitive sensitive window/process keywords to skip capture. */
  sensitivePatterns: string[];
}

export function defaultScreenVisionConfig(): ScreenVisionConfig {
  return {
    screenVisionEnabled: false,
    foregroundContextEnabled: true,
    rollingVideoEnabled: false,
    videoDurationSec: 15,
    videoFps: 2,
    maxWidth: 1280,
    maxHeight: 720,
    jpegQuality: 75,
    proactiveAttachVisual: true,
    sensitivePatterns: [],
  };
}

export interface ScreenshotCaptureResult {
  ok: boolean;
  jpegBase64?: string;
  width?: number;
  height?: number;
  error?: string;
}

export interface RollingClipResult {
  ok: boolean;
  videoBase64?: string;
  videoMime?: string;
  durationSec?: number;
  frames?: Array<{ jpegBase64: string; offsetSec: number }>;
  error?: string;
}

export interface VisionRecorderStateEvent {
  running: boolean;
  error: string | null;
}

export interface ScreenVisionTransport {
  captureScreenshot(opts: { maxWidth: number; maxHeight: number; quality: number }): Promise<ScreenshotCaptureResult>;
  configureRecorder(cfg: {
    enabled: boolean;
    durationSec: number;
    fps: number;
    maxWidth: number;
    maxHeight: number;
    jpegQuality: number;
  }): void;
  captureClip(opts: { wantVideo: boolean; maxFrames: number }): Promise<RollingClipResult>;
  onStateChange?(listener: (state: VisionRecorderStateEvent) => void): () => void;
  dispose(): void;
}

const BUILTIN_SENSITIVE_RE = /(?:1password|bitwarden|keepass|lastpass|dashlane|enpass|keychain|authenticator|two-factor|\b2fa\b|one-time password|钥匙串|密码管理|密码输入|登录验证|安全验证|身份验证|支付宝|微信支付|网银|银行|网上银行|收银台|付款|支付页面|checkout|billing|inprivate|incognito|无痕浏览|隐私窗口|私人浏览)/i;

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizePatterns(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(
    raw
      .filter((x): x is string => typeof x === 'string')
      .map((s) => s.trim().slice(0, 60))
      .filter(Boolean),
  )].slice(0, 40);
}

/** Checks whether the foreground window matches built-in or user-defined sensitive privacy patterns. */
export function isSensitiveWindow(info: Pick<ForegroundWindowInfo, 'title' | 'processName'>, extraPatterns: readonly string[] = []): string | null {
  const hay = `${info.processName ?? ''} ${info.title ?? ''}`.trim();
  if (!hay) return null;
  const hit = BUILTIN_SENSITIVE_RE.exec(hay);
  if (hit) return hit[0];
  const lower = hay.toLowerCase();
  for (const pat of extraPatterns) {
    const needle = pat.trim().toLowerCase();
    if (needle && lower.includes(needle)) return pat;
  }
  return null;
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
        process.send!({ type: 'companion:vision-screenshot', id, ...opts });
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
          resolve({ ok: false, error: '读取环形录屏缓冲超时' });
        }, 10_000);
        pendingClip.set(id, { resolve, timer });
        process.send!({ type: 'companion:vision-clip', id, ...opts });
      });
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

export class ScreenVisionController {
  private readonly cfgFile: string;
  private readonly writer = new FileWriteQueue();
  private config: ScreenVisionConfig;
  private lastRecorderKey = '';
  private pausedReason: string | null = null;
  private recorderRunning = false;
  private recorderError: string | null = null;
  private consecutiveErrors = 0;
  private retryAfterMs = 0;
  private worldEnabled = true;
  private unsubState: (() => void) | null = null;

  constructor(
    dir: string,
    private readonly transport: ScreenVisionTransport,
  ) {
    mkdirSync(dir, { recursive: true });
    this.cfgFile = join(dir, 'vision_config.json');
    this.config = this.loadConfig();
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

  private loadConfig(): ScreenVisionConfig {
    const def = defaultScreenVisionConfig();
    const res = readFileSafe(this.cfgFile);
    if (!res.exists) return def;
    if (res.readError || res.content === null) {
      console.warn(`[screen-vision] failed to read ${this.cfgFile}:`, res.readError);
      return def;
    }
    try {
      const parsed = JSON.parse(res.content) as Partial<ScreenVisionConfig>;
      return {
        screenVisionEnabled: typeof parsed.screenVisionEnabled === 'boolean' ? parsed.screenVisionEnabled : def.screenVisionEnabled,
        foregroundContextEnabled: typeof parsed.foregroundContextEnabled === 'boolean' ? parsed.foregroundContextEnabled : def.foregroundContextEnabled,
        rollingVideoEnabled: typeof parsed.rollingVideoEnabled === 'boolean' ? parsed.rollingVideoEnabled : def.rollingVideoEnabled,
        proactiveAttachVisual: typeof parsed.proactiveAttachVisual === 'boolean' ? parsed.proactiveAttachVisual : def.proactiveAttachVisual,
        videoDurationSec: clampInt(parsed.videoDurationSec, 10, 30, def.videoDurationSec),
        videoFps: clampInt(parsed.videoFps, 1, 5, def.videoFps),
        maxWidth: clampInt(parsed.maxWidth, 640, 1920, def.maxWidth),
        maxHeight: clampInt(parsed.maxHeight, 360, 1080, def.maxHeight),
        jpegQuality: clampInt(parsed.jpegQuality, 40, 95, def.jpegQuality),
        sensitivePatterns: sanitizePatterns(parsed.sensitivePatterns),
      };
    } catch (err) {
      console.warn(`[screen-vision] invalid JSON in ${this.cfgFile}, using defaults:`, err);
      return def;
    }
  }

  /** Tracks whether the owning `world:screen-vision` plugin is active; disabling immediately destroys the recorder. */
  setWorldEnabled(enabled: boolean): void {
    this.worldEnabled = enabled;
    if (!enabled) {
      this.pausedReason = '屏幕视觉插件已停用';
      this.lastRecorderKey = '';
      this.recorderRunning = false;
      this.recorderError = null;
      this.consecutiveErrors = 0;
      this.retryAfterMs = 0;
      this.transport.configureRecorder({
        enabled: false,
        durationSec: this.config.videoDurationSec,
        fps: this.config.videoFps,
        maxWidth: this.config.maxWidth,
        maxHeight: this.config.maxHeight,
        jpegQuality: this.config.jpegQuality,
      });
    } else if (this.pausedReason === '屏幕视觉插件已停用') {
      this.pausedReason = null;
    }
  }

  isWorldEnabled(): boolean {
    return this.worldEnabled;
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

  getStatus(): {
    config: ScreenVisionConfig;
    recorderActive: boolean;
    recorderRunning: boolean;
    recorderError: string | null;
    pausedReason: string | null;
  } {
    return {
      config: this.getConfig(),
      recorderActive: this.worldEnabled && this.config.rollingVideoEnabled && this.pausedReason === null && !this.recorderError,
      recorderRunning: this.recorderRunning,
      recorderError: this.recorderError,
      pausedReason: this.pausedReason,
    };
  }

  updateConfig(patch: Partial<ScreenVisionConfig>): { config: ScreenVisionConfig; toolsChanged: boolean } {
    const prevTools = `${this.config.screenVisionEnabled}|${this.config.rollingVideoEnabled}`;
    const next: ScreenVisionConfig = {
      ...this.config,
      ...(typeof patch.screenVisionEnabled === 'boolean' ? { screenVisionEnabled: patch.screenVisionEnabled } : {}),
      ...(typeof patch.foregroundContextEnabled === 'boolean' ? { foregroundContextEnabled: patch.foregroundContextEnabled } : {}),
      ...(typeof patch.rollingVideoEnabled === 'boolean' ? { rollingVideoEnabled: patch.rollingVideoEnabled } : {}),
      ...(typeof patch.proactiveAttachVisual === 'boolean' ? { proactiveAttachVisual: patch.proactiveAttachVisual } : {}),
      videoDurationSec: clampInt(patch.videoDurationSec, 10, 30, this.config.videoDurationSec),
      videoFps: clampInt(patch.videoFps, 1, 5, this.config.videoFps),
      maxWidth: clampInt(patch.maxWidth, 640, 1920, this.config.maxWidth),
      maxHeight: clampInt(patch.maxHeight, 360, 1080, this.config.maxHeight),
      jpegQuality: clampInt(patch.jpegQuality, 40, 95, this.config.jpegQuality),
      sensitivePatterns: patch.sensitivePatterns !== undefined ? sanitizePatterns(patch.sensitivePatterns) : this.config.sensitivePatterns,
    };
    this.config = next;
    // Explicit user config change resets error backoff & forces re-sync if recorder wasn't actually running
    const shouldForceResync = !this.recorderRunning || this.recorderError !== null;
    this.consecutiveErrors = 0;
    this.retryAfterMs = 0;
    this.recorderError = null;
    if (shouldForceResync && next.rollingVideoEnabled) {
      this.lastRecorderKey = '';
    }
    void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`).catch(() => {});
    const nextTools = `${next.screenVisionEnabled}|${next.rollingVideoEnabled}`;
    return { config: this.getConfig(), toolsChanged: prevTools !== nextTools };
  }

  /** Synchronizes background rolling recorder with AFK, privacy, and sensitive-window state. */
  syncRecorderState(opts: { privacyMode: boolean; isAway: boolean; windowInfo: ForegroundWindowInfo }): void {
    if (!this.worldEnabled) {
      this.pausedReason = '屏幕视觉插件已停用';
      if (this.lastRecorderKey !== '' || this.recorderRunning) {
        this.lastRecorderKey = '';
        this.recorderRunning = false;
        this.recorderError = null;
        this.consecutiveErrors = 0;
        this.retryAfterMs = 0;
        this.transport.configureRecorder({
          enabled: false,
          durationSec: this.config.videoDurationSec,
          fps: this.config.videoFps,
          maxWidth: this.config.maxWidth,
          maxHeight: this.config.maxHeight,
          jpegQuality: this.config.jpegQuality,
        });
      }
      return;
    }
    let reason: string | null = null;
    if (!this.config.rollingVideoEnabled) {
      reason = null;
    } else if (opts.privacyMode) {
      reason = '隐私模式已开启，已自动暂停后台录屏';
    } else if (opts.isAway) {
      reason = '检测到已离席，已自动暂停后台录屏省电';
    } else {
      const sensitive = isSensitiveWindow(opts.windowInfo, this.config.sensitivePatterns);
      if (sensitive) reason = `检测到敏感窗口（${sensitive}），已自动暂停后台录屏`;
    }
    this.pausedReason = reason;
    const shouldRun = this.config.rollingVideoEnabled && reason === null;
    const payload = {
      enabled: shouldRun,
      durationSec: this.config.videoDurationSec,
      fps: this.config.videoFps,
      maxWidth: this.config.maxWidth,
      maxHeight: this.config.maxHeight,
      jpegQuality: this.config.jpegQuality,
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

  async captureScreen(windowInfo: ForegroundWindowInfo, privacyMode: boolean): Promise<{
    ok: boolean;
    bytes?: Buffer;
    width?: number;
    height?: number;
    error?: string;
  }> {
    if (!this.worldEnabled) {
      return { ok: false, error: '屏幕视觉插件已停用' };
    }
    if (!this.config.screenVisionEnabled) {
      return { ok: false, error: '屏幕视觉感知开关未开启' };
    }
    if (privacyMode) {
      return { ok: false, error: '隐私模式已开启，已拒绝截屏' };
    }
    const sensitive = isSensitiveWindow(windowInfo, this.config.sensitivePatterns);
    if (sensitive) {
      return { ok: false, error: `当前前台为敏感窗口（命中「${sensitive}」），已自动跳过截屏保护隐私` };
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

  async captureRecentReplay(opts: {
    windowInfo: ForegroundWindowInfo;
    privacyMode: boolean;
    modelAcceptsVideo: boolean;
    maxFrames?: number;
  }): Promise<{
    ok: boolean;
    mode?: 'video' | 'keyframes';
    videoBytes?: Buffer;
    videoMime?: string;
    durationSec?: number;
    frames?: Array<{ bytes: Buffer; offsetSec: number }>;
    error?: string;
  }> {
    if (!this.worldEnabled) {
      return { ok: false, error: '屏幕视觉插件已停用' };
    }
    if (!this.config.rollingVideoEnabled) {
      return { ok: false, error: '后台环形录屏开关未开启' };
    }
    if (opts.privacyMode) {
      return { ok: false, error: '隐私模式已开启，已拒绝读取录屏回放' };
    }
    const sensitive = isSensitiveWindow(opts.windowInfo, this.config.sensitivePatterns);
    if (sensitive) {
      return { ok: false, error: `当前前台为敏感窗口（命中「${sensitive}」），已自动保护隐私跳过回放` };
    }
    const res = await this.transport.captureClip({
      wantVideo: opts.modelAcceptsVideo,
      maxFrames: opts.maxFrames ?? 5,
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
      };
    }
    const frames = (res.frames ?? []).map((f) => ({
      bytes: Buffer.from(f.jpegBase64, 'base64'),
      offsetSec: f.offsetSec,
    }));
    if (frames.length === 0) {
      return { ok: false, error: '环形录屏尚未采集到可用画面帧，请稍后再试' };
    }
    return {
      ok: true,
      mode: 'keyframes',
      durationSec: this.config.videoDurationSec,
      frames,
    };
  }

  stop(): void {
    this.unsubState?.();
    this.unsubState = null;
    this.lastRecorderKey = '';
    this.recorderRunning = false;
    this.recorderError = null;
    this.transport.configureRecorder({
      enabled: false,
      durationSec: this.config.videoDurationSec,
      fps: this.config.videoFps,
      maxWidth: this.config.maxWidth,
      maxHeight: this.config.maxHeight,
      jpegQuality: this.config.jpegQuality,
    });
    this.transport.dispose();
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  flushStrict(): Promise<void> {
    return this.writer.flushStrict();
  }
}
