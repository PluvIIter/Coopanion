/**
 * Standalone Cortico World Plugin: `cortico-world-context-attach` (对话上下文与附图)
 *
 * Manages composable `TriggerRecipe` configs for passive user interactions
 * (`userMessage` and `petTouch`). Pulls checked text blocks from `ContextBlockRegistry`
 * and executes visual attachment (`off` | `screenshot` | `recent_video` | `decision_auto`)
 * via `InternalCompanionBus` — zero direct imports of sensor or vision Worlds.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, EventEnvelope, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';
import {
  sanitizeTriggerRecipe,
  SerializedJsonStore,
  type ContextBlockDescriptor,
  type TriggerRecipe,
  type VisualAttachMode,
} from 'companion-runtime';
import { createInternalCompanionBus, type InternalCompanionBus } from '../internal-bus.ts';

export const CONTEXT_ATTACH_WORLD_ID = 'context-attach';
export const CONTEXT_ATTACH_VISUAL_SLOT = 'context-attach.visual';

export const ALLOWED_ATTACH_VISUAL_MODES: readonly VisualAttachMode[] = [
  'off',
  'screenshot',
  'recent_video',
  'decision_auto',
];

export const DESKTOP_WATCH_EVENT_TYPE_REF = 'desktop-context.watch';

export interface ContextAttachConfig {
  enabled: boolean;
  userMessage: TriggerRecipe;
  petTouch: TriggerRecipe;
  desktopWatch: TriggerRecipe;
}

export function defaultContextAttachConfig(): ContextAttachConfig {
  return {
    enabled: true,
    userMessage: {
      enabled: true,
      contextBlocks: ['desktop.foreground', 'desktop.timeline'],
      visualMode: 'off',
    },
    petTouch: {
      enabled: true,
      contextBlocks: ['desktop.foreground'],
      visualMode: 'off',
    },
    desktopWatch: {
      enabled: true,
      contextBlocks: [],
      visualMode: 'screenshot',
    },
  };
}

function migrateLegacyContextConfig(deployDir: string): ContextAttachConfig {
  const def = defaultContextAttachConfig();
  const legacyPath = join(deployDir, 'context', 'context_config.json');
  if (!existsSync(legacyPath)) return def;
  try {
    const raw = JSON.parse(readFileSync(legacyPath, 'utf8')) as Record<string, unknown>;
    const fgOn = typeof raw.foregroundInjection === 'boolean' ? raw.foregroundInjection : true;
    const touchShot = raw.touchAttachVisual === true;
    const smartOn = raw.smartVisualAttachEnabled === true;
    const watchShot = typeof raw.watchAttachScreenshot === 'boolean' ? raw.watchAttachScreenshot : true;
    const blocks = fgOn ? ['desktop.foreground', 'desktop.timeline'] : [];
    return {
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
      userMessage: {
        enabled: true,
        contextBlocks: blocks,
        visualMode: smartOn ? 'decision_auto' : 'off',
      },
      petTouch: {
        enabled: true,
        contextBlocks: fgOn ? ['desktop.foreground'] : [],
        visualMode: touchShot ? 'screenshot' : 'off',
      },
      desktopWatch: {
        enabled: true,
        contextBlocks: [],
        visualMode: watchShot ? 'screenshot' : 'off',
      },
    };
  } catch {
    return def;
  }
}

export function sanitizeContextAttachConfig(raw: unknown, fallback: ContextAttachConfig): ContextAttachConfig {
  const rec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return {
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : fallback.enabled,
    userMessage: sanitizeTriggerRecipe(rec.userMessage, fallback.userMessage, ALLOWED_ATTACH_VISUAL_MODES),
    petTouch: sanitizeTriggerRecipe(rec.petTouch, fallback.petTouch, ALLOWED_ATTACH_VISUAL_MODES),
    desktopWatch: sanitizeTriggerRecipe(rec.desktopWatch, fallback.desktopWatch, ALLOWED_ATTACH_VISUAL_MODES),
  };
}

export interface ContextAttachStatusView {
  worldRunning: boolean;
  config: ContextAttachConfig;
  blocks: ContextBlockDescriptor[];
  privacyMode: boolean;
  decisionSlotBound: boolean;
  visionAvailable: boolean;
  modelSlots: ReturnType<NonNullable<InternalCompanionBus['modelPool']>['getSlotsView']> | null;
}

export interface ContextAttachWorldAssembly {
  deployDir: string;
  bus?: InternalCompanionBus;
  language?: () => Language;
  reloadPrefix?: () => Promise<void>;
  onActiveChange?: (world: ContextAttachWorld | null) => void;
}

const LABELS: Readonly<Record<Language, string>> = {
  zh: '对话上下文与附图',
  'zh-Hant': '對話上下文與附圖',
  en: 'Context & Visual Attach',
  ja: 'Context & Visual Attach',
  ko: 'Context & Visual Attach',
  fr: 'Context & Visual Attach',
  de: 'Context & Visual Attach',
  'es-419': 'Context & Visual Attach',
  'pt-BR': 'Context & Visual Attach',
  it: 'Context & Visual Attach',
  ru: 'Context & Visual Attach',
};

export class ContextAttachWorld implements World {
  readonly id = CONTEXT_ATTACH_WORLD_ID;
  private readonly bus: InternalCompanionBus;
  private readonly store: SerializedJsonStore<ContextAttachConfig>;
  private host: WorldHost | null = null;
  private running = false;

  constructor(private readonly a: ContextAttachWorldAssembly) {
    this.bus = a.bus ?? createInternalCompanionBus();
    this.store = new SerializedJsonStore<ContextAttachConfig>({
      file: join(a.deployDir, 'context-attach', 'config.json'),
      label: 'context-attach',
      createDefault: () => migrateLegacyContextConfig(a.deployDir),
      parse: (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return { ok: false, error: 'non-object JSON' };
        }
        return { ok: true, value: sanitizeContextAttachConfig(raw, defaultContextAttachConfig()) };
      },
      serialize: (cfg) => `${JSON.stringify(cfg, null, 2)}\n`,
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  getConfig(): ContextAttachConfig {
    const c = this.store.get();
    return {
      enabled: c.enabled,
      userMessage: { ...c.userMessage, contextBlocks: [...c.userMessage.contextBlocks] },
      petTouch: { ...c.petTouch, contextBlocks: [...c.petTouch.contextBlocks] },
      desktopWatch: { ...c.desktopWatch, contextBlocks: [...c.desktopWatch.contextBlocks] },
    };
  }

  async saveConfig(patch: Partial<ContextAttachConfig>): Promise<ContextAttachConfig> {
    await this.store.transact((cur) => {
      const prev: ContextAttachConfig = {
        enabled: cur.enabled,
        userMessage: { ...cur.userMessage, contextBlocks: [...cur.userMessage.contextBlocks] },
        petTouch: { ...cur.petTouch, contextBlocks: [...cur.petTouch.contextBlocks] },
        desktopWatch: { ...cur.desktopWatch, contextBlocks: [...cur.desktopWatch.contextBlocks] },
      };
      const next = sanitizeContextAttachConfig({ ...cur, ...patch }, prev);
      Object.assign(cur, next);
      return {
        result: undefined,
        rollback: (live) => { Object.assign(live, prev); },
      };
    });
    return this.getConfig();
  }

  flush(): Promise<void> {
    return this.store.flush();
  }

  envPromptVars(): null {
    return null;
  }

  tools(): ToolDef[] {
    return [];
  }

  private getStatus(): ContextAttachStatusView {
    const visual = this.bus.visualPulse;
    return {
      worldRunning: this.running,
      config: this.getConfig(),
      blocks: this.bus.blocks.list('text'),
      privacyMode: Boolean(this.bus.guardrails?.isPrivacyMode()),
      decisionSlotBound: Boolean(this.bus.auxClient?.hasSlot(CONTEXT_ATTACH_VISUAL_SLOT)),
      visionAvailable: Boolean(visual?.isAnyVisualAvailable()),
      modelSlots: this.bus.modelPool?.getSlotsView([CONTEXT_ATTACH_VISUAL_SLOT]) ?? null,
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const label = LABELS[language] ?? LABELS.en;
    return {
      label,
      panels: [
        { id: 'context-attach', title: label, getMethods: ['status', 'modelSlots'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'context-attach') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.getStatus();
        if (method === 'save') {
          const patch = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Partial<ContextAttachConfig>;
          await this.saveConfig(patch);
          void this.a.reloadPrefix?.().catch(() => {});
          return this.getStatus();
        }
        if (method === 'modelSlots') {
          return this.bus.modelPool?.getSlotsView([CONTEXT_ATTACH_VISUAL_SLOT]) ?? null;
        }
        if (method === 'bindModelSlot') {
          const pool = this.bus.modelPool;
          if (!pool) throw new Error('模型档案池未就绪');
          const arg = (args[0] ?? {}) as { slot?: string; profileId?: string | null };
          if (arg.slot !== CONTEXT_ATTACH_VISUAL_SLOT) throw new Error(`未知槽位: ${String(arg.slot)}`);
          const marks = pool.markSeq();
          pool.bindSlot(CONTEXT_ATTACH_VISUAL_SLOT, typeof arg.profileId === 'string' ? arg.profileId : null);
          await pool.flushStrictSince(marks);
          return pool.getSlotsView([CONTEXT_ATTACH_VISUAL_SLOT]);
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.running = true;
    this.a.onActiveChange?.(this);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.host = null;
    this.a.onActiveChange?.(null);
  }

  /** Executes passive context & visual attachment recipes before a user or touch turn reaches the main model. */
  async handleDelivery(
    events: readonly EventEnvelope[],
    injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void,
  ): Promise<void> {
    if (!this.running || events.length === 0) return;
    const cfg = this.store.get();
    if (!cfg.enabled || this.bus.guardrails?.isPrivacyMode()) return;

    let sawTouch = false;
    let sawUserInput = false;
    let sawWatch = false;
    let sawWatchWantShot = false;
    const userLines: string[] = [];
    for (const ev of events) {
      if (ev.type === 'desktop-pet.touch') {
        sawTouch = true;
      } else if (ev.type === DESKTOP_WATCH_EVENT_TYPE_REF) {
        sawWatch = true;
        if (ev.meta?.attachScreenshot === true) sawWatchWantShot = true;
      } else if (
        ev.type === 'desktop-pet.message'
        || ev.type === 'desktop-pet.speech'
        || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true)
      ) {
        sawUserInput = true;
        if (typeof ev.text === 'string' && ev.text.trim()) userLines.push(ev.text.trim());
      }
    }
    if (!sawUserInput && !sawTouch && !sawWatch) return;

    const triggerKey: 'userMessage' | 'petTouch' | 'desktopWatch' = sawUserInput
      ? 'userMessage'
      : (sawTouch ? 'petTouch' : 'desktopWatch');
    const triggerId = triggerKey === 'userMessage'
      ? 'user_message'
      : (triggerKey === 'petTouch' ? 'pet_touch' : 'desktop_watch');
    const recipe = cfg[triggerKey];
    if (!recipe.enabled) return;
    const allowVisualForTrigger = triggerKey !== 'desktopWatch' || sawWatchWantShot;

    const visual = this.bus.visualPulse;
    const anchor = visual?.getTurnAnchor() ?? null;
    const acceptsImage = this.host?.modelFacts?.accepts?.('image/jpeg') !== false;
    const acceptsVideo = this.host?.modelFacts?.accepts?.('video/webm') === true;

    // 1. Collect checked composable text blocks
    if (recipe.contextBlocks.length > 0) {
      const collected = await this.bus.blocks.collectBlocks(recipe.contextBlocks, {
        triggerId,
        nowMs: Date.now(),
        anchorAt: anchor?.anchorAt,
        bookmarkId: anchor?.bookmarkId,
        acceptsImage,
        acceptsVideo,
        userText: userLines.join('\n'),
      });
      const postBlocksCfg = this.store.get();
      const postBlocksRecipe = postBlocksCfg[triggerKey];
      if (!this.running || !postBlocksCfg.enabled || !postBlocksRecipe.enabled || this.bus.guardrails?.isPrivacyMode()) return;
      if (collected.text) {
        injectInternal(collected.text, 'context_blocks');
      }
    }

    // 2. Execute visual attachment mode
    const liveCfg = this.store.get();
    const liveRecipe = liveCfg[triggerKey];
    if (!allowVisualForTrigger || !liveCfg.enabled || !liveRecipe.enabled || liveRecipe.visualMode === 'off' || !visual || !visual.isAnyVisualAvailable()) return;
    if (!acceptsImage && !acceptsVideo) return;

    let targetMode: 'screenshot' | 'recent_video' | null = null;
    if (liveRecipe.visualMode === 'screenshot') {
      targetMode = 'screenshot';
    } else if (liveRecipe.visualMode === 'recent_video') {
      targetMode = 'recent_video';
    } else if (liveRecipe.visualMode === 'decision_auto') {
      const client = this.bus.auxClient;
      if (!client?.hasSlot(CONTEXT_ATTACH_VISUAL_SLOT)) return;
      const canShot = visual.isScreenshotAvailable() && acceptsImage;
      const canVid = visual.isRollingVideoEnabled() && (acceptsVideo || acceptsImage);
      if (!canShot && !canVid) return;

      const recent = this.bus.readRecentDialogue?.(4) ?? [];
      const fgSummary = this.bus.desktopContext?.isTrackWindowsEnabled()
        ? this.bus.desktopContext.readSanitizedActivitySummary()
        : null;
      const promptText = [
        recent.length > 0 ? `Recent dialogue:\n${recent.join('\n')}` : '',
        fgSummary ? `Foreground: ${fgSummary}` : '',
        userLines.length > 0 ? `Latest user message:\n${userLines.join('\n')}` : (sawTouch ? 'User poked/petted the desktop pet.' : ''),
      ].filter(Boolean).join('\n\n');
      if (!promptText) return;

      const decided = await client.decide({
        slot: CONTEXT_ATTACH_VISUAL_SLOT,
        input: [{ type: 'text', text: promptText }],
        questions: {
          visual_need: {
            type: 'choice',
            instructions: 'Does responding to this interaction benefit from seeing the user\'s screen or recent screen replay?',
            criteria: {
              none: 'Casual chat unrelated to what is on screen.',
              screenshot: 'Refers to what is currently shown on screen (UI, error, code, page, image).',
              recent_video: 'Refers to something that just happened over the last few seconds (play, death, glitch, animation, clip).',
            },
          },
        },
        timeoutMs: 3_000,
      });
      const postDecCfg = this.store.get();
      const postDecRecipe = postDecCfg[triggerKey];
      if (!this.running || this.bus.guardrails?.isPrivacyMode() || !postDecCfg.enabled || !postDecRecipe.enabled || postDecRecipe.visualMode !== 'decision_auto') return;
      const ans = decided?.answers.visual_need;
      if (ans?.type === 'choice' && ans.confidence >= 0.55) {
        if (ans.choice === 'recent_video') targetMode = 'recent_video';
        else if (ans.choice === 'screenshot') targetMode = 'screenshot';
      }
    }

    if (!targetMode) return;
    let attachment: { text: string; blobs: BlobInput[] } | null = null;
    if (targetMode === 'recent_video') {
      if (visual.isRollingVideoEnabled()) {
        attachment = await visual.captureRecentReplay('[近期屏幕回放] 已随本次对话自动附带', {
          anchorAt: anchor?.anchorAt,
          bookmarkId: anchor?.bookmarkId,
          maxFrames: 4,
          acceptsVideo,
          acceptsImage,
        });
      }
      if (!attachment && acceptsImage && visual.isScreenshotAvailable()) {
        attachment = await visual.captureScreenshot('[当前屏幕画面] 已随本次对话自动附带当前屏幕截图', {
          anchorAt: anchor?.anchorAt,
          bookmarkId: anchor?.bookmarkId,
        });
      }
    } else if (targetMode === 'screenshot') {
      if (acceptsImage && visual.isScreenshotAvailable()) {
        attachment = await visual.captureScreenshot('[当前屏幕画面] 已随本次对话自动附带当前屏幕截图', {
          anchorAt: anchor?.anchorAt,
          bookmarkId: anchor?.bookmarkId,
        });
      } else if (visual.isRollingVideoEnabled() && (acceptsVideo || acceptsImage)) {
        attachment = await visual.captureRecentReplay('[近期屏幕回放] 已随本次对话自动附带', {
          anchorAt: anchor?.anchorAt,
          bookmarkId: anchor?.bookmarkId,
          maxFrames: 4,
          acceptsVideo,
          acceptsImage,
        });
      }
    }

    const postCapCfg = this.store.get();
    const postCapRecipe = postCapCfg[triggerKey];
    if (
      this.running
      && postCapCfg.enabled
      && postCapRecipe.enabled
      && postCapRecipe.visualMode !== 'off'
      && !this.bus.guardrails?.isPrivacyMode()
      && attachment
      && attachment.blobs.length > 0
    ) {
      injectInternal(attachment.text, triggerKey === 'desktopWatch' ? 'watch_visual' : 'context_visual', attachment.blobs);
    }
  }
}

const DESCRIBE: WorldDescribe = {
  tools: [],
  events: [],
};

export function contextAttachWorldDefinition(assembly: ContextAttachWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: CONTEXT_ATTACH_WORLD_ID,
    get label() {
      const lang = assembly.language?.() ?? 'zh';
      return LABELS[lang] ?? LABELS.en;
    },
    defaults: () => ({ enabled: true }),
    create: () => new ContextAttachWorld(assembly),
    describe: DESCRIBE,
  };
}
