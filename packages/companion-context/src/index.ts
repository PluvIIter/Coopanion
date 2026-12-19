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
  aiSceneCacheKey,
  BROWSER_EXES,
  classifyScene,
  classifyUnknownAppWithAi,
  FocusSignalBus,
  sanitizeSceneRules,
  type ClassifySceneParams,
} from './scene.ts';

export { ActivityTimeline } from './timeline.ts';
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
