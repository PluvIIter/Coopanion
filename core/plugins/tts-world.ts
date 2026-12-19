/**
 * Independent Pluggable World Plugin: `world:tts` (语音播报)
 *
 * Strictly decoupled from `world:memory`, `world:expression`, `world:environment`, and `world:proactive`:
 * - Owns the `tts` WebUI panel (`status`, `save`, `preview`, `stop`).
 * - When a cross-language spoken override (`speechLanguage`) is configured while external TTS is active,
 *   injects a concise system prompt via `envPromptVars()` so the main model supplies a matching spoken
 *   `speech` parameter alongside the displayed `script`/`question` in `pet_say`/`pet_ask`.
 * - Disabling this World immediately interrupts active audio playback, releases the hidden player,
 *   and cleanly restores desktop-pet native sounds.
 */
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';
import type { TtsConfig, TtsEngine } from '../tts-engine.ts';

export const TTS_WORLD_ID = 'tts';
const TTS_ENV_PROMPT_PATH = fileURLToPath(new URL('./tts-env.md', import.meta.url));

export interface TtsWorldAssembly {
  tts: TtsEngine;
  language?: () => Language;
  reloadPrefix?: () => Promise<void>;
  isVisible?: () => boolean;
  onConfigChange?: () => void;
}

export class TtsWorld implements World {
  readonly id = TTS_WORLD_ID;
  private reloadInFlight = false;
  private lastReloadedSig = '';
  private lastCommittedSig: string;
  private envPromptReadSeq = 0;

  constructor(private readonly a: TtsWorldAssembly) {
    this.lastCommittedSig = this.crossSig();
  }

  private crossSig(): string {
    const cross = this.a.tts.getCrossLanguageSpeech();
    return cross ? `${cross.language}|${cross.style}|${this.a.tts.isBubbleSyncActive() ? '1' : '0'}` : '';
  }

