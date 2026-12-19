/**
 * Independent Pluggable World Plugin: `world:proactive` (主动陪伴)
 *
 * Decoupled from `world:companion-brain` (memory & expression) and `world:screen-vision` (visual capability):
 * - Owns `ProactiveEngine` (`<deployDir>/proactive/`), the 60s admission/outreach tick, and per-batch
 *   outbound validation + commit-on-delivery accounting.
 * - Optionally collaborates with `world:companion-brain` (pinned commitments & user directive hard gate)
 *   and `world:screen-vision` (direct 1-turn visual attachment on `game_companion` outreach when opted in).
 * - Disabling this World immediately stops the 60s timer, detaches FocusSignalBus listeners, and flushes state.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';
import type { ExpressionGuard } from 'companion-expression';
import type { DesktopTransitionEvent, SceneAppRule } from 'companion-context';
import type { MemoryEngine } from 'companion-memory';
import {
  ProactiveEngine,
  type FocusSignalBus,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
  type ProactiveConfig,
  type ProactiveReasonCode,
} from 'companion-proactive';
import type { AuxiliaryModelClient } from 'companion-runtime';

export const PROACTIVE_WORLD_ID = 'proactive';
export const PROACTIVE_EVENT_TYPE = 'proactive.outreach';
const PROACTIVE_TICK_MS = 60_000;

function stripPetMarkup(raw: string): string {
  return raw.replace(/【[^】]*】|<[^>]*>|＜[^＞]*＞/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface ProactiveWorldAssembly {
  deployDir: string;
  client: AuxiliaryModelClient;
  /** Optional dynamic getters for `world:companion-brain` subsystems (null when disabled). */
  getMemory?: () => MemoryEngine | null;
  getExpression?: () => ExpressionGuard | null;
  /** Global privacy boundary reader (when true, blocks foreground titles and visual capture). */
  isPrivacyMode?: () => boolean;
  /** Optional SSOT AFK policy reader from `DesktopContextEngine`. */
  getAfkPolicy?: () => { afkDeferEnabled: boolean; afkMinutes: number };
  /** Optional SSOT scene rules reader from `DesktopContextEngine`. */
  getSceneRules?: () => SceneAppRule[];
  /** Optional debounced recent activity timeline reader from `DesktopContextEngine`. */
  readTimelineSummary?: () => string | null;
  /** Returns true when desktop-pet is connected and Core event bus is not paused. */
  canDeliverProactive?: () => boolean;
  readActivitySummary?: () => string | null;
  readForegroundWindow?: (includeTitle: boolean) => ForegroundWindowInfo;
  readInputActivity?: (windowSec: number) => InputActivitySnapshot;
  isFullscreenActive?: () => boolean;
  getSystemIdleMs?: () => number | null;
  isVoiceActive?: () => boolean;
  isUserBusy?: () => boolean;
  focusBus?: FocusSignalBus;
  /** Returns true when `world:screen-vision` is active with screenshot or rolling video enabled. */
  isVisionAvailable?: () => boolean;
  /** Captures recent rolling video/keyframes or current screenshot directly for game-companion outreach. */
  captureProactiveVisual?: () => Promise<{ text: string; blobs: BlobInput[] } | null>;
  /** Notifies dependent worlds (e.g. `world:screen-vision`) when AFK threshold or scene rules change. */
  onConfigChange?: () => void;
  /** Optional legacy `proactiveAttachVisual` flag migrated from pre-refactor `vision_config.json`. */
  legacyAttachVisual?: boolean;
  language?: () => Language;
  onActiveChange?: (world: ProactiveWorld | null) => void;
}

export class ProactiveWorld implements World {
  readonly id = PROACTIVE_WORLD_ID;
  readonly proactive: ProactiveEngine;

  private host: WorldHost | null = null;
  private running = false;
  private loopIdle = true;
  private timer: ReturnType<typeof setInterval> | null = null;
  private runGen = 0;
  private tickSeq = 0;
  private nextTickAt: number | null = null;
  private lastTick: { at: string; ok: boolean; reasonCode: ProactiveReasonCode } | null = null;
  private activeProactiveBatch: { spoken: boolean; mixedWithUser: boolean; kind: string | null } | null = null;

