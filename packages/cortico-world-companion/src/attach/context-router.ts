/**
 * Lightweight Decision-First Context Router (`src/attach/context-router.ts`).
 *
 * Replaces the old 3x7 static checkbox recipe matrix and hidden `slotRow` binding.
 * On user messages, voice speech, or pet touches:
 * - Reads the single global authorized context snapshot (gated by privacy & sensitive windows).
 * - In `'decision_auto'` mode, runs a fast text-only Decisions request (5000ms timeout) with
 *   recent 16–20 dialogue lines + full authorized text brief to pick:
 *   - `visual_need` (`none | screenshot | recent_video`, pruned to available capabilities)
 *   - Multi-select `noul` blocks (`need_timeline`, `need_notifications`, `need_clipboard`, `need_hardware`)
 * - If `'decision_auto'` is selected with NO Decision Model configured, logs `blocked / no_decision_model`
 *   loudly into `DecisionLogStore` and falls back to lightweight foreground + media only (never silent!).
 * - `desktop-context.watch` events always reach the main LLM; only `watchVisualPolicy` governs screenshot attach.
 */
import { join } from 'node:path';
import type { BlobInput, EventEnvelope, World, WorldHost } from 'cortico/core/types.ts';
import {
  SerializedJsonStore,
  type DecisionInputBlock,
  type DecisionQuestionSpec,
} from 'companion-runtime';
import { createInternalCompanionBus, type InternalAuthorizedContextSnapshot, type InternalCompanionBus } from '../internal-bus.ts';

export const CONTEXT_ROUTER_WORLD_ID = 'context-attach';
export const DESKTOP_WATCH_EVENT_TYPE_REF = 'desktop-context.watch';
export const CONTEXT_ROUTER_TIMEOUT_MS = 5_000;

export type ChatVisualPolicy = 'decision_auto' | 'screenshot' | 'recent_video' | 'off';
export type SimpleVisualPolicy = 'decision_auto' | 'screenshot' | 'off';
export type ContextRoutingOverride = 'decision_auto' | 'all_authorized' | 'manual' | 'none';
export type ManualContextBlockId =
  | 'desktop.foreground'
  | 'desktop.timeline'
  | 'os.media'
  | 'os.hardware'
  | 'os.notifications'
  | 'os.clipboard';

export const ALL_MANUAL_CONTEXT_BLOCKS: readonly ManualContextBlockId[] = [
  'desktop.foreground',
  'desktop.timeline',
  'os.media',
  'os.hardware',
  'os.notifications',
  'os.clipboard',
];

const MANUAL_BLOCK_SET = new Set<string>(ALL_MANUAL_CONTEXT_BLOCKS);

export interface ContextRouterConfig {
  version: 2;
  enabled: boolean;
  chatVisualPolicy: ChatVisualPolicy;
  touchVisualPolicy: SimpleVisualPolicy;
  watchVisualPolicy: SimpleVisualPolicy;
  contextOverride: ContextRoutingOverride;
  manualBlocks: ManualContextBlockId[];
  contextBlockThreshold: number;
}

export function defaultContextRouterConfig(): ContextRouterConfig {
  return {
    version: 2,
    enabled: true,
    chatVisualPolicy: 'decision_auto',
    touchVisualPolicy: 'screenshot',
    watchVisualPolicy: 'screenshot',
    contextOverride: 'decision_auto',
    manualBlocks: ['desktop.foreground', 'os.media'],
    contextBlockThreshold: 0.55,
  };
}

function isChatVis(v: unknown): v is ChatVisualPolicy {
  return v === 'decision_auto' || v === 'screenshot' || v === 'recent_video' || v === 'off';
}

function isSimpleVis(v: unknown): v is SimpleVisualPolicy {
  return v === 'decision_auto' || v === 'screenshot' || v === 'off';
}

