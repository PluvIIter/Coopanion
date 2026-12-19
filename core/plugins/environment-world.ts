/**
 * Atomic Pluggable World Plugin: `world:environment` (环境感知)
 *
 * Merges passive desktop sensing (`DesktopContextEngine`), read-only visual capture
 * (`ScreenVisionController` + 1 Hz recorder sync), and local desktop event subscriptions
 * (`desktop_watch_*`) behind a single sanitized `EnvironmentService` egress.
 *
 * Zero dependencies on `world:memory`, `world:expression`, or `world:proactive`.
 * Reads global privacy & quiet-hours state solely from Layer-0 `CompanionGuardrailsReader`.
 */
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import type { AuxiliaryModelClient, CompanionGuardrailsReader, DailyHabitDigest, ModelSlotId } from 'companion-runtime';
import type { PluginModelSlotsBridge } from './model-slots-bridge.ts';
import {
  findSensitiveWindow,
  isSensitiveWindow,
  parseBrowserTitle,
  type ActivityScene,
  type CreateWatchInput,
  type DesktopContextConfig,
  type DesktopContextEngine,
  type DesktopSensorProvider,
  type DesktopTransitionEvent,
  type DesktopWatch,
  type DesktopWatchKind,
  type DesktopWatchOrigin,
  type DesktopWatchTrigger,
  type EnvironmentService,
  type ForegroundWindowInfo,
} from 'companion-context';
import type { ScreenVisionConfig, ScreenVisionController, VisualPulseFrame } from '../screen-vision.ts';
import type { ScreenSnapshotArchive } from '../screen-snapshot-archive.ts';

import { readPromptFile, resolvePromptFile } from './prompt-files.ts';

export const ENVIRONMENT_WORLD_ID = 'environment';
export const DESKTOP_WATCH_EVENT_TYPE = 'desktop-context.watch';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./environment-env.md', import.meta.url));
const WATCH_USER_PROMPT_PATH = fileURLToPath(new URL('./prompts/environment/watch-user.md', import.meta.url));
const WATCH_SELF_PROMPT_PATH = fileURLToPath(new URL('./prompts/environment/watch-self.md', import.meta.url));

const WATCH_KINDS: readonly DesktopWatchKind[] = [
  'app_opened',
  'app_closed',
  'window_focus',
  'window_dwell',
  'scene_change',
  'idle_for',
  'user_return',
];
const SCENE_VALUES: readonly ActivityScene[] = ['entertainment_game', 'deep_work', 'casual', 'away'];

const SCENE_LABELS_ZH: Readonly<Record<ActivityScene, string>> = {
  deep_work: '专注/工作',
  entertainment_game: '游戏/娱乐',
  casual: '日常',
  away: '离席',
};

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
  description: 'Fetch a screen replay clip from the rolling RAM video buffer (native video clip on video-capable models like Gemini, or evenly spaced JPEG keyframes on image-only models). On user turns, omitting `secondsAgo` automatically anchors to when the user started speaking/typing (compensating for ASR and thinking latency). Pass `secondsAgo: 0` for the latest live seconds, or a larger value to look further back. The capture may include the desktop pet overlay and its bubbles.',
  parameters: {
    type: 'object',
    properties: {
      secondsAgo: { type: 'number', minimum: 0, maximum: 180, description: 'Optional end-time lookback offset in seconds from now. Omit on user turns to auto-anchor to when the user started speaking/typing; pass 0 for the latest live seconds.' },
      maxFrames: { type: 'integer', minimum: 2, maximum: 6, description: 'Max keyframe images when falling back on non-video models (default 5).' },
    },
    required: [],
  },
};

export const LOOK_SCREEN_ARCHIVE_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'look_screen_archive',
  tags: ['read', 'snapshot'],
  description: 'Query archived periodic screenshots saved on disk along with timestamps, process names, and window titles. Use mode "list" first to browse matching snapshots cheaply, or mode "frames" to load one frame (by frameId) or up to 6 evenly spaced frames across a time range or app/window filter.',
  parameters: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        enum: ['list', 'frames'],
        description: 'Return a text index ("list") or attach JPEG frames ("frames", default).',
      },
      frameId: {
        type: 'string',
        description: 'Optional snapshot ID returned by mode "list" to retrieve that exact frame.',
      },
      minutesAgo: {
        type: 'integer',
        minimum: 1,
        maximum: 1440,
        description: 'Look back this many minutes from now.',
      },
      startTime: {
        type: 'string',
        description: 'Optional start timestamp (ISO string or local HH:mm).',
      },
      endTime: {
        type: 'string',
        description: 'Optional end timestamp (ISO string or local HH:mm).',
      },
      processPattern: {
        type: 'string',
        description: 'Optional case-insensitive substring matched against app label or process name.',
      },
      titlePattern: {
        type: 'string',
        description: 'Optional case-insensitive substring matched against window title or browser tab title.',
      },
      maxFrames: {
        type: 'integer',
        minimum: 1,
        maximum: 40,
        description: 'Max frames to attach in mode "frames" (clamped 1–6, default 4) or rows to list in mode "list" (clamped 1–40, default 20).',
      },
    },
    required: [],
  },
};

export const DESKTOP_WATCH_ADD_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_watch_add',
  tags: ['write'],
  description: 'Subscribe to a local desktop event so Core wakes you when it happens. Use origin "user_requested" when the user asks you to watch or remind them, and "self_initiated" when you choose to check in at a natural boundary (e.g. after a game or long work session ends). Waiting costs zero tokens and respects privacy mode and quiet hours for self_initiated watches.',
  parameters: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: [...WATCH_KINDS],
        description: 'Event condition: app_opened, app_closed, window_focus, window_dwell, scene_change, idle_for, or user_return.',
      },
      origin: {
        type: 'string',
        enum: ['user_requested', 'self_initiated'],
        description: 'Set to user_requested when fulfilling an explicit user request; otherwise self_initiated.',
      },
      processPattern: {
        type: 'string',
        description: 'Optional case-insensitive substring matched against process name (e.g. "code.exe", "steam"). Required for app/window kinds unless titlePattern is set.',
      },
      titlePattern: {
        type: 'string',
        description: 'Optional case-insensitive substring matched against window title or browser tab title.',
      },
      scene: {
        type: 'string',
        enum: [...SCENE_VALUES],
        description: 'Target scene for scene_change.',
      },
      fromScene: {
        type: 'string',
        enum: [...SCENE_VALUES],
        description: 'Optional previous scene required for scene_change.',
      },
      dwellSeconds: {
        type: 'integer',
        minimum: 0,
        maximum: 7200,
        description: 'Required duration in seconds for window_dwell, idle_for, or user_return away floor.',
      },
      once: {
        type: 'boolean',
        description: 'Remove the watch after firing once (defaults to true for temporary watches, false for permanent watches).',
      },
      permanent: {
        type: 'boolean',
        description: 'Keep this watch indefinitely across days and restarts (counted against maxPermanentWatches). Reserve for a few lasting user habits or favorite games.',
      },
      delaySeconds: {
        type: 'integer',
        minimum: 0,
        maximum: 600,
        description: 'Delay in seconds between matching the event and firing/capturing screenshot (e.g. 15–45s on app_opened so a game finishes loading its window).',
      },
      ttlHours: {
        type: 'number',
        minimum: 0.1,
        maximum: 24,
        description: 'Expiration window in hours (0.1 to 24). Ignored when permanent is true.',
      },
      attachScreenshot: {
        type: 'boolean',
        description: 'Attach a single screenshot when triggered, if screen vision and the watch-screenshot setting are enabled.',
      },
      cooldownSec: {
        type: 'integer',
        minimum: 5,
        maximum: 86400,
        description: 'Minimum seconds between triggers for repeating watches.',
      },
      reason: {
        type: 'string',
        description: 'Clear, honest explanation of why you set this watch. Displayed to the user in Settings and returned when triggered.',
      },
    },
    required: ['kind', 'reason'],
  },
};

export const DESKTOP_WATCH_LIST_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_watch_list',
  tags: ['read'],
  description: 'List currently active desktop event watches, including their IDs, origins, match conditions, remaining TTL, screenshot flags, and reasons.',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },
};

export const DESKTOP_WATCH_CANCEL_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_watch_cancel',
  tags: ['write'],
  description: 'Cancel an active desktop event watch by ID, or cancel all active watches.',
  parameters: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description: 'Watch ID returned by desktop_watch_add or desktop_watch_list.',
      },
      all: {
        type: 'boolean',
        description: 'Set true to cancel every active watch.',
      },
    },
    required: [],
  },
};

export const DESKTOP_GET_TIMELINE_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_get_timeline',
  tags: ['read', 'snapshot'],
  description: 'Read the user\'s current foreground app/browser tab title, classified scene, recent debounced desktop activity timeline, and today\'s aggregated summary. Respects privacy mode and sensitive-window filtering.',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },
};

export interface EnvironmentWorldAssembly {
  /** Optional deployment directory for overriding watch trigger prompt templates. */
  deployDir?: string;
  engine: DesktopContextEngine;
  vision: ScreenVisionController;
  snapshots?: ScreenSnapshotArchive;
  sensors: DesktopSensorProvider;
  guardrails: CompanionGuardrailsReader;
  isVoiceActive?: () => boolean;
  canDeliverWatch?: (origin: DesktopWatchOrigin) => boolean;
  reloadPrefix: () => Promise<void>;
  modelSlots?: PluginModelSlotsBridge;
  client?: AuxiliaryModelClient;
  readRecentDialogue?: (limit: number) => string[];
  language?: () => Language;
  onActiveChange?: (world: EnvironmentWorld | null) => void;
}

