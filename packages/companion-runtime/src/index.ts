export {
  estimateTokens,
  extractJson,
  stripThinkingBlocks,
  truncateHeadTailTokens,
  truncateToTokens,
} from './budget.ts';

export {
  DEFAULT_DECISION_BASE_URL,
  DEFAULT_DECISION_MODEL,
  DEFAULT_DECISION_PROTOCOL,
  DEFAULT_PERPLEXITY_DECISION_BASE_URL,
  DEFAULT_PERPLEXITY_DECISION_MODEL,
  defaultModelPoolSettings,
  ModelPoolStore,
  PRIMARY_CHAT_PROFILE_ID,
  profileSecretEnvKey,
  sanitizeBaseUrl,
  type DecisionImageResolution,
  type DecisionProtocol,
  type ModelCapability,
  type ModelPoolPublicView,
  type ModelPoolSettings,
  type ModelProfile,
  type ModelProfilePublicView,
  type ModelProfileUpsertInput,
  type PrimaryChatProviderSnapshot,
  type PrimaryGeminiCredsSnapshot,
  type ResolvedChatEndpoint,
  type ResolvedDecisionEndpoint,
} from './model-pool.ts';

export {
  DecisionLogStore,
  MAX_DECISION_INPUT_SUMMARY_CHARS,
  MAX_DECISION_LOGS,
  type DecisionCallSource,
  type DecisionLogEntry,
  type DecisionLogFilter,
  type DecisionLogInput,
  type DecisionLogOutcome,
  type DecisionLogPatch,
  type DecisionLogStage,
  type DecisionRouteSelected,
} from './decision-log.ts';

export {
  AuxiliaryModelClient,
  type AuxiliaryClientDeps,
  type AuxiliaryModelClientOptions,
  type AuxiliaryUsageEntry,
  type ChatCompletionOptions,
  type ChatCompletionResult,
  type ChatMessage,
  type ConnectivityResult,
  type DecisionAnswer,
  type DecisionBreakerStatus,
  type DecisionInputBlock,
  type DecisionOptions,
  type DecisionQuestionSpec,
  type DecisionResult,
  type PrimaryChatRequest,
  type PrimaryLlmInvoker,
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
} from './contracts.ts';

export {
  RESTORE_MARKER_SUFFIX,
  type HostAudioChunk,
  type HostAudioPlayer,
  type HostGuardrails,
  type HostNetworkProxy,
  type HostPetDirector,
  type HostPetStateSnapshot,
  type HostRecorderConfig,
  type HostRecorderStateEvent,
  type HostResponsePostProcessor,
  type HostRollingClipResult,
  type HostScreenCapture,
  type HostScreenshotResult,
  type HostStartupRestoreBridge,
  type HostTemporaryDndEndedEvent,
  type HostTemporaryDndSnapshot,
  type PetMoveIntent,
  type PetReactionVibe,
  type StartupRestoreEnvKeyRule,
  type StartupRestoreMarker,
} from './host-capabilities.ts';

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

export {
  ContextBlockRegistry,
  type CollectedContextBlocks,
  type ContextBlockBlob,
  type ContextBlockCollectRequest,
  type ContextBlockDescriptor,
  type ContextBlockKind,
  type ContextBlockPayload,
  type ContextBlockProvider,
} from './sdk.ts';
