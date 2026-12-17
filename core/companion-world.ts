/**
 * `companion-brain` World & Native Cortico Bridge:
 * Cleanly integrates Layer 1 (`companion-memory`), Layer 2 (`companion-expression`),
 * and Layer 3 (`companion-proactive`) using Cortico's NATIVE extension points:
 *
 * - `Persona.systemSegments()` -> commits rendered prefix IDs ONLY when the real session prefix builds
 *   (so WebUI read-only prompt inspection never corrupts `lastRenderedIds`).
 * - `Persona.onDelivery(ctx)` -> observes deduplicated user messages (excluding dismissed `pet_ask`),
 *   user touches, and proactive batches, AND injects passive memory hints ONCE per real user batch
 *   via `core.injectInternal(hint, 'memory_hint')` (zero `bus.push` monkey-patching, zero consecutive
 *   `user` 400s, zero broken `roundReasoning()`, zero multi-round duplicate injection, <=350ms cap).
 * - `Persona.ioTools()` (`pet_say` wrapper) -> validates proactive speech against user directives &
 *   anti-repeat BEFORE display (anti-bypass) and records assistant speech / confirms proactive delivery
 *   ONLY when `pet_say` actually succeeds (zero `toolLog.write` monkey-patching).
 * - `wrapResponseClientForSlop()` -> single-purpose, synchronous, non-destructive assistant-only
 *   SlopFilter decorator (never inserts `user` items or modifies `reasoning`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResponseClient } from 'cortico/core/generation.ts';
import type { EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import { BackgroundQueue, type AuxiliaryModelClient } from 'companion-runtime';
import { ExpressionGuard, type ExpressionConfig } from 'companion-expression';
import { MemoryEngine, type WorkshopAction } from 'companion-memory';
import {
  FocusSignalBus,
  ProactiveEngine,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
  type ProactiveConfig,
} from 'companion-proactive';
import type { CompanionBrainBridge } from './persona.ts';
import { isSensitiveWindow, type ScreenVisionConfig, type ScreenVisionController } from './screen-vision.ts';
import type { TtsConfig, TtsEngine } from './tts-engine.ts';

export const COMPANION_BRAIN_ID = 'companion-brain';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./companion-brain-env.md', import.meta.url));
const PROACTIVE_TICK_MS = 60_000;
/** Daily habitual phrase mining cadence (24 hours, gated on idle). */
const DAILY_HABITUAL_INTERVAL_MS = 24 * 3600_000;
/** Weekly behavior introspection cadence (7 days). */
const WEEKLY_REVIEW_INTERVAL_MS = 7 * 24 * 3600_000;
/** Backoff when a periodic review skips or encounters a transient LLM error (prevents 60s spin loops). */
const REVIEW_RETRY_BACKOFF_MS = 6 * 3600_000;

export const RECALL_MEMORY_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'recall_memory',
  tags: ['read'],
  description: 'Search long-term memory (facts, archived facts, reflections, and persona entries not currently shown in the system prefix) by keyword query, natural time window (e.g. "昨天", "上周", "2026-12"), or both.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Natural language keywords or topic to recall.' },
      time: { type: 'string', description: 'Optional time expression like "昨天", "上周", "最近7天", or "YYYY-MM-DD".' },
      limit: { type: 'integer', minimum: 1, maximum: 12, description: 'Maximum hits to return (default 8).' },
    },
    required: [],
  },
};

const LOOK_SCREEN_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'look_screen',
  tags: ['read', 'snapshot'],
  description: 'Capture one read-only screenshot of the user\'s current screen along with the foreground window title and app name. Use whenever the user asks about what is currently on their screen (e.g. a game puzzle/boss/map, code error, webpage, or UI). Never moves or clicks the mouse.',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },
};

const LOOK_RECENT_VIDEO_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'look_recent_video',
  tags: ['read', 'snapshot'],
  description: 'Fetch the last N seconds of screen activity from the rolling memory video buffer (as a short video clip on video-capable models like Gemini, or evenly spaced keyframe images on image-only models). Use when the user asks about something that just happened over the past several seconds (e.g. how they died in a game, what combo/action just occurred, or a fast animation).',
  parameters: {
    type: 'object',
    properties: {
      maxFrames: { type: 'integer', minimum: 2, maximum: 6, description: 'Max keyframe images when falling back on non-video models (default 5).' },
    },
    required: [],
  },
};

export interface GitSnapshotHistoryView {
  available: boolean;
  commits: Array<{ hash: string; fullHash: string; author: string; date: string; message: string }>;
  tags: Array<{ name: string; hash: string; date: string; message: string }>;
}

