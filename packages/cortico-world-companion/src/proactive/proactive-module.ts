/**
 * Standalone Cortico World Plugin: `cortico-world-proactive` (主动陪伴)
 *
 * Pure rhythm + scene/transition + Catch-and-Confirm visual watch scheduler.
 * Consumes optional desktop context, screen vision, OS sensors, and auxiliary
 * Decision models exclusively through `InternalCompanionBus` and `ContextBlockRegistry`
 * — zero direct imports of sibling World packages.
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
  type ProactiveScenarioKind,
} from 'companion-proactive';
import {
  type AuxiliaryModelClient,
  type CompanionGuardrailsReader,
  type ModelSlotId,
} from 'companion-runtime';
import { createInternalCompanionBus, type InternalCompanionBus } from '../internal-bus.ts';
import { readPromptFile, resolvePromptFile } from './prompt-files.ts';

export const PROACTIVE_WORLD_ID = 'proactive';
export const PROACTIVE_EVENT_TYPE = 'proactive.outreach';
const PROACTIVE_TICK_MS = 60_000;
const PROACTIVE_SLOT_IDS: readonly ModelSlotId[] = ['proactive.watch', 'proactive.scene'];
const ENV_PROMPT_PATH = fileURLToPath(new URL('../companion-env.md', import.meta.url));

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

const SCENARIO_KINDS: readonly ProactiveScenarioKind[] = [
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

const FALLBACK_GUARDRAILS: CompanionGuardrailsReader = {
  isPrivacyMode: () => false,
  isQuietHours: () => false,
  getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
};

export interface ProactiveWorldAssembly {
  deployDir: string;
  ownerWorldId?: string;
  bus?: InternalCompanionBus;
  /** Optional explicit overrides for standalone unit tests. */
  client?: AuxiliaryModelClient;
  guardrails?: CompanionGuardrailsReader;
  focusBus?: FocusSignalBus;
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
  isVisionAvailable?: () => boolean;
  isScreenshotAvailable?: () => boolean;
  sampleVisualPulse?: (nowMs: number, opts?: { dryRun?: boolean }) => Promise<{ frames: Array<{ at: number; jpegBase64: string; width: number; height: number }>; visualDelta: number } | null>;
  readRecentDialogue?: (limit: number) => string[];
  captureProactiveVisual?: () => Promise<{ text: string; blobs: BlobInput[] } | null>;
  legacyAttachVisual?: boolean;
  reloadPrefix?: () => Promise<void>;
  language?: () => Language;
  onActiveChange?: (world: ProactiveWorld | null) => void;
}

export class ProactiveWorld implements World {
  readonly id = PROACTIVE_WORLD_ID;
  readonly proactive: ProactiveEngine;
  private readonly bus: InternalCompanionBus;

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
  private disposers: Array<() => void> = [];
  private unsubTransition: (() => void) | null = null;
  private subscribedDesktopRef: InternalCompanionBus['desktopContext'] = null;
  private watchAbort: AbortController | null = null;

