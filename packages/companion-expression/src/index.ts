export {
  BUILTIN_SLOP_RULES,
  hasReDoSRisk,
  loadBuiltinSlopRules,
  SLOP_REPEAT_THRESHOLD,
  SlopFilter,
  validateCustomSlopRule,
  type SlopRule,
  type SlopRuleStatus,
} from './slop-filter.ts';

export {
  HabitualPhraseStore,
  mineHabitualCandidates,
  SESSION_GAP_MS,
  splitIntoSessions,
  type HabitualOverride,
  type HabitualPhraseRecord,
  type HabitualTurn,
} from './habitual.ts';

export {
  UserDirectivesStore,
  type HardGateMatch,
  type HardGateResult,
  type UserDirective,
} from './directives.ts';

export {
  BehaviorNotesStore,
  verifyBehaviorEvidence,
  type BehaviorNote,
} from './introspection.ts';

export {
  defaultExpressionConfig,
  ExpressionGuard,
  type ExpressionConfig,
  type ExpressionSnapshot,
} from './guard.ts';
