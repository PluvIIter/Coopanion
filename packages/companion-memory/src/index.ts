export {
  defaultMemoryConfig,
  type ContradictionItem,
  type FactRecord,
  type FactSource,
  type IntrospectionIssueCode,
  type JournalRow,
  type MemoryCursors,
  type MemoryEngineConfig,
  type MemoryEntity,
  type MemoryWorkshopSnapshot,
  type OutboxEntry,
  type PersonaEntry,
  type PinnedCategory,
  type PinnedFactRecord,
  type PinnedLifetimeDays,
  type RecallHit,
  type ReflectionRecord,
  type ReflectionStatus,
  type SuppressionMeta,
  type VersionRecord,
} from './types.ts';

export {
  applyDisputation,
  applyReinforcement,
  CONFIRM_SCORE_THRESHOLD,
  DENY_SCORE_THRESHOLD,
  EVIDENCE_DISPUTATION_CAP,
  EVIDENCE_REINFORCEMENT_CAP,
  evaluateEvidence,
  evaluateReflectionLifecycle,
  FALLBACK_PROMOTE_AGE_DAYS,
  hasUserBacking,
  PROMOTE_SCORE_THRESHOLD,
  shouldArchivePersona,
} from './evidence.ts';

export {
  extractRareTermCandidates,
  matchRareTerms,
  parseTimeWindow,
  reciprocalRankFusion,
  scoreBm25,
  tokenize,
} from './bm25.ts';

export {
  MEMORY_SNAPSHOT_FILE,
  MemoryStore,
  type MemoryStoreOptions,
} from './store.ts';

export {
  MENTION_COOLDOWN_MS,
  PERSONA_BUDGET_TOKENS,
  PINNED_BUDGET_TOKENS,
  REFLECTION_BUDGET_TOKENS,
  renderMemoryPrefix,
  type RenderedMemoryPrefix,
} from './renderer.ts';

export {
  formatPassiveTurnHint,
  formatRecallToolOutput,
  PassiveRecallTracker,
  recallMemory,
} from './recall.ts';

export {
  MEMORY_INTROSPECTION_INTERVAL_MS,
  MEMORY_INTROSPECTION_MAX_ROUNDS,
  renderAnnotatedMemoryBlock,
  retirementBlocksRestatement,
  runWeeklyMemoryIntrospection,
  type AnnotatedLine,
  type IntrospectionResult,
} from './introspection.ts';

export {
  backfillEmbeddings,
  REBUTTAL_SCAN_INTERVAL_MS,
  runPeriodicRebuttalScan,
  runPersonaPromotion,
  runReflectionRefine,
  runReflectionSynthesis,
  runStage1Extraction,
} from './pipeline.ts';

export {
  MemoryEngine,
  type MemoryEngineOptions,
  type WorkshopAction,
} from './engine.ts';
