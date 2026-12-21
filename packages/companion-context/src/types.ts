/**
 * Shared types for the unified desktop context layer (`companion-context`).
 */

export type ActivityScene = 'entertainment_game' | 'deep_work' | 'casual' | 'away';
export type InputIntensityLevel = 'idle' | 'low' | 'medium' | 'intense';
export type SceneRuleMode = 'entertainment_game' | 'deep_work' | 'casual' | 'ignore';
export type FullscreenKind = 'none' | 'd3d_game' | 'presentation' | 'borderless';

export interface SceneAppRule {
  id: string;
  /** Case-insensitive substring matched against processName, processPath, or windowTitle. */
  pattern: string;
  mode: SceneRuleMode;
  note?: string;
}

export interface ForegroundWindowInfo {
  title: string | null;
  processName: string | null;
  processPath: string | null;
  fullscreen: boolean;
  fullscreenKind: FullscreenKind;
}

export interface InputActivitySnapshot {
  /** Combined idle time across keyboard, mouse, and gamepads (ms), or null if unavailable. */
  idleMs: number | null;
  keyboardMouseIdleMs: number | null;
  gamepadIdleMs: number | null;
  /** True when any gamepad reported activity within the recent active window (default 90s). */
  gamepadActive: boolean;
  intensity: InputIntensityLevel;
  /** Number of 1-second buckets with detected input inside `windowSec`. */
  activeTicksInWindow: number;
  windowSec: number;
}

export interface FocusSignal {
  /** Unique plugin/subsystem source identifier, e.g. `'world:pomodoro'`. */
  source: string;
  locked: boolean;
  label?: string;
  expiresAtMs?: number;
}

export type SceneSource =
  | 'afk'
  | 'focus_lock'
  | 'user_rule'
  | 'hardware_signal'
  | 'builtin_rule'
  | 'ai_cache'
  | 'fallback';

export interface SceneAssessment {
  scene: ActivityScene;
  reason: string;
  source: SceneSource;
  processName: string | null;
  title: string | null;
  fullscreen: boolean;
  gamepadActive: boolean;
  intensity: InputIntensityLevel;
  idleMs: number | null;
}

export interface DesktopSensorProvider {
  start(): void;
  stop(): void;
  readForegroundWindow(includeTitle: boolean): ForegroundWindowInfo;
  readForegroundWindowFresh?(includeTitle: boolean): Promise<ForegroundWindowInfo>;
  readVisibleWindows?(includeTitle: boolean): ForegroundWindowInfo[];
  isFullscreenActive(): boolean;
  getSystemIdleMs(): number | null;
  isDisplayKeepAwakeActive?(): boolean;
  isSessionLocked?(): boolean;
  readInputActivity(windowSec?: number, intenseThresholdPct?: number): InputActivitySnapshot;
}

export interface ParsedBrowserTitle {
  isBrowser: boolean;
  browserName: string | null;
  pageTitle: string | null;
}

export type DesktopSensorEventKind =
  | 'app_opened'
  | 'app_closed'
  | 'window_switched'
  | 'title_changed'
  | 'fullscreen_changed';

export interface DesktopSensorEvent {
  kind: DesktopSensorEventKind;
  ts: number;
  processName: string | null;
  title: string | null;
  prevProcessName?: string | null;
  prevTitle?: string | null;
  fullscreen?: boolean;
}

export interface ActivitySession {
  id: string;
  startedAt: number;
  endedAt: number;
  durationSec: number;
  processName: string | null;
  appLabel: string;
  title: string | null;
  browserPageTitle: string | null;
  scene: ActivityScene;
  intensity: InputIntensityLevel;
  /** True only when this entry represents the currently open foreground session. */
  isActive?: boolean;
}

export interface DailyAppStat {
  appLabel: string;
  processName: string | null;
  scene: ActivityScene;
  durationSec: number;
  sessions: number;
}

export interface DailyHabitStats {
  dateKey: string;
  totalTrackedSec: number;
  sceneSec: Record<ActivityScene, number>;
  /** Number of tracked minutes falling in each local hour 0..23. */
  hourlyActiveMin: number[];
  apps: Record<string, DailyAppStat>;
  firstActiveAt: number | null;
  lastActiveAt: number | null;
}

export type DesktopTransitionKind =
  | 'long_focus_ended'
  | 'game_session_ended'
  | 'returned_from_away'
  | 'late_night_active';

export interface DesktopTransitionEvent {
  kind: DesktopTransitionKind;
  at: number;
  summary: string;
  durationMinutes: number;
  fromScene: ActivityScene;
  toScene: ActivityScene;
  processName: string | null;
  title: string | null;
}

