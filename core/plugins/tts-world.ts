/**
 * Independent Pluggable World Plugin: `world:tts` (语音播报)
 *
 * Strictly decoupled from `world:companion-brain`:
 * - Owns the `tts` WebUI panel (`status`, `save`, `preview`, `stop`).
 * - Disabling this World immediately interrupts active audio playback, releases the hidden player,
 *   and cleanly restores desktop-pet native sounds.
 */
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';
import type { TtsConfig, TtsEngine } from '../tts-engine.ts';

export const TTS_WORLD_ID = 'tts';

export interface TtsWorldAssembly {
  tts: TtsEngine;
  onConfigChange?: () => void;
}

export class TtsWorld implements World {
  readonly id = TTS_WORLD_ID;
  constructor(private readonly a: TtsWorldAssembly) {}

  envPromptVars(): null { return null; }
  tools(): ToolDef[] { return []; }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    return {
      label: '语音播报',
      panels: [
        { id: 'tts', title: '语音播报', getMethods: ['status'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'tts') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.a.tts.getStatus();
        if (method === 'save') {
          const st = this.a.tts.updateConfig((args[0] ?? {}) as Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean });
          await this.a.tts.flushStrict();
          this.a.onConfigChange?.();
          return st;
        }
        if (method === 'preview') {
          const sample = typeof args[0] === 'string' ? args[0] : undefined;
          const draft = args[1] && typeof args[1] === 'object' ? (args[1] as Partial<TtsConfig> & { apiKey?: string }) : undefined;
          return this.a.tts.preview(sample, draft);
        }
        if (method === 'stop') {
          this.a.tts.interrupt();
          return this.a.tts.getStatus();
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(_host: WorldHost): Promise<void> {
    this.a.tts.setWorldEnabled(true);
    this.a.onConfigChange?.();
  }

  async stop(): Promise<void> {
    this.a.tts.setWorldEnabled(false);
    this.a.onConfigChange?.();
    await this.a.tts.flush();
  }
}

const DESCRIBE: WorldDescribe = {
  tools: [],
  events: [],
};

export function ttsWorldDefinition(assembly: TtsWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: TTS_WORLD_ID,
    label: '语音播报',
    defaults: () => ({ enabled: true }),
    create: () => {
      // A freshly constructed World is not started yet (Cortico also calls `create()` inside `stopSlot()` /
      // `deactivateNow()` / `startFailed()`). Disable engine & refresh desktop-pet audio until `start()` succeeds.
      assembly.tts.setWorldEnabled(false);
      assembly.onConfigChange?.();
      return new TtsWorld(assembly);
    },
    describe: DESCRIBE,
  };
}
