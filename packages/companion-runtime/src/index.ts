export {
  estimateTokens,
  extractJson,
  stripThinkingBlocks,
  truncateHeadTailTokens,
  truncateToTokens,
} from './budget.ts';

export {
  defaultTierSettings,
  TierSettingsStore,
  type ChatTierDraftOverride,
  type ChatTierName,
  type ChatTierSettings,
  type CompanionTiersSettings,
  type EmbeddingTierDraftOverride,
  type EmbeddingTierSettings,
  type PrimaryChatProviderSnapshot,
  type ResolvedChatEndpoint,
  type ResolvedEmbeddingEndpoint,
  type TierName,
  type TierPublicView,
} from './tiers.ts';

export {
  AuxiliaryModelClient,
  dotProduct,
  l2Normalize,
  type AuxiliaryClientDeps,
  type AuxiliaryModelClientOptions,
  type AuxiliaryUsageEntry,
  type ChatCompletionOptions,
  type ChatCompletionResult,
  type ChatMessage,
  type ConnectivityResult,
  type EmbeddingOptions,
  type PrimaryChatRequest,
  type PrimaryLlmInvoker,
  type TestConnectivityOptions,
} from './client.ts';

export {
  appendFileAsync,
  atomicWriteFile,
  atomicWriteFileAsync,
  FileWriteQueue,
  readFileSafe,
  type AtomicWriteOptions,
} from './fs-utils.ts';

export {
  BackgroundQueue,
  type BackgroundJob,
} from './queue.ts';

export { CompanionEnvStore } from './env-store.ts';

export { FlushRegistry } from './flush-registry.ts';

export {
  SerializedJsonStore,
  type JsonParseResult,
  type JsonStoreTransaction,
  type SerializedJsonStoreOptions,
} from './json-store.ts';

export {
  isWithinQuietHours,
  type CompanionGuardrailsReader,
  type CompanionGuardrailsSnapshot,
  type DailyHabitDigest,
  type HabitDigestSource,
} from './contracts.ts';

export {
  CJK_SEQ_RE,
  CJK_STOP_CHARS,
  scoreBm25,
  splitCjkNonStopRuns,
  TEXT_STOP_WORDS,
  tokenizeText,
  type Bm25Document,
  type RankedItem,
} from './bm25.ts';
