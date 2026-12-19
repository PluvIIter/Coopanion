/**
 * Independent Pluggable World Plugin: `world:aux-models` (辅助模型)
 *
 * Hosts the global auxiliary model pool (`chat`, `decision`, `embedding` profiles and slot bindings)
 * independently from `world:coopanion` (应用通知/闹钟), `world:memory`, and `world:expression`.
 */
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';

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

  constructor(private readonly a: AuxModelsWorldAssembly) {}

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

  async start(_host: WorldHost): Promise<void> {}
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
