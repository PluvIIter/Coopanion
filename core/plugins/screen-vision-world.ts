/**
 * Independent Pluggable World Plugin: `world:screen-vision` (屏幕视觉)
 *
 * Strictly decoupled from `world:companion-brain` (memory/expression), `world:proactive`,
 * and desktop-pet CUA (keyboard/mouse control):
 * - Exposes read-only `look_screen` & `look_recent_video` tools ONLY when this World AND the
 *   respective capability toggles are enabled.
 * - Owns the 1 Hz sensitive-window / AFK / privacy recorder synchronization loop.
 * - Immediately pauses & destroys the hidden Electron recorder window on `stop()` so disabling
 *   this plugin guarantees zero background recording and zero memory footprint.
 */
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import type { ForegroundWindowInfo } from 'companion-proactive';
import type { ScreenVisionConfig, ScreenVisionController } from '../screen-vision.ts';

export const SCREEN_VISION_WORLD_ID = 'screen-vision';

export const LOOK_SCREEN_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'look_screen',
  tags: ['read', 'snapshot'],
  description: 'Capture one read-only screenshot of the user\'s current screen along with the foreground window title and app name. Use whenever the user asks about what is currently on their screen (e.g. a game puzzle/boss/map, code error, webpage, or UI). Never moves or clicks the mouse. The screenshot may include the desktop pet overlay and its bubbles.',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },
};

export const LOOK_RECENT_VIDEO_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'look_recent_video',
  tags: ['read', 'snapshot'],
  description: 'Fetch the last N seconds of screen activity from the rolling memory video buffer (as a short video clip on video-capable models like Gemini, or evenly spaced keyframe images on image-only models). Use when the user asks about something that just happened over the past several seconds (e.g. how they died in a game, what combo/action just occurred, or a fast animation). The capture may include the desktop pet overlay and its bubbles.',
  parameters: {
    type: 'object',
    properties: {
      maxFrames: { type: 'integer', minimum: 2, maximum: 6, description: 'Max keyframe images when falling back on non-video models (default 5).' },
    },
    required: [],
  },
};

export interface ScreenVisionWorldAssembly {
  vision: ScreenVisionController;
  /** Reads whether global privacyMode is currently locking out visual perception. */
  isPrivacyMode: () => boolean;
  /** Reads current AFK threshold (ms) used to auto-pause rolling video when away. */
  getAfkThresholdMs: () => number;
  readForegroundWindow: (includeTitle: boolean) => ForegroundWindowInfo;
  /** Optional fresh async foreground reader (avoids stale cache on macOS/Linux before capture). */
  readForegroundWindowFresh?: (includeTitle: boolean) => Promise<ForegroundWindowInfo>;
  /** Optional Z-order visible window scanner to catch sensitive windows behind transparent overlays or on secondary monitors. */
  readVisibleWindows?: (includeTitle: boolean) => ForegroundWindowInfo[];
  getSystemIdleMs?: () => number | null;
  language?: () => Language;
  reloadPrefix: () => Promise<void>;
  onActiveChange?: (world: ScreenVisionWorld | null) => void;
}

