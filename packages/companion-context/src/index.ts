export { parseBrowserTitle } from './browser.ts';

export {
  DesktopContextEngine,
  type DesktopContextEngineOptions,
} from './engine.ts';

export {
  BUILTIN_SENSITIVE_RE,
  defaultDesktopContextConfig,
  DesktopContextPolicyStore,
  findSensitiveWindow,
  isSensitiveWindow,
  sanitizeDesktopContextConfig,
  sanitizeSensitivePatterns,
} from './policy.ts';

export {
  BROWSER_EXES,
  classifyScene,
  FocusSignalBus,
  isForegroundVideoContext,
  isVideoPlaybackActive,
  resolveEffectiveAfkMinutes,
  sanitizeSceneRules,
  type AfkPolicy,
  type ClassifySceneParams,
  type VideoPlaybackSignals,
} from './scene.ts';

export { ActivityTimeline, formatClockHM, formatRelativeAgeZh } from './timeline.ts';
export { TransitionDetector } from './transitions.ts';
export { WatchManager } from './watch.ts';

export type {
  ActivityScene,
  ActivitySession,
  CreateWatchInput,
  DailyAppStat,
  DailyHabitStats,
  DesktopContextConfig,
  DesktopContextSnapshot,
  DesktopSensorEvent,
  DesktopSensorEventKind,
  DesktopSensorProvider,
  DesktopTransitionEvent,
  DesktopTransitionKind,
  DesktopWatch,
  DesktopWatchKind,
  DesktopWatchMatch,
  DesktopWatchOrigin,
  DesktopWatchTrigger,
  EnvironmentService,
  FocusSignal,
  ForegroundWindowInfo,
  FullscreenKind,
  InputActivitySnapshot,
  InputIntensityLevel,
  ParsedBrowserTitle,
  SceneAppRule,
  SceneAssessment,
  SceneRuleMode,
  SceneSource,
} from './types.ts';
