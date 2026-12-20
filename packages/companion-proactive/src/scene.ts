/**
 * Re-exported from `companion-context` (single source of truth for local scene classification,
 * FocusSignalBus, and foreground/input types). Remote AI `.exe` classification is retired.
 */
export {
  classifyScene,
  FocusSignalBus,
  sanitizeSceneRules,
  type ActivityScene,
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
} from 'companion-context';