export interface CompanionBrainAssembly {
  deployDir: string;
  /** Lazy resolver returning `loaded.memoryDir` so snapshot/constitution/Git always target the exact same directory. */
  getWorkspaceDir: () => string | null;
  client: AuxiliaryModelClient;
  /** Returns true when desktop-pet is connected and event bus is not paused (safe to deliver proactive outreach). */
  canDeliverProactive?: () => boolean;
  /** Optional Git auto-commit callback for `MEMORY_SNAPSHOT.md`. */
  onSnapshotWritten?: (message: string) => void | Promise<void>;
  /** Optional Git history & rollback delegates from `CoopanionPersona`. */
  listGitSnapshots?: () => Promise<GitSnapshotHistoryView> | GitSnapshotHistoryView;
  rollbackGitSnapshot?: (rev: string) => Promise<{ ok: boolean; hash?: string; error?: string }>;
  /** Reloads Cortico's system prefix after durable memory/expression updates. */
  reloadPrefix: () => Promise<void>;
  /** Optional desktop activity summary (called ONLY when proactive privacyMode is false). */
  readActivitySummary?: () => string | null;
  /** Optional structured foreground window sensor (strictly respects `includeTitle`). */
  readForegroundWindow?: (includeTitle: boolean) => ForegroundWindowInfo;
  /** Optional full keyboard/mouse/gamepad + intensity sensor. */
  readInputActivity?: (windowSec: number) => InputActivitySnapshot;
  /** Optional fullscreen application/game detector. */
  isFullscreenActive?: () => boolean;
  /** Optional OS keyboard/mouse/gamepad idle duration in ms (used for AFK deferral & idle habitual mining). */
  getSystemIdleMs?: () => number | null;
  /** Optional check returning true when the user is actively speaking into the mic. */
  isVoiceActive?: () => boolean;
  /** Optional user typing/recording busy detector. */
  isUserBusy?: () => boolean;
  /** Shared plugin FocusSignal bus (used by Pomodoro & future focus plugins). */
  focusBus?: FocusSignalBus;
  /** Optional read-only screen vision & rolling video buffer controller (Phase 2B). */
  vision?: ScreenVisionController;
  /** Optional callback when screen vision / rolling video toggles change (syncs pet hideFromCapture). */
  onVisionConfigChange?: () => void;
  /** Optional low-latency streaming TTS engine (Phase 2D). */
  tts?: TtsEngine;
  /** Optional callback when TTS mode changes (mutes/unmutes desktop-pet babble sound). */
  onTtsConfigChange?: () => void;
  /** Optional Layer 0 auxiliary tiers RPC (decouples `#/models` from `NoticeWorld`). */
  tiers?: {
    get: () => unknown;
    save: (patch: unknown) => unknown;
    test: (tier: unknown, draft?: unknown) => Promise<unknown>;
  };
  onActiveChange?: (world: CompanionBrainWorld | null) => void;
}

/** Strips desktop-pet inline action/expression tags (`【...】`, `<...>`, `＜...＞`) for clean memory/guard text. */
function stripPetMarkup(raw: string): string {
  return raw.replace(/【[^】]*】|<[^>]*>|＜[^＞]*＞/g, ' ').replace(/\s+/g, ' ').trim();
}
export function extractUserEventText(raw: string): string {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!/\[(?:voice|typed|answer)\]/i.test(line)) continue;
    const stripped = line
      .replace(/^\[[^\]]+\]\s*/g, '')
      .replace(/^\[(?:voice|typed|answer)\]\s*/i, '')
      .replace(/^[^:：\n]{1,24}[:：]\s*/, '')
      .replace(/\[blob\s+[^\]]+\]/gi, '')
      .trim();
    if (stripped) return stripped;
  }
  return '';
}

export class CompanionBrainWorld implements World, CompanionBrainBridge {
  readonly id = COMPANION_BRAIN_ID;
  readonly memory: MemoryEngine;
  readonly expression: ExpressionGuard;
  readonly proactive: ProactiveEngine;

  private host: WorldHost | null = null;
  private running = false;
  private loopIdle = true;
  private proactiveTimer: ReturnType<typeof setInterval> | null = null;
  private visionSyncTimer: ReturnType<typeof setInterval> | null = null;
  private readonly auxQueue = new BackgroundQueue();
  private lastHabitualAt: number;
  private lastBehaviorAt: number;
  private nextHabitualCheckAt = 0;
  private nextBehaviorCheckAt = 0;
  /** Per-batch proactive state: `mixedWithUser` distinguishes a user+proactive collision batch from pure outreach. */
  private activeProactiveBatch: { spoken: boolean; mixedWithUser: boolean } | null = null;
  private directiveSeq = 0;

