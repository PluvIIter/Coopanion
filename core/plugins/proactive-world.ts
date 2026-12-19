/**
 * Atomic Pluggable World Plugin: `world:proactive` (主动陪伴)
 *
 * Pure rhythm + scene/transition wake scheduler:
 * - Zero dependency on `world:memory` or `world:expression`.
 * - Reads global privacy & quiet hours solely from Layer-0 `CompanionGuardrailsReader`.
 * - Optionally consumes sanitized desktop context & visual capture callbacks from `world:environment`;
 *   when `world:environment` is disabled, degrades cleanly to pure rhythm check-ins.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';
import type { DesktopTransitionEvent, SceneAppRule } from 'companion-context';
import {
  ProactiveEngine,
  type FocusSignalBus,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
  type ProactiveConfig,
  type ProactiveReasonCode,
} from 'companion-proactive';
import type { AuxiliaryModelClient, CompanionGuardrailsReader } from 'companion-runtime';

export const PROACTIVE_WORLD_ID = 'proactive';
export const PROACTIVE_EVENT_TYPE = 'proactive.outreach';
const PROACTIVE_TICK_MS = 60_000;

function stripPetMarkup(raw: string): string {
  return raw.replace(/【[^】]*】|<[^>]*>|＜[^＞]*＞/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface ProactiveWorldAssembly {
  deployDir: string;
  client: AuxiliaryModelClient;
  /** Layer-0 global privacy & quiet-hours guardrails reader (SSOT). */
  guardrails: CompanionGuardrailsReader;
  /** Optional callbacks wired from `EnvironmentService` (all nullable when `world:environment` is off). */
  isEnvironmentAvailable?: () => boolean;
  getAfkPolicy?: () => { afkDeferEnabled: boolean; afkMinutes: number };
  getSceneRules?: () => SceneAppRule[];
  readTimelineSummary?: () => string | null;
  readActivitySummary?: () => string | null;
  readForegroundWindow?: (includeTitle: boolean) => ForegroundWindowInfo;
  readInputActivity?: (windowSec: number) => InputActivitySnapshot;
  isFullscreenActive?: () => boolean;
  getSystemIdleMs?: () => number | null;
  isVoiceActive?: () => boolean;
  isUserBusy?: () => boolean;
  canDeliverProactive?: () => boolean;
  focusBus?: FocusSignalBus;
  isVisionAvailable?: () => boolean;
  captureProactiveVisual?: () => Promise<{ text: string; blobs: BlobInput[] } | null>;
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
  private activeProactiveBatch: { spoken: boolean; mixedWithUser: boolean; kind: string | null; force: boolean } | null = null;

  constructor(private readonly a: ProactiveWorldAssembly) {
    const dir = join(a.deployDir, 'proactive');
    let hasExplicitAttachVisual = false;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, 'proactive_config.json'), 'utf8')) as { attachVisual?: unknown };
      hasExplicitAttachVisual = typeof parsed?.attachVisual === 'boolean';
    } catch { /* missing or unreadable config */ }
    this.proactive = new ProactiveEngine({
      dir,
      guardrails: a.guardrails,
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
        const isForce = payload.force === true;
        if (!this.host || !this.running || !this.loopIdle) return false;
        if (this.a.guardrails.isPrivacyMode()) return false;
        if (!isForce && (!this.proactive.getConfig().enabled || this.a.guardrails.isQuietHours())) return false;
        if (this.a.canDeliverProactive && !this.a.canDeliverProactive()) return false;
        this.host.pushDeferred({
          type: PROACTIVE_EVENT_TYPE,
          origin: 'internal',
          meta: { kind: payload.kind, topicKey: payload.topicKey, ...(isForce ? { force: true } : {}) },
          render: () => {
            const freshCfg = this.proactive.getConfig();
            const blocked = !this.running
              || this.a.guardrails.isPrivacyMode()
              || (!isForce && (!freshCfg.enabled || this.a.guardrails.isQuietHours()))
              || !this.proactive.hasPendingDelivery()
              || (this.a.canDeliverProactive && !this.a.canDeliverProactive());
            if (blocked) {
              // Release pendingDelivery immediately so suppressed events never stall proactive for 5m + 10m backoff.
              this.proactive.abortPendingDelivery(0);
              return null;
            }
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
          guardrails: this.a.guardrails.getSnapshot(),
          environmentAvailable: this.a.isEnvironmentAvailable?.() === true,
          visionAvailable: this.a.isVisionAvailable?.() === true,
          effectiveAfk: this.a.getAfkPolicy?.() ?? { afkDeferEnabled: false, afkMinutes: 10 },
          effectiveSceneRuleCount: (this.a.getSceneRules?.() ?? []).length,
          nextTickInMs: this.running && this.nextTickAt !== null ? Math.max(0, this.nextTickAt - Date.now()) : null,
          lastTick: this.lastTick ? { ...this.lastTick } : null,
        });
        if (method === 'status') return statusView();
        if (method === 'save') {
          await this.proactive.saveConfig((args[0] ?? {}) as Partial<ProactiveConfig>);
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
    let proactiveForced = false;
    let sawUserInteraction = false;

    for (const ev of events) {
      if (ev.type === PROACTIVE_EVENT_TYPE) {
        sawProactive = true;
        if (ev.meta && typeof ev.meta.kind === 'string') proactiveKind = ev.meta.kind;
        if (ev.meta?.force === true) proactiveForced = true;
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
        this.activeProactiveBatch = sawProactive ? { spoken: false, mixedWithUser: true, kind: proactiveKind, force: proactiveForced } : null;
        this.proactive.abortPendingDelivery();
      }
      return;
    }

    if (sawProactive) {
      const kind = proactiveKind ?? this.proactive.getPendingKind();
      this.activeProactiveBatch = { spoken: false, mixedWithUser: false, kind, force: proactiveForced };
      const cfg = this.proactive.getConfig();
      const privacy = this.a.guardrails.isPrivacyMode();
      if (kind === 'game_companion' && cfg.attachVisual && !privacy && this.a.captureProactiveVisual) {
        try {
          const captured = await this.a.captureProactiveVisual();
          const afterCfg = this.proactive.getConfig();
          if (
            this.running
            && afterCfg.attachVisual
            && !this.a.guardrails.isPrivacyMode()
            && (proactiveForced || (afterCfg.enabled && !this.a.guardrails.isQuietHours()))
            && (!this.a.canDeliverProactive || this.a.canDeliverProactive())
            && this.activeProactiveBatch
            && !this.activeProactiveBatch.mixedWithUser
            && captured
            && captured.blobs.length > 0
          ) {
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

  /** Enforces 3-layer anti-repeat on pure proactive turns (user directives are enforced by `world:expression`). */
  validateProactiveSpeech(script: string): string | null {
    if (!this.isPureProactiveBatch()) return null;
    const clean = stripPetMarkup(script);
    if (!clean) return null;
    const check = this.proactive.validateOutboundSpeech(clean);
    if (!check.ok) {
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

  /** Receives high-signal desktop state transitions from optional `world:environment`. */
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
    this.loopIdle = true;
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
      description: { zh: '主动陪伴引擎通过防打扰门控后投递的一次主动搭话提示。', en: 'Approved proactive companion prompt.' },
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
