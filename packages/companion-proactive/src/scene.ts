/**
 * Re-exported from `companion-context` (single source of truth for local scene classification,
 * FocusSignalBus, and foreground/input types). Remote AI `.exe` classification is retired.
 */
export {
  classifyScene,
  FocusSignalBus,
  isForegroundVideoContext,
  isVideoPlaybackActive,
  resolveEffectiveAfkMinutes,
  sanitizeSceneRules,
  type ActivityScene,
  type AfkPolicy,
  type ClassifySceneParams,
  type FocusSignal,
  type ForegroundWindowInfo,
  type FullscreenKind,
  type InputActivitySnapshot,
  type InputIntensityLevel,
  type SceneAppRule,
  type SceneAssessment,
  type SceneRuleMode,
  type SceneSource,
  type VideoPlaybackSignals,
} from 'companion-context';
