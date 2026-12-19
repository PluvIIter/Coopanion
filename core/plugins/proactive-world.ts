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
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';
import type { DesktopTransitionEvent, SceneAppRule } from 'companion-context';
import {
  ProactiveEngine,
  type FocusSignalBus,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
  type ProactiveCandidate,
  type ProactiveConfig,
  type ProactiveReasonCode,
} from 'companion-proactive';
import type { AuxiliaryModelClient, CompanionGuardrailsReader, ModelSlotId } from 'companion-runtime';
import type { PluginModelSlotsBridge } from './model-slots-bridge.ts';
import { readPromptFile, resolvePromptFile } from './prompt-files.ts';

export const PROACTIVE_WORLD_ID = 'proactive';
export const PROACTIVE_EVENT_TYPE = 'proactive.outreach';
const PROACTIVE_TICK_MS = 60_000;
const ENV_PROMPT_PATH = fileURLToPath(new URL('./proactive-env.md', import.meta.url));

interface ProactiveScenarioSpec {
  tag: string;
  key: string;
  filename: string;
  defaultPath: string;
  title: { zh: string; en: string };
  description: { zh: string; en: string };
}

const SCENARIO_SPECS: Readonly<Record<ProactiveCandidate['kind'], ProactiveScenarioSpec>> = {
  startup_greeting: {
    tag: '启动问候',
    key: 'proactive.prompt.startup',
    filename: 'startup-greeting.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/startup-greeting.md', import.meta.url)),
    title: { zh: '场景：启动问候', en: 'Scenario: Startup greeting' },
    description: { zh: '触发启动问候时随事件附带的行为提示。', en: 'Guidance appended to startup greeting events.' },
  },
  break_reminder: {
    tag: '久坐提醒',
    key: 'proactive.prompt.break',
    filename: 'break-reminder.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/break-reminder.md', import.meta.url)),
    title: { zh: '场景：久坐提醒', en: 'Scenario: Break reminder' },
    description: { zh: '触发久坐提醒时随事件附带的行为提示。', en: 'Guidance appended to break reminder events.' },
  },
  game_companion: {
    tag: '游戏陪玩',
    key: 'proactive.prompt.game',
    filename: 'game-companion.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/game-companion.md', import.meta.url)),
    title: { zh: '场景：游戏陪玩', en: 'Scenario: Game companion' },
    description: { zh: '触发游戏陪玩时随事件附带的行为提示。', en: 'Guidance appended to game companion events.' },
  },
  desktop_transition: {
    tag: '状态转折',
    key: 'proactive.prompt.transition',
    filename: 'desktop-transition.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/desktop-transition.md', import.meta.url)),
    title: { zh: '场景：状态转折', en: 'Scenario: State transition' },
    description: { zh: '触发状态转折搭话时随事件附带的行为提示。', en: 'Guidance appended to state transition events.' },
  },
  visual_watch: {
    tag: '实时注视',
    key: 'proactive.prompt.visualWatch',
    filename: 'visual-watch.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/visual-watch.md', import.meta.url)),
    title: { zh: '场景：实时注视', en: 'Scenario: Visual watch' },
    description: { zh: '实时注视检测到值得开口的画面瞬间时随事件附带的行为提示。', en: 'Guidance appended to real-time visual watch events.' },
  },
  gentle_checkin: {
    tag: '日常陪伴',
    key: 'proactive.prompt.checkin',
    filename: 'gentle-checkin.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/gentle-checkin.md', import.meta.url)),
    title: { zh: '场景：日常陪伴', en: 'Scenario: Gentle check-in' },
    description: { zh: '触发日常主动陪伴时随事件附带的行为提示。', en: 'Guidance appended to gentle check-in events.' },
  },
};