  constructor(private readonly a: ProactiveWorldAssembly) {
    this.bus = a.bus ?? createInternalCompanionBus();
    const dir = join(a.deployDir, 'proactive');
    let hasExplicitAttachVisual = false;
    let hasExplicitRecipes = false;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, 'proactive_config.json'), 'utf8')) as {
        attachVisual?: unknown;
        recipes?: unknown;
      };
      hasExplicitAttachVisual = typeof parsed?.attachVisual === 'boolean';
      hasExplicitRecipes = Boolean(parsed?.recipes && typeof parsed.recipes === 'object');
    } catch { /* missing or unreadable config */ }

    const guardrailsReader: CompanionGuardrailsReader = {
      isPrivacyMode: () => this.getGuardrails().isPrivacyMode(),
      isQuietHours: (nowMs?: number) => this.getGuardrails().isQuietHours(nowMs),
      getSnapshot: () => this.getGuardrails().getSnapshot(),
    };
    const auxClientProxy = {
      hasSlot: (slot: ModelSlotId) => this.getClient()?.hasSlot(slot) ?? false,
      decide: (req: Parameters<AuxiliaryModelClient['decide']>[0]) => {
        const c = this.getClient();
        if (!c) return Promise.resolve(null);
        return c.decide(req);
      },
    } as unknown as AuxiliaryModelClient;

    this.proactive = new ProactiveEngine({
      dir,
      guardrails: guardrailsReader,
      getAfkPolicy: () => (this.a.getAfkPolicy ? this.a.getAfkPolicy() : (this.bus.desktopContext?.isAvailable() ? this.bus.desktopContext.getAfkPolicy() : { afkDeferEnabled: false, afkMinutes: 10 })),
      getSceneRules: () => (this.a.getSceneRules ? this.a.getSceneRules() : (this.bus.desktopContext?.isAvailable() ? this.bus.desktopContext.getSceneRules() : [])),
      readTimelineSummary: () => (this.a.readTimelineSummary ? this.a.readTimelineSummary() : (this.bus.desktopContext?.isAvailable() ? this.bus.desktopContext.readSanitizedTimelineSummary(8) : null)),
      client: auxClientProxy,
      readActivitySummary: () => (this.a.readActivitySummary ? this.a.readActivitySummary() : (this.bus.desktopContext?.isAvailable() ? this.bus.desktopContext.readSanitizedActivitySummary() : null)),
      readForegroundWindow: (includeTitle) => (
        this.a.readForegroundWindow
          ? this.a.readForegroundWindow(includeTitle)
          : (this.bus.desktopContext?.isAvailable()
            ? this.bus.desktopContext.readSanitizedForegroundWindow(includeTitle)
            : { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' })
      ),
      readInputActivity: (windowSec, intenseThresholdPct) => (
        this.a.readInputActivity
          ? this.a.readInputActivity(windowSec, intenseThresholdPct)
          : (this.bus.desktopContext?.readInputActivity(windowSec, intenseThresholdPct) ?? {
              idleMs: this.bus.getSystemIdleMs?.() ?? null,
              keyboardMouseIdleMs: this.bus.getSystemIdleMs?.() ?? null,
              gamepadIdleMs: null,
              gamepadActive: false,
              intensity: 'idle',
              activeTicksInWindow: 0,
              windowSec,
            })
      ),
      isFullscreenActive: () => (this.a.isFullscreenActive ? this.a.isFullscreenActive() : (this.bus.isFullscreenActive?.() ?? this.bus.desktopContext?.isFullscreenActive() ?? false)),
      getSystemIdleMs: () => (this.a.getSystemIdleMs ? this.a.getSystemIdleMs() : (this.bus.getSystemIdleMs?.() ?? this.bus.desktopContext?.getSystemIdleMs() ?? null)),
      isVoiceActive: () => (this.a.isVoiceActive ? this.a.isVoiceActive() : (this.bus.isVoiceActive?.() ?? false)),
      isUserBusy: () => (this.a.isUserBusy ? this.a.isUserBusy() : (this.bus.isUserBusy?.() ?? false)),
      isVisionAvailable: () => this.isVisionOk(),
      isScreenshotAvailable: () => this.isScreenshotOk(),
      sampleVisualPulse: (nowMs, opts) => (
        this.a.sampleVisualPulse
          ? this.a.sampleVisualPulse(nowMs, opts)
          : (this.bus.visualPulse ? this.bus.visualPulse.sampleVisualPulse(nowMs, opts) : Promise.resolve(null))
      ),
      readRecentDialogue: (limit) => (
        this.a.readRecentDialogue
          ? this.a.readRecentDialogue(limit)
          : (this.bus.readRecentDialogue?.(limit) ?? [])
      ),
      focusBus: a.focusBus as FocusSignalBus | undefined,
      autoAttachFocusBus: false,
      canDeliver: () => this.loopIdle && (this.a.canDeliverProactive ? this.a.canDeliverProactive() : (this.bus.canDeliverProactive?.() ?? true)),
      deliver: (payload) => {
        const isForce = payload.force === true;
        if (!this.host || !this.running || !this.loopIdle) return false;
        if (this.getGuardrails().isPrivacyMode()) return false;
        const curCfg = this.proactive.getConfig();
        if (!isForce && (
          !curCfg.enabled
          || (payload.kind === 'visual_watch' && (!curCfg.decisionWatchEnabled || !this.isScreenshotOk()))
          || this.getGuardrails().isQuietHours()
          || this.isVoiceNow()
        )) return false;
        if (!this.canDeliverNow()) return false;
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
              || this.getGuardrails().isPrivacyMode()
              || (payload.kind === 'visual_watch' && !this.pendingVisualAttachment)
              || (!isForce && (
                !freshCfg.enabled
                || (payload.kind === 'visual_watch' && (!freshCfg.decisionWatchEnabled || !this.isScreenshotOk()))
                || this.getGuardrails().isQuietHours()
                || this.isVoiceNow()
              ))
              || !this.proactive.hasPendingDelivery()
              || !this.canDeliverNow();
            if (blocked) {
              this.pendingVisualAttachment = null;
              this.proactive.abortPendingDelivery(0);
              return null;
            }
            const spec = SCENARIO_SPECS[payload.kind];
            const guidance = readPromptFile(this.a.deployDir, this.a.ownerWorldId ?? this.id, spec.filename, spec.defaultPath);
            return guidance
              ? `[${spec.tag}] ${payload.contextHint}\n${guidance}`
              : `[${spec.tag}] ${payload.contextHint}`;
          },
        }, { trigger: 'flush' });
        return 'queued';
      },
    });
    if (!hasExplicitAttachVisual && !hasExplicitRecipes && typeof a.legacyAttachVisual === 'boolean') {
      this.proactive.updateConfig({ attachVisual: a.legacyAttachVisual });
    }
  }

  private getGuardrails(): CompanionGuardrailsReader {
    return this.a.guardrails ?? this.bus.guardrails ?? FALLBACK_GUARDRAILS;
  }

  private getClient(): AuxiliaryModelClient | null {
    return this.a.client ?? this.bus.auxClient ?? null;
  }

  private isVoiceNow(): boolean {
    return Boolean(this.a.isVoiceActive ? this.a.isVoiceActive() : this.bus.isVoiceActive?.());
  }

  private canDeliverNow(): boolean {
    return this.a.canDeliverProactive ? this.a.canDeliverProactive() : (this.bus.canDeliverProactive?.() ?? true);
  }

  private isEnvAvailable(): boolean {
    return this.a.isEnvironmentAvailable ? this.a.isEnvironmentAvailable() : Boolean(this.bus.desktopContext?.isAvailable());
  }

  private isVisionOk(): boolean {
    return this.a.isVisionAvailable ? this.a.isVisionAvailable() : Boolean(this.bus.visualPulse?.isAnyVisualAvailable());
  }

  private isScreenshotOk(): boolean {
    if (this.a.isScreenshotAvailable) return this.a.isScreenshotAvailable();
    if (this.bus.visualPulse) return this.bus.visualPulse.isScreenshotAvailable();
    return this.a.isVisionAvailable ? this.a.isVisionAvailable() : false;
  }

  private reloadPrefix(): Promise<void> {
    const fn = this.a.reloadPrefix ?? this.bus.reloadPrefix;
    return fn ? fn() : Promise.resolve();
  }

  get isRunning(): boolean {
    return this.running;
  }

  onRunPhase(phase: RunPhase): void {
    this.loopIdle = phase.state === 'idle';
  }

  private prefixPolicyKey(): string {
    return `${this.proactive.getConfig().enabled}|${this.getGuardrails().isPrivacyMode()}`;
  }

  private triggerReloadAsync(): void {
    void this.reloadPrefix().catch((err) => {
      console.warn('[proactive] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
    });
  }

  private lastHostDndOwner: string | null = null;

  private syncHostTemporaryDnd(): void {
    const g = this.bus.guardrails;
    if (!g) return;
    const dnd = g.getTemporaryDnd?.();
    if (!dnd) return;
    if (dnd.active && dnd.ownerId) {
      if (this.lastHostDndOwner && this.lastHostDndOwner !== dnd.ownerId) {
        this.proactive.focusBus.setFocusLock(this.lastHostDndOwner, false);
      }
      this.lastHostDndOwner = dnd.ownerId;
      this.proactive.focusBus.setFocusLock(dnd.ownerId, true, {
        ...(dnd.label ? { label: dnd.label } : {}),
        ...(dnd.expiresAtMs !== undefined ? { expiresAtMs: dnd.expiresAtMs } : {}),
      });
    } else if (this.lastHostDndOwner) {
      this.proactive.focusBus.setFocusLock(this.lastHostDndOwner, false);
      this.lastHostDndOwner = null;
    }
  }

  onGuardrailsChanged(): void {
    this.syncHostTemporaryDnd();
    if (this.getGuardrails().isPrivacyMode()) {
      this.pendingVisualAttachment = null;
      this.watchAbort?.abort();
      this.watchAbort = new AbortController();
      this.proactive.abortPendingDelivery(0);
    }
    const key = this.prefixPolicyKey();
    if (this.lastPrefixPolicyKey !== null && key !== this.lastPrefixPolicyKey) {
      this.lastPrefixPolicyKey = key;
      this.triggerReloadAsync();
    }
  }

  private syncDesktopTransitionSub(): void {
    const dc = this.bus.desktopContext;
    if (dc === this.subscribedDesktopRef) return;
    this.unsubTransition?.();
    this.unsubTransition = null;
    this.subscribedDesktopRef = dc;
    if (dc) {
      this.unsubTransition = dc.onTransition((ev) => this.onDesktopTransition(ev));
    }
  }

  envPromptVars(): Record<string, string> | null {
    const cfg = this.proactive.getConfig();
    const privacy = this.getGuardrails().isPrivacyMode();
    this.lastPrefixPolicyKey = `${cfg.enabled}|${privacy}`;
    if (!cfg.enabled || privacy) return null;
    return {
      'proactive.section': [
        '## Proactive Companion',
        '',
        '- Messages from the proactive companion scheduler arrive with a scenario tag and that scenario\'s guidance after passing quiet-hours and scene gates.',
        '- Decide on your own whether to speak: when it fits the moment, say 1-2 short, natural lines via `pet_say` grounded in verifiable context and memory; otherwise call `end_turn` silently.',
        '- Respect all user directives and avoid repeating recent outreach.',
      ].join('\n'),
    };
  }

  promptDocs(language: Language = 'zh', ownerWorldId = this.a.ownerWorldId ?? this.id) {
    const isZh = language === 'zh' || language === 'zh-Hant';
    return SCENARIO_KINDS.map((kind) => {
      const spec = SCENARIO_SPECS[kind];
      return {
        key: spec.key,
        title: isZh ? spec.title.zh : spec.title.en,
        description: isZh ? spec.description.zh : spec.description.en,
        ...resolvePromptFile(this.a.deployDir, ownerWorldId, spec.filename, spec.defaultPath),
      };
    });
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
            ...resolvePromptFile(this.a.deployDir, this.a.ownerWorldId ?? this.id, spec.filename, spec.defaultPath),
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
          guardrails: this.getGuardrails().getSnapshot(),
          environmentAvailable: this.isEnvAvailable(),
          visionAvailable: this.isVisionOk(),
          effectiveAfk: this.a.getAfkPolicy ? this.a.getAfkPolicy() : (this.bus.desktopContext?.isAvailable() ? this.bus.desktopContext.getAfkPolicy() : { afkDeferEnabled: false, afkMinutes: 10 }),
          effectiveSceneRuleCount: (this.a.getSceneRules ? this.a.getSceneRules() : (this.bus.desktopContext?.isAvailable() ? this.bus.desktopContext.getSceneRules() : [])).length,
          availableBlocks: this.bus.blocks.list('text'),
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
        if (method === 'modelSlots') {
          return this.bus.modelPool?.getSlotsView(PROACTIVE_SLOT_IDS) ?? null;
        }
        if (method === 'bindModelSlot') {
          const pool = this.bus.modelPool;
          if (!pool) throw new Error('模型槽位未就绪');
          const arg = (args[0] ?? {}) as { slot?: string; profileId?: string | null };
          const slot = String(arg.slot ?? '') as ModelSlotId;
          if (!PROACTIVE_SLOT_IDS.includes(slot)) {
            throw new Error(`此扩展无权绑定模型槽位: ${slot}`);
          }
          const marks = pool.markSeq();
          pool.bindSlot(slot, typeof arg.profileId === 'string' ? arg.profileId : null);
          await pool.flushStrictSince(marks);
          this.syncVisualWatchTimer();
          return pool.getSlotsView(PROACTIVE_SLOT_IDS);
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

    if (!sawProactive) return;

    const kind = (proactiveKind ?? this.proactive.getPendingKind()) as ProactiveScenarioKind | null;
    this.activeProactiveBatch = { spoken: false, mixedWithUser: false, kind, force: proactiveForced };
    const cfg = this.proactive.getConfig();
    const privacy = this.getGuardrails().isPrivacyMode();
    const recipe = kind && cfg.recipes[kind] ? cfg.recipes[kind] : null;
    const acceptsImage = this.host?.modelFacts?.accepts?.('image/jpeg') !== false;
    const acceptsVideo = this.host?.modelFacts?.accepts?.('video/webm') === true;

    // 1. Collect checked composable text blocks from any installed sensor World
    const hasAvailableRecipeBlock = recipe
      && recipe.enabled
      && recipe.contextBlocks.some((id) => this.bus.blocks.get(id)?.isAvailable());
    if (hasAvailableRecipeBlock && !privacy) {
      const collected = await this.bus.blocks.collectBlocks(recipe.contextBlocks, {
        triggerId: kind ?? 'proactive',
        nowMs: Date.now(),
        acceptsImage,
        acceptsVideo,
      });
      if (
        this.running
        && !this.getGuardrails().isPrivacyMode()
        && this.activeProactiveBatch
        && !this.activeProactiveBatch.mixedWithUser
        && collected.text
      ) {
        injectInternal(collected.text, 'proactive_context');
      }
    }

    // 2. Execute visual attachment according to scenario recipe
    // Re-read live privacy/config/running/batch state after any async collectBlocks() await above.
    const livePrivacy = this.getGuardrails().isPrivacyMode();
    const liveCfg = this.proactive.getConfig();
    if (!this.running || !this.activeProactiveBatch || this.activeProactiveBatch.mixedWithUser) return;
    if (kind === 'visual_watch') {
      const handoff = this.pendingVisualAttachment;
      this.pendingVisualAttachment = null;
      if (
        handoff
        && !livePrivacy
        && (proactiveForced || (
          liveCfg.enabled
          && liveCfg.decisionWatchEnabled
          && !this.getGuardrails().isQuietHours()
          && !this.isVoiceNow()
          && this.isScreenshotOk()
        ))
        && handoff.blobs.length > 0
        && this.canDeliverNow()
      ) {
        injectInternal(handoff.text, 'proactive_visual', handoff.blobs);
      } else {
        this.proactive.abortPendingDelivery(0);
        injectInternal('[实时注视画面] 实时画面在送达前已失效或被拦截，未附带截图；请勿提及画面内容，直接调用 end_turn。', 'proactive_visual');
      }
      return;
    }

    const liveRecipe = kind ? liveCfg.recipes[kind] : null;
    if (!liveRecipe || !liveRecipe.enabled || liveRecipe.visualMode === 'off' || livePrivacy) return;
    if (!acceptsImage && !acceptsVideo) return;

    try {
      let captured: { text: string; blobs: BlobInput[] } | null = null;
      if (this.a.captureProactiveVisual && kind === 'game_companion') {
        captured = await this.a.captureProactiveVisual();
      } else if (this.bus.visualPulse) {
        if (liveRecipe.visualMode === 'recent_video') {
          captured = await this.bus.visualPulse.captureDirectProactiveVisual({ acceptsVideo, acceptsImage });
        } else if (liveRecipe.visualMode === 'screenshot') {
          captured = await this.bus.visualPulse.captureScreenshot('[当前屏幕画面] 已附带当前屏幕截图');
        } else if (liveRecipe.visualMode === 'pulse_frames') {
          const pulse = await this.bus.visualPulse.sampleVisualPulse(Date.now());
          if (pulse && pulse.frames.length > 0) {
            const blobs: BlobInput[] = pulse.frames.slice(-3).map((f, i) => ({
              bytes: Buffer.from(f.jpegBase64, 'base64'),
              mime: 'image/jpeg',
              name: `proactive_pulse_${i + 1}.jpg`,
              fallbackText: `注视帧 ${i + 1}`,
            }));
            captured = { text: `[屏幕变化画面] 已附带 ${blobs.length} 帧低清画面。`, blobs };
          }
        }
      }
      const afterCfg = this.proactive.getConfig();
      const afterRecipe = kind ? afterCfg.recipes[kind] : null;
      if (
        this.running
        && (!afterRecipe || (afterRecipe.enabled && afterRecipe.visualMode !== 'off'))
        && !this.getGuardrails().isPrivacyMode()
        && (proactiveForced || (afterCfg.enabled && !this.getGuardrails().isQuietHours() && !this.isVoiceNow()))
        && this.canDeliverNow()
        && this.activeProactiveBatch
        && !this.activeProactiveBatch.mixedWithUser
        && captured
        && captured.blobs.length > 0
      ) {
        injectInternal(captured.text, 'proactive_visual', captured.blobs);
      }
    } catch (err) {
      console.warn('[proactive] visual capture failed:', err instanceof Error ? err.message : String(err));
    }
  }

  isPureProactiveBatch(): boolean {
    return this.activeProactiveBatch !== null && !this.activeProactiveBatch.mixedWithUser;
  }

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
      if (!this.watchAbort || this.watchAbort.signal.aborted) {
        this.watchAbort = new AbortController();
      }
      void this.proactive.evaluateVisualWatchPulse({ signal: this.watchAbort.signal }).catch((err) => {
        console.warn('[proactive] visual watch pulse failed:', err instanceof Error ? err.message : String(err));
      });
    }, intervalMs);
    this.visualWatchTimer.unref?.();
  }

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
    this.watchAbort = new AbortController();
    this.proactive.attachFocusBus();
    this.disposers = [
      this.bus.onGuardrailsChange(() => this.onGuardrailsChanged()),
      this.bus.onServiceChange(() => this.syncDesktopTransitionSub()),
      ...(this.bus.guardrails
        ? [
            ...(this.bus.guardrails.onChange ? [this.bus.guardrails.onChange(() => this.syncHostTemporaryDnd())] : []),
            ...(this.bus.guardrails.onTemporaryDndEnded
              ? [this.bus.guardrails.onTemporaryDndEnded((ev) => {
                  this.syncHostTemporaryDnd();
                  this.proactive.focusBus.notifyBreakStarted(ev.ownerId, ev.label);
                })]
              : []),
          ]
        : []),
    ];
    this.syncHostTemporaryDnd();
    this.syncDesktopTransitionSub();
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
    this.timer.unref?.();
    this.syncVisualWatchTimer();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.loopIdle = true;
    this.runGen += 1;
    this.watchAbort?.abort();
    this.watchAbort = null;
    this.activeProactiveBatch = null;
    this.pendingVisualAttachment = null;
    this.nextTickAt = null;
    this.lastTick = null;
    this.unsubTransition?.();
    this.unsubTransition = null;
    this.subscribedDesktopRef = null;
    for (const d of this.disposers.splice(0)) d();
    this.a.onActiveChange?.(null);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.visualWatchTimer) clearInterval(this.visualWatchTimer);
    this.visualWatchTimer = null;
    this.visualWatchIntervalMs = 0;
    this.host = null;
    if (this.lastHostDndOwner) {
      this.proactive.focusBus.setFocusLock(this.lastHostDndOwner, false);
      this.lastHostDndOwner = null;
    }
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