  constructor(private readonly a: ProactiveWorldAssembly) {
    const dir = join(a.deployDir, 'proactive');
    let hasExplicitAttachVisual = false;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, 'proactive_config.json'), 'utf8')) as { attachVisual?: unknown };
      hasExplicitAttachVisual = typeof parsed?.attachVisual === 'boolean';
    } catch { /* missing or unreadable config */ }
    this.proactive = new ProactiveEngine({
      dir,
      getMemory: a.getMemory,
      getExpression: a.getExpression,
      isPrivacyMode: a.isPrivacyMode,
      getAfkPolicy: a.getAfkPolicy,
      getSceneRules: a.getSceneRules,
      readTimelineSummary: a.readTimelineSummary,
      client: a.client,
      readActivitySummary: a.readActivitySummary,
      readForegroundWindow: a.readForegroundWindow,
      readInputActivity: a.readInputActivity,
      isFullscreenActive: a.isFullscreenActive,
      getSystemIdleMs: a.getSystemIdleMs,
      isVoiceActive: a.isVoiceActive,
      isUserBusy: a.isUserBusy,
      focusBus: a.focusBus,
      autoAttachFocusBus: false,
      canDeliver: () => this.loopIdle && (a.canDeliverProactive?.() ?? true),
      deliver: (payload) => {
        if (!this.host || !this.running || !this.loopIdle) return false;
        if (this.a.canDeliverProactive && !this.a.canDeliverProactive()) return false;
        this.host.pushDeferred({
          type: PROACTIVE_EVENT_TYPE,
          origin: 'internal',
          meta: { kind: payload.kind, topicKey: payload.topicKey },
          render: () => {
            if (!this.running || !this.proactive.hasPendingDelivery()) return null;
            return `[主动陪伴时机] ${payload.contextHint}\n请自行决定此刻是否开口：如果适合，用你自己的自然语气经 pet_say 说 1~2 句简短的话（遵守用户禁令并避免重复近期说过的话）；如果此刻不适合打扰，请直接调用 end_turn 保持安静。`;
          },
        }, { trigger: 'flush' });
        return 'queued';
      },
    });
    if (!hasExplicitAttachVisual && typeof a.legacyAttachVisual === 'boolean') {
      this.proactive.updateConfig({ attachVisual: a.legacyAttachVisual });
    }
  }

  get isRunning(): boolean {
    return this.running;
  }

  onRunPhase(phase: RunPhase): void {
    this.loopIdle = phase.state === 'idle';
  }

  envPromptVars(): null { return null; }
  tools(): ToolDef[] { return []; }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = PROACTIVE_UI_TEXT[language] ?? PROACTIVE_UI_TEXT.en;
    return {
      label: ui.label,
      panels: [
        { id: 'proactive', title: ui.title, getMethods: ['status'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'proactive') throw new Error(`no panel ${panel}`);
        const statusView = () => ({
          ...this.proactive.getStatus(),
          worldRunning: this.running,
          visionAvailable: this.a.isVisionAvailable?.() === true,
          privacyMode: this.a.isPrivacyMode ? this.a.isPrivacyMode() : this.proactive.getConfig().privacyMode,
          policyManagedExternally: Boolean(this.a.getAfkPolicy || this.a.getSceneRules),
          effectiveAfk: this.a.getAfkPolicy
            ? this.a.getAfkPolicy()
            : { afkDeferEnabled: this.proactive.getConfig().afkDeferEnabled, afkMinutes: this.proactive.getConfig().afkMinutes },
          effectiveSceneRuleCount: (this.a.getSceneRules ? this.a.getSceneRules() : this.proactive.getConfig().sceneRules).length,
          nextTickInMs: this.running && this.nextTickAt !== null ? Math.max(0, this.nextTickAt - Date.now()) : null,
          lastTick: this.lastTick ? { ...this.lastTick } : null,
        });
        if (method === 'status') return statusView();
        if (method === 'save') {
          this.proactive.updateConfig((args[0] ?? {}) as Partial<ProactiveConfig>);
          await this.proactive.flushStrict();
          this.a.onConfigChange?.();
          return statusView();
        }
        if (method === 'triggerNow') return this.proactive.maybeTrigger({ force: true });
        throw new Error(`no method ${method}`);
      },
    };
  }

  async handleDelivery(
    events: readonly EventEnvelope[],
    injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void,
  ): Promise<void> {
    if (!this.running || events.length === 0) return;

    let sawProactive = false;
    let proactiveKind: string | null = null;
    let sawUserInteraction = false;

    for (const ev of events) {
      if (ev.type === PROACTIVE_EVENT_TYPE) {
        sawProactive = true;
        if (ev.meta && typeof ev.meta.kind === 'string') proactiveKind = ev.meta.kind;
        continue;
      }
      if (
        ev.type === 'desktop-pet.touch'
        || ev.type === 'desktop-pet.message'
        || ev.type === 'desktop-pet.speech'
        || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true)
      ) {
        sawUserInteraction = true;
      }
    }

    if (sawUserInteraction) {
      this.proactive.noteUserEngagement();
      if (sawProactive || this.activeProactiveBatch) {
        this.activeProactiveBatch = sawProactive ? { spoken: false, mixedWithUser: true, kind: proactiveKind } : null;
        this.proactive.abortPendingDelivery();
      }
      return;
    }

    if (sawProactive) {
      const kind = proactiveKind ?? this.proactive.getPendingKind();
      this.activeProactiveBatch = { spoken: false, mixedWithUser: false, kind };
      const cfg = this.proactive.getConfig();
      const privacy = this.a.isPrivacyMode ? this.a.isPrivacyMode() : cfg.privacyMode;
      // Direct 1-turn visual attachment on game-companion outreach when opted in and screen-vision is available
      if (kind === 'game_companion' && cfg.attachVisual && !privacy && this.a.captureProactiveVisual) {
        try {
          const captured = await this.a.captureProactiveVisual();
          if (this.running && this.activeProactiveBatch && !this.activeProactiveBatch.mixedWithUser && captured && captured.blobs.length > 0) {
            injectInternal(`${captured.text} 请直接结合画面内容简短搭一句（1~2 句）；若此刻不适合打扰请直接调用 end_turn。`, 'proactive_visual', captured.blobs);
          }
        } catch (err) {
          console.warn('[proactive] direct visual capture failed:', err instanceof Error ? err.message : String(err));
        }
      }
    }
  }

  isPureProactiveBatch(): boolean {
    return this.activeProactiveBatch !== null && !this.activeProactiveBatch.mixedWithUser;
  }

  validateProactiveSpeech(script: string): string | null {
    if (!this.activeProactiveBatch) return null;
    const clean = stripPetMarkup(script);
    if (!clean) return null;
    const expr = this.a.getExpression?.() ?? null;
    if (this.activeProactiveBatch.mixedWithUser) {
      if (expr && expr.checkProactiveDirectives(clean).blocked) {
        const hit = expr.directives.checkHardGate(clean).matches[0];
        const detail = hit ? `（规则「${hit.rule}」/ 关键词「${hit.keyword}」）` : '';
        return `[blocked] 回复内容触发了用户设定的禁令词${detail}，已拦截。请换一种说法回应用户。`;
      }
      return null;
    }
    const check = this.proactive.validateOutboundSpeech(clean);
    if (!check.ok) {
      if (check.reason === 'blocked_directive') {
        const hit = expr?.directives.checkHardGate(clean).matches[0];
        const detail = hit ? `（规则「${hit.rule}」/ 关键词「${hit.keyword}」）` : '';
        return `[blocked] 这句主动搭话触发了用户设定的禁令词${detail}，已拦截。请直接调用 end_turn 保持安静。`;
      }
      return '[blocked] 这句主动搭话与近期内容过于重复，已拦截。请直接调用 end_turn 保持安静。';
    }
    return null;
  }

  onAssistantSpeechDelivered(script: string): void {
    if (!this.running) return;
    const clean = stripPetMarkup(script);
    if (!clean) return;
    if (this.isPureProactiveBatch()) {
      this.activeProactiveBatch!.spoken = true;
      this.proactive.confirmPendingDelivery(clean);
    }
  }

  onBatchOrTurnEnded(): void {
    if (this.activeProactiveBatch && !this.activeProactiveBatch.spoken) {
      this.proactive.abortPendingDelivery();
    }
    this.activeProactiveBatch = null;
  }

  /** Receives high-signal desktop state transitions from `DesktopContextEngine`. */
  onDesktopTransition(ev: DesktopTransitionEvent): void {
    if (!this.running || !this.loopIdle) return;
    const gen = this.runGen;
    const seq = ++this.tickSeq;
    void this.proactive.triggerFromTransition(ev).then((out) => {
      if (!this.running || gen !== this.runGen || seq !== this.tickSeq) return;
      this.lastTick = { at: new Date().toISOString(), ok: out.ok, reasonCode: out.reasonCode };
    }).catch((err) => {
      console.warn('[proactive] transition trigger failed:', err instanceof Error ? err.message : String(err));
    });
  }

  async start(host: WorldHost): Promise<void> {
    if (this.running) {
      this.host = host;
      return;
    }
    this.host = host;
    this.running = true;
    const gen = ++this.runGen;
    this.proactive.attachFocusBus();
    this.a.onActiveChange?.(this);
    if (this.timer) clearInterval(this.timer);
    this.nextTickAt = Date.now() + PROACTIVE_TICK_MS;
    this.lastTick = null;
    this.timer = setInterval(() => {
      if (!this.running || gen !== this.runGen) return;
      const seq = ++this.tickSeq;
      this.nextTickAt = Date.now() + PROACTIVE_TICK_MS;
      void this.proactive.maybeTrigger().then((out) => {
        if (!this.running || gen !== this.runGen || seq !== this.tickSeq) return;
        this.lastTick = { at: new Date().toISOString(), ok: out.ok, reasonCode: out.reasonCode };
      }).catch((err) => {
        console.warn('[proactive] tick failed:', err instanceof Error ? err.message : String(err));
      });
    }, PROACTIVE_TICK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.runGen += 1;
    this.activeProactiveBatch = null;
    this.nextTickAt = null;
    this.lastTick = null;
    this.a.onActiveChange?.(null);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.host = null;
    this.proactive.dispose();
    await this.proactive.flush();
  }
}

