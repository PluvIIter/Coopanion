/**
 * Layer-0 Single Decision Model Pool & White-Box Log module inside `cortico-world-companion`.
 * Zero imports from sensors, context, vision, attach, or proactive layers.
 */
import {
  AuxiliaryModelClient,
  DecisionLogStore,
  ModelPoolStore,
  type AuxiliaryUsageEntry,
  type CompanionEnvStore,
  type DecisionCallSource,
  type DecisionLogFilter,
  type DecisionLogOutcome,
  type ModelProfileUpsertInput,
  type PrimaryChatProviderSnapshot,
  type PrimaryGeminiCredsSnapshot,
  type PrimaryLlmInvoker,
} from 'companion-runtime';

export interface ModelsModuleOptions {
  deployDir: string;
  envStore: CompanionEnvStore;
  readPrimaryProvider: () => PrimaryChatProviderSnapshot | null;
  readGeminiCreds?: () => PrimaryGeminiCredsSnapshot | null;
  primaryInvoker?: PrimaryLlmInvoker;
  onUsage?: (entry: AuxiliaryUsageEntry) => void;
}

const VALID_SOURCES = new Set<DecisionCallSource>(['proactive', 'context-router', 'diagnostic', 'probe']);
const VALID_OUTCOMES = new Set<DecisionLogOutcome>(['speak', 'react_only', 'silent', 'routed', 'blocked', 'error']);

function parseLogFilter(raw: unknown): DecisionLogFilter {
  if (!raw || typeof raw !== 'object') return {};
  const rec = raw as Record<string, unknown>;
  const out: DecisionLogFilter = {};
  if (typeof rec.source === 'string' && VALID_SOURCES.has(rec.source as DecisionCallSource)) {
    out.source = rec.source as DecisionCallSource;
  }
  if (typeof rec.outcome === 'string' && VALID_OUTCOMES.has(rec.outcome as DecisionLogOutcome)) {
    out.outcome = rec.outcome as DecisionLogOutcome;
  }
  if (typeof rec.limit === 'number' && Number.isFinite(rec.limit)) {
    out.limit = rec.limit;
  }
  return out;
}

export class ModelsModule {
  readonly modelPool: ModelPoolStore;
  readonly decisionLog: DecisionLogStore;
  readonly auxClient: AuxiliaryModelClient;

  constructor(opts: ModelsModuleOptions) {
    this.modelPool = new ModelPoolStore(
      opts.deployDir,
      opts.readPrimaryProvider,
      opts.envStore,
      opts.readGeminiCreds,
    );
    this.decisionLog = new DecisionLogStore();
    this.auxClient = new AuxiliaryModelClient({
      store: this.modelPool,
      decisionLog: this.decisionLog,
      primaryInvoker: opts.primaryInvoker,
      onUsage: opts.onUsage,
    });
  }

  flush(): Promise<void> {
    return this.modelPool.flush();
  }

  async invoke(method: string, args: unknown[]): Promise<unknown> {
    if (method === 'get') return this.modelPool.getPublicView();
    if (method === 'upsertProfile') {
      const input = args[0];
      if (!input || typeof input !== 'object') throw new Error('无效的模型档案参数');
      return this.modelPool.upsertProfile(input as ModelProfileUpsertInput);
    }
    if (method === 'deleteProfile') {
      const id = args[0];
      if (typeof id !== 'string' || !id.trim()) throw new Error('无效的模型档案 ID');
      return this.modelPool.deleteProfile(id);
    }
    if (method === 'setActiveProfile') {
      const profileId = args[0];
      if (profileId !== null && profileId !== undefined && typeof profileId !== 'string') {
        throw new Error('无效的模型档案 ID');
      }
      return this.modelPool.setActiveDecisionProfile(profileId ?? null);
    }
    if (method === 'testProfile') {
      const target = args[0];
      if (typeof target === 'string') return this.auxClient.testProfile(target);
      if (target && typeof target === 'object') return this.auxClient.testProfile(target as ModelProfileUpsertInput);
      throw new Error('无效的测试目标');
    }
    if (method === 'getDecisionLogs') {
      return this.decisionLog.list(parseLogFilter(args[0]));
    }
    if (method === 'clearDecisionLogs') {
      this.decisionLog.clear();
      return [];
    }
    throw new Error(`no models method ${method}`);
  }
}
