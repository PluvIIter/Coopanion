export {
  defaultMemoryConfig,
  type ContradictionItem,
  type FactRecord,
  type FactSource,
  type JournalRow,
  type MemoryCursors,
  type MemoryEngineConfig,
  type MemoryEntity,
  type MemoryWorkshopSnapshot,
  type PersonaEntry,
  type PinnedCategory,
  type PinnedFactRecord,
  type PinnedLifetimeDays,
  type RecallHit,
  type ReflectionRecord,
  type ReflectionStatus,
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
  runPersonaPromotion,
  runReflectionSynthesis,
  runStage1Extraction,
} from './pipeline.ts';

export {
  MemoryEngine,
  type MemoryEngineOptions,
  type WorkshopAction,
} from './engine.ts';
