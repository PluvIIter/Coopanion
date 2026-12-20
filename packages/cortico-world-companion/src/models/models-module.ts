/**
 * Layer-0 Decisions model pool module inside `cortico-world-companion`.
 * Zero imports from sensors, context, vision, attach, or proactive layers.
 */
import {
  AuxiliaryModelClient,
  isModelSlotId,
  ModelPoolStore,
  type AuxiliaryUsageEntry,
  type CompanionEnvStore,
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

export class ModelsModule {
  readonly modelPool: ModelPoolStore;
  readonly auxClient: AuxiliaryModelClient;

  constructor(opts: ModelsModuleOptions) {
    this.modelPool = new ModelPoolStore(
      opts.deployDir,
      opts.readPrimaryProvider,
      opts.envStore,
      opts.readGeminiCreds,
    );
    this.auxClient = new AuxiliaryModelClient({
      store: this.modelPool,
      primaryInvoker: opts.primaryInvoker,
      onUsage: opts.onUsage,
    });
  }

  flush(): Promise<void> {
    return this.modelPool.flush();
  }

  async invoke(method: string, args: unknown[]): Promise<unknown> {
    if (method === 'get') return this.modelPool.getPublicView();
    if (method === 'savePrimaryThinking') {
      const marks = this.modelPool.markSeq();
      const view = this.modelPool.setPrimaryThinking(Boolean(args[0]));
      await this.modelPool.flushStrictSince(marks);
      return view;
    }
    if (method === 'upsertProfile') {
      const input = args[0];
      if (!input || typeof input !== 'object') throw new Error('无效的模型档案参数');
      const marks = this.modelPool.markSeq();
      const { view, profile } = this.modelPool.upsertProfile(input as ModelProfileUpsertInput);
      await this.modelPool.flushStrictSince(marks);
      return { view, profile };
    }
    if (method === 'deleteProfile') {
      const id = args[0];
      if (typeof id !== 'string' || !id.trim()) throw new Error('无效的模型档案 ID');
      const marks = this.modelPool.markSeq();
      const view = this.modelPool.deleteProfile(id);
      await this.modelPool.flushStrictSince(marks);
      return view;
    }
    if (method === 'bindSlot') {
      const slot = args[0];
      const profileId = args[1];
      if (!isModelSlotId(slot)) throw new Error(`未知的模型槽位: ${String(slot)}`);
      const marks = this.modelPool.markSeq();
      const view = this.modelPool.bindSlot(slot, typeof profileId === 'string' ? profileId : null);
      await this.modelPool.flushStrictSince(marks);
      return view;
    }
    if (method === 'testProfile') {
      const target = args[0];
      if (typeof target === 'string') return this.auxClient.testProfile(target);
      if (target && typeof target === 'object') return this.auxClient.testProfile(target as ModelProfileUpsertInput);
      throw new Error('无效的测试目标');
    }
    throw new Error(`no models method ${method}`);
  }
}
