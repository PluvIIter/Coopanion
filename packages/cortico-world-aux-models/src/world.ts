/**
 * Standalone Cortico World Plugin: `cortico-world-aux-models` (辅助模型)
 *
 * Hosts the global auxiliary Decision model pool (`decision` profiles and slot bindings)
 * independently from `world:coopanion` and `world:expression`.
 */
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';
import {
  getSharedCompanionServiceBus,
  type AuxiliaryModelClient,
  type CompanionServiceBus,
  type ModelPoolStore,
} from 'companion-runtime';

export const AUX_MODELS_WORLD_ID = 'aux-models';

export interface AuxModelsRpc {
  get(): unknown;
  savePrimaryThinking(thinking: unknown): Promise<unknown>;
  upsertProfile(input: unknown): Promise<unknown>;
  deleteProfile(id: unknown): Promise<unknown>;
  bindSlot(slot: unknown, profileId: unknown): Promise<unknown>;
  testProfile(target: unknown): Promise<unknown>;
}

export interface AuxModelsWorldAssembly {
  rpc: AuxModelsRpc;
  bus?: CompanionServiceBus;
  modelPool?: ModelPoolStore;
  auxClient?: AuxiliaryModelClient;
  language?: () => Language;
}

const LABELS: Readonly<Record<Language, string>> = {
  zh: '辅助模型',
  'zh-Hant': '輔助模型',
  en: 'Auxiliary Models',
  ja: 'Auxiliary Models',
  ko: 'Auxiliary Models',
  fr: 'Auxiliary Models',
  de: 'Auxiliary Models',
  'es-419': 'Auxiliary Models',
  'pt-BR': 'Auxiliary Models',
  it: 'Auxiliary Models',
  ru: 'Auxiliary Models',
};

export class AuxModelsWorld implements World {
  readonly id = AUX_MODELS_WORLD_ID;
  private readonly bus: CompanionServiceBus;

  constructor(private readonly a: AuxModelsWorldAssembly) {
    this.bus = a.bus ?? getSharedCompanionServiceBus();
  }

  envPromptVars(): null { return null; }
  tools(): ToolDef[] { return []; }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const label = LABELS[language] ?? LABELS.en;
    return {
      label,
      panels: [
        { id: 'tiers', title: label, getMethods: ['get'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'tiers') throw new Error(`no panel ${panel}`);
        if (method === 'get') return this.a.rpc.get();
        if (method === 'savePrimaryThinking') return this.a.rpc.savePrimaryThinking(args[0]);
        if (method === 'upsertProfile') return this.a.rpc.upsertProfile(args[0]);
        if (method === 'deleteProfile') return this.a.rpc.deleteProfile(args[0]);
        if (method === 'bindSlot') return this.a.rpc.bindSlot(args[0], args[1]);
        if (method === 'testProfile') return this.a.rpc.testProfile(args[0]);
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(_host: WorldHost): Promise<void> {
    if (this.a.modelPool && !this.bus.modelPool) this.bus.modelPool = this.a.modelPool;
    if (this.a.auxClient && !this.bus.auxClient) this.bus.auxClient = this.a.auxClient;
    this.bus.notifyServicesChanged();
  }

  async stop(): Promise<void> {}
}

const DESCRIBE: WorldDescribe = {
  tools: [],
  events: [],
};

export function auxModelsWorldDefinition(assembly: AuxModelsWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: AUX_MODELS_WORLD_ID,
    get label() {
      const lang = assembly.language?.() ?? 'zh';
      return LABELS[lang] ?? LABELS.en;
    },
    defaults: () => ({ enabled: true }),
    create: () => new AuxModelsWorld(assembly),
    describe: DESCRIBE,
  };
}