const PROACTIVE_UI_TEXT: Readonly<Record<Language, { label: string; title: string }>> = {
  zh: { label: '主动陪伴', title: '主动陪伴' },
  'zh-Hant': { label: '主動陪伴', title: '主動陪伴' },
  en: { label: 'Proactive Companion', title: 'Proactive Companion' },
  ja: { label: '能動的な声かけ', title: '能動的な声かけ' },
  ko: { label: '능동적 대화', title: '능동적 대화' },
  fr: { label: 'Présence proactive', title: 'Présence proactive' },
  de: { label: 'Proaktive Begleitung', title: 'Proaktive Begleitung' },
  'es-419': { label: 'Acompañamiento proactivo', title: 'Acompañamiento proactivo' },
  'pt-BR': { label: 'Companhia proativa', title: 'Companhia proativa' },
  it: { label: 'Compagnia proattiva', title: 'Compagnia proattiva' },
  ru: { label: 'Инициативное общение', title: 'Инициативное общение' },
};

const DESCRIBE: WorldDescribe = {
  tools: [],
  events: [
    {
      type: PROACTIVE_EVENT_TYPE,
      description: { zh: '主动陪伴引擎通过防打扰与禁令门控后投递的一次主动搭话提示。', en: 'Approved proactive companion prompt.' },
      trigger: 'flush',
    },
  ],
};

export function proactiveWorldDefinition(assembly: ProactiveWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: PROACTIVE_WORLD_ID,
    get label() {
      const lang = assembly.language?.() ?? 'zh';
      return (PROACTIVE_UI_TEXT[lang] ?? PROACTIVE_UI_TEXT.en).label;
    },
    defaults: () => ({ enabled: false }),
    create: () => {
      assembly.onActiveChange?.(null);
      return new ProactiveWorld(assembly);
    },
    describe: DESCRIBE,
  };
}