  private triggerReloadPrefix(retryLeft = 1): void {
    if (!this.a.reloadPrefix || !this.a.tts.isWorldEnabled()) return;
    if (this.a.isVisible && !this.a.isVisible()) return;
    if (this.reloadInFlight) return;
    const dispatchedSig = this.crossSig();
    const readBefore = this.envPromptReadSeq;
    this.reloadInFlight = true;
    this.lastReloadedSig = dispatchedSig;
    void this.a.reloadPrefix()
      .catch((err) => {
        console.warn('[tts] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        this.reloadInFlight = false;
        // Skip when stopping/hidden because Cortico's unmountWorld() runs its own post-removal reload.
        if (!this.a.tts.isWorldEnabled() || (this.a.isVisible && !this.a.isVisible())) return;
        if (this.crossSig() !== this.lastReloadedSig) {
          this.triggerReloadPrefix(1);
        } else if (this.envPromptReadSeq === readBefore && retryLeft > 0) {
          // MainLoop.reloadSystemPrefix() may coalesce onto an in-flight reload from another caller that already read old vars.
          this.triggerReloadPrefix(retryLeft - 1);
        }
      });
  }

  envPromptVars(): Record<string, string> | null {
    this.envPromptReadSeq += 1;
    const cross = this.a.tts.getCrossLanguageSpeech();
    if (!cross) return null;
    const lines = [
      '## Voice Output Language',
      '',
      `The user reads your bubbles in the display language, while your voice (TTS) speaks in ${cross.languageName}.`,
      `Whenever you call \`pet_say\` or \`pet_ask\` with spoken text, keep \`script\` / \`question\` in the display language as usual, and also pass \`speech\` with the matching spoken line written naturally in ${cross.languageName} — matching your persona's voice, first-person pronoun, and emotional tone rather than literal word-for-word translation. Write speakable text in \`speech\` without markdown or emoji.`,
    ];
    if (this.a.tts.isBubbleSyncActive()) {
      lines.push('When `script` uses `【...】` to separate multiple bubbles, mirror `【】` at the same beat breaks in `speech` so each bubble advances in sync with its spoken audio.');
    }
    if (cross.style) {
      lines.push(`Spoken style guidance: ${cross.style}`);
    }
    return { 'tts.speech': lines.join('\n') };
  }

  tools(): ToolDef[] { return []; }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = TTS_UI_TEXT[language] ?? TTS_UI_TEXT.en;
    const crossActive = this.a.tts.getCrossLanguageSpeech() !== null;
    return {
      label: ui.label,
      ...(crossActive ? {
        promptDocs: [
          {
            key: 'tts.envPrompt',
            title: ui.envTitle,
            description: ui.envDesc,
            path: TTS_ENV_PROMPT_PATH,
            role: 'envPrompt' as const,
            vars: [
              {
                name: 'tts.speech',
                description: ui.envVarDesc,
                multiline: true,
              },
            ],
          },
        ],
      } : {}),
      panels: [
        { id: 'tts', title: ui.title, getMethods: ['status'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'tts') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.a.tts.getStatus();
        if (method === 'save') {
          const st = await this.a.tts.saveConfig((args[0] ?? {}) as Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean });
          this.a.onConfigChange?.();
          const nextSig = this.crossSig();
          if (nextSig !== this.lastCommittedSig) {
            this.lastCommittedSig = nextSig;
            this.triggerReloadPrefix();
          }
          return st;
        }
        if (method === 'preview') {
          const sample = typeof args[0] === 'string' ? args[0] : undefined;
          const draft = args[1] && typeof args[1] === 'object'
            ? (args[1] as Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean })
            : undefined;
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
    this.lastCommittedSig = this.crossSig();
    this.a.onConfigChange?.();
  }

  async stop(): Promise<void> {
    this.a.tts.setWorldEnabled(false);
    this.lastCommittedSig = '';
    this.a.onConfigChange?.();
    await this.a.tts.flush();
  }
}

interface TtsUiLabelSet {
  label: string;
  title: string;
  envTitle: string;
  envDesc: string;
  envVarDesc: string;
}

const TTS_UI_TEXT: Readonly<Record<Language, TtsUiLabelSet>> = {
  zh: { label: '语音播报', title: '语音播报', envTitle: '跨语言播报提示', envDesc: '开启独立播报语言时注入模型前缀，使气泡显示语言与语音播报语言分离。', envVarDesc: '当前生效的跨语言播报指令（未开启时为空）' },
  'zh-Hant': { label: '語音播報', title: '語音播報', envTitle: '跨語言播報提示', envDesc: '開啟獨立播報語言時注入模型前綴，使氣泡顯示語言與語音播報語言分離。', envVarDesc: '目前生效的跨語言播報指令（未開啟時為空）' },
  en: { label: 'Voice Output', title: 'Voice Output', envTitle: 'Cross-language speech prompt', envDesc: 'Injected into the system prefix when a spoken language override is active so bubble text and TTS audio use separate languages.', envVarDesc: 'Active cross-language speech instruction (empty when disabled)' },
  ja: { label: '音声読み上げ', title: '音声読み上げ', envTitle: '多言語読み上げプロンプト', envDesc: '独立した読み上げ言語が有効なときにシステムプレフィックスへ注入され、表示テキストと音声言語を分離します。', envVarDesc: '有効な多言語読み上げ指示（無効時は空）' },
  ko: { label: '음성 출력', title: '음성 출력', envTitle: '다국어 음성 출력 프롬프트', envDesc: '별도 음성 언어가 켜진 경우 시스템 프리픽스에 주입되어 말풍선 언어와 음성 언어를 분리합니다.', envVarDesc: '활성화된 다국어 음성 출력 지침(비활성 시 비어 있음)' },
  fr: { label: 'Synthèse vocale', title: 'Synthèse vocale', envTitle: 'Invite vocale multilingue', envDesc: 'Injectée dans le préfixe système lorsqu’une langue vocale distincte est active afin de séparer le texte affiché de la voix.', envVarDesc: 'Instruction vocale multilingue active (vide si désactivée)' },
  de: { label: 'Sprachausgabe', title: 'Sprachausgabe', envTitle: 'Mehrsprachiger Sprach-Prompt', envDesc: 'Wird bei aktiver abweichender Ausgabesprache in den System-Präfix eingefügt, um Anzeige- und Vorlesesprache zu trennen.', envVarDesc: 'Aktive Anweisung für abweichende Ausgabesprache (leer wenn deaktiviert)' },
  'es-419': { label: 'Salida de voz', title: 'Salida de voz', envTitle: 'Indicación de voz multilingüe', envDesc: 'Se inyecta en el prefijo del sistema cuando hay un idioma de voz distinto al texto en pantalla.', envVarDesc: 'Instrucción activa de idioma de voz (vacía si está desactivada)' },
  'pt-BR': { label: 'Saída de voz', title: 'Saída de voz', envTitle: 'Prompt de voz multilíngue', envDesc: 'Injetado no prefixo do sistema quando um idioma de voz separado está ativo para distinguir texto e fala.', envVarDesc: 'Instrução ativa de idioma de voz (vazia quando desativada)' },
  it: { label: 'Sintesi vocale', title: 'Sintesi vocale', envTitle: 'Prompt vocale multilingue', envDesc: 'Inserito nel prefisso di sistema quando è attiva una lingua vocale distinta dal testo mostrato.', envVarDesc: 'Istruzione attiva per la lingua vocale (vuota se disattivata)' },
  ru: { label: 'Озвучивание', title: 'Озвучивание', envTitle: 'Промпт раздельного языка озвучки', envDesc: 'Добавляется в системный префикс, когда язык озвучки отличается от языка текста в пузыре.', envVarDesc: 'Активная инструкция языка озвучки (пусто, если отключено)' },
};

const DESCRIBE: WorldDescribe = {
  tools: [],
  events: [],
};

export function ttsWorldDefinition(assembly: TtsWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: TTS_WORLD_ID,
    get label() {
      const lang = assembly.language?.() ?? 'zh';
      return (TTS_UI_TEXT[lang] ?? TTS_UI_TEXT.en).label;
    },
    defaults: () => ({ enabled: false }),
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