function isOverride(v: unknown): v is ContextRoutingOverride {
  return v === 'decision_auto' || v === 'all_authorized' || v === 'manual' || v === 'none';
}

function sanitizeManualBlocks(raw: unknown, fallback: ManualContextBlockId[]): ManualContextBlockId[] {
  if (!Array.isArray(raw)) return [...fallback];
  const seen = new Set<ManualContextBlockId>();
  for (const item of raw) {
    if (typeof item === 'string' && MANUAL_BLOCK_SET.has(item)) {
      seen.add(item as ManualContextBlockId);
    }
  }
  return [...seen];
}

function clampThresh(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0.2, Math.min(0.95, Math.round(n * 100) / 100));
}

export function sanitizeContextRouterConfig(raw: unknown, fallback: ContextRouterConfig): ContextRouterConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...fallback };
  const rec = raw as Record<string, unknown>;
  // One-way migration from v1 recipe-based `context-attach/config.json`
  if (rec.version !== 2 && ('userMessage' in rec || 'petTouch' in rec || 'desktopWatch' in rec)) {
    const um = rec.userMessage && typeof rec.userMessage === 'object' ? rec.userMessage as Record<string, unknown> : {};
    const pt = rec.petTouch && typeof rec.petTouch === 'object' ? rec.petTouch as Record<string, unknown> : {};
    const dw = rec.desktopWatch && typeof rec.desktopWatch === 'object' ? rec.desktopWatch as Record<string, unknown> : {};
    return {
      version: 2,
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : fallback.enabled,
      chatVisualPolicy: isChatVis(um.visualMode) ? um.visualMode : fallback.chatVisualPolicy,
      touchVisualPolicy: isSimpleVis(pt.visualMode) ? pt.visualMode : fallback.touchVisualPolicy,
      watchVisualPolicy: isSimpleVis(dw.visualMode) ? dw.visualMode : fallback.watchVisualPolicy,
      contextOverride: fallback.contextOverride,
      manualBlocks: [...fallback.manualBlocks],
      contextBlockThreshold: fallback.contextBlockThreshold,
    };
  }
  // One-way migration for removed `foreground_only` override.
  if (rec.contextOverride === 'foreground_only') {
    return {
      version: 2,
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : fallback.enabled,
      chatVisualPolicy: isChatVis(rec.chatVisualPolicy) ? rec.chatVisualPolicy : fallback.chatVisualPolicy,
      touchVisualPolicy: isSimpleVis(rec.touchVisualPolicy) ? rec.touchVisualPolicy : fallback.touchVisualPolicy,
      watchVisualPolicy: isSimpleVis(rec.watchVisualPolicy) ? rec.watchVisualPolicy : fallback.watchVisualPolicy,
      contextOverride: 'manual',
      manualBlocks: ['desktop.foreground'],
      contextBlockThreshold: clampThresh(rec.contextBlockThreshold, fallback.contextBlockThreshold),
    };
  }
  return {
    version: 2,
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : fallback.enabled,
    chatVisualPolicy: isChatVis(rec.chatVisualPolicy) ? rec.chatVisualPolicy : fallback.chatVisualPolicy,
    touchVisualPolicy: isSimpleVis(rec.touchVisualPolicy) ? rec.touchVisualPolicy : fallback.touchVisualPolicy,
    watchVisualPolicy: isSimpleVis(rec.watchVisualPolicy) ? rec.watchVisualPolicy : fallback.watchVisualPolicy,
    contextOverride: isOverride(rec.contextOverride) ? rec.contextOverride : fallback.contextOverride,
    manualBlocks: sanitizeManualBlocks(rec.manualBlocks, fallback.manualBlocks),
    contextBlockThreshold: clampThresh(rec.contextBlockThreshold, fallback.contextBlockThreshold),
  };
}

export interface ContextRouterAssembly {
  deployDir: string;
  bus?: InternalCompanionBus;
  onActiveChange?: (router: ContextRouterWorld | null) => void;
}

