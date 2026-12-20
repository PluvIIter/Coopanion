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
  defaultBindings,
  defaultModelPoolSettings,
  getModelSlotDecl,
  isModelSlotId,
  MODEL_SLOTS,
  ModelPoolStore,
  PRIMARY_CHAT_PROFILE_ID,
  profileSecretEnvKey,
  sanitizeBaseUrl,
  type DecisionImageResolution,
  type DecisionSlotId,
  type ModelCapability,
  type ModelPoolPublicView,
  type ModelPoolSettings,
  type ModelProfile,
  type ModelProfilePublicView,
  type ModelProfileUpsertInput,
  type ModelSlotDecl,
  type ModelSlotId,
  type PluginModelSlotsView,
  type PrimaryChatProviderSnapshot,
  type PrimaryGeminiCredsSnapshot,
  type ResolvedChatEndpoint,
  type ResolvedDecisionEndpoint,
} from './model-pool.ts';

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
  type HostRecorderConfig,
  type HostRecorderStateEvent,
  type HostResponsePostProcessor,
  type HostRollingClipResult,
  type HostScreenCapture,
  type HostScreenshotResult,
  type HostStartupRestoreBridge,
  type HostTemporaryDndEndedEvent,
  type HostTemporaryDndSnapshot,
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
  createCompanionServiceBus,
  getSharedCompanionServiceBus,
  isVisualAttachMode,
  sanitizeTriggerRecipe,
  VISUAL_ATTACH_MODES,
  type CollectedContextBlocks,
  type CompanionServiceBus,
  type ContextBlockBlob,
  type ContextBlockCollectRequest,
  type ContextBlockDescriptor,
  type ContextBlockKind,
  type ContextBlockPayload,
  type ContextBlockProvider,
  type SharedDesktopContextService,
  type SharedDesktopTransitionEvent,
  type SharedFocusLockSnapshot,
  type SharedFocusSignalBus,
  type SharedForegroundWindowInfo,
  type SharedInputActivitySnapshot,
  type SharedTurnAnchor,
  type SharedVisualPulseFrame,
  type SharedVisualPulseService,
  type TriggerRecipe,
  type VisualAttachMode,
} from './sdk.ts';
