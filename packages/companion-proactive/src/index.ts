export {
  AntiRepeatLedger,
  type OutreachRecord,
} from './anti-repeat.ts';

export {
  cloneProactiveConfig,
  defaultProactiveConfig,
  presetDefaults,
  sanitizeProactiveConfig,
  type CompanionActivityPreset,
  type ProactiveConfig,
  type ProactiveConfigPatch,
  type ProactiveDecisionConfig,
  type ProactiveDriverMode,
  type ProactiveRuleConfig,
  type ProactiveRuleVisualMode,
} from './config.ts';

export {
  PROACTIVE_DECISION_TIMEOUT_MS,
  runProactiveDecision,
  VALID_MOVES,
  VALID_VIBES,
  type AuthorizedContextBlockInput,
  type AuthorizedContextSnapshotInput,
  type DecisionActionMode,
  type DecisionEvalSnapshot,
  type DecisionVisualChoice,
  type DualScaleFramesInput,
  type RoutableContextBlockId,
  type TimedFrameInput,
} from './decision-router.ts';

export {
  isWithinQuietHours,
  ProactiveEngine,
  type MicroReactionRecord,
  type ProactiveBudgetSnapshot,
  type ProactiveCandidate,
  type ProactiveCountdownKind,
  type ProactiveCountdownSnapshot,
  type ProactiveDriverActive,
  type ProactiveEngineDeps,
  type ProactiveOutcome,
  type ProactiveReasonCode,
  type ProactiveScenarioKind,
} from './engine.ts';

export {
  DEFAULT_PROMISE_EXPIRE_HOURS,
  MAX_ACTIVE_PROMISES,
  MAX_PROMISE_EXPIRE_HOURS,
  MIN_PROMISE_EXPIRE_HOURS,
  PromiseStore,
  type CompanionPromise,
} from './promises.ts';

export {
  computeEffectiveCooldownMinutes,
  pickRuleCandidate,
  type RuleCandidate,
  type RuleCandidateKind,
} from './rule-fallback.ts';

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
} from './scene.ts';

export {
  FAST_EVENT_MIN_GAP_MS,
  ProactiveTriggerBus,
  type ProactiveTriggerReason,
  type QueuedTriggerEvent,
} from './trigger-bus.ts';