export class ScreenVisionWorld implements World {
  readonly id = SCREEN_VISION_WORLD_ID;
  private host: WorldHost | null = null;
  private running = false;
  private syncTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly a: ScreenVisionWorldAssembly) {}

  envPromptVars(): null { return null; }

  private async readCaptureWindows(privacy: boolean): Promise<{
    winInfo: ForegroundWindowInfo;
    visibleWindows: ForegroundWindowInfo[] | undefined;
  }> {
    const winInfo = this.a.readForegroundWindowFresh
      ? await this.a.readForegroundWindowFresh(!privacy)
      : this.a.readForegroundWindow(!privacy);
    const visibleWindows = !privacy ? this.a.readVisibleWindows?.(true) : undefined;
    return { winInfo, visibleWindows };
  }

  /** Synchronizes background Electron rolling recorder with AFK, privacy, and sensitive-window state. */
  syncRecorder(): void {
    if (!this.running) return;
    if (!this.a.vision.isRecorderNeededOrRunning()) return;
    const privacy = this.a.isPrivacyMode();
    const winInfo = this.a.readForegroundWindow(!privacy);
    const visibleWindows = !privacy ? this.a.readVisibleWindows?.(true) : undefined;
    const idleMs = this.a.getSystemIdleMs?.() ?? null;
    const afkMs = this.a.getAfkThresholdMs();
    const isAway = afkMs > 0 && idleMs !== null && idleMs >= afkMs;
    const recordVideo = this.host?.modelFacts.accepts('video/webm') === true;
    this.a.vision.syncRecorderState({
      privacyMode: privacy,
      isAway,
      windowInfo: winInfo,
      visibleWindows,
      recordVideo,
    });
  }

  private captureBlockedReason(): string | null {
    if (!this.running || !this.a.vision.isWorldEnabled()) return '屏幕视觉扩展已停用';
    if (this.a.isPrivacyMode()) return '隐私模式已开启，已跳过画面采集';
    return null;
  }

  tools(): ToolDef[] {
    const cfg = this.a.vision.getConfig();
    const out: ToolDef[] = [];
    if (cfg.screenVisionEnabled) {
      out.push({
        ...LOOK_SCREEN_TOOL_DECL,
        handler: async () => {
          const blockedBefore = this.captureBlockedReason();
          if (blockedBefore) return { text: blockedBefore, failed: true };
          const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
          const blockedMid = this.captureBlockedReason();
          if (blockedMid) return { text: blockedMid, failed: true };
          const res = await this.a.vision.captureScreen(winInfo, this.a.isPrivacyMode(), visibleWindows);
          const blockedAfter = this.captureBlockedReason();
          if (blockedAfter) return { text: blockedAfter, failed: true };
          if (!res.ok || !res.bytes) {
            return { text: res.error ?? '未能获取当前屏幕截图', failed: true };
          }
          const fg = [winInfo.title, winInfo.processName ? `(${winInfo.processName})` : ''].filter(Boolean).join(' ');
          const text = `已截取当前屏幕（${res.width ?? '?'}×${res.height ?? '?'}）${fg ? `，前台窗口：${fg}` : ''}。`;
          return {
            text,
            blobs: [{ bytes: res.bytes, mime: 'image/jpeg', name: 'screen.jpg', fallbackText: text }],
          };
        },
      });
    }
    if (cfg.rollingVideoEnabled) {
      out.push({
        ...LOOK_RECENT_VIDEO_TOOL_DECL,
        handler: async (args) => {
          const blockedBefore = this.captureBlockedReason();
          if (blockedBefore) return { text: blockedBefore, failed: true };
          const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
          const blockedMid = this.captureBlockedReason();
          if (blockedMid) return { text: blockedMid, failed: true };
          const acceptsVideo = this.host?.modelFacts.accepts('video/webm') === true;
          const maxFrames = typeof args.maxFrames === 'number' ? Math.max(2, Math.min(6, Math.round(args.maxFrames))) : 5;
          const res = await this.a.vision.captureRecentReplay({
            windowInfo: winInfo,
            privacyMode: this.a.isPrivacyMode(),
            modelAcceptsVideo: acceptsVideo,
            maxFrames,
            visibleWindows,
          });
          const blockedAfter = this.captureBlockedReason();
          if (blockedAfter) return { text: blockedAfter, failed: true };
          if (!res.ok) {
            return { text: res.error ?? '未能获取最近录屏回放', failed: true };
          }
          const fg = [winInfo.title, winInfo.processName ? `(${winInfo.processName})` : ''].filter(Boolean).join(' ');
          if (res.mode === 'video' && res.videoBytes) {
            const text = `已附加最近约 ${res.durationSec ?? 15} 秒的屏幕视频回放${fg ? `（前台：${fg}）` : ''}。`;
            return {
              text,
              blobs: [{
                bytes: res.videoBytes,
                mime: res.videoMime || 'video/webm',
                name: 'recent-screen.webm',
                fallbackText: text,
              }],
            };
          }
          const frames = res.frames ?? [];
          const timeline = frames.map((f) => (f.offsetSec === 0 ? '刚刚' : `${f.offsetSec}秒前`)).join(' → ');
          const text = `当前模型不支持直接传入视频，已自动抽取最近约 ${res.durationSec ?? 15} 秒内的 ${frames.length} 张连续关键帧（时间轴：${timeline}${fg ? `；前台：${fg}` : ''}）。`;
          return {
            text,
            blobs: frames.map((f, idx) => ({
              bytes: f.bytes,
              mime: 'image/jpeg',
              name: `frame-${idx + 1}.jpg`,
              fallbackText: `关键帧 #${idx + 1} (${f.offsetSec}s ago)`,
            })),
          };
        },
      });
    }
    return out;
  }

  private buildStatus() {
    this.syncRecorder();
    return {
      ...this.a.vision.getStatus(),
      worldRunning: this.running && this.a.vision.isWorldEnabled(),
      modelAcceptsVideo: this.host?.modelFacts.accepts('video/webm') === true,
      privacyMode: this.a.isPrivacyMode(),
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = SCREEN_VISION_UI_TEXT[language] ?? SCREEN_VISION_UI_TEXT.en;
    return {
      label: ui.label,
      panels: [
        { id: 'vision', title: ui.title, getMethods: ['status'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'vision') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.buildStatus();
        if (method === 'save') {
          const { toolsChanged } = this.a.vision.updateConfig((args[0] ?? {}) as Partial<ScreenVisionConfig>);
          await this.a.vision.flushStrict();
          this.syncRecorder();
          if (toolsChanged) {
            void this.a.reloadPrefix().catch((err) => {
              console.warn('[screen-vision] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
            });
          }
          return this.buildStatus();
        }
        if (method === 'testShot') {
          const blockedBefore = this.captureBlockedReason();
          if (blockedBefore) return { ok: false, bytes: 0, error: blockedBefore };
          const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
          const blockedMid = this.captureBlockedReason();
          if (blockedMid) return { ok: false, bytes: 0, error: blockedMid };
          const res = await this.a.vision.captureScreen(winInfo, this.a.isPrivacyMode(), visibleWindows);
          const blockedAfter = this.captureBlockedReason();
          if (blockedAfter) return { ok: false, bytes: 0, error: blockedAfter };
          return {
            ok: res.ok,
            width: res.width,
            height: res.height,
            bytes: res.bytes?.byteLength ?? 0,
            error: res.error,
          };
        }
        if (method === 'testClip') {
          const blockedBefore = this.captureBlockedReason();
          if (blockedBefore) return { ok: false, videoBytes: 0, frameCount: 0, error: blockedBefore };
          const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
          const blockedMid = this.captureBlockedReason();
          if (blockedMid) return { ok: false, videoBytes: 0, frameCount: 0, error: blockedMid };
          const acceptsVideo = this.host?.modelFacts.accepts('video/webm') === true;
          const res = await this.a.vision.captureRecentReplay({
            windowInfo: winInfo,
            privacyMode: this.a.isPrivacyMode(),
            modelAcceptsVideo: acceptsVideo,
            visibleWindows,
          });
          const blockedAfter = this.captureBlockedReason();
          if (blockedAfter) return { ok: false, videoBytes: 0, frameCount: 0, error: blockedAfter };
          return {
            ok: res.ok,
            mode: res.mode,
            durationSec: res.durationSec,
            videoBytes: res.videoBytes?.byteLength ?? 0,
            frameCount: res.frames?.length ?? 0,
            error: res.error,
          };
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  /** True when this World is active and on-demand screenshot capture is enabled. */
  isScreenshotAvailable(): boolean {
    return this.running && this.a.vision.isWorldEnabled() && this.a.vision.getConfig().screenVisionEnabled;
  }

  /** True when this World is active and either screenshot or rolling video capture is enabled. */
  isAnyVisualAvailable(): boolean {
    if (!this.running || !this.a.vision.isWorldEnabled()) return false;
    const cfg = this.a.vision.getConfig();
    return cfg.screenVisionEnabled || cfg.rollingVideoEnabled;
  }

  /**
   * Captures a single screenshot directly for an opting-in consumer (e.g. pet touch interaction).
   * Enforces privacy mode, model image capability, and sensitive-window filtering uniformly.
   */
  async captureDirectScreenshot(captionPrefix = '[当前屏幕画面] 已附带当前屏幕截图'): Promise<{ text: string; blobs: BlobInput[] } | null> {
    if (!this.isScreenshotAvailable() || this.a.isPrivacyMode()) return null;
    if (this.host?.modelFacts?.accepts?.('image/jpeg') === false) return null;
    try {
      const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
      if (this.captureBlockedReason()) return null;
      const res = await this.a.vision.captureScreen(winInfo, this.a.isPrivacyMode(), visibleWindows);
      if (this.captureBlockedReason() || !res.ok || !res.bytes) return null;
      const text = `${captionPrefix}（${res.width ?? '?'}×${res.height ?? '?'}）。`;
      return {
        text,
        blobs: [{
          bytes: res.bytes,
          mime: 'image/jpeg',
          name: 'screen.jpg',
          fallbackText: text,
        }],
      };
    } catch (err) {
      console.warn('[screen-vision] direct screenshot failed:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  /**
   * Captures recent rolling video/keyframes (or falls back to a current screenshot) directly
   * for opting-in consumers such as proactive game companion.
   */
  async captureDirectProactiveVisual(): Promise<{ text: string; blobs: BlobInput[] } | null> {
    if (!this.running || !this.a.vision.isWorldEnabled() || this.a.isPrivacyMode()) return null;
    const cfg = this.a.vision.getConfig();
    const acceptsVideo = this.host?.modelFacts?.accepts?.('video/webm') === true;
    const acceptsImage = this.host?.modelFacts?.accepts?.('image/jpeg') !== false;
    if (cfg.rollingVideoEnabled && (acceptsVideo || acceptsImage)) {
      try {
        const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
        if (this.captureBlockedReason()) return null;
        const clip = await this.a.vision.captureRecentReplay({
          windowInfo: winInfo,
          visibleWindows,
          privacyMode: this.a.isPrivacyMode(),
          modelAcceptsVideo: acceptsVideo,
          maxFrames: 4,
        });
        if (this.captureBlockedReason()) return null;
        if (clip.ok && clip.mode === 'video' && clip.videoBytes && acceptsVideo) {
          const text = `[当前屏幕回放] 已附带最近约 ${clip.durationSec ?? cfg.videoDurationSec} 秒的屏幕录像片段。`;
          return {
            text,
            blobs: [{
              bytes: clip.videoBytes,
              mime: clip.videoMime ?? 'video/webm',
              name: 'recent_screen.webm',
              fallbackText: text,
            }],
          };
        }
        if (clip.ok && clip.frames && clip.frames.length > 0 && acceptsImage) {
          const text = `[当前屏幕回放] 已附带最近约 ${clip.durationSec ?? cfg.videoDurationSec} 秒的 ${clip.frames.length} 张连续关键帧。`;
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
      } catch (err) {
        console.warn('[screen-vision] direct proactive clip capture failed:', err instanceof Error ? err.message : String(err));
      }
    }
    if (cfg.screenVisionEnabled && acceptsImage) {
      return this.captureDirectScreenshot('[当前屏幕画面] 已附带当前屏幕截图');
    }
    return null;
  }

  async start(host: WorldHost): Promise<void> {
    if (this.running) {
      this.host = host;
      this.syncRecorder();
      return;
    }
    try {
      this.host = host;
      this.running = true;
      this.a.vision.setWorldEnabled(true);
      this.a.onActiveChange?.(this);
      this.syncRecorder();
      if (this.syncTimer) clearInterval(this.syncTimer);
      this.syncTimer = setInterval(() => {
        if (this.running) this.syncRecorder();
      }, 1_000);
      this.syncTimer.unref();
    } catch (err) {
      this.running = false;
      this.host = null;
      if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
      this.a.vision.setWorldEnabled(false);
      this.a.onActiveChange?.(null);
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.a.onActiveChange?.(null);
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = null;
    this.host = null;
    // Immediately pause & destroy Electron hidden recorder window so disabling this World leaves ZERO background recording
    this.a.vision.setWorldEnabled(false);
    await this.a.vision.flush();
  }
}

const SCREEN_VISION_UI_TEXT: Readonly<Record<Language, { label: string; title: string }>> = {
  zh: { label: '屏幕视觉', title: '屏幕视觉' },
  'zh-Hant': { label: '螢幕視覺', title: '螢幕視覺' },
  en: { label: 'Screen Vision', title: 'Screen Vision' },
  ja: { label: '画面認識', title: '画面認識' },
  ko: { label: '화면 인식', title: '화면 인식' },
  fr: { label: 'Vision d’écran', title: 'Vision d’écran' },
  de: { label: 'Bildschirmerkennung', title: 'Bildschirmerkennung' },
  'es-419': { label: 'Visión de pantalla', title: 'Visión de pantalla' },
  'pt-BR': { label: 'Visão de tela', title: 'Visão de tela' },
  it: { label: 'Visione schermo', title: 'Visione schermo' },
  ru: { label: 'Зрение экрана', title: 'Зрение экрана' },
};

const DESCRIBE: WorldDescribe = {
  tools: describeTools([LOOK_SCREEN_TOOL_DECL, LOOK_RECENT_VIDEO_TOOL_DECL], {
    look_screen: {
      zh: '只读截取当前屏幕画面并附带前台应用与窗口标题（与键鼠操控权限完全独立）。',
      en: 'Capture a read-only screenshot of the current screen with foreground window info.',
    },
    look_recent_video: {
      zh: '从内存环形录屏缓存提取最近若干秒的视频片段（不支持视频的模型自动降级为连续关键帧）。',
      en: 'Fetch recent screen replay clip from rolling memory video buffer (with automatic keyframe fallback).',
    },
  }),
  events: [],
};

export function screenVisionWorldDefinition(assembly: ScreenVisionWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: SCREEN_VISION_WORLD_ID,
    get label() {
      const lang = assembly.language?.() ?? 'zh';
      return (SCREEN_VISION_UI_TEXT[lang] ?? SCREEN_VISION_UI_TEXT.en).label;
    },
    defaults: () => ({ enabled: false }),
    create: () => {
      // A freshly constructed World is not started yet (Cortico also calls `create()` inside `stopSlot()` /
      // `deactivateNow()` / `startFailed()`). Reset active handle until `start()` succeeds.
      assembly.vision.setWorldEnabled(false);
      assembly.onActiveChange?.(null);
      return new ScreenVisionWorld(assembly);
    },
    describe: DESCRIBE,
  };
}