function collectSelectedTexts(
  snap: InternalAuthorizedContextSnapshot,
  selected: ReadonlySet<string>,
  mode: ContextRoutingOverride,
): string[] {
  if (mode === 'none') return [];
  const out: string[] = [];
  if (mode === 'manual') {
    if (selected.has('desktop.foreground') && snap.foreground) out.push(snap.foreground);
    if (selected.has('desktop.timeline') && snap.timeline) out.push(snap.timeline.text);
    if (selected.has('os.media') && snap.media) out.push(snap.media.text);
    if (selected.has('os.hardware') && snap.hardware) out.push(snap.hardware.text);
    if (selected.has('os.notifications') && snap.notifications) out.push(snap.notifications.text);
    if (selected.has('os.clipboard') && snap.clipboard) out.push(snap.clipboard.text);
    return out;
  }
  if (snap.foreground) out.push(snap.foreground);
  if (snap.media) out.push(snap.media.text);
  if (selected.has('desktop.timeline') && snap.timeline) out.push(snap.timeline.text);
  if (selected.has('os.notifications') && snap.notifications) out.push(snap.notifications.text);
  if (selected.has('os.clipboard') && snap.clipboard) out.push(snap.clipboard.text);
  if (selected.has('os.hardware') && snap.hardware) out.push(snap.hardware.text);
  return out;
}

export class ContextRouterWorld implements World {
  readonly id = CONTEXT_ROUTER_WORLD_ID;
  private readonly bus: InternalCompanionBus;
  private readonly store: SerializedJsonStore<ContextRouterConfig>;
  private host: WorldHost | null = null;
  private running = false;
  private lastBlockedLogKey = '';
  private lastBlockedLogAt = 0;