  constructor(private readonly a: CompanionBrainAssembly) {
    this.memory = new MemoryEngine({
      engineDir: join(a.deployDir, 'memory-engine'),
      workspaceDir: a.getWorkspaceDir,
      client: a.client,
      readConstitution: () => this.readConstitution(),
      onProjectionChanged: a.onSnapshotWritten,
      onPrefixUpdated: () => { void this.a.reloadPrefix().catch(() => {}); },
    });
    this.expression = new ExpressionGuard(join(a.deployDir, 'expression-guard'));
    const savedHabitual = this.expression.habitual.getLastUpdatedAt();
    this.lastHabitualAt = savedHabitual ? (Date.parse(savedHabitual) || 0) : 0;
    const savedReview = this.expression.behavior.getLastReviewedAt();
    this.lastBehaviorAt = savedReview ? (Date.parse(savedReview) || 0) : 0;

    this.proactive = new ProactiveEngine({
      dir: join(a.deployDir, 'proactive'),
      memory: this.memory,
      expression: this.expression,
      client: a.client,
      readActivitySummary: a.readActivitySummary,
      readForegroundWindow: a.readForegroundWindow,
      readInputActivity: a.readInputActivity,
      isFullscreenActive: a.isFullscreenActive,
      getSystemIdleMs: a.getSystemIdleMs,
      isVoiceActive: a.isVoiceActive,
      isUserBusy: a.isUserBusy,
      focusBus: a.focusBus,
      deliver: (payload) => {
        if (!this.host || !this.running || !this.loopIdle) return false;
        if (this.a.canDeliverProactive && !this.a.canDeliverProactive()) return false;
        this.host.pushDeferred({
          type: 'companion-brain.proactive',
          origin: 'internal',
          render: () => {
            // Drop silently if preempted by user engagement before delivery!
            if (!this.running || !this.proactive.hasPendingDelivery()) return null;
            const privacy = this.proactive.getConfig().privacyMode;
            const vCfg = this.a.vision?.getConfig();
            const enabledVisionTools: string[] = [];
            if (!privacy && vCfg?.screenVisionEnabled) enabledVisionTools.push('look_screen');
            if (!privacy && vCfg?.rollingVideoEnabled) enabledVisionTools.push('look_recent_video');
            if (payload.kind === 'game_companion' && vCfg?.proactiveAttachVisual && enabledVisionTools.length > 0) {
              return `[主动陪伴提示] 当前处于游戏/娱乐陪玩态。你可以先调用 ${enabledVisionTools.join(' 或 ')} 看一眼当前画面，再结合画面内容与下面已通过审校的参考台词，经 pet_say 自然搭一句简短的话（保留自然语气与表情，不要偏离主题或触发用户禁令）：「${payload.text}」。若此刻不适合打扰，可直接调用 end_turn。`;
            }
            return `[主动陪伴提示] 请直接经 pet_say 说出以下已通过禁令与防复读审核的台词（可保留你的自然语气与表情动作，但不要偏离主题或引入额外敏感话题）：「${payload.text}」。若此刻不适合打扰，可直接调用 end_turn。`;
          },
        }, { trigger: 'flush' });
        // Deferred commit: cooldown & anti-repeat are recorded ONLY when `pet_say` actually succeeds!
        return 'queued';
      },
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  private readConstitution(): string {
    const ws = this.a.getWorkspaceDir();
    if (!ws) return '';
    const file = join(ws, 'CONSTITUTION.md');
    if (!existsSync(file)) return '';
    try { return readFileSync(file, 'utf8'); } catch { return ''; }
  }

  /** Strictly read-only so WebUI prompt preview never mutates `lastRenderedIds`. */
  envPromptVars(): Record<string, string> {
    const parts = [
      this.memory.renderPrefixReadOnly(),
      this.expression.renderPrefixBlock(),
    ].filter(Boolean);
    return {
      'brain.section': parts.length > 0 ? `## 情感记忆与表达守则\n\n${parts.join('\n\n')}` : '',
    };
  }

  /** Called exclusively when Core actually updates the live session's system message (never on WebUI preview). */
  syncRenderedPrefix(visible = true): void {
    this.memory.commitRenderedPrefix(Date.now(), visible);
  }

  onRunPhase(phase: RunPhase): void {
    this.loopIdle = phase.state === 'idle';
  }

  /** Native `Persona.onDelivery` hook: processes deduplicated batch events and injects passive recall ONCE per user batch. */
  async handleDelivery(
    events: readonly EventEnvelope[],
    injectInternal: (text: string, kind?: string) => void,
  ): Promise<void> {
    if (!this.running || events.length === 0) return;

    const userUtterances: Array<{ text: string; source: string }> = [];
    let sawTouch = false;
    let sawProactive = false;

    for (const ev of events) {
      if (ev.type === 'companion-brain.proactive') {
        sawProactive = true;
        continue;
      }
      if (ev.type === 'desktop-pet.touch') {
        sawTouch = true;
        continue;
      }
      if (ev.type === 'desktop-pet.message' || ev.type === 'desktop-pet.speech' || ev.type === 'desktop-pet.answer') {
        // Ignore dismissed `pet_ask` bubbles (user closed without answering)
        if (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed === true) continue;
        const metaText = ev.meta && typeof ev.meta.text === 'string' ? ev.meta.text.trim() : '';
        const clean = metaText || extractUserEventText(ev.text);
        if (clean) userUtterances.push({ text: clean, source: ev.type });
      }
    }

    if (sawTouch && userUtterances.length === 0) {
      this.a.tts?.interrupt();
      this.proactive.noteUserEngagement();
    }

    if (userUtterances.length > 0) {
      // Instant 0ms TTS interruption the moment the user speaks or types
      this.a.tts?.interrupt();
      // If a deferred proactive event was already rendered into this exact batch alongside user input,
      // arm directive-only validation (`mixedWithUser: true`) so user replies are NEVER blocked by proactive anti-repeat
      // and are still recorded as `engaged: true`!
      this.activeProactiveBatch = sawProactive ? { spoken: false, mixedWithUser: true } : null;
      this.proactive.abortPendingDelivery();
      for (const u of userUtterances) {
        this.onUserMessage(u.text, u.source, false);
      }
      // Inject compact 1-line foreground context when enabled, not in strict privacyMode, and NOT a sensitive window
      if (this.a.vision?.getConfig().foregroundContextEnabled && !this.proactive.getConfig().privacyMode) {
        const sc = this.proactive.assessCurrentScene();
        const sensitiveHit = isSensitiveWindow(
          { title: sc.title, processName: sc.processName },
          this.a.vision.getConfig().sensitivePatterns,
        );
        if (!sensitiveHit && (sc.processName || sc.title)) {
          // User literally just spoke or typed on this turn, so never label an active voice turn as "离席"
          const sceneText = sc.scene === 'entertainment_game' ? '游戏/娱乐' : sc.scene === 'deep_work' ? '工作/专注' : '日常';
          const appLabel = [sc.title, sc.processName ? `(${sc.processName})` : ''].filter(Boolean).join(' ');
          injectInternal(`[当前前台] ${appLabel} · 场景：${sceneText}${sc.gamepadActive ? ' · 手柄活跃' : ''}`, 'foreground_context');
        }
      }
      // Inject passive recall hint ONCE for this real user batch (bounded <= 350ms for embedding)
      const latest = userUtterances[userUtterances.length - 1]!.text;
      const hint = await this.memory.buildPassiveTurnHint(latest, Date.now(), 350).catch(() => null);
      if (hint) {
        injectInternal(hint, 'memory_hint');
      }
    } else if (sawProactive) {
      this.activeProactiveBatch = { spoken: false, mixedWithUser: false };
    }
  }

  /** Anti-bypass guard run inside `pet_say` / `pet_ask` BEFORE showing speech on a proactive outreach turn. */
  validateProactiveSpeech(script: string): string | null {
    if (!this.activeProactiveBatch) return null;
    const clean = stripPetMarkup(script);
    if (!clean) return null;
    if (this.activeProactiveBatch.mixedWithUser) {
      // User-initiated turn with a collided proactive hint: enforce user directives ONLY (never block real user replies with proactive anti-repeat)
      if (this.expression.checkProactiveDirectives(clean).blocked) {
        return '[blocked] 回复内容触发了用户设定的禁令词，已拦截。请换一种说法回应用户。';
      }
      return null;
    }
    const check = this.proactive.validateOutboundSpeech(clean);
    if (!check.ok) {
      return check.reason === 'blocked_directive'
        ? '[blocked] 这句主动搭话触发了用户设定的禁令词，已拦截。请直接调用 end_turn 保持安静。'
        : '[blocked] 这句主动搭话与近期内容过于重复，已拦截。请直接调用 end_turn 保持安静。';
    }
    return null;
  }

  /** Called ONLY after `pet_say` / `pet_ask` succeeds without `failed: true`. */
  onAssistantSpeechDelivered(script: string, toolName = 'pet_say'): void {
    if (!this.running) return;
    const clean = stripPetMarkup(script);
    if (!clean) return;
    const isPureProactive = this.activeProactiveBatch !== null && !this.activeProactiveBatch.mixedWithUser;
    if (isPureProactive) {
      this.activeProactiveBatch!.spoken = true;
      this.proactive.confirmPendingDelivery(clean);
    }
    this.memory.recordAssistantTurn(clean, toolName, !isPureProactive);
    // Queue consecutive pet_say bubbles seamlessly within the same turn without self-interruption
    this.a.tts?.speak(script, { append: true });
  }

  /** Resets per-batch proactive state cleanly at turn/batch end and triggers due extraction AFTER assistant finishes replying. */
  onBatchOrTurnEnded(): void {
    if (this.activeProactiveBatch && !this.activeProactiveBatch.spoken) {
      this.proactive.abortPendingDelivery();
    }
    this.activeProactiveBatch = null;
    if (this.running) {
      this.memory.scheduleMaintenanceIfDue();
    }
  }

  tools(): ToolDef[] {
    const out: ToolDef[] = [
      {
        ...RECALL_MEMORY_TOOL_DECL,
        handler: async (args) => {
          const query = typeof args.query === 'string' ? args.query : undefined;
          const time = typeof args.time === 'string' ? args.time : undefined;
          const limit = typeof args.limit === 'number' ? args.limit : undefined;
          return this.memory.recall({ query, time, limit });
        },
      },
    ];
    const vision = this.a.vision;
    if (vision?.getConfig().screenVisionEnabled) {
      out.push({
        ...LOOK_SCREEN_TOOL_DECL,
        handler: async () => {
          const privacy = this.proactive.getConfig().privacyMode;
          const winInfo = this.a.readForegroundWindow
            ? this.a.readForegroundWindow(!privacy)
            : { title: privacy ? null : (this.a.readActivitySummary?.() ?? null), processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
          const res = await vision.captureScreen(winInfo, privacy);
          if (!res.ok || !res.bytes) {
            return { text: res.error ?? '未能获取当前屏幕截图', failed: true };
          }
          const fg = [winInfo.title, winInfo.processName ? `(${winInfo.processName})` : ''].filter(Boolean).join(' ');
          const text = `已截取当前屏幕（${res.width ?? '?'}×${res.height ?? '?'}）${fg ? `，前台窗口：${fg}` : ''}。`;
          return {
            text,
            blobs: [{ bytes: res.bytes, mime: 'image/jpeg', name: 'screen.jpg', fallbackText: text }],
          };
        },
      });
    }
    if (vision?.getConfig().rollingVideoEnabled) {
      out.push({
        ...LOOK_RECENT_VIDEO_TOOL_DECL,
        handler: async (args) => {
          const privacy = this.proactive.getConfig().privacyMode;
          const winInfo = this.a.readForegroundWindow
            ? this.a.readForegroundWindow(!privacy)
            : { title: privacy ? null : (this.a.readActivitySummary?.() ?? null), processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
          const acceptsVideo = this.host?.modelFacts.accepts('video/webm') === true;
          const maxFrames = typeof args.maxFrames === 'number' ? Math.max(2, Math.min(6, Math.round(args.maxFrames))) : 5;
          const res = await vision.captureRecentReplay({
            windowInfo: winInfo,
            privacyMode: privacy,
            modelAcceptsVideo: acceptsVideo,
            maxFrames,
          });
          if (!res.ok) {
            return { text: res.error ?? '未能获取最近录屏回放', failed: true };
          }
          const fg = [winInfo.title, winInfo.processName ? `(${winInfo.processName})` : ''].filter(Boolean).join(' ');
          if (res.mode === 'video' && res.videoBytes) {
            const text = `已附加最近约 ${res.durationSec ?? 15} 秒的屏幕视频回放${fg ? `（前台：${fg}）` : ''}。`;
            return {
              text,
              blobs: [{
                bytes: res.videoBytes,
                mime: res.videoMime || 'video/webm',
                name: 'recent-screen.webm',
                fallbackText: text,
              }],
            };
          }
          const frames = res.frames ?? [];
          const timeline = frames.map((f) => (f.offsetSec === 0 ? '刚刚' : `${f.offsetSec}秒前`)).join(' → ');
          const text = `当前模型不支持直接传入视频，已自动抽取最近约 ${res.durationSec ?? 15} 秒内的 ${frames.length} 张连续关键帧（时间轴：${timeline}${fg ? `；前台：${fg}` : ''}）。`;
          return {
            text,
            blobs: frames.map((f, idx) => ({
              bytes: f.bytes,
              mime: 'image/jpeg',
              name: `frame-${idx + 1}.jpg`,
              fallbackText: `关键帧 #${idx + 1} (${f.offsetSec}s ago)`,
            })),
          };
        },
      });
    }
    return out;
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    return {
      label: '情感与记忆',
      promptDocs: [
        {
          key: 'companion-brain.envPrompt',
          title: '情感记忆与表达守则',
          description: '动态注入四层科学记忆（常驻承诺、长期印象、反思）与表达守则（用户禁令、口头禅规避、行为提醒）。',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            {
              name: 'brain.section',
              description: '当前待注入的长期记忆与表达守则段落；无条目时为空。',
              multiline: true,
            },
          ],
        },
      ],
      panels: [
        { id: 'memory', title: '记忆工坊', getMethods: ['snapshot', 'gitHistory'] },
        { id: 'expression', title: '表达与防崩', getMethods: ['snapshot'] },
        { id: 'proactive', title: '主动陪伴', getMethods: ['status'] },
        ...(this.a.vision ? [{ id: 'vision', title: '屏幕视觉', getMethods: ['status'] }] : []),
        ...(this.a.tts ? [{ id: 'tts', title: '语音合成', getMethods: ['status'] }] : []),
        ...(this.a.tiers ? [{ id: 'tiers', title: '辅助模型', getMethods: ['get'] }] : []),
      ],
      invoke: async (panel, method, args) => this.invokePanel(panel, method, args),
    };
  }

  private triggerReloadAsync(): void {
    void this.a.reloadPrefix().catch(() => {});
  }

  private async invokePanel(panel: string, method: string, args: unknown[]): Promise<unknown> {
    if (panel === 'memory') {
      if (method === 'snapshot') return this.memory.getWorkshopSnapshot();
      if (method === 'action') return this.memory.applyWorkshopAction(args[0] as WorkshopAction);
      if (method === 'gitHistory') return (await this.a.listGitSnapshots?.()) ?? { available: false, commits: [], tags: [] };
      if (method === 'gitRollback') {
        const rev = typeof args[0] === 'string' ? args[0].trim() : '';
        if (!rev) throw new Error('请指定要回滚的版本号');
        // Run Git tree reset AND structured memory restore atomically inside MemoryEngine's exclusive queue
        // so no in-flight maintenance pass can overwrite `.companion-state/memory-state.json` between the two steps!
        const res = await this.memory.runExclusive('workspace-git-rollback', async () => {
          const r = await (this.a.rollbackGitSnapshot?.(rev) ?? Promise.resolve({ ok: false, error: 'Git 快照未启用' }));
          if (r.ok) {
            await this.memory.store.restoreFromWorkspaceSnapshot();
            this.memory.commitRenderedPrefix(Date.now(), false);
          }
          return r;
        });
        if (res.ok) this.triggerReloadAsync();
        return res;
      }
      throw new Error(`no method ${method}`);
    }
    if (panel === 'expression') {
      if (method === 'snapshot') return this.expression.getSnapshot();
      if (method === 'setConfig') {
        this.expression.updateConfig((args[0] ?? {}) as Partial<ExpressionConfig>);
        this.triggerReloadAsync();
        return this.expression.getSnapshot();
      }
      if (method === 'addDirective') {
        const arg = (args[0] ?? {}) as { rule?: string; keywords?: string[] };
        this.expression.directives.addManual(String(arg.rule ?? ''), Array.isArray(arg.keywords) ? arg.keywords.map(String) : []);
        this.triggerReloadAsync();
        return this.expression.getSnapshot();
      }
      if (method === 'removeDirective') {
        this.expression.directives.remove(String(args[0] ?? ''));
        this.triggerReloadAsync();
        return this.expression.getSnapshot();
      }
      if (method === 'setHabitualOverride') {
        const arg = (args[0] ?? {}) as { phrase?: string; action?: 'allow' | 'ban' | 'clear' };
        const act = arg.action === 'allow' || arg.action === 'ban' || arg.action === 'clear' ? arg.action : 'clear';
        this.expression.habitual.setOverride(String(arg.phrase ?? ''), act);
        this.triggerReloadAsync();
        return this.expression.getSnapshot();
      }
      if (method === 'removeBehaviorNote') {
        this.expression.behavior.remove(String(args[0] ?? ''));
        this.triggerReloadAsync();
        return this.expression.getSnapshot();
      }
      if (method === 'toggleSlopRule') {
        const arg = (args[0] ?? {}) as { id?: string; enabled?: boolean };
        if (typeof arg.id === 'string' && arg.id.trim()) {
          this.expression.toggleSlopRule(arg.id.trim(), Boolean(arg.enabled));
        }
        return this.expression.getSnapshot();
      }
      if (method === 'addSlopRule') {
        const arg = (args[0] ?? {}) as { name?: string; pattern?: string; flags?: string; replacements?: string[] };
        this.expression.addCustomSlopRule({
          name: String(arg.name ?? ''),
          pattern: String(arg.pattern ?? ''),
          flags: typeof arg.flags === 'string' ? arg.flags : undefined,
          replacements: Array.isArray(arg.replacements) ? arg.replacements.map(String) : [],
        });
        return this.expression.getSnapshot();
      }
      if (method === 'removeSlopRule') {
        this.expression.removeCustomSlopRule(String(args[0] ?? ''));
        return this.expression.getSnapshot();
      }
      if (method === 'runReviewNow') {
        await this.runExpressionReviewNow();
        return this.expression.getSnapshot();
      }
      throw new Error(`no method ${method}`);
    }
    if (panel === 'proactive') {
      if (method === 'status') return this.proactive.getStatus();
      if (method === 'save') {
        this.proactive.updateConfig((args[0] ?? {}) as Partial<ProactiveConfig>);
        this.syncVisionRecorder();
        return this.proactive.getStatus();
      }
      if (method === 'triggerNow') return this.proactive.maybeTrigger({ force: true });
      throw new Error(`no method ${method}`);
    }
    if (panel === 'vision' && this.a.vision) {
      if (method === 'status') {
        this.syncVisionRecorder();
        return {
          ...this.a.vision.getStatus(),
          modelAcceptsVideo: this.host?.modelFacts.accepts('video/webm') === true,
          privacyMode: this.proactive.getConfig().privacyMode,
        };
      }
      if (method === 'save') {
        const { toolsChanged } = this.a.vision.updateConfig((args[0] ?? {}) as Partial<ScreenVisionConfig>);
        this.syncVisionRecorder();
        this.a.onVisionConfigChange?.();
        if (toolsChanged) this.triggerReloadAsync();
        return {
          ...this.a.vision.getStatus(),
          modelAcceptsVideo: this.host?.modelFacts.accepts('video/webm') === true,
          privacyMode: this.proactive.getConfig().privacyMode,
        };
      }
      if (method === 'testShot') {
        const privacy = this.proactive.getConfig().privacyMode;
        const winInfo = this.a.readForegroundWindow
          ? this.a.readForegroundWindow(!privacy)
          : { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
        const res = await this.a.vision.captureScreen(winInfo, privacy);
        return {
          ok: res.ok,
          width: res.width,
          height: res.height,
          bytes: res.bytes?.byteLength ?? 0,
          error: res.error,
        };
      }
      if (method === 'testClip') {
        const privacy = this.proactive.getConfig().privacyMode;
        const winInfo = this.a.readForegroundWindow
          ? this.a.readForegroundWindow(!privacy)
          : { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
        const acceptsVideo = this.host?.modelFacts.accepts('video/webm') === true;
        const res = await this.a.vision.captureRecentReplay({
          windowInfo: winInfo,
          privacyMode: privacy,
          modelAcceptsVideo: acceptsVideo,
        });
        return {
          ok: res.ok,
          mode: res.mode,
          durationSec: res.durationSec,
          videoBytes: res.videoBytes?.byteLength ?? 0,
          frameCount: res.frames?.length ?? 0,
          error: res.error,
        };
      }
      throw new Error(`no method ${method}`);
    }
    if (panel === 'tts' && this.a.tts) {
      if (method === 'status') return this.a.tts.getStatus();
      if (method === 'save') {
        const st = this.a.tts.updateConfig((args[0] ?? {}) as Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean });
        await this.a.tts.flush();
        this.a.onTtsConfigChange?.();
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
    }
    if (panel === 'tiers' && this.a.tiers) {
      if (method === 'get') return this.a.tiers.get();
      if (method === 'save') return this.a.tiers.save(args[0]);
      if (method === 'test') return this.a.tiers.test(args[0], args[1]);
      throw new Error(`no method ${method}`);
    }
    throw new Error(`no panel ${panel}`);
  }

  /** Called when a real user utterance arrives. */
  onUserMessage(text: string, source: string, autoSchedule = true): void {
    if (!this.running) return;
    this.proactive.noteUserEngagement();
    this.memory.recordUserTurn(text, source, new Date().toISOString(), { autoSchedule });
    const seq = ++this.directiveSeq;
    this.auxQueue.enqueue(`directive:${seq}`, async (signal) => {
      const added = await this.expression.observeUserMessage(text, this.a.client, signal);
      if (added) this.triggerReloadAsync();
    });
  }

  private recentAssistantTurns() {
    return this.memory.store
      .getJournal()
      .filter((r) => r.role === 'assistant')
      .slice(-120)
      .map((r) => ({ ts: r.ts, text: r.text }));
  }

  async runDailyHabitualNow(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    this.nextHabitualCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
    const turns = this.recentAssistantTurns();
    if (turns.length < 3 || !this.expression.getConfig().habitualRadarEnabled) {
      return;
    }
    const changed = await this.expression.runHabitualMining(turns, this.readConstitution(), this.a.client, signal);
    const updated = this.expression.habitual.getLastUpdatedAt();
    if (updated) {
      this.lastHabitualAt = Date.parse(updated) || now;
      this.nextHabitualCheckAt = this.lastHabitualAt + DAILY_HABITUAL_INTERVAL_MS;
    }
    if (changed) this.triggerReloadAsync();
  }

  async runWeeklyBehaviorNow(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    this.nextBehaviorCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
    const turns = this.recentAssistantTurns();
    if (turns.length < 3 || !this.expression.getConfig().behaviorNotesEnabled) {
      return;
    }
    const changed = await this.expression.runBehaviorReview(turns, this.readConstitution(), this.a.client, signal);
    const reviewed = this.expression.behavior.getLastReviewedAt();
    if (reviewed) {
      const parsedTs = Date.parse(reviewed) || 0;
      if (parsedTs > this.lastBehaviorAt) {
        this.lastBehaviorAt = parsedTs;
        this.nextBehaviorCheckAt = this.lastBehaviorAt + WEEKLY_REVIEW_INTERVAL_MS;
      }
    }
    if (changed) this.triggerReloadAsync();
  }

  async runExpressionReviewNow(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    this.nextHabitualCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
    this.nextBehaviorCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
    const turns = this.recentAssistantTurns();
    const changed = await this.expression.runPeriodicReview(turns, this.readConstitution(), this.a.client, signal);
    const updated = this.expression.habitual.getLastUpdatedAt();
    if (updated) {
      this.lastHabitualAt = Date.parse(updated) || now;
      this.nextHabitualCheckAt = this.lastHabitualAt + DAILY_HABITUAL_INTERVAL_MS;
    }
    const reviewed = this.expression.behavior.getLastReviewedAt();
    if (reviewed) {
      const parsedTs = Date.parse(reviewed) || 0;
      if (parsedTs > this.lastBehaviorAt) {
        this.lastBehaviorAt = parsedTs;
        this.nextBehaviorCheckAt = this.lastBehaviorAt + WEEKLY_REVIEW_INTERVAL_MS;
      }
    }
    if (changed) this.triggerReloadAsync();
  }

  private syncVisionRecorder(): void {
    const vision = this.a.vision;
    if (!vision || !vision.isRecorderNeededOrRunning()) return;
    const privacyMode = this.proactive.getConfig().privacyMode;
    const winInfo = this.a.readForegroundWindow
      ? this.a.readForegroundWindow(!privacyMode)
      : { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
    const cfg = this.proactive.getConfig();
    const idleMs = this.a.getSystemIdleMs?.() ?? null;
    const isAway = cfg.afkDeferEnabled && idleMs !== null && idleMs >= cfg.afkMinutes * 60_000;
    vision.syncRecorderState({
      privacyMode,
      isAway,
      windowInfo: winInfo,
    });
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.running = true;
    this.a.onActiveChange?.(this);
    this.syncVisionRecorder();
    // 1 Hz check ONLY does work when rolling video is enabled (early-returns immediately when OFF) -> <=1s sensitive-window purge latency
    this.visionSyncTimer = setInterval(() => {
      if (this.running) this.syncVisionRecorder();
    }, 1_000);
    this.visionSyncTimer.unref();
    const now0 = Date.now();
    this.nextHabitualCheckAt = this.lastHabitualAt > 0 ? this.lastHabitualAt + DAILY_HABITUAL_INTERVAL_MS : now0 + 5 * 60_000;
    this.nextBehaviorCheckAt = this.lastBehaviorAt > 0 ? this.lastBehaviorAt + WEEKLY_REVIEW_INTERVAL_MS : now0 + 10 * 60_000;
    this.proactiveTimer = setInterval(() => {
      if (!this.running) return;
      void this.proactive.maybeTrigger();
      const now = Date.now();
      const idleMs = this.a.getSystemIdleMs?.() ?? null;
      const isIdleForAux = this.loopIdle && (idleMs === null || idleMs >= 10_000);
      if (isIdleForAux && now >= this.nextHabitualCheckAt && now - this.lastHabitualAt >= DAILY_HABITUAL_INTERVAL_MS) {
        this.nextHabitualCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
        this.auxQueue.enqueue('daily-habitual-mining', async (signal) => {
          await this.runDailyHabitualNow(signal);
        });
      }
      if (isIdleForAux && now >= this.nextBehaviorCheckAt && now - this.lastBehaviorAt >= WEEKLY_REVIEW_INTERVAL_MS) {
        this.nextBehaviorCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
        this.auxQueue.enqueue('weekly-behavior-review', async (signal) => {
          await this.runWeeklyBehaviorNow(signal);
        });
      }
    }, PROACTIVE_TICK_MS);
    this.proactiveTimer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.activeProactiveBatch = null;
    this.a.onActiveChange?.(null);
    if (this.proactiveTimer) clearInterval(this.proactiveTimer);
    this.proactiveTimer = null;
    if (this.visionSyncTimer) clearInterval(this.visionSyncTimer);
    this.visionSyncTimer = null;
    this.host = null;
    await Promise.all([this.memory.stop(), this.auxQueue.stop(), this.expression.flush(), this.proactive.flush(), this.a.vision?.flush()]);
  }
}

const DESCRIBE: WorldDescribe = {
  tools: describeTools([RECALL_MEMORY_TOOL_DECL, LOOK_SCREEN_TOOL_DECL, LOOK_RECENT_VIDEO_TOOL_DECL], {
    recall_memory: {
      zh: '按关键词或时间范围检索长期历史记忆（BM25 关键词 + 可选向量混合召回）。',
      en: 'Search long-term memory by keyword and/or time window.',
    },
    look_screen: {
      zh: '只读截取当前屏幕画面并附带前台应用与窗口标题（与键鼠操控解耦）。',
      en: 'Capture a read-only screenshot of the current screen with foreground window info.',
    },
    look_recent_video: {
      zh: '从内存环形录屏缓存提取最近若干秒的视频片段（不支持视频的模型自动降级为连续关键帧）。',
      en: 'Fetch recent screen replay clip from rolling memory video buffer (with automatic keyframe fallback).',
    },
  }),
  events: [
    {
      type: 'companion-brain.proactive',
      description: { zh: '主动陪伴引擎通过全部防打扰与禁令门控后投递的一次主动搭话提示。', en: 'Approved proactive companion prompt.' },
      trigger: 'flush',
    },
  ],
};

export function companionBrainDefinition(assembly: CompanionBrainAssembly): WorldDefinition<WorldSection> {
  return {
    id: COMPANION_BRAIN_ID,
    label: '情感与记忆',
    defaults: () => ({ enabled: true }),
    create: () => new CompanionBrainWorld(assembly),
    describe: DESCRIBE,
  };
}

interface SlopTarget {
  index: number;
  kind: 'message' | 'pet_say' | 'pet_ask';
  partIndex?: number;
  text: string;
  parsedArgs?: Record<string, unknown>;
}

/** Synchronously & non-destructively rewrites repeated AI clichés in assistant text, `pet_say`, and `pet_ask` args only (preserving annotations & non-text parts). */
function rewriteItemListSlop<T>(
  list: readonly T[],
  getItem: (entry: T) => Record<string, unknown> | null,
  replaceItem: (entry: T, nextItem: Record<string, unknown>) => T,
  brain: CompanionBrainWorld,
): { items: T[]; changed: boolean } {
  const targets: SlopTarget[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = getItem(list[i]!);
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' && item.role === 'assistant') {
      if (typeof item.content === 'string') {
        if (item.content) targets.push({ index: i, kind: 'message', text: item.content });
      } else if (Array.isArray(item.content)) {
        for (let p = 0; p < item.content.length; p++) {
          const part = item.content[p];
          if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' && (part as { text: string }).text) {
            targets.push({ index: i, kind: 'message', partIndex: p, text: (part as { text: string }).text });
          }
        }
      }
    } else if (item.type === 'function_call' && (item.name === 'pet_say' || item.name === 'pet_ask') && typeof item.arguments === 'string') {
      try {
        const parsed = JSON.parse(item.arguments) as Record<string, unknown>;
        const field = item.name === 'pet_say' ? 'script' : 'question';
        const val = parsed[field];
        if (typeof val === 'string' && val.length > 0) {
          targets.push({ index: i, kind: item.name, text: val, parsedArgs: parsed });
        }
      } catch { /* ignore malformed args */ }
    }
  }
  if (targets.length === 0) return { items: [...list], changed: false };

  const { texts, rewrites } = brain.expression.rewriteAssistantHistory(targets.map((t) => t.text));
  if (rewrites === 0) return { items: [...list], changed: false };

  const next = [...list];
  const clonedContentByItem = new Map<number, unknown[]>();
  for (let k = 0; k < targets.length; k++) {
    const t = targets[k]!;
    const rewritten = texts[k]!;
    if (rewritten === t.text) continue;
    const origEntry = next[t.index]!;
    const origItem = getItem(origEntry)!;
    if ((t.kind === 'pet_say' || t.kind === 'pet_ask') && t.parsedArgs) {
      const field = t.kind === 'pet_say' ? 'script' : 'question';
      next[t.index] = replaceItem(origEntry, {
        ...origItem,
        arguments: JSON.stringify({ ...t.parsedArgs, [field]: rewritten }),
      });
    } else if (t.kind === 'message') {
      if (t.partIndex !== undefined && Array.isArray(origItem.content)) {
        let parts = clonedContentByItem.get(t.index);
        if (!parts) {
          parts = [...origItem.content];
          clonedContentByItem.set(t.index, parts);
        }
        const origPart = parts[t.partIndex] as Record<string, unknown>;
        parts[t.partIndex] = { ...origPart, text: rewritten };
        next[t.index] = replaceItem(origEntry, { ...origItem, content: parts });
      } else {
        next[t.index] = replaceItem(origEntry, { ...origItem, content: rewritten });
      }
    }
  }
  return { items: next, changed: true };
}

/**
 * Single-purpose, synchronous, protocol-safe ResponseClient decorator for prompt-only SlopFilter.
 * Runs a SINGLE pass when `options.context` and `request.input` mirror the same item list,
 * never touches `role: 'user'` or `reasoning` items, and preserves multi-part annotations.
 */
export function wrapResponseClientForSlop(
  base: ResponseClient,
  getBrain: () => CompanionBrainWorld | null,
): ResponseClient {
  const apply = (
    request: Parameters<ResponseClient['respond']>[0],
    options: Parameters<ResponseClient['respond']>[1],
  ) => {
    const brain = getBrain();
    if (!brain || !brain.isRunning) return { request, options };
    const hasContext = Array.isArray(options?.context);
    const hasInput = Array.isArray(request.input);
    if (!hasContext && !hasInput) return { request, options };

    // Fast single-pass path when `request.input` mirrors `options.context.map(r => r.item)` (Cortico standard)
    if (
      hasContext && hasInput
      && options!.context!.length === (request.input as unknown[]).length
      && options!.context!.every((rec, idx) => (rec.item as unknown) === (request.input as unknown[])[idx])
    ) {
      const res = rewriteItemListSlop(
        options!.context!,
        (rec) => rec.item as unknown as Record<string, unknown>,
        (rec, nextItem) => ({ ...rec, item: nextItem as unknown as ContextRecord['item'] }),
        brain,
      );
      if (!res.changed) return { request, options };
      return {
        request: { ...request, input: res.items.map((r) => r.item) as typeof request.input },
        options: { ...options, context: res.items },
      };
    }

    const nextContext = hasContext
      ? rewriteItemListSlop(
          options!.context!,
          (rec) => rec.item as unknown as Record<string, unknown>,
          (rec, nextItem) => ({ ...rec, item: nextItem as unknown as ContextRecord['item'] }),
          brain,
        )
      : undefined;

    const nextInput = hasInput
      ? rewriteItemListSlop(
          request.input as unknown[],
          (it) => (it && typeof it === 'object' ? it as Record<string, unknown> : null),
          (_it, nextItem) => nextItem,
          brain,
        )
      : undefined;

    return {
      request: nextInput?.changed ? { ...request, input: nextInput.items as typeof request.input } : request,
      options: nextContext?.changed ? { ...options, context: nextContext.items } : options,
    };
  };

  return {
    bind: base.bind ? () => wrapResponseClientForSlop(base.bind!(), getBrain) : undefined,
    respond: async (request, options) => {
      const { request: nextReq, options: nextOpts } = apply(request, options);
      return base.respond(nextReq, nextOpts);
    },
  };
}
