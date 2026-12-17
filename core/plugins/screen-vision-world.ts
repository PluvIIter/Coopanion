/**
 * Independent Pluggable World Plugin: `world:screen-vision` (屏幕视觉)
 *
 * Strictly decoupled from both `world:companion-brain` (memory/expression/proactive)
 * and desktop-pet CUA (keyboard/mouse control):
 * - Exposes read-only `look_screen` & `look_recent_video` tools ONLY when this World AND the
 *   respective capability toggles are enabled.
 * - Owns the 1 Hz sensitive-window / AFK / privacy recorder synchronization loop.
 * - Immediately pauses & destroys the hidden Electron recorder window on `stop()` so disabling
 *   this plugin guarantees zero background recording and zero memory footprint.
 */
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import type { ForegroundWindowInfo, InputActivitySnapshot } from 'companion-proactive';
import type { ScreenVisionConfig, ScreenVisionController } from '../screen-vision.ts';

export const SCREEN_VISION_WORLD_ID = 'screen-vision';

export const LOOK_SCREEN_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'look_screen',
  tags: ['read', 'snapshot'],
  description: 'Capture one read-only screenshot of the user\'s current screen along with the foreground window title and app name. Use whenever the user asks about what is currently on their screen (e.g. a game puzzle/boss/map, code error, webpage, or UI). Never moves or clicks the mouse.',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },
};

export const LOOK_RECENT_VIDEO_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'look_recent_video',
  tags: ['read', 'snapshot'],
  description: 'Fetch the last N seconds of screen activity from the rolling memory video buffer (as a short video clip on video-capable models like Gemini, or evenly spaced keyframe images on image-only models). Use when the user asks about something that just happened over the past several seconds (e.g. how they died in a game, what combo/action just occurred, or a fast animation).',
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
  /** Reads whether proactive privacyMode is currently locking out visual perception. */
  isPrivacyMode: () => boolean;
  /** Reads current AFK threshold (minutes) used to auto-pause rolling video when away. */
  getAfkThresholdMs: () => number;
  readForegroundWindow: (includeTitle: boolean) => ForegroundWindowInfo;
  readInputActivity?: (windowSec: number) => InputActivitySnapshot;
  getSystemIdleMs?: () => number | null;
  reloadPrefix: () => Promise<void>;
  onConfigChange?: () => void;
  onActiveChange?: (world: ScreenVisionWorld | null) => void;
}

export class ScreenVisionWorld implements World {
  readonly id = SCREEN_VISION_WORLD_ID;
  private host: WorldHost | null = null;
  private running = false;
  private syncTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly a: ScreenVisionWorldAssembly) {}

  envPromptVars(): null { return null; }

  /** Synchronizes background Electron rolling recorder with AFK, privacy, and sensitive-window state. */
  syncRecorder(): void {
    if (!this.running) return;
    if (!this.a.vision.isRecorderNeededOrRunning()) return;
    const privacy = this.a.isPrivacyMode();
    const winInfo = this.a.readForegroundWindow(!privacy);
    const input = this.a.readInputActivity?.(30);
    const idleMs = input?.idleMs ?? this.a.getSystemIdleMs?.() ?? null;
    const afkMs = this.a.getAfkThresholdMs();
    const isAway = afkMs > 0 && idleMs !== null && idleMs >= afkMs;
    this.a.vision.syncRecorderState({ privacyMode: privacy, isAway, windowInfo: winInfo });
  }

  tools(): ToolDef[] {
    const cfg = this.a.vision.getConfig();
    const out: ToolDef[] = [];
    if (cfg.screenVisionEnabled) {
      out.push({
        ...LOOK_SCREEN_TOOL_DECL,
        handler: async () => {
          const privacy = this.a.isPrivacyMode();
          const winInfo = this.a.readForegroundWindow(!privacy);
          const res = await this.a.vision.captureScreen(winInfo, privacy);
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
          const privacy = this.a.isPrivacyMode();
          const winInfo = this.a.readForegroundWindow(!privacy);
          const acceptsVideo = this.host?.modelFacts.accepts('video/webm') === true;
          const maxFrames = typeof args.maxFrames === 'number' ? Math.max(2, Math.min(6, Math.round(args.maxFrames))) : 5;
          const res = await this.a.vision.captureRecentReplay({
            windowInfo: winInfo,
            privacyMode: privacy,
            modelAcceptsVideo: acceptsVideo,
            maxFrames,
          });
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
      modelAcceptsVideo: this.host?.modelFacts.accepts('video/webm') === true,
      privacyMode: this.a.isPrivacyMode(),
    };
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    return {
      label: '屏幕视觉',
      panels: [
        { id: 'vision', title: '屏幕视觉', getMethods: ['status'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'vision') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.buildStatus();
        if (method === 'save') {
          const { toolsChanged } = this.a.vision.updateConfig((args[0] ?? {}) as Partial<ScreenVisionConfig>);
          await this.a.vision.flushStrict();
          this.syncRecorder();
          this.a.onConfigChange?.();
          if (toolsChanged) {
            void this.a.reloadPrefix().catch((err) => {
              console.warn('[screen-vision] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
            });
          }
          return this.buildStatus();
        }
        if (method === 'testShot') {
          const privacy = this.a.isPrivacyMode();
          const winInfo = this.a.readForegroundWindow(!privacy);
          const res = await this.a.vision.captureScreen(winInfo, privacy);
          return {
            ok: res.ok,
            width: res.width,
            height: res.height,
            bytes: res.bytes?.byteLength ?? 0,
            error: res.error,
          };
        }
        if (method === 'testClip') {
          const privacy = this.a.isPrivacyMode();
          const winInfo = this.a.readForegroundWindow(!privacy);
          const acceptsVideo = this.host?.modelFacts.accepts('video/webm') === true;
          const res = await this.a.vision.captureRecentReplay({
            windowInfo: winInfo,
            privacyMode: privacy,
            modelAcceptsVideo: acceptsVideo,
          });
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

  async start(host: WorldHost): Promise<void> {
    try {
      this.host = host;
      this.running = true;
      this.a.vision.setWorldEnabled(true);
      this.a.onActiveChange?.(this);
      this.a.onConfigChange?.();
      this.syncRecorder();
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
      this.a.onConfigChange?.();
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
    this.a.onConfigChange?.();
    await this.a.vision.flush();
  }
}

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
    label: '屏幕视觉',
    defaults: () => ({ enabled: true }),
    create: () => {
      // A freshly constructed World is not started yet (Cortico also calls `create()` inside `stopSlot()` /
      // `deactivateNow()` / `startFailed()`). Reset active handle & pet capture flags until `start()` succeeds.
      assembly.vision.setWorldEnabled(false);
      assembly.onActiveChange?.(null);
      assembly.onConfigChange?.();
      return new ScreenVisionWorld(assembly);
    },
    describe: DESCRIBE,
  };
}