  constructor(private readonly a: ContextRouterAssembly) {
    this.bus = a.bus ?? createInternalCompanionBus();
    this.store = new SerializedJsonStore<ContextRouterConfig>({
      file: join(a.deployDir, 'context-attach', 'config.json'),
      label: 'context-router',
      createDefault: defaultContextRouterConfig,
      parse: (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return { ok: false, error: 'non-object JSON in context-attach/config.json' };
        }
        return { ok: true, value: sanitizeContextRouterConfig(raw, defaultContextRouterConfig()) };
      },
      serialize: (cfg) => `${JSON.stringify(cfg, null, 2)}\n`,
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  getConfig(): ContextRouterConfig {
    const cur = this.store.get();
    return { ...cur, manualBlocks: [...cur.manualBlocks] };
  }

  async saveConfig(patch: Partial<ContextRouterConfig>): Promise<ContextRouterConfig> {
    await this.store.transact((cur) => {
      const prev = { ...cur };
      const next = sanitizeContextRouterConfig({ ...cur, ...patch }, prev);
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

  tools() {
    return [];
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

  needsDecisionModel(): boolean {
    const cfg = this.store.get();
    return cfg.enabled && (
      cfg.chatVisualPolicy === 'decision_auto'
      || cfg.touchVisualPolicy === 'decision_auto'
      || cfg.watchVisualPolicy === 'decision_auto'
      || cfg.contextOverride === 'decision_auto'
    );
  }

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
    const userLines: string[] = [];
    const touchLines: string[] = [];
    const watchLines: string[] = [];
    for (const ev of events) {
      if (ev.type === 'desktop-pet.touch') {
        sawTouch = true;
        if (typeof ev.text === 'string' && ev.text.trim()) touchLines.push(ev.text.trim());
      } else if (ev.type === DESKTOP_WATCH_EVENT_TYPE_REF) {
        sawWatch = true;
        if (typeof ev.text === 'string' && ev.text.trim()) watchLines.push(ev.text.trim());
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

    const hasNonWatch = sawUserInput || sawTouch;
    const triggerReason = sawUserInput ? 'user_message' : (sawTouch ? 'pet_touch' : 'desktop_watch');
    const visualPolicy: ChatVisualPolicy = sawUserInput
      ? cfg.chatVisualPolicy
      : sawTouch
        ? cfg.touchVisualPolicy
        : cfg.watchVisualPolicy;

    const visual = this.bus.visualPulse;
    const anchor = visual?.getTurnAnchor() ?? null;
    const acceptsImage = this.host?.modelFacts?.accepts?.('image/jpeg') !== false;
    const acceptsVideo = this.host?.modelFacts?.accepts?.('video/webm') === true;
    const canShot = Boolean(visual?.isScreenshotAvailable() && acceptsImage);
    const canVid = Boolean(visual?.isRollingVideoEnabled() && (acceptsVideo || acceptsImage) && sawUserInput);

    const nowMs = Date.now();
    const snap = await (this.bus.readAuthorizedContextSnapshot?.(nowMs) ?? Promise.resolve<InternalAuthorizedContextSnapshot>({
      foreground: this.bus.desktopContext?.readSanitizedActivitySummary() ?? null,
      timeline: null,
      media: null,
      hardware: null,
      notifications: null,
      clipboard: null,
    }));
    if (!this.running || this.bus.guardrails?.isPrivacyMode() || !this.store.get().enabled) return;

    const wantDecisionForVis = visualPolicy === 'decision_auto' && (canShot || canVid);
    const wantDecisionForCtx = hasNonWatch && cfg.contextOverride === 'decision_auto'
      && Boolean(snap.timeline || snap.notifications || snap.clipboard || snap.hardware);

    let chosenVisual: 'none' | 'screenshot' | 'recent_video' =
      visualPolicy === 'screenshot' ? 'screenshot'
        : visualPolicy === 'recent_video' ? 'recent_video'
          : 'none';
    const selectedBlocks = new Set<string>();
    let decisionLogId: string | undefined;

    if (cfg.contextOverride === 'all_authorized') {
      if (snap.timeline) selectedBlocks.add('desktop.timeline');
      if (snap.notifications) selectedBlocks.add('os.notifications');
      if (snap.clipboard) selectedBlocks.add('os.clipboard');
      if (snap.hardware) selectedBlocks.add('os.hardware');
    } else if (cfg.contextOverride === 'manual') {
      for (const id of cfg.manualBlocks) selectedBlocks.add(id);
    }

    if (wantDecisionForVis || wantDecisionForCtx) {
      const client = this.bus.auxClient;
      const configured = Boolean(
        client && (typeof client.isDecisionConfigured === 'function' ? client.isDecisionConfigured() : client.hasDecisionModel()),
      );
      const circuitOpen = configured && Boolean(
        client && typeof client.isDecisionCircuitOpen === 'function' && client.isDecisionCircuitOpen(),
      );
      if (!client || !configured || circuitOpen) {
        const blockReason = !configured ? 'no_decision_model' : 'circuit_open';
        const nowMs = Date.now();
        const key = `${triggerReason}|${blockReason}`;
        if (key !== this.lastBlockedLogKey || nowMs - this.lastBlockedLogAt >= 300_000) {
          this.lastBlockedLogKey = key;
          this.lastBlockedLogAt = nowMs;
          this.bus.decisionLog?.record({
            source: 'context-router',
            triggerReason,
            stage: 'local_gate',
            outcome: 'blocked',
            reason: blockReason,
            inputSummary: userLines.join(' ').slice(0, 120) || triggerReason,
          });
        }
      } else {
        this.lastBlockedLogKey = '';
        const rawRecent = this.bus.readRecentDialogue?.(18, 1800) ?? [];
        const latestUserText = userLines.length > 0 ? userLines[userLines.length - 1] : '';
        const recent = latestUserText && rawRecent.length > 0 && rawRecent[rawRecent.length - 1]!.includes(latestUserText.slice(0, 80))
          ? rawRecent.slice(0, -1)
          : rawRecent;
        const latestBlock = userLines.length > 0
          ? `Latest user message:\n${userLines.join('\n')}`
          : sawTouch
            ? `Pet touch interaction:\n${touchLines.length > 0 ? touchLines.join('\n') : 'User interacted with/petted the desktop pet.'}`
            : `Desktop watch event:\n${watchLines.length > 0 ? watchLines.join('\n') : 'Desktop watch event fired.'}`;
        const briefParts = [
          snap.foreground ? snap.foreground : '',
          snap.media ? `${snap.media.text}${snap.media.fresh ? ' [FRESH]' : ''}` : '',
          snap.timeline ? `Timeline:\n${snap.timeline.text.slice(0, 500)}` : '',
          snap.notifications ? `${snap.notifications.text.slice(0, 300)}${snap.notifications.fresh ? ' [FRESH]' : ''}` : '',
          snap.clipboard
            ? (() => {
              const ageSec = Math.max(0, Math.round((nowMs - snap.clipboard.updatedAt) / 1000));
              const ageLabel = snap.clipboard.updatedAt > 0
                ? ` (copied ${ageSec >= 60 ? `${Math.round(ageSec / 60)}m` : `${ageSec}s`} ago)`
                : '';
              return `${snap.clipboard.text.slice(0, 250)}${ageLabel}${snap.clipboard.fresh ? ' [FRESH]' : ''}`;
            })()
            : '',
          snap.hardware ? snap.hardware.text : '',
          recent.length > 0 ? `Recent dialogue:\n${recent.join('\n')}` : '',
          latestBlock,
        ].filter(Boolean);

        const questions: Record<string, DecisionQuestionSpec> = {};
        if (wantDecisionForVis) {
          const criteria: Record<string, string> = {
            none: 'Pure conversation unrelated to current screen content.',
          };
          if (canShot) criteria.screenshot = 'Refers to what is currently visible on screen (UI, code, error, article, image).';
          if (canVid) criteria.recent_video = 'Refers to something that just happened over the last few seconds (gameplay, glitch, animation, clip).';
          questions.visual_need = {
            type: 'choice',
            instructions: 'Does answering this turn benefit from seeing the screen or recent screen replay?',
            criteria,
          };
        }
        if (wantDecisionForCtx && snap.timeline) {
          questions.need_timeline = { type: 'noul', instructions: 'Include recent desktop window timeline?' };
        }
        if (wantDecisionForCtx && snap.notifications) {
          questions.need_notifications = { type: 'noul', instructions: 'Include recent OS notifications?' };
        }
        if (wantDecisionForCtx && snap.clipboard) {
          questions.need_clipboard = { type: 'noul', instructions: 'Include sanitized clipboard snippet only if it is directly relevant to the user message?' };
        }
        if (wantDecisionForCtx && snap.hardware) {
          questions.need_hardware = { type: 'noul', instructions: 'Include system volume/audio/battery status?' };
        }

        if (Object.keys(questions).length > 0) {
          const input: DecisionInputBlock[] = [{ type: 'text', text: briefParts.join('\n\n') }];
          const decided = await client.decide({
            source: 'context-router',
            triggerReason,
            inputSummary: (userLines.join(' ').slice(0, 120) || touchLines.join(' ').slice(0, 120) || watchLines.join(' ').slice(0, 120) || triggerReason) + (snap.foreground ? ` | ${snap.foreground.slice(0, 80)}` : ''),
            input,
            questions,
            timeoutMs: CONTEXT_ROUTER_TIMEOUT_MS,
          });
          if (!this.running || this.bus.guardrails?.isPrivacyMode() || !this.store.get().enabled) {
            if (decided?.logId) {
              client.decisionLog.patch(decided.logId, { outcome: 'blocked', reason: 'preempted_or_privacy' });
            }
            return;
          }
          if (decided) {
            if (wantDecisionForVis) {
              const va = decided.answers.visual_need;
              if (va?.type === 'choice') {
                const noneProb = va.probabilities.none ?? (va.choice === 'none' ? va.confidence : 1 - va.confidence);
                const needVisProb = Math.max(0, 1 - noneProb);
                const shotProb = va.probabilities.screenshot ?? (va.choice === 'screenshot' ? va.confidence : 0);
                const vidProb = va.probabilities.recent_video ?? (va.choice === 'recent_video' ? va.confidence : 0);
                if (needVisProb >= 0.52 || (va.choice !== 'none' && va.confidence >= 0.52)) {
                  const wantVid = va.choice === 'recent_video' || (va.choice === 'none' && vidProb > shotProb);
                  if (wantVid && canVid) chosenVisual = 'recent_video';
                  else if (canShot) chosenVisual = 'screenshot';
                  else if (canVid) chosenVisual = 'recent_video';
                }
              }
            }
            const thresh = this.store.get().contextBlockThreshold;
            const check = (key: string, id: string) => {
              const ans = decided.answers[key];
              if (ans?.type === 'noul' && ans.probability >= thresh) selectedBlocks.add(id);
            };
            check('need_timeline', 'desktop.timeline');
            check('need_notifications', 'os.notifications');
            check('need_clipboard', 'os.clipboard');
            check('need_hardware', 'os.hardware');

            decisionLogId = decided.logId;
            client.decisionLog.patch(decided.logId, {
              outcome: 'routed',
              reason: 'routed',
              routeSelected: {
                visual: chosenVisual,
                blocks: [...selectedBlocks],
              },
            });
          }
        }
      }
    }

    // 1. Inject selected text context using the snapshot mode consistent with `selectedBlocks` (still honoring live `'none'`).
    if (hasNonWatch && this.store.get().contextOverride !== 'none') {
      const texts = collectSelectedTexts(snap, selectedBlocks, cfg.contextOverride);
      if (texts.length > 0) {
        injectInternal(texts.join('\n'), 'context_blocks');
      }
    }

    // 2. Capture & inject chosen visual carrier.
    if (chosenVisual === 'none' || !visual || !visual.isAnyVisualAvailable()) return;
    if (!acceptsImage && !acceptsVideo) return;

    let attachment: { text: string; blobs: BlobInput[] } | null = null;
    if (chosenVisual === 'recent_video') {
      if (visual.isRollingVideoEnabled()) {
        attachment = await visual.captureRecentReplay('[近期屏幕回放] 已随本次对话自动附带', {
          anchorAt: anchor?.anchorAt,
          bookmarkId: anchor?.bookmarkId,
          maxFrames: 4,
          acceptsVideo,
          acceptsImage,
        });
      }
      if (!attachment && canShot) {
        attachment = await visual.captureScreenshot('[当前屏幕画面] 已随本次对话自动附带当前屏幕截图', {
          anchorAt: anchor?.anchorAt,
          bookmarkId: anchor?.bookmarkId,
        });
      }
    } else if (chosenVisual === 'screenshot' && canShot) {
      attachment = await visual.captureScreenshot('[当前屏幕画面] 已随本次对话自动附带当前屏幕截图', {
        anchorAt: anchor?.anchorAt,
        bookmarkId: anchor?.bookmarkId,
      });
    }

    if (!attachment || !this.running || this.bus.guardrails?.isPrivacyMode() || !this.store.get().enabled) {
      if (decisionLogId && this.bus.auxClient) {
        this.bus.auxClient.decisionLog.patch(decisionLogId, {
          routeSelected: { visual: 'none', blocks: [...selectedBlocks] },
          reason: !attachment ? 'routed_visual_unavailable' : 'routed_visual_blocked',
        });
      }
      return;
    }
    injectInternal(attachment.text, 'context_visual', attachment.blobs);
  }
}
