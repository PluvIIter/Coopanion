export {
  BUILTIN_SLOP_RULES,
  SLOP_REPEAT_THRESHOLD,
  SlopFilter,
  type SlopRule,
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
  type UserDirective,
} from './directives.ts';

export {
  BehaviorNotesStore,
  type BehaviorNote,
} from './introspection.ts';

export {
  defaultExpressionConfig,
  ExpressionGuard,
  type ExpressionConfig,
  type ExpressionSnapshot,
} from './guard.ts';