export type DesktopWatchKind =
  | 'app_opened'
  | 'app_closed'
  | 'window_focus'
  | 'window_dwell'
  | 'scene_change'
  | 'idle_for'
  | 'user_return';

export type DesktopWatchOrigin = 'user_requested' | 'self_initiated';

export interface DesktopWatchMatch {
  /** Case-insensitive substring matched against process name. */
  processPattern?: string;
  /** Case-insensitive substring matched against window title or browser page title. */
  titlePattern?: string;
  /** Target scene for `scene_change`. */
  scene?: ActivityScene;
  /** Optional previous scene constraint for `scene_change`. */
  fromScene?: ActivityScene;
  /** Required duration in seconds (`window_dwell`, `idle_for`, or `user_return` away floor). */
  dwellSeconds?: number;
}

export interface DesktopWatch {
  id: string;
  kind: DesktopWatchKind;
  origin: DesktopWatchOrigin;
  match: DesktopWatchMatch;
  /** Human-readable reason / note shown in settings UI and handed back when triggered. */
  reason: string;
  once: boolean;
  /** When true, watch never expires across days or restarts (counted against `maxPermanentWatches`). */
  permanent?: boolean;
  /** Optional delay in seconds (0–600) between matching the condition and firing/capturing screenshot. */
  delaySeconds?: number;
  attachScreenshot: boolean;
  cooldownSec: number;
  createdAt: number;
  expiresAt: number | null;
  triggeredCount: number;
  lastTriggeredAt: number | null;
}

export interface CreateWatchInput {
  kind: DesktopWatchKind;
  origin?: DesktopWatchOrigin;
  match: DesktopWatchMatch;
  reason: string;
  once?: boolean;
  permanent?: boolean;
  delaySeconds?: number;
  ttlHours?: number;
  attachScreenshot?: boolean;
  cooldownSec?: number;
}

export interface DesktopWatchTrigger {
  watch: DesktopWatch;
  at: number;
  summary: string;
  attachScreenshot: boolean;
  windowInfo: ForegroundWindowInfo;
  /** Matched event window for `app_opened`, `app_closed`, or `window_focus` (may differ from foreground). */
  eventWindowInfo?: { processName: string | null; title: string | null };
  scene: ActivityScene;
}

/** Unified desktop-context policy configuration (privacyMode lives in Layer-0 `CompanionGuardrails`). */
export interface DesktopContextConfig {
  enabled: boolean;
  trackWindows: boolean;
  trackBrowserTitles: boolean;
  minDwellSec: number;
  timelineWindowMinutes: number;
  maxTimelineEntries: number;
  /** Sliding input-intensity window in seconds (10–120), shared by `burst_pause` and scene assessment. */
  intensityWindowSeconds: number;
  /** Active-slot ratio percentage (35–95) counted as `intense` input activity. */
  intenseThresholdPct: number;
  watchesEnabled: boolean;
  allowSelfInitiatedWatches: boolean;
  maxActiveWatches: number;
  maxPermanentWatches: number;
  defaultWatchTtlHours: number;
  watchCooldownSec: number;
  afkDeferEnabled: boolean;
  afkMinutes: number;
  afkVideoExtendEnabled: boolean;
  afkVideoMinutes: number;
  sensitivePatterns: string[];
  sceneRules: SceneAppRule[];
}

export interface DesktopContextSnapshot {
  policy: DesktopContextConfig;
  privacyMode: boolean;
  scene: SceneAssessment;
  browser: ParsedBrowserTitle;
  input: InputActivitySnapshot;
  recentSessions: ActivitySession[];
  timelineText: string | null;
  watches: DesktopWatch[];
  todayStats: DailyHabitStats | null;
}

/** Single sanitized read-only egress exposed by `world:environment` to consumer Worlds. */
export interface EnvironmentService {
  isRunning(): boolean;
  readSanitizedForegroundWindow(includeTitle: boolean): ForegroundWindowInfo;
  readSanitizedActivitySummary(): string | null;
  readSanitizedTimelineSummary(maxEntries?: number): string | null;
  getAfkPolicy(): {
    afkDeferEnabled: boolean;
    afkMinutes: number;
    afkVideoExtendEnabled?: boolean;
    afkVideoMinutes?: number;
  };
  getSceneRules(): SceneAppRule[];
  isVisionAvailable(): boolean;
  isScreenshotAvailable(): boolean;
  captureScreenshot(captionPrefix: string): Promise<{ text: string; blobs: Array<{ data: Buffer; mime: string }> } | null>;
  captureProactiveVisual(): Promise<{ text: string; blobs: Array<{ data: Buffer; mime: string }> } | null>;
  onTransition(listener: (ev: DesktopTransitionEvent) => void): () => void;
}