const SCENARIO_KINDS: readonly ProactiveCandidate['kind'][] = [
  'startup_greeting',
  'break_reminder',
  'game_companion',
  'desktop_transition',
  'visual_watch',
  'gentle_checkin',
];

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
  readInputActivity?: (windowSec: number, intenseThresholdPct?: number) => InputActivitySnapshot;
  isFullscreenActive?: () => boolean;
  getSystemIdleMs?: () => number | null;
  isVoiceActive?: () => boolean;
  isUserBusy?: () => boolean;
  canDeliverProactive?: () => boolean;
  focusBus?: FocusSignalBus;
  isVisionAvailable?: () => boolean;
  isScreenshotAvailable?: () => boolean;
  sampleVisualPulse?: (nowMs: number, opts?: { dryRun?: boolean }) => Promise<{ frames: Array<{ at: number; jpegBase64: string; width: number; height: number }>; visualDelta: number } | null>;
  readRecentDialogue?: (limit: number) => string[];
  captureProactiveVisual?: () => Promise<{ text: string; blobs: BlobInput[] } | null>;
  legacyAttachVisual?: boolean;
  reloadPrefix?: () => Promise<void>;
  modelSlots?: PluginModelSlotsBridge;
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
  private visualWatchTimer: ReturnType<typeof setInterval> | null = null;
  private visualWatchIntervalMs = 0;
  private pendingVisualAttachment: { text: string; blobs: BlobInput[] } | null = null;
  private runGen = 0;
  private tickSeq = 0;
  private nextTickAt: number | null = null;
  private lastTick: { at: string; ok: boolean; reasonCode: ProactiveReasonCode } | null = null;
  private lastPrefixPolicyKey: string | null = null;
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
      isVisionAvailable: a.isVisionAvailable,
      isScreenshotAvailable: a.isScreenshotAvailable,
      sampleVisualPulse: a.sampleVisualPulse,
      readRecentDialogue: a.readRecentDialogue,
      focusBus: a.focusBus,
      autoAttachFocusBus: false,
      canDeliver: () => this.loopIdle && (a.canDeliverProactive?.() ?? true),
      deliver: (payload) => {
        const isForce = payload.force === true;
        if (!this.host || !this.running || !this.loopIdle) return false;
        if (this.a.guardrails.isPrivacyMode()) return false;
        const curCfg = this.proactive.getConfig();
        if (!isForce && (
          !curCfg.enabled
          || (payload.kind === 'visual_watch' && (!curCfg.decisionWatchEnabled || (this.a.isScreenshotAvailable && !this.a.isScreenshotAvailable())))
          || this.a.guardrails.isQuietHours()
          || this.a.isVoiceActive?.()
        )) return false;
        if (this.a.canDeliverProactive && !this.a.canDeliverProactive()) return false;
        this.pendingVisualAttachment = payload.preCapturedVisual ? {
          text: payload.preCapturedVisual.text,
          blobs: payload.preCapturedVisual.blobs.map((b) => ({
            bytes: b.bytes,
            mime: b.mime,
            name: b.name,
            fallbackText: b.fallbackText,
          })),
        } : null;
        this.host.pushDeferred({
          type: PROACTIVE_EVENT_TYPE,
          origin: 'internal',
          meta: { kind: payload.kind, topicKey: payload.topicKey, ...(isForce ? { force: true } : {}) },
          render: () => {
            const freshCfg = this.proactive.getConfig();
            const blocked = !this.running
              || this.a.guardrails.isPrivacyMode()
              || (payload.kind === 'visual_watch' && !this.pendingVisualAttachment)
              || (!isForce && (
                !freshCfg.enabled
                || (payload.kind === 'visual_watch' && (!freshCfg.decisionWatchEnabled || (this.a.isScreenshotAvailable && !this.a.isScreenshotAvailable())))
                || this.a.guardrails.isQuietHours()
                || this.a.isVoiceActive?.()
              ))
              || !this.proactive.hasPendingDelivery()
              || (this.a.canDeliverProactive && !this.a.canDeliverProactive());
            if (blocked) {
              // Release pendingDelivery immediately so suppressed events never stall proactive for 5m + 10m backoff.
              this.pendingVisualAttachment = null;
              this.proactive.abortPendingDelivery(0);
              return null;
            }
            const spec = SCENARIO_SPECS[payload.kind];
            const guidance = readPromptFile(this.a.deployDir, this.id, spec.filename, spec.defaultPath);
            return guidance
              ? `[${spec.tag}] ${payload.contextHint}\n${guidance}`
              : `[${spec.tag}] ${payload.contextHint}`;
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

  private prefixPolicyKey(): string {
    return `${this.proactive.getConfig().enabled}|${this.a.guardrails.isPrivacyMode()}`;
  }

  private triggerReloadAsync(): void {
    if (!this.a.reloadPrefix) return;
    void this.a.reloadPrefix().catch((err) => {
      console.warn('[proactive] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
    });
  }

  onGuardrailsChanged(): void {
    if (this.a.guardrails.isPrivacyMode()) {
      this.pendingVisualAttachment = null;
      this.proactive.abortPendingDelivery(0);
    }
    const key = this.prefixPolicyKey();
    if (this.lastPrefixPolicyKey !== null && key !== this.lastPrefixPolicyKey) {
      this.lastPrefixPolicyKey = key;
      this.triggerReloadAsync();
    }
  }

  envPromptVars(): Record<string, string> | null {
    const cfg = this.proactive.getConfig();
    const privacy = this.a.guardrails.isPrivacyMode();
    this.lastPrefixPolicyKey = `${cfg.enabled}|${privacy}`;
    if (!cfg.enabled || privacy) {
      return null;
    }
    return {};
  }

  tools(): ToolDef[] { return []; }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = PROACTIVE_UI_TEXT[language] ?? PROACTIVE_UI_TEXT.en;
    return {
      label: ui.label,
      promptDocs: [
        {
          key: 'proactive.envPrompt',
          title: ui.envTitle,
          description: ui.envDesc,
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
        },
        ...SCENARIO_KINDS.map((kind) => {
          const spec = SCENARIO_SPECS[kind];
          const isZh = language === 'zh' || language === 'zh-Hant';
          return {
            key: spec.key,
            title: isZh ? spec.title.zh : spec.title.en,
            description: isZh ? spec.description.zh : spec.description.en,
            ...resolvePromptFile(this.a.deployDir, this.id, spec.filename, spec.defaultPath),
          };
        }),
      ],
      panels: [
        { id: 'proactive', title: ui.title, getMethods: ['status', 'modelSlots'] },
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
          const prevKey = this.prefixPolicyKey();
          await this.proactive.saveConfig((args[0] ?? {}) as Partial<ProactiveConfig>);
          this.syncVisualWatchTimer();
          const nextKey = this.prefixPolicyKey();
          if (nextKey !== prevKey) {
            this.lastPrefixPolicyKey = nextKey;
            this.triggerReloadAsync();
          }
          return statusView();
        }
        if (method === 'triggerNow') return this.proactive.maybeTrigger({ force: true });
        if (method === 'testVisualWatch') return this.proactive.evaluateVisualWatchPulse({ dryRun: true });
        if (method === 'modelSlots') return this.a.modelSlots?.get() ?? null;
        if (method === 'bindModelSlot') {
          if (!this.a.modelSlots) throw new Error('模型槽位未就绪');
          const arg = (args[0] ?? {}) as { slot?: string; profileId?: string | null };
          const out = await this.a.modelSlots.bind(String(arg.slot ?? '') as ModelSlotId, typeof arg.profileId === 'string' ? arg.profileId : null);
          this.syncVisualWatchTimer();
          return out;
        }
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
      this.pendingVisualAttachment = null;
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
      if (kind === 'visual_watch') {
        const handoff = this.pendingVisualAttachment;
        this.pendingVisualAttachment = null;
        if (
          handoff
          && !privacy
          && (proactiveForced || (
            cfg.enabled
            && cfg.decisionWatchEnabled
            && !this.a.guardrails.isQuietHours()
            && !this.a.isVoiceActive?.()
            && (!this.a.isScreenshotAvailable || this.a.isScreenshotAvailable())
          ))
          && handoff.blobs.length > 0
          && (!this.a.canDeliverProactive || this.a.canDeliverProactive())
        ) {
          injectInternal(handoff.text, 'proactive_visual', handoff.blobs);
        } else {
          this.proactive.abortPendingDelivery(0);
          injectInternal('[实时注视画面] 实时画面在送达前已失效或被拦截，未附带截图；请勿提及画面内容，直接调用 end_turn。', 'proactive_visual');
        }
      } else if (kind === 'game_companion' && cfg.attachVisual && !privacy && this.a.captureProactiveVisual) {
        try {
          const captured = await this.a.captureProactiveVisual();
          const afterCfg = this.proactive.getConfig();
          if (
            this.running
            && afterCfg.attachVisual
            && !this.a.guardrails.isPrivacyMode()
            && (proactiveForced || (afterCfg.enabled && !this.a.guardrails.isQuietHours() && !this.a.isVoiceActive?.()))
            && (!this.a.canDeliverProactive || this.a.canDeliverProactive())
            && this.activeProactiveBatch
            && !this.activeProactiveBatch.mixedWithUser
            && captured
            && captured.blobs.length > 0
          ) {
            injectInternal(captured.text, 'proactive_visual', captured.blobs);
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
    this.pendingVisualAttachment = null;
    if (this.activeProactiveBatch && !this.activeProactiveBatch.spoken) {
      this.proactive.abortPendingDelivery();
    }
    this.activeProactiveBatch = null;
  }

  private syncVisualWatchTimer(): void {
    const cfg = this.proactive.getConfig();
    const shouldRun = this.running && cfg.enabled && cfg.decisionWatchEnabled;
    const intervalMs = Math.max(5_000, cfg.decisionPollSeconds * 1000);
    if (!shouldRun) {
      if (this.visualWatchTimer) clearInterval(this.visualWatchTimer);
      this.visualWatchTimer = null;
      this.visualWatchIntervalMs = 0;
      return;
    }
    if (this.visualWatchTimer && this.visualWatchIntervalMs === intervalMs) return;
    if (this.visualWatchTimer) clearInterval(this.visualWatchTimer);
    this.visualWatchIntervalMs = intervalMs;
    const gen = this.runGen;
    this.visualWatchTimer = setInterval(() => {
      if (!this.running || gen !== this.runGen) return;
      void this.proactive.evaluateVisualWatchPulse().catch((err) => {
        console.warn('[proactive] visual watch pulse failed:', err instanceof Error ? err.message : String(err));
      });
    }, intervalMs);
    this.visualWatchTimer.unref?.();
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
    this.syncVisualWatchTimer();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.loopIdle = true;
    this.runGen += 1;
    this.activeProactiveBatch = null;
    this.pendingVisualAttachment = null;
    this.nextTickAt = null;
    this.lastTick = null;
    this.a.onActiveChange?.(null);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.visualWatchTimer) clearInterval(this.visualWatchTimer);
    this.visualWatchTimer = null;
    this.visualWatchIntervalMs = 0;
    this.host = null;
    this.proactive.dispose();
    await this.proactive.flush();
  }
}

const PROACTIVE_UI_TEXT: Readonly<Record<Language, { label: string; title: string; envTitle: string; envDesc: string }>> = {
  zh: { label: '主动陪伴', title: '主动陪伴', envTitle: '主动陪伴提示词', envDesc: '注入系统前缀的主动陪伴行为准则，可按需修改。' },
  'zh-Hant': { label: '主動陪伴', title: '主動陪伴', envTitle: 'Proactive prompt', envDesc: 'Proactive companion instructions injected into the system prefix.' },
  en: { label: 'Proactive Companion', title: 'Proactive Companion', envTitle: 'Proactive prompt', envDesc: 'Proactive companion instructions injected into the system prefix.' },
  ja: { label: '能動的な声かけ', title: '能動的な声かけ', envTitle: 'Proactive prompt', envDesc: 'Proactive companion instructions injected into the system prefix.' },
  ko: { label: '능동적 대화', title: '능동적 대화', envTitle: 'Proactive prompt', envDesc: 'Proactive companion instructions injected into the system prefix.' },
  fr: { label: 'Présence proactive', title: 'Présence proactive', envTitle: 'Proactive prompt', envDesc: 'Proactive companion instructions injected into the system prefix.' },
  de: { label: 'Proaktive Begleitung', title: 'Proaktive Begleitung', envTitle: 'Proactive prompt', envDesc: 'Proactive companion instructions injected into the system prefix.' },
  'es-419': { label: 'Acompañamiento proactivo', title: 'Acompañamiento proactivo', envTitle: 'Proactive prompt', envDesc: 'Proactive companion instructions injected into the system prefix.' },
  'pt-BR': { label: 'Companhia proativa', title: 'Companhia proativa', envTitle: 'Proactive prompt', envDesc: 'Proactive companion instructions injected into the system prefix.' },
  it: { label: 'Compagnia proattiva', title: 'Compagnia proattiva', envTitle: 'Proactive prompt', envDesc: 'Proactive companion instructions injected into the system prefix.' },
  ru: { label: 'Инициативное общение', title: 'Инициативное общение', envTitle: 'Proactive prompt', envDesc: 'Proactive companion instructions injected into the system prefix.' },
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