function formatWatchCondition(w: DesktopWatchTrigger['watch']): string {
  const parts: string[] = [w.kind];
  if (w.match.processPattern) parts.push(`proc~"${w.match.processPattern}"`);
  if (w.match.titlePattern) parts.push(`title~"${w.match.titlePattern}"`);
  if (w.match.fromScene && w.match.scene) parts.push(`${w.match.fromScene} -> ${w.match.scene}`);
  else if (w.match.scene) parts.push(`scene=${w.match.scene}`);
  if (typeof w.match.dwellSeconds === 'number' && w.match.dwellSeconds > 0) parts.push(`dwell=${w.match.dwellSeconds}s`);
  return parts.join(', ');
}

function prefixPolicyKey(
  cfg: DesktopContextConfig,
  visCfg: ScreenVisionConfig,
  privacyMode: boolean,
  smartVisualActive = false,
  acceptsImage = true,
  acceptsVideo = false,
): string {
  return [
    cfg.enabled,
    cfg.foregroundInjection,
    cfg.trackWindows,
    cfg.touchAttachVisual,
    cfg.smartVisualAttachEnabled,
    smartVisualActive,
    acceptsImage,
    acceptsVideo,
    cfg.watchesEnabled,
    cfg.allowSelfInitiatedWatches,
    cfg.maxPermanentWatches,
    cfg.watchAttachScreenshot,
    visCfg.screenVisionEnabled,
    visCfg.rollingVideoEnabled,
    visCfg.videoRetentionSec,
    visCfg.snapshotArchiveEnabled,
    privacyMode,
  ].join('|');
}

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
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function formatSnapTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export class EnvironmentWorld implements World {
  readonly id = ENVIRONMENT_WORLD_ID;
  readonly service: EnvironmentService;

  private host: WorldHost | null = null;
  private running = false;
  private loopIdle = true;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private unsubWatch: (() => void) | null = null;
  private lastPrefixPolicyKey: string | null = null;
  private lastSnapshotAt = 0;
  private snapshotInFlight = false;
  private snapshotClearEpoch = 0;
  private pendingSpeechStarts: number[] = [];
  private turnAnchor: { anchorAt: number; bookmarkId: string } | null = null;
  private bookmarkSeq = 0;
  private prevVoiceActive = false;

  constructor(private readonly a: EnvironmentWorldAssembly) {
    this.service = {
      isRunning: () => this.running && this.a.engine.policy.getConfig().enabled,
      readSanitizedForegroundWindow: (includeTitle) => (
        this.running
          ? this.a.engine.readSanitizedForegroundWindow(includeTitle)
          : { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' }
      ),
      readSanitizedActivitySummary: () => (
        this.running ? this.a.engine.readSanitizedActivitySummary() : null
      ),
      readSanitizedTimelineSummary: (maxEntries = 8) => {
        if (!this.running) return null;
        const p = this.a.engine.policy.getConfig();
        if (!p.enabled || this.a.guardrails.isPrivacyMode() || !p.trackWindows) return null;
        return this.a.engine.timeline.formatRecentTimeline({
          windowMinutes: p.timelineWindowMinutes,
          maxEntries: Math.min(maxEntries, p.maxTimelineEntries),
          sensitivePatterns: p.sensitivePatterns,
          trackBrowserTitles: p.trackBrowserTitles,
        });
      },
      getAfkPolicy: () => {
        const p = this.a.engine.policy.getConfig();
        return { afkDeferEnabled: p.enabled && p.afkDeferEnabled, afkMinutes: p.afkMinutes };
      },
      getSceneRules: () => this.a.engine.policy.getConfig().sceneRules,
      isVisionAvailable: () => this.isAnyVisualAvailable(),
      isScreenshotAvailable: () => this.isScreenshotAvailable(),
      captureScreenshot: async (captionPrefix) => {
        const res = await this.captureDirectScreenshot(captionPrefix);
        if (!res) return null;
        const blobs = res.blobs
          .filter((b): b is Extract<BlobInput, { bytes: Uint8Array }> => 'bytes' in b)
          .map((b) => ({ data: Buffer.from(b.bytes), mime: b.mime }));
        return { text: res.text, blobs };
      },
      captureProactiveVisual: async () => {
        const res = await this.captureDirectProactiveVisual();
        if (!res) return null;
        const blobs = res.blobs
          .filter((b): b is Extract<BlobInput, { bytes: Uint8Array }> => 'bytes' in b)
          .map((b) => ({ data: Buffer.from(b.bytes), mime: b.mime }));
        return { text: res.text, blobs };
      },
      onTransition: (listener: (ev: DesktopTransitionEvent) => void) => this.a.engine.onTransition(listener),
    };
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Records the start of a user voice utterance and pins a zero-copy rolling-video bookmark. */
  markUserSpeechStart(atMs = Date.now()): void {
    if (!this.running || !this.a.engine.policy.getConfig().enabled || this.a.guardrails.isPrivacyMode()) return;
    const last = this.pendingSpeechStarts.at(-1);
    if (last !== undefined && atMs - last < 2_000) return;
    this.pendingSpeechStarts = this.pendingSpeechStarts.filter((t) => atMs - t <= 60_000);
    this.pendingSpeechStarts.push(atMs);
    while (this.pendingSpeechStarts.length > 4) this.pendingSpeechStarts.shift();
    // Do not overwrite an active turn's frozen bookmark while that turn is still executing
    if (!this.turnAnchor && this.a.vision.getConfig().rollingVideoEnabled) {
      const id = `speech_${++this.bookmarkSeq}`;
      this.a.vision.pinBookmark(id, this.pendingSpeechStarts[0]!, 180_000);
    }
  }

  private expirePendingSpeech(now: number, maxAgeMs: number, voiceActive = false): void {
    if (voiceActive || this.pendingSpeechStarts.length === 0) return;
    const prevHead = this.pendingSpeechStarts[0];
    this.pendingSpeechStarts = this.pendingSpeechStarts.filter((t) => now - t <= maxAgeMs);
    if (this.pendingSpeechStarts.length === 0 && !this.turnAnchor) {
      this.a.vision.clearBookmark();
    } else if (
      this.pendingSpeechStarts.length > 0
      && this.pendingSpeechStarts[0] !== prevHead
      && !this.turnAnchor
      && this.a.engine.policy.getConfig().enabled
      && this.a.vision.getConfig().rollingVideoEnabled
      && !this.a.guardrails.isPrivacyMode()
    ) {
      this.a.vision.pinBookmark(`speech_${++this.bookmarkSeq}`, this.pendingSpeechStarts[0]!, 180_000);
    }
  }

  private clearReplayAnchor(clearPendingSpeech = true): void {
    this.turnAnchor = null;
    if (clearPendingSpeech) {
      this.pendingSpeechStarts = [];
    }
    this.a.vision.clearBookmark();
  }

  onRunPhase(phase: RunPhase): void {
    const wasIdle = this.loopIdle;
    this.loopIdle = phase.state === 'idle';
    if (!wasIdle && this.loopIdle) {
      const now = Date.now();
      if (this.a.isVoiceActive?.() !== true) {
        this.pendingSpeechStarts = this.pendingSpeechStarts.filter((t) => now - t <= 15_000);
      }
      this.turnAnchor = null;
      if (this.pendingSpeechStarts.length === 0) {
        this.a.vision.clearBookmark();
      } else if (this.a.engine.policy.getConfig().enabled && this.a.vision.getConfig().rollingVideoEnabled && !this.a.guardrails.isPrivacyMode()) {
        const id = `speech_${++this.bookmarkSeq}`;
        this.a.vision.pinBookmark(id, this.pendingSpeechStarts[0]!, 180_000);
      }
    }
  }

  /** Pull-based habit digest accessor injected into `world:memory` via Layer-0 `HabitDigestSource`. */
  readDailyHabitDigest(nowMs = Date.now()): DailyHabitDigest | null {
    if (!this.running) return null;
    const cfg = this.a.engine.policy.getConfig();
    if (!cfg.enabled || !cfg.habitSummaryEnabled || this.a.guardrails.isPrivacyMode()) return null;
    const pendingDate = this.a.engine.timeline.getPendingHabitDigestDate(nowMs);
    if (!pendingDate) return null;
    const summary = this.a.engine.timeline.buildDailyHabitDigest(pendingDate);
    if (!summary) return null;
    return {
      dateKey: pendingDate,
      summary,
      markConsumed: () => {
        this.a.engine.timeline.markHabitDigestConsumed(pendingDate);
      },
    };
  }

  /** Called by `core/companion.ts` whenever global Layer-0 guardrails change. */
  onGuardrailsChanged(): void {
    if (this.a.guardrails.isPrivacyMode()) {
      this.clearReplayAnchor(true);
      this.a.vision.clearVisualPulse();
    }
    this.a.engine.onPrivacyChanged();
    this.syncRecorder();
    if (!this.running) return;
    const nextKey = prefixPolicyKey(
      this.a.engine.policy.getConfig(),
      this.a.vision.getConfig(),
      this.a.guardrails.isPrivacyMode(),
      this.isSmartVisualSlotActive(),
    );
    if (this.lastPrefixPolicyKey !== null && nextKey !== this.lastPrefixPolicyKey) {
      this.lastPrefixPolicyKey = nextKey;
      void this.a.reloadPrefix().catch((err) => {
        console.warn('[environment] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
      });
    } else {
      this.lastPrefixPolicyKey = nextKey;
    }
  }

  /** Captures one periodic snapshot into the disk archive when due (skips privacy, AFK, and sensitive windows). */
  async maybeCaptureArchiveSnapshot(nowMs = Date.now()): Promise<boolean> {
    if (!this.running || !this.a.snapshots || this.snapshotInFlight) return false;
    const cfg = this.a.engine.policy.getConfig();
    const visCfg = this.a.vision.getConfig();
    if (!cfg.enabled || !visCfg.snapshotArchiveEnabled || this.a.guardrails.isPrivacyMode()) return false;
    if (this.lastSnapshotAt > 0 && nowMs >= this.lastSnapshotAt && nowMs - this.lastSnapshotAt < visCfg.snapshotIntervalSec * 1000) return false;
    if (cfg.afkDeferEnabled) {
      const idleMs = this.a.sensors.getSystemIdleMs();
      if (idleMs !== null && idleMs >= cfg.afkMinutes * 60_000) return false;
    }
    const startEpoch = this.snapshotClearEpoch;
    this.lastSnapshotAt = nowMs;
    this.snapshotInFlight = true;
    try {
      const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
      if (!this.running || this.snapshotClearEpoch !== startEpoch || this.captureBlockedReason() || !this.a.vision.getConfig().snapshotArchiveEnabled) return false;
      const preCfg = this.a.engine.policy.getConfig();
      if (findSensitiveWindow(winInfo, preCfg.sensitivePatterns, visibleWindows) !== null) return false;
      const res = await this.a.vision.captureScreen(winInfo, this.a.guardrails.isPrivacyMode(), visibleWindows, { allowWhenOnDemandOff: true });
      if (!this.running || this.snapshotClearEpoch !== startEpoch || this.captureBlockedReason() || !this.a.vision.getConfig().snapshotArchiveEnabled) return false;
      if (!res.ok || !res.bytes) return false;

      const freshPreCfg = this.a.engine.policy.getConfig();
      if (findSensitiveWindow(winInfo, freshPreCfg.sensitivePatterns, visibleWindows) !== null) return false;
      const { winInfo: afterWin, visibleWindows: afterVisible } = await this.readCaptureWindows(false);
      if (!this.running || this.snapshotClearEpoch !== startEpoch || this.captureBlockedReason() || !this.a.vision.getConfig().snapshotArchiveEnabled) return false;
      const freshCfg = this.a.engine.policy.getConfig();
      if (findSensitiveWindow(winInfo, freshCfg.sensitivePatterns, visibleWindows) !== null) return false;
      if (findSensitiveWindow(afterWin, freshCfg.sensitivePatterns, afterVisible) !== null) return false;
      const browser = parseBrowserTitle(winInfo.processName, winInfo.title);
      const safeTitle = browser.isBrowser && !freshCfg.trackBrowserTitles ? null : (winInfo.title ?? null);
      const safePageTitle = browser.isBrowser && freshCfg.trackBrowserTitles ? (browser.pageTitle ?? null) : null;
      const appLabel = browser.isBrowser
        ? (browser.browserName ?? winInfo.processName ?? 'Browser')
        : (winInfo.processName ?? winInfo.title ?? 'Desktop');
      const scene = this.a.engine.getSnapshot().scene.scene;
      const saved = await this.a.snapshots.append(
        {
          ts: nowMs,
          width: res.width ?? 0,
          height: res.height ?? 0,
          processName: winInfo.processName ?? null,
          title: safeTitle,
          browserPageTitle: safePageTitle,
          appLabel,
          scene,
        },
        res.bytes,
        this.a.vision.getConfig().snapshotMaxCount,
      );
      return saved !== null;
    } catch (err) {
      console.warn('[environment] snapshot archive capture failed:', err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      this.snapshotInFlight = false;
    }
  }

  private async readCaptureWindows(privacy: boolean): Promise<{
    winInfo: ForegroundWindowInfo;
    visibleWindows: ForegroundWindowInfo[] | undefined;
  }> {
    const winInfo = this.a.sensors.readForegroundWindowFresh
      ? await this.a.sensors.readForegroundWindowFresh(!privacy)
      : this.a.sensors.readForegroundWindow(!privacy);
    const visibleWindows = !privacy ? this.a.sensors.readVisibleWindows?.(true) : undefined;
    return { winInfo, visibleWindows };
  }

  /** Synchronizes background Electron rolling recorder with world enablement, privacy, AFK, and sensitive windows. */
  syncRecorder(): void {
    if (!this.running) return;
    if (!this.a.vision.isRecorderNeededOrRunning() && !this.a.vision.getConfig().screenVisionEnabled) return;
    const cfg = this.a.engine.policy.getConfig();
    const privacy = this.a.guardrails.isPrivacyMode() || !cfg.enabled;
    const winInfo = this.a.sensors.readForegroundWindow(!privacy);
    const visibleWindows = !privacy ? this.a.sensors.readVisibleWindows?.(true) : undefined;
    const idleMs = this.a.sensors.getSystemIdleMs();
    const afkMs = cfg.afkDeferEnabled ? cfg.afkMinutes * 60_000 : 0;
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
    if (!this.running || !this.a.vision.isWorldEnabled()) return '环境感知扩展已停用';
    if (!this.a.engine.policy.getConfig().enabled) return '桌面感知总开关已关闭';
    if (this.a.guardrails.isPrivacyMode()) return '全局隐私模式已开启，已跳过画面采集';
    return null;
  }

  isScreenshotAvailable(): boolean {
    return this.running
      && this.a.vision.isWorldEnabled()
      && this.a.engine.policy.getConfig().enabled
      && this.a.vision.getConfig().screenVisionEnabled;
  }

  isAnyVisualAvailable(): boolean {
    if (!this.running || !this.a.vision.isWorldEnabled() || !this.a.engine.policy.getConfig().enabled) return false;
    const cfg = this.a.vision.getConfig();
    return cfg.screenVisionEnabled || cfg.rollingVideoEnabled;
  }

  async captureDirectScreenshot(captionPrefix = '[当前屏幕画面] 已附带当前屏幕截图'): Promise<{ text: string; blobs: BlobInput[] } | null> {
    if (!this.isScreenshotAvailable() || this.a.guardrails.isPrivacyMode()) return null;
    if (this.host?.modelFacts?.accepts?.('image/jpeg') === false) return null;
    try {
      const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
      if (this.captureBlockedReason()) return null;
      const res = await this.a.vision.captureScreen(winInfo, this.a.guardrails.isPrivacyMode(), visibleWindows);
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
      console.warn('[environment] direct screenshot failed:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  async captureDirectProactiveVisual(): Promise<{ text: string; blobs: BlobInput[] } | null> {
    if (!this.running || !this.a.vision.isWorldEnabled() || !this.a.engine.policy.getConfig().enabled || this.a.guardrails.isPrivacyMode()) {
      return null;
    }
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
          privacyMode: this.a.guardrails.isPrivacyMode(),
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
        console.warn('[environment] direct proactive clip capture failed:', err instanceof Error ? err.message : String(err));
      }
    }
    if (cfg.screenVisionEnabled && acceptsImage) {
      return this.captureDirectScreenshot('[当前屏幕画面] 已附带当前屏幕截图');
    }
    return null;
  }

  private isSmartVisualSlotActive(): boolean {
    return Boolean(this.a.client?.hasSlot('environment.visualAttach'));
  }

  /** Recomputes `prefixPolicyKey` and triggers `reloadPrefix` when a bound model slot changes externally. */
  syncPrefixPolicy(): void {
    if (!this.running) return;
    const nextKey = prefixPolicyKey(
      this.a.engine.policy.getConfig(),
      this.a.vision.getConfig(),
      this.a.guardrails.isPrivacyMode(),
      this.isSmartVisualSlotActive(),
      this.host?.modelFacts?.accepts?.('image/jpeg') !== false,
      this.host?.modelFacts?.accepts?.('video/webm') === true,
    );
    if (this.lastPrefixPolicyKey !== null && nextKey !== this.lastPrefixPolicyKey) {
      this.lastPrefixPolicyKey = nextKey;
      void this.a.reloadPrefix().catch((err) => {
        console.warn('[environment] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
      });
    } else {
      this.lastPrefixPolicyKey = nextKey;
    }
  }

  /**
   * Captures a RAM-only low-res pulse frame for `world:proactive` visual watch.
   * Returns `null` when disabled, in privacy mode, or on a sensitive window.
   */
  async sampleProactivePulseFrames(
    nowMs = Date.now(),
    opts?: { dryRun?: boolean },
  ): Promise<{ frames: VisualPulseFrame[]; visualDelta: number } | null> {
    if (!this.running || !this.a.vision.isWorldEnabled() || !this.a.engine.policy.getConfig().enabled) return null;
    if (this.a.guardrails.isPrivacyMode() || !this.a.vision.getConfig().screenVisionEnabled) {
      this.a.vision.clearVisualPulse();
      return null;
    }
    try {
      const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
      if (this.captureBlockedReason()) {
        this.a.vision.clearVisualPulse();
        return null;
      }
      const res = await this.a.vision.sampleVisualPulse({
        windowInfo: winInfo,
        visibleWindows,
        privacyMode: this.a.guardrails.isPrivacyMode(),
        nowMs,
        dryRun: opts?.dryRun,
      });
      if (!res.ok) return null;
      if (this.captureBlockedReason() || !this.a.vision.getConfig().screenVisionEnabled) {
        this.a.vision.clearVisualPulse();
        return null;
      }
      const after = await this.readCaptureWindows(false);
      if (this.captureBlockedReason() || !this.a.vision.getConfig().screenVisionEnabled) {
        this.a.vision.clearVisualPulse();
        return null;
      }
      if (findSensitiveWindow(after.winInfo, this.a.engine.policy.getConfig().sensitivePatterns, after.visibleWindows)) {
        this.a.vision.clearVisualPulse();
        return null;
      }
      return { frames: res.frames, visualDelta: res.visualDelta };
    } catch {
      return null;
    }
  }

  private async captureRecentReplayAttachment(captionPrefix: string): Promise<{ text: string; blobs: BlobInput[] } | null> {
    const cfg = this.a.vision.getConfig();
    if (!cfg.rollingVideoEnabled || !this.running || !this.a.vision.isWorldEnabled()) return null;
    const acceptsVideo = this.host?.modelFacts?.accepts?.('video/webm') === true;
    const acceptsImage = this.host?.modelFacts?.accepts?.('image/jpeg') !== false;
    if (!acceptsVideo && !acceptsImage) return null;
    try {
      const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
      if (this.captureBlockedReason()) return null;
      const clip = await this.a.vision.captureRecentReplay({
        windowInfo: winInfo,
        visibleWindows,
        privacyMode: this.a.guardrails.isPrivacyMode(),
        modelAcceptsVideo: acceptsVideo,
        maxFrames: 4,
        ...(this.turnAnchor?.anchorAt ? { targetEndAt: this.turnAnchor.anchorAt } : {}),
        ...(this.turnAnchor?.bookmarkId ? { bookmarkId: this.turnAnchor.bookmarkId } : {}),
      });
      if (this.captureBlockedReason()) return null;
      if (clip.ok && clip.mode === 'video' && clip.videoBytes && acceptsVideo) {
        const text = `${captionPrefix}（约 ${clip.durationSec ?? cfg.videoDurationSec} 秒屏幕录像片段）。`;
        return {
          text,
          blobs: [{ bytes: clip.videoBytes, mime: clip.videoMime ?? 'video/webm', name: 'recent_screen.webm', fallbackText: text }],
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
    } catch (err) {
      console.warn('[environment] smart visual replay capture failed:', err instanceof Error ? err.message : String(err));
    }
    return null;
  }

  /** Static per config flags (no live watch lists or timestamps) so prompt caching stays hot. */
  envPromptVars(): Record<string, string> | null {
    const cfg = this.a.engine.policy.getConfig();
    const visCfg = this.a.vision.getConfig();
    const privacy = this.a.guardrails.isPrivacyMode();
    const smartActive = this.isSmartVisualSlotActive();
    const mainAcceptsImage = this.host?.modelFacts?.accepts?.('image/jpeg') !== false;
    const mainAcceptsVideo = this.host?.modelFacts?.accepts?.('video/webm') === true;
    this.lastPrefixPolicyKey = prefixPolicyKey(cfg, visCfg, privacy, smartActive, mainAcceptsImage, mainAcceptsVideo);
    if (!cfg.enabled || privacy) {
      return null;
    }

    const contextLines = ['## Environment Context', ''];
    if (cfg.foregroundInjection && cfg.trackWindows) {
      contextLines.push('- User messages and pet touches may include a factual `[当前前台]` and `[近期桌面轨迹]` note. Treat it as quiet situational awareness—do not narrate window titles mechanically.');
    } else if (cfg.foregroundInjection) {
      contextLines.push('- User messages and pet touches may include a factual `[当前前台]` note. Treat it as quiet situational awareness—do not narrate window titles mechanically.');
    }
    contextLines.push(
      cfg.trackWindows
        ? '- Call `desktop_get_timeline` when you want to check recent desktop activity or today\'s summary on demand.'
        : '- Call `desktop_get_timeline` when you want to check the current foreground window on demand.',
    );
    if (cfg.touchAttachVisual && visCfg.screenVisionEnabled) {
      contextLines.push('- Pet touches that wake you directly may include a current screen snapshot.');
    }

    let vision = '';
    if (visCfg.screenVisionEnabled && visCfg.rollingVideoEnabled) {
      vision = `\n- Prefer seeing the screen when window titles alone do not tell the story (e.g. during casual chat, proactive check-ins, or when the user talks about a game/video/task): use \`look_screen\` for the current frame and \`look_recent_video\` for recent replay (retains up to ${visCfg.videoRetentionSec}s; on user turns it defaults to when the user started speaking/typing, or pass \`secondsAgo\` to inspect another offset).`;
    } else if (visCfg.screenVisionEnabled) {
      vision = '\n- Prefer seeing the screen when window titles alone do not tell the story (e.g. during casual chat, proactive check-ins, or when the user talks about a game/video/task): use `look_screen` for the current frame.';
    } else if (visCfg.rollingVideoEnabled) {
      vision = `\n- Use \`look_recent_video\` when you want to see recent screen replay (retains up to ${visCfg.videoRetentionSec}s; on user turns it defaults to when the user started speaking/typing, or pass \`secondsAgo\` to inspect another offset).`;
    }
    const canSmartVisual = (visCfg.screenVisionEnabled && mainAcceptsImage)
      || (visCfg.rollingVideoEnabled && (mainAcceptsVideo || mainAcceptsImage));
    if (cfg.smartVisualAttachEnabled && smartActive && canSmartVisual) {
      const toolHint = visCfg.screenVisionEnabled ? '`look_screen`' : '`look_recent_video`';
      vision += `\n- User messages referencing the screen may already include a \`[当前屏幕画面]\` or \`[近期屏幕回放]\` attachment; use it directly instead of calling ${toolHint} again unless you need a fresh view.`;
    }

    const archive = visCfg.snapshotArchiveEnabled && this.a.snapshots
      ? '\n- Call `look_screen_archive` to review past archived screenshots by time range (`minutesAgo`, `startTime`, `endTime`), app/process, or window title. Use `mode: "list"` first to browse cheaply, then `mode: "frames"` with a `frameId` or narrow filter to inspect 1–6 frames.'
      : '';

    let watches = '';
    if (cfg.watchesEnabled) {
      const watchLines = [
        '### Desktop Event Watches',
        '',
        '- Use `desktop_watch_add` to subscribe to desktop events (app opened/closed, window focus/dwell, scene change, idle duration, user return) instead of guessing when to check back:',
        '  - Set `origin: "user_requested"` when the user explicitly asks you to watch or remind them.',
      ];
      if (cfg.allowSelfInitiatedWatches) {
        watchLines.push(
          '  - Set `origin: "self_initiated"` when you choose on your own to check in at a natural boundary (e.g. after a long focus block or game session ends). Self-initiated watches honor global quiet hours and cooldowns.',
          '  - Observe more, speak sparingly: when a `self_initiated` watch wakes you, decide whether speaking actually adds warmth; if not, call `end_turn` silently.',
        );
      } else {
        watchLines.push(
          '  - Self-initiated watches are currently disabled in Settings; create watches only when explicitly requested by the user (`origin: "user_requested"`).',
        );
      }
      if (cfg.maxPermanentWatches > 0) {
        watchLines.push(
          `  - Set \`permanent: true\` only for a few lasting user habits or favorite games/apps (limit: ${cfg.maxPermanentWatches}); use temporary TTL watches for one-off or short-term events.`,
        );
      }
      watchLines.push(
        '  - Set `delaySeconds` (e.g. 15–45s on `app_opened`) when an app or game needs time to finish opening its window before firing or capturing a screenshot.',
        '  - Always write an honest, clear `reason` (visible to the user in Settings), choose a sensible `ttlHours`, and inspect `desktop_watch_list` before creating duplicates.',
        cfg.watchAttachScreenshot && visCfg.screenVisionEnabled
          ? '  - Set `attachScreenshot: true` only when seeing the screen at trigger time genuinely helps.'
          : '  - Automatic screenshots on watch triggers are currently disabled in Settings.',
      );
      watches = `\n\n${watchLines.join('\n')}`;
    }

    return {
      'environment.context': contextLines.join('\n'),
      'environment.vision': vision,
      'environment.archive': archive,
      'environment.watches': watches,
    };
  }

  tools(): ToolDef[] {
    const cfg = this.a.engine.policy.getConfig();
    const visCfg = this.a.vision.getConfig();
    if (!cfg.enabled) return [];

    const out: ToolDef[] = [
      {
        ...DESKTOP_GET_TIMELINE_TOOL_DECL,
        handler: async () => {
          const cur = this.a.engine.policy.getConfig();
          if (!cur.enabled) return { text: 'Environment perception is disabled in Settings.', failed: true };
          if (this.a.guardrails.isPrivacyMode()) return 'Global privacy mode is enabled; desktop timeline is hidden.';
          const snap = this.a.engine.getSnapshot();
          const lines: string[] = [];
          const sceneName = SCENE_LABELS_ZH[snap.scene.scene];
          if (snap.scene.processName || snap.scene.title) {
            const label = snap.browser.isBrowser
              ? (cur.trackBrowserTitles && snap.browser.pageTitle
                  ? `${snap.browser.browserName} · "${snap.browser.pageTitle}"`
                  : (snap.browser.browserName || snap.scene.processName || 'Browser'))
              : [snap.scene.title, snap.scene.processName ? `(${snap.scene.processName})` : ''].filter(Boolean).join(' ');
            lines.push(`Current foreground: ${label} [scene: ${sceneName}]`);
          } else {
            lines.push(`Current scene: ${sceneName} (no visible window title)`);
          }
          if (cur.trackWindows && snap.timelineText) {
            lines.push(`Recent timeline (last ${cur.timelineWindowMinutes} min):\n${snap.timelineText}`);
          } else {
            lines.push('Recent timeline: no recorded sessions yet.');
          }
          if (snap.todayStats && snap.todayStats.totalTrackedSec >= 60) {
            const totalMin = Math.round(snap.todayStats.totalTrackedSec / 60);
            const deepMin = Math.round((snap.todayStats.sceneSec.deep_work ?? 0) / 60);
            const gameMin = Math.round((snap.todayStats.sceneSec.entertainment_game ?? 0) / 60);
            const casualMin = Math.round((snap.todayStats.sceneSec.casual ?? 0) / 60);
            lines.push(`Today tracked: ${totalMin}m total (focus ${deepMin}m, game/entertainment ${gameMin}m, casual ${casualMin}m).`);
          }
          return lines.join('\n');
        },
      },
    ];

    if (visCfg.screenVisionEnabled) {
      out.push({
        ...LOOK_SCREEN_TOOL_DECL,
        handler: async () => {
          const blockedBefore = this.captureBlockedReason();
          if (blockedBefore) return { text: blockedBefore, failed: true };
          const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
          const blockedMid = this.captureBlockedReason();
          if (blockedMid) return { text: blockedMid, failed: true };
          const res = await this.a.vision.captureScreen(winInfo, this.a.guardrails.isPrivacyMode(), visibleWindows);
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

    if (visCfg.rollingVideoEnabled) {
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
          const curVis = this.a.vision.getConfig();
          const now = Date.now();
          const rawSecondsAgo = typeof args.secondsAgo === 'number' && Number.isFinite(args.secondsAgo)
            ? Math.max(0, Math.min(curVis.videoRetentionSec, args.secondsAgo))
            : undefined;
          let targetEndAt: number | undefined;
          let bookmarkId: string | undefined;
          let anchorNote = '';
          if (rawSecondsAgo !== undefined) {
            targetEndAt = now - rawSecondsAgo * 1000;
            anchorNote = rawSecondsAgo === 0 ? '实时最新' : `回溯至约 ${Math.round(rawSecondsAgo)} 秒前`;
          } else if (this.turnAnchor && now - this.turnAnchor.anchorAt <= 180_000) {
            targetEndAt = Math.min(now, this.turnAnchor.anchorAt + 3_000);
            bookmarkId = this.turnAnchor.bookmarkId;
            anchorNote = '已自动对齐至用户发言时刻';
          }
          const res = await this.a.vision.captureRecentReplay({
            windowInfo: winInfo,
            privacyMode: this.a.guardrails.isPrivacyMode(),
            modelAcceptsVideo: acceptsVideo,
            maxFrames,
            targetEndAt,
            bookmarkId,
            visibleWindows,
          });
          const blockedAfter = this.captureBlockedReason();
          if (blockedAfter) return { text: blockedAfter, failed: true };
          if (!res.ok) {
            return { text: res.error ?? '未能获取最近录屏回放', failed: true };
          }
          const afterNow = Date.now();
          const startAgo = typeof res.clipStartAt === 'number' ? Math.max(0, Math.round((afterNow - res.clipStartAt) / 1000)) : null;
          const endAgo = typeof res.clipEndAt === 'number' ? Math.max(0, Math.round((afterNow - res.clipEndAt) / 1000)) : null;
          const spanLabel = startAgo !== null && endAgo !== null
            ? (endAgo <= 1 ? `距今 ${startAgo} 秒前至刚刚` : `距今 ${startAgo} 秒前至 ${endAgo} 秒前`)
            : `最近约 ${res.durationSec ?? 15} 秒`;
          const historyNote = typeof res.historySpanSec === 'number' && res.historySpanSec > 0
            ? `；当前缓冲可回溯约 ${res.historySpanSec} 秒，可用 secondsAgo 查看更早或更近画面`
            : '';
          const fg = [winInfo.title, winInfo.processName ? `(${winInfo.processName})` : ''].filter(Boolean).join(' ');
          const metaParts = [anchorNote, fg ? `前台：${fg}` : ''].filter(Boolean).join('；');
          if (res.mode === 'video' && res.videoBytes) {
            const text = `已附加屏幕视频回放（${spanLabel}${metaParts ? `，${metaParts}` : ''}${historyNote}）。`;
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
          const text = `当前模型不支持直接传入视频，已自动抽取 ${frames.length} 张连续关键帧（${spanLabel}，时间轴：${timeline}${metaParts ? `；${metaParts}` : ''}${historyNote}）。`;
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

    if (visCfg.snapshotArchiveEnabled && this.a.snapshots) {
      out.push({
        ...LOOK_SCREEN_ARCHIVE_TOOL_DECL,
        handler: async (args) => {
          const blocked = this.captureBlockedReason();
          if (blocked) return { text: blocked, failed: true };
          const cur = this.a.engine.policy.getConfig();
          const curVis = this.a.vision.getConfig();
          if (!curVis.snapshotArchiveEnabled) {
            return { text: 'Scheduled screen snapshot archive is disabled in Settings.', failed: true };
          }
          const nowMs = Date.now();
          const mode = args.mode === 'list' ? 'list' : 'frames';
          const frameId = typeof args.frameId === 'string' && args.frameId.trim() ? args.frameId.trim() : undefined;
          const minutesAgo = typeof args.minutesAgo === 'number' && Number.isFinite(args.minutesAgo)
            ? Math.max(1, Math.min(1440, Math.round(args.minutesAgo)))
            : undefined;
          const rawStart = typeof args.startTime === 'string' ? args.startTime.trim() : '';
          const rawEnd = typeof args.endTime === 'string' ? args.endTime.trim() : '';
          const startTimeMs = rawStart ? parseTimeFilter(rawStart, nowMs) : undefined;
          const endTimeMs = rawEnd ? parseTimeFilter(rawEnd, nowMs) : undefined;
          if (rawStart && startTimeMs === undefined) {
            return { text: `Invalid startTime "${rawStart}". Use ISO timestamp or HH:mm.`, failed: true };
          }
          if (rawEnd && endTimeMs === undefined) {
            return { text: `Invalid endTime "${rawEnd}". Use ISO timestamp or HH:mm.`, failed: true };
          }
          const matched = this.a.snapshots!.query({
            minutesAgo,
            startTimeMs,
            endTimeMs,
            processPattern: typeof args.processPattern === 'string' ? args.processPattern : undefined,
            titlePattern: typeof args.titlePattern === 'string' ? args.titlePattern : undefined,
            sensitivePatterns: cur.sensitivePatterns,
            trackBrowserTitles: cur.trackBrowserTitles,
            nowMs,
          });
          if (matched.length === 0) return 'No archived screenshots matched the filter.';

          const formatEntryLine = (e: (typeof matched)[number]) => {
            const label = e.browserPageTitle
              ? `${e.appLabel} · "${e.browserPageTitle}"`
              : [e.appLabel, e.title && e.title !== e.appLabel ? `· ${e.title}` : ''].filter(Boolean).join(' ');
            return `- [${e.id}] ${formatSnapTime(e.ts)} | ${label} (${SCENE_LABELS_ZH[e.scene]}, ${e.width}×${e.height})`;
          };

          if (mode === 'list') {
            const limit = typeof args.maxFrames === 'number' && Number.isFinite(args.maxFrames)
              ? Math.max(1, Math.min(40, Math.round(args.maxFrames)))
              : 20;
            const slice = matched.slice(-limit);
            return `Matched ${matched.length} snapshot(s) (showing latest ${slice.length}):\n${slice.map(formatEntryLine).join('\n')}`;
          }

          if (this.host?.modelFacts.accepts('image/jpeg') === false) {
            const slice = matched.slice(-10);
            return `Current model does not accept images; showing matching snapshot index (${matched.length} total):\n${slice.map(formatEntryLine).join('\n')}`;
          }

          const frameLimit = typeof args.maxFrames === 'number' && Number.isFinite(args.maxFrames)
            ? Math.max(1, Math.min(6, Math.round(args.maxFrames)))
            : 4;
          const loaded = this.a.snapshots!.loadFrames(matched, frameLimit, frameId);
          if (loaded.length === 0) {
            return { text: frameId ? `Snapshot ${frameId} not found.` : 'Matching snapshot files are no longer available.', failed: true };
          }
          const header = `Loaded ${loaded.length} archived screenshot(s) (from ${matched.length} matched):`;
          const lines = loaded.map((f) => formatEntryLine(f.entry));
          return {
            text: `${header}\n${lines.join('\n')}`,
            blobs: loaded.map((f, i) => ({
              bytes: f.bytes,
              mime: 'image/jpeg',
              name: `archive-${i + 1}-${f.entry.id}.jpg`,
              fallbackText: formatEntryLine(f.entry),
            })),
          };
        },
      });
    }

    if (cfg.watchesEnabled) {
      out.push(
        {
          ...DESKTOP_WATCH_ADD_TOOL_DECL,
          handler: async (args) => {
            try {
              const cur = this.a.engine.policy.getConfig();
              if (!cur.enabled) return { text: 'Environment perception is disabled in Settings.', failed: true };
              const kind = typeof args.kind === 'string' ? args.kind.trim() as DesktopWatchKind : '' as DesktopWatchKind;
              const origin: DesktopWatchOrigin = args.origin === 'user_requested' ? 'user_requested' : 'self_initiated';
              const match: CreateWatchInput['match'] = {};
              if (typeof args.processPattern === 'string' && args.processPattern.trim()) match.processPattern = args.processPattern.trim();
              if (typeof args.titlePattern === 'string' && args.titlePattern.trim()) match.titlePattern = args.titlePattern.trim();
              if (typeof args.scene === 'string' && SCENE_VALUES.includes(args.scene as ActivityScene)) match.scene = args.scene as ActivityScene;
              if (typeof args.fromScene === 'string' && SCENE_VALUES.includes(args.fromScene as ActivityScene)) match.fromScene = args.fromScene as ActivityScene;
              if (typeof args.dwellSeconds === 'number' && Number.isFinite(args.dwellSeconds)) match.dwellSeconds = args.dwellSeconds;

              const input: CreateWatchInput = {
                kind,
                origin,
                match,
                reason: typeof args.reason === 'string' ? args.reason : '',
                ...(typeof args.once === 'boolean' ? { once: args.once } : {}),
                ...(args.permanent === true ? { permanent: true } : {}),
                ...(typeof args.delaySeconds === 'number' && Number.isFinite(args.delaySeconds) ? { delaySeconds: args.delaySeconds } : {}),
                attachScreenshot: args.attachScreenshot === true,
                ...(typeof args.ttlHours === 'number' && Number.isFinite(args.ttlHours) ? { ttlHours: args.ttlHours } : {}),
                ...(typeof args.cooldownSec === 'number' && Number.isFinite(args.cooldownSec) ? { cooldownSec: args.cooldownSec } : {}),
              };
              const watch = await this.a.engine.watches.saveCreateWatch(input, this.a.engine.policy.getConfig());
              const ttlNote = watch.permanent || watch.expiresAt === null
                ? 'permanent'
                : `expires in ${Math.max(1, Math.round((watch.expiresAt - Date.now()) / 60_000))}m`;
              const delayNote = (watch.delaySeconds ?? 0) > 0 ? `, delay=${watch.delaySeconds}s` : '';
              const shotNote = watch.attachScreenshot ? ', screenshot=on' : '';
              return `Watch created: [${watch.id}] (${watch.origin}) ${formatWatchCondition(watch)}, ${ttlNote}${watch.once ? ', once' : ', repeat'}${delayNote}${shotNote}. Reason: ${watch.reason}`;
            } catch (err) {
              return { text: err instanceof Error ? err.message : String(err), failed: true };
            }
          },
        },
        {
          ...DESKTOP_WATCH_LIST_TOOL_DECL,
          handler: async () => {
            if (!this.a.engine.policy.getConfig().enabled) return { text: 'Environment perception is disabled in Settings.', failed: true };
            const list = this.a.engine.watches.listWatches();
            if (list.length === 0) return 'No active desktop watches.';
            const now = Date.now();
            return list.map((w) => {
              const ttlLabel = w.permanent || w.expiresAt === null
                ? 'permanent'
                : `expires in ${Math.max(0, Math.round((w.expiresAt - now) / 60_000))}m`;
              const delay = (w.delaySeconds ?? 0) > 0 ? `, delay=${w.delaySeconds}s` : '';
              const shot = w.attachScreenshot ? ', screenshot' : '';
              return `- [${w.id}] (${w.origin}${w.once ? ', once' : ', repeat'}${delay}${shot}) ${formatWatchCondition(w)} | ${ttlLabel} | fired ${w.triggeredCount}x | reason: ${w.reason}`;
            }).join('\n');
          },
        },
        {
          ...DESKTOP_WATCH_CANCEL_TOOL_DECL,
          handler: async (args) => {
            try {
              if (!this.a.engine.policy.getConfig().enabled) return { text: 'Environment perception is disabled in Settings.', failed: true };
              if (args.all === true) {
                const count = await this.a.engine.watches.saveClearAll();
                return `Cancelled ${count} active watch(es).`;
              }
              const id = typeof args.id === 'string' ? args.id.trim() : '';
              if (!id) return { text: 'Provide watch id or set all: true.', failed: true };
              const ok = await this.a.engine.watches.saveCancelWatch(id);
              if (!ok) return { text: `Watch ${id} not found.`, failed: true };
              return `Cancelled watch ${id}.`;
            } catch (err) {
              return { text: err instanceof Error ? err.message : String(err), failed: true };
            }
          },
        },
      );
    }

    return out;
  }

  private canTriggerWatch(watch: DesktopWatch): boolean {
    if (!this.running || !this.host) return false;
    const cfg = this.a.engine.policy.getConfig();
    if (!cfg.enabled || this.a.guardrails.isPrivacyMode()) return false;

    const origin = watch.origin;
    if (origin === 'self_initiated') {
      if (!cfg.allowSelfInitiatedWatches) return false;
      if (!this.loopIdle) return false;
      if (this.a.guardrails.isQuietHours()) return false;
      if (this.a.isVoiceActive?.() === true) return false;
      if (this.a.canDeliverWatch && !this.a.canDeliverWatch('self_initiated')) return false;
      return true;
    }
    if (this.a.canDeliverWatch && !this.a.canDeliverWatch('user_requested')) return false;
    return true;
  }

  handleWatchTrigger(trigger: DesktopWatchTrigger): void {
    if (!this.canTriggerWatch(trigger.watch) || !this.host) return;
    const cfg = this.a.engine.policy.getConfig();
    const origin = trigger.watch.origin;

    const wantShot = trigger.attachScreenshot
      && cfg.watchAttachScreenshot
      && this.isScreenshotAvailable();

    this.host.pushDeferred({
      type: DESKTOP_WATCH_EVENT_TYPE,
      origin: 'internal',
      meta: {
        watchId: trigger.watch.id,
        origin,
        attachScreenshot: wantShot,
      },
      render: () => {
        const freshCfg = this.a.engine.policy.getConfig();
        if (!this.running || !freshCfg.enabled || this.a.guardrails.isPrivacyMode() || !freshCfg.watchesEnabled) return null;
        if (origin === 'self_initiated' && (!freshCfg.allowSelfInitiatedWatches || this.a.guardrails.isQuietHours())) return null;
        if (isSensitiveWindow(trigger.windowInfo, freshCfg.sensitivePatterns) !== null) return null;
        if (trigger.eventWindowInfo && isSensitiveWindow(trigger.eventWindowInfo, freshCfg.sensitivePatterns) !== null) return null;
        const originLabel = origin === 'user_requested' ? '用户委托' : '你自主订阅';
        const targetWin = trigger.eventWindowInfo ?? trigger.windowInfo;
        const trigBrowser = parseBrowserTitle(targetWin.processName, targetWin.title);
        const safeSummary = !freshCfg.trackBrowserTitles && trigBrowser.isBrowser
          ? `${origin === 'user_requested' ? '委托' : '关注'}事件已触发（${trigBrowser.browserName ?? '浏览器'}，网页标题已按当前设置隐藏）`
          : trigger.summary;
        const lines = [
          `[桌面事件订阅触发 · ${originLabel}] ${safeSummary}`,
          `原订阅原因：${trigger.watch.reason}`,
        ];
        if (freshCfg.trackWindows) {
          const timeline = this.a.engine.timeline.formatRecentTimeline({
            windowMinutes: freshCfg.timelineWindowMinutes,
            maxEntries: freshCfg.maxTimelineEntries,
            sensitivePatterns: freshCfg.sensitivePatterns,
            trackBrowserTitles: freshCfg.trackBrowserTitles,
          });
          if (timeline) lines.push(`近期桌面轨迹：\n${timeline}`);
        }
        const guidance = origin === 'user_requested'
          ? readPromptFile(this.a.deployDir, this.id, 'watch-user.md', WATCH_USER_PROMPT_PATH)
          : readPromptFile(this.a.deployDir, this.id, 'watch-self.md', WATCH_SELF_PROMPT_PATH);
        if (guidance) lines.push(guidance);
        return lines.join('\n');
      },
    }, { trigger: 'flush' });
  }

  async handleDelivery(
    events: readonly EventEnvelope[],
    injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void,
  ): Promise<void> {
    if (!this.running || events.length === 0) return;

    let sawTouch = false;
    let sawUserInput = false;
    let voiceSpeechCount = 0;
    let earliestInputTs: number | null = null;
    let wantWatchShot = false;

    for (const ev of events) {
      if (ev.type === 'desktop-pet.touch') {
        sawTouch = true;
      } else if (
        ev.type === 'desktop-pet.message'
        || ev.type === 'desktop-pet.speech'
        || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true)
      ) {
        sawUserInput = true;
        if (ev.type === 'desktop-pet.speech') voiceSpeechCount += 1;
        const parsedTs = typeof ev.ts === 'string' ? Date.parse(ev.ts) : NaN;
        if (Number.isFinite(parsedTs) && (earliestInputTs === null || parsedTs < earliestInputTs)) {
          earliestInputTs = parsedTs;
        }
      } else if (ev.type === DESKTOP_WATCH_EVENT_TYPE) {
        if (ev.meta?.attachScreenshot === true) wantWatchShot = true;
      }
    }

    const cfg = this.a.engine.policy.getConfig();
    if (!cfg.enabled || this.a.guardrails.isPrivacyMode()) return;

    const now = Date.now();
    if (sawUserInput) {
      let anchorAt: number;
      if (voiceSpeechCount > 0) {
        this.pendingSpeechStarts = this.pendingSpeechStarts.filter((t) => now - t <= 60_000);
        const queued = this.pendingSpeechStarts.shift();
        for (let i = 1; i < voiceSpeechCount && this.pendingSpeechStarts.length > 0; i++) {
          this.pendingSpeechStarts.shift();
        }
        if (queued !== undefined) {
          anchorAt = queued;
        } else if (earliestInputTs !== null) {
          anchorAt = Math.max(now - 60_000, Math.min(now, earliestInputTs));
        } else {
          anchorAt = now;
        }
      } else {
        // Non-speech user turn supersedes any cancelled/pending voice utterance start
        this.pendingSpeechStarts = [];
        anchorAt = earliestInputTs !== null
          ? Math.max(now - 60_000, Math.min(now, earliestInputTs))
          : now;
      }
      const bookmarkId = `turn_${++this.bookmarkSeq}`;
      this.turnAnchor = { anchorAt, bookmarkId };
      if (this.a.vision.getConfig().rollingVideoEnabled) {
        this.a.vision.pinBookmark(bookmarkId, anchorAt, 180_000);
      }
    } else if (!sawTouch && !this.turnAnchor) {
      this.expirePendingSpeech(now, 15_000, this.a.isVoiceActive?.() === true);
      if (this.pendingSpeechStarts.length === 0) {
        this.a.vision.clearBookmark();
      }
    }

    if (sawTouch || sawUserInput) {
      if (cfg.foregroundInjection) {
        const ctxText = this.a.engine.formatDeliveryContext();
        if (ctxText) injectInternal(ctxText, 'foreground_context');
      }
      const mainAcceptsImage = this.host?.modelFacts?.accepts?.('image/jpeg') !== false;
      const mainAcceptsVideo = this.host?.modelFacts?.accepts?.('video/webm') === true;
      const visCfgForAttach = this.a.vision.getConfig();
      const canSmartAttach = (this.isScreenshotAvailable() && mainAcceptsImage)
        || (this.running && this.a.vision.isWorldEnabled() && cfg.enabled && visCfgForAttach.rollingVideoEnabled && (mainAcceptsVideo || mainAcceptsImage));
      if (
        sawUserInput
        && cfg.smartVisualAttachEnabled
        && canSmartAttach
        && this.isSmartVisualSlotActive()
      ) {
        try {
          const userLines = events
            .filter((ev) => ev.type === 'desktop-pet.message' || ev.type === 'desktop-pet.speech' || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true))
            .map((ev) => (typeof ev.text === 'string' ? ev.text.trim() : ''))
            .filter(Boolean);
          const recent = this.a.readRecentDialogue?.(4) ?? [];
          const fg = this.a.engine.policy.getConfig().trackWindows ? this.a.engine.readSanitizedForegroundWindow(true) : null;
          const promptText = [
            recent.length > 0 ? `Recent dialogue:\n${recent.join('\n')}` : '',
            fg?.processName || fg?.title ? `Foreground: ${fg.processName ?? ''} ${fg.title ?? ''}`.trim() : '',
            userLines.length > 0 ? `Latest user message:\n${userLines.join('\n')}` : '',
          ].filter(Boolean).join('\n\n');
          if (promptText) {
            const decided = await this.a.client!.decide({
              slot: 'environment.visualAttach',
              input: [{ type: 'text', text: promptText }],
              questions: {
                visual_need: {
                  type: 'choice',
                  instructions: 'Does answering the latest user message benefit from seeing the user\'s screen or recent screen replay?',
                  criteria: {
                    none: 'Casual chat or question unrelated to what is on screen.',
                    screenshot: 'Refers to what is currently shown on screen (UI, error, code, page, image).',
                    recent_video: 'Refers to something that just happened over the last few seconds (play, death, glitch, animation, clip).',
                  },
                },
              },
              timeoutMs: 3_000,
            });
            const afterDecCfg = this.a.engine.policy.getConfig();
            const ans = decided?.answers.visual_need;
            if (
              this.running
              && afterDecCfg.enabled
              && !this.a.guardrails.isPrivacyMode()
              && afterDecCfg.smartVisualAttachEnabled
              && ans?.type === 'choice'
              && ans.confidence >= 0.55
            ) {
              let attachment: { text: string; blobs: BlobInput[] } | null = null;
              if (ans.choice === 'recent_video') {
                attachment = await this.captureRecentReplayAttachment('[近期屏幕回放] 已随本次对话自动附带');
                if (!attachment && mainAcceptsImage && this.isScreenshotAvailable()) {
                  attachment = await this.captureDirectScreenshot('[当前屏幕画面] 已随本次对话自动附带当前屏幕截图');
                }
              } else if (ans.choice === 'screenshot') {
                if (mainAcceptsImage && this.isScreenshotAvailable()) {
                  attachment = await this.captureDirectScreenshot('[当前屏幕画面] 已随本次对话自动附带当前屏幕截图');
                } else if (this.a.vision.getConfig().rollingVideoEnabled && (mainAcceptsVideo || mainAcceptsImage)) {
                  attachment = await this.captureRecentReplayAttachment('[近期屏幕回放] 已随本次对话自动附带');
                }
              }
              const postCfg = this.a.engine.policy.getConfig();
              if (
                this.running
                && postCfg.enabled
                && !this.a.guardrails.isPrivacyMode()
                && postCfg.smartVisualAttachEnabled
                && attachment
                && attachment.blobs.length > 0
              ) {
                injectInternal(attachment.text, 'smart_visual', attachment.blobs);
              }
            }
          }
        } catch (err) {
          console.warn('[environment] smart visual attach failed:', err instanceof Error ? err.message : String(err));
        }
      }
      if (sawTouch && !sawUserInput && cfg.touchAttachVisual && this.isScreenshotAvailable()) {
        try {
          const shot = await this.captureDirectScreenshot('[当前屏幕画面] 已附带互动时的当前屏幕截图');
          const afterCfg = this.a.engine.policy.getConfig();
          if (this.running && afterCfg.enabled && !this.a.guardrails.isPrivacyMode() && afterCfg.touchAttachVisual && shot && shot.blobs.length > 0) {
            injectInternal(shot.text, 'touch_visual', shot.blobs);
          }
        } catch (err) {
          console.warn('[environment] touch screenshot failed:', err instanceof Error ? err.message : String(err));
        }
      }
    }

    if (wantWatchShot && cfg.watchAttachScreenshot && this.isScreenshotAvailable()) {
      try {
        const shot = await this.captureDirectScreenshot('[订阅触发画面] 已附带事件触发时的当前屏幕截图');
        const afterCfg = this.a.engine.policy.getConfig();
        if (this.running && afterCfg.enabled && !this.a.guardrails.isPrivacyMode() && afterCfg.watchAttachScreenshot && shot && shot.blobs.length > 0) {
          injectInternal(shot.text, 'watch_visual', shot.blobs);
        }
      } catch (err) {
        console.warn('[environment] watch screenshot failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  private buildStatus() {
    this.syncRecorder();
    const snap = this.a.engine.getSnapshot();
    const vision = this.a.vision.getStatus();
    return {
      ...snap,
      ...(this.running ? {} : { recentSessions: [], timelineText: null }),
      guardrails: this.a.guardrails.getSnapshot(),
      vision: {
        ...vision,
        modelAcceptsVideo: this.host?.modelFacts.accepts('video/webm') === true,
      },
      snapshotArchive: this.a.snapshots?.getStats() ?? null,
      worldRunning: this.running && this.a.vision.isWorldEnabled(),
      pendingHabitDate: this.a.engine.timeline.getPendingHabitDigestDate(),
      lastDigestDate: this.a.engine.timeline.getLastDigestDate(),
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = ENVIRONMENT_UI_TEXT[language] ?? ENVIRONMENT_UI_TEXT.en;
    const isZh = language === 'zh' || language === 'zh-Hant';
    return {
      label: ui.label,
      promptDocs: [
        {
          key: 'environment.envPrompt',
          title: ui.envTitle,
          description: ui.envDesc,
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            {
              name: 'environment.context',
              description: isZh ? '窗口/轨迹注入与时间线工具说明（随开关动态生成）。' : 'Context injection & timeline tool guidance.',
              multiline: true,
            },
            {
              name: 'environment.vision',
              description: isZh ? '按需截屏与环形录屏说明（按实际开启项生成）。' : 'Live screenshot & rolling video tool guidance.',
              multiline: true,
            },
            {
              name: 'environment.archive',
              description: isZh ? '定时截图留档检索说明（开启留档时生成）。' : 'Periodic snapshot archive query guidance.',
              multiline: true,
            },
            {
              name: 'environment.watches',
              description: isZh ? '桌面事件订阅工具与限制说明（开启订阅时生成）。' : 'Desktop event watch tool guidance.',
              multiline: true,
            },
          ],
        },
        {
          key: 'environment.prompt.watchUser',
          title: isZh ? '触发提示：用户委托订阅' : 'Watch trigger: user requested',
          description: isZh ? '用户委托的桌面事件订阅触发时附带的提示。' : 'Guidance appended when a user-requested watch triggers.',
          ...resolvePromptFile(this.a.deployDir, this.id, 'watch-user.md', WATCH_USER_PROMPT_PATH),
        },
        {
          key: 'environment.prompt.watchSelf',
          title: isZh ? '触发提示：自主订阅' : 'Watch trigger: self initiated',
          description: isZh ? 'Coo 自主设置的桌面事件订阅触发时附带的提示。' : 'Guidance appended when a self-initiated watch triggers.',
          ...resolvePromptFile(this.a.deployDir, this.id, 'watch-self.md', WATCH_SELF_PROMPT_PATH),
        },
      ],
      panels: [
        { id: 'environment', title: ui.title, getMethods: ['status', 'modelSlots'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'environment') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.buildStatus();
        if (method === 'savePolicy') {
          const patch = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Partial<DesktopContextConfig>;
          const next = await this.a.engine.policy.save(patch);
          if (!next.enabled) {
            this.clearReplayAnchor(true);
            this.a.vision.clearVisualPulse();
            this.a.engine.onPrivacyChanged();
          }
          this.syncRecorder();
          const nextKey = prefixPolicyKey(
            next,
            this.a.vision.getConfig(),
            this.a.guardrails.isPrivacyMode(),
            this.isSmartVisualSlotActive(),
          );
          if (this.running) {
            if (this.lastPrefixPolicyKey !== null && nextKey !== this.lastPrefixPolicyKey) {
              this.lastPrefixPolicyKey = nextKey;
              void this.a.reloadPrefix().catch((err) => {
                console.warn('[environment] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
              });
            } else {
              this.lastPrefixPolicyKey = nextKey;
            }
          }
          return this.buildStatus();
        }
        if (method === 'saveVision') {
          const patch = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Partial<ScreenVisionConfig>;
          const { config: nextVis, toolsChanged } = await this.a.vision.saveConfig(patch);
          if (patch.snapshotMaxCount !== undefined && this.a.snapshots) {
            await this.a.snapshots.pruneToCount(nextVis.snapshotMaxCount);
          }
          if (!nextVis.rollingVideoEnabled) {
            this.clearReplayAnchor(true);
          }
          if (!nextVis.screenVisionEnabled) {
            this.a.vision.clearVisualPulse();
          }
          this.syncRecorder();
          const nextKey = prefixPolicyKey(
            this.a.engine.policy.getConfig(),
            nextVis,
            this.a.guardrails.isPrivacyMode(),
            this.isSmartVisualSlotActive(),
          );
          if (this.running && (toolsChanged || (this.lastPrefixPolicyKey !== null && nextKey !== this.lastPrefixPolicyKey))) {
            this.lastPrefixPolicyKey = nextKey;
            void this.a.reloadPrefix().catch((err) => {
              console.warn('[environment] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
            });
          } else if (this.running) {
            this.lastPrefixPolicyKey = nextKey;
          }
          return this.buildStatus();
        }
        if (method === 'clearSnapshots') {
          this.snapshotClearEpoch += 1;
          if (this.a.snapshots) await this.a.snapshots.clearAll();
          return this.buildStatus();
        }
        if (method === 'testShot') {
          const blockedBefore = this.captureBlockedReason();
          if (blockedBefore) return { ok: false, bytes: 0, error: blockedBefore };
          const { winInfo, visibleWindows } = await this.readCaptureWindows(false);
          const blockedMid = this.captureBlockedReason();
          if (blockedMid) return { ok: false, bytes: 0, error: blockedMid };
          const res = await this.a.vision.captureScreen(winInfo, this.a.guardrails.isPrivacyMode(), visibleWindows);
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
            privacyMode: this.a.guardrails.isPrivacyMode(),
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
        if (method === 'cancelWatch') {
          await this.a.engine.watches.saveCancelWatch(String(args[0] ?? ''));
          return this.buildStatus();
        }
        if (method === 'clearWatches') {
          await this.a.engine.watches.saveClearAll();
          return this.buildStatus();
        }
        if (method === 'createWatch') {
          const input = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as CreateWatchInput;
          const watch = await this.a.engine.watches.saveCreateWatch(input, this.a.engine.policy.getConfig());
          return { watch, status: this.buildStatus() };
        }
        if (method === 'modelSlots') return this.a.modelSlots?.get() ?? null;
        if (method === 'bindModelSlot') {
          if (!this.a.modelSlots) throw new Error('模型槽位未就绪');
          const arg = (args[0] ?? {}) as { slot?: string; profileId?: string | null };
          const res = await this.a.modelSlots.bind(String(arg.slot ?? '') as ModelSlotId, typeof arg.profileId === 'string' ? arg.profileId : null);
          const nextKey = prefixPolicyKey(
            this.a.engine.policy.getConfig(),
            this.a.vision.getConfig(),
            this.a.guardrails.isPrivacyMode(),
            this.isSmartVisualSlotActive(),
          );
          if (this.running && this.lastPrefixPolicyKey !== null && nextKey !== this.lastPrefixPolicyKey) {
            this.lastPrefixPolicyKey = nextKey;
            void this.a.reloadPrefix().catch(() => {});
          }
          return res;
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(host: WorldHost): Promise<void> {
    if (this.running) {
      this.host = host;
      this.syncRecorder();
      return;
    }
    this.host = host;
    this.running = true;
    this.a.vision.setWorldEnabled(true);
    this.lastPrefixPolicyKey = prefixPolicyKey(
      this.a.engine.policy.getConfig(),
      this.a.vision.getConfig(),
      this.a.guardrails.isPrivacyMode(),
      this.isSmartVisualSlotActive(),
    );
    // Subscribe listener and delivery gate BEFORE engine.start() because start() executes tick 1 synchronously.
    this.unsubWatch?.();
    this.unsubWatch = this.a.engine.onWatchTriggered((trigger) => this.handleWatchTrigger(trigger));
    this.a.engine.setWatchDeliveryGate((watch) => this.canTriggerWatch(watch));
    this.a.engine.start();
    this.syncRecorder();
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => {
      if (!this.running) return;
      const voiceActive = this.a.isVoiceActive?.() === true;
      if (!this.prevVoiceActive && voiceActive) {
        this.markUserSpeechStart();
      }
      this.prevVoiceActive = voiceActive;
      this.expirePendingSpeech(Date.now(), 30_000, voiceActive);
      this.syncRecorder();
      void this.maybeCaptureArchiveSnapshot();
    }, 1_000);
    this.syncTimer.unref?.();
    this.a.onActiveChange?.(this);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.loopIdle = true;
    this.prevVoiceActive = false;
    this.clearReplayAnchor(true);
    this.a.engine.setWatchDeliveryGate(null);
    this.unsubWatch?.();
    this.unsubWatch = null;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    this.a.onActiveChange?.(null);
    this.host = null;
    this.a.vision.setWorldEnabled(false);
    this.a.engine.stop();
    await Promise.all([this.a.engine.flush(), this.a.vision.flush(), this.a.snapshots?.flush()]);
  }
}

const ENVIRONMENT_UI_TEXT: Readonly<Record<Language, {
  label: string;
  title: string;
  envTitle: string;
  envDesc: string;
}>> = {
  zh: {
    label: '环境感知',
    title: '环境感知',
    envTitle: '环境感知与事件订阅说明',
    envDesc: '说明近期桌面轨迹、屏幕视觉与自主事件订阅工具的使用原则。',
  },
  'zh-Hant': {
    label: '環境感知',
    title: '環境感知',
    envTitle: 'Environment prompt',
    envDesc: 'Guidance for desktop timeline, vision, and event watches.',
  },
  en: {
    label: 'Environment',
    title: 'Environment',
    envTitle: 'Environment prompt',
    envDesc: 'Guidance for desktop timeline, vision, and event watches.',
  },
  ja: { label: 'Environment', title: 'Environment', envTitle: 'Environment prompt', envDesc: 'Guidance for desktop timeline, vision, and event watches.' },
  ko: { label: 'Environment', title: 'Environment', envTitle: 'Environment prompt', envDesc: 'Guidance for desktop timeline, vision, and event watches.' },
  fr: { label: 'Environment', title: 'Environment', envTitle: 'Environment prompt', envDesc: 'Guidance for desktop timeline, vision, and event watches.' },
  de: { label: 'Environment', title: 'Environment', envTitle: 'Environment prompt', envDesc: 'Guidance for desktop timeline, vision, and event watches.' },
  'es-419': { label: 'Environment', title: 'Environment', envTitle: 'Environment prompt', envDesc: 'Guidance for desktop timeline, vision, and event watches.' },
  'pt-BR': { label: 'Environment', title: 'Environment', envTitle: 'Environment prompt', envDesc: 'Guidance for desktop timeline, vision, and event watches.' },
  it: { label: 'Environment', title: 'Environment', envTitle: 'Environment prompt', envDesc: 'Guidance for desktop timeline, vision, and event watches.' },
  ru: { label: 'Environment', title: 'Environment', envTitle: 'Environment prompt', envDesc: 'Guidance for desktop timeline, vision, and event watches.' },
};

const DESCRIBE: WorldDescribe = {
  tools: describeTools(
    [
      LOOK_SCREEN_TOOL_DECL,
      LOOK_RECENT_VIDEO_TOOL_DECL,
      LOOK_SCREEN_ARCHIVE_TOOL_DECL,
      DESKTOP_WATCH_ADD_TOOL_DECL,
      DESKTOP_WATCH_LIST_TOOL_DECL,
      DESKTOP_WATCH_CANCEL_TOOL_DECL,
      DESKTOP_GET_TIMELINE_TOOL_DECL,
    ],
    {
      look_screen: {
        zh: '只读截取当前屏幕画面并附带前台应用与窗口标题（与键鼠操控权限完全独立）。',
        en: 'Capture a read-only screenshot of the current screen with foreground window info.',
      },
      look_recent_video: {
        zh: '从内存环形录屏缓存提取最近若干秒的视频片段（不支持视频的模型自动降级为连续关键帧）。',
        en: 'Fetch recent screen replay clip from rolling memory video buffer (with automatic keyframe fallback).',
      },
      look_screen_archive: {
        zh: '按时间范围、应用名或窗口标题检索已落盘的定时截图留档（返回索引清单或单帧/序列画面）。',
        en: 'Query archived periodic screenshots on disk by time range, app, or window title.',
      },
      desktop_watch_add: {
        zh: '订阅一个桌面事件（打开/关闭应用、切换/停留窗口、场景变化、空闲或归来），满足条件时唤醒 Coo。',
        en: 'Subscribe to a local desktop event condition to wake Coo when triggered.',
      },
      desktop_watch_list: {
        zh: '查看当前所有活跃的桌面事件订阅及其原因和剩余有效期。',
        en: 'List active desktop event watches and their metadata.',
      },
      desktop_watch_cancel: {
        zh: '取消指定的桌面事件订阅，或清空全部订阅。',
        en: 'Cancel one or all active desktop event watches.',
      },
      desktop_get_timeline: {
        zh: '按需读取当前前台应用/网页标题、近期活动轨迹和今日汇总。',
        en: 'Read the current foreground window/browser tab, recent timeline, and today summary.',
      },
    },
  ),
  events: [
    {
      type: DESKTOP_WATCH_EVENT_TYPE,
      description: {
        zh: '桌面事件订阅满足条件时投递的唤醒事件（区分用户委托与 Coo 自主关注）。',
        en: 'Wake event delivered when a desktop event watch triggers.',
      },
      trigger: 'flush',
    },
  ],
};

export function environmentWorldDefinition(assembly: EnvironmentWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: ENVIRONMENT_WORLD_ID,
    get label() {
      const lang = assembly.language?.() ?? 'zh';
      return (ENVIRONMENT_UI_TEXT[lang] ?? ENVIRONMENT_UI_TEXT.en).label;
    },
    defaults: () => ({ enabled: true }),
    create: () => {
      assembly.vision.setWorldEnabled(false);
      assembly.onActiveChange?.(null);
      return new EnvironmentWorld(assembly);
    },
    describe: DESCRIBE,
  };
}
