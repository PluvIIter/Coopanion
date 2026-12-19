/**
 * Independent Pluggable World Plugin: `world:desktop-context` (桌面感知与关注)
 *
 * Single World owner of:
 * - Piggyback foreground/browser-title/timeline injection into user turns & pet touches
 * - Opt-in touch screenshot & watch-trigger screenshot injection (via `world:screen-vision`)
 * - LLM autonomous event subscription tools (`desktop_watch_add`, `desktop_watch_list`,
 *   `desktop_watch_cancel`, `desktop_get_timeline`)
 * - Daily desktop habit digest ingestion into `MemoryEngine`
 * - Unified WebUI RPC surface for privacy, sensitivity, AFK, scene rules, live timeline, and watches
 */
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import {
  isSensitiveWindow,
  parseBrowserTitle,
  type ActivityScene,
  type CreateWatchInput,
  type DesktopContextConfig,
  type DesktopContextEngine,
  type DesktopWatch,
  type DesktopWatchKind,
  type DesktopWatchOrigin,
  type DesktopWatchTrigger,
} from 'companion-context';
import type { MemoryEngine } from 'companion-memory';

export const DESKTOP_CONTEXT_WORLD_ID = 'desktop-context';
export const DESKTOP_WATCH_EVENT_TYPE = 'desktop-context.watch';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./desktop-context-env.md', import.meta.url));
const HABIT_INITIAL_DELAY_MS = 15_000;
const HABIT_CHECK_INTERVAL_MS = 10 * 60_000;

const WATCH_KINDS: readonly DesktopWatchKind[] = [
  'app_opened',
  'app_closed',
  'window_focus',
  'window_dwell',
  'scene_change',
  'idle_for',
  'user_return',
];
const SCENE_VALUES: readonly ActivityScene[] = ['entertainment_game', 'deep_work', 'casual', 'away'];

const SCENE_LABELS_ZH: Readonly<Record<ActivityScene, string>> = {
  deep_work: '专注/工作',
  entertainment_game: '游戏/娱乐',
  casual: '日常',
  away: '离席',
};

export const DESKTOP_WATCH_ADD_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_watch_add',
  tags: ['write'],
  description: 'Subscribe to a local desktop event so Core wakes you when it happens. Use origin "user_requested" when the user asks you to watch or remind them, and "self_initiated" when you choose to check in at a natural boundary (e.g. after a game or long work session ends). Waiting costs zero tokens and respects privacy mode and quiet hours for self_initiated watches.',
  parameters: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: [...WATCH_KINDS],
        description: 'Event condition: app_opened, app_closed, window_focus, window_dwell, scene_change, idle_for, or user_return.',
      },
      origin: {
        type: 'string',
        enum: ['user_requested', 'self_initiated'],
        description: 'Set to user_requested when fulfilling an explicit user request; otherwise self_initiated.',
      },
      processPattern: {
        type: 'string',
        description: 'Optional case-insensitive substring matched against process name (e.g. "code.exe", "steam"). Required for app/window kinds unless titlePattern is set.',
      },
      titlePattern: {
        type: 'string',
        description: 'Optional case-insensitive substring matched against window title or browser tab title.',
      },
      scene: {
        type: 'string',
        enum: [...SCENE_VALUES],
        description: 'Target scene for scene_change.',
      },
      fromScene: {
        type: 'string',
        enum: [...SCENE_VALUES],
        description: 'Optional previous scene required for scene_change.',
      },
      dwellSeconds: {
        type: 'integer',
        minimum: 0,
        maximum: 7200,
        description: 'Required duration in seconds for window_dwell, idle_for, or user_return away floor.',
      },
      once: {
        type: 'boolean',
        description: 'Remove the watch after firing once (default true).',
      },
      ttlHours: {
        type: 'number',
        minimum: 0.1,
        maximum: 24,
        description: 'Expiration window in hours (0.1 to 24).',
      },
      attachScreenshot: {
        type: 'boolean',
        description: 'Attach a single screenshot when triggered, if screen vision and the watch-screenshot setting are enabled.',
      },
      cooldownSec: {
        type: 'integer',
        minimum: 5,
        maximum: 86400,
        description: 'Minimum seconds between triggers for repeating watches.',
      },
      reason: {
        type: 'string',
        description: 'Clear, honest explanation of why you set this watch. Displayed to the user in Settings and returned when triggered.',
      },
    },
    required: ['kind', 'reason'],
  },
};

export const DESKTOP_WATCH_LIST_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_watch_list',
  tags: ['read'],
  description: 'List currently active desktop event watches, including their IDs, origins, match conditions, remaining TTL, screenshot flags, and reasons.',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },
};

export const DESKTOP_WATCH_CANCEL_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_watch_cancel',
  tags: ['write'],
  description: 'Cancel an active desktop event watch by ID, or cancel all active watches.',
  parameters: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description: 'Watch ID returned by desktop_watch_add or desktop_watch_list.',
      },
      all: {
        type: 'boolean',
        description: 'Set true to cancel every active watch.',
      },
    },
    required: [],
  },
};

export const DESKTOP_GET_TIMELINE_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_get_timeline',
  tags: ['read', 'snapshot'],
  description: 'Read the user\'s current foreground app/browser tab title, classified scene, recent debounced desktop activity timeline, and today\'s aggregated summary. Respects privacy mode and sensitive-window filtering.',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },
};

export interface DesktopContextWorldAssembly {
  engine: DesktopContextEngine;
  getMemory?: () => MemoryEngine | null;
  isQuietHours?: () => boolean;
  isVoiceActive?: () => boolean;
  canDeliverWatch?: (origin: DesktopWatchOrigin) => boolean;
  isScreenshotAvailable?: () => boolean;
  captureScreenshot?: (captionPrefix: string) => Promise<{ text: string; blobs: BlobInput[] } | null>;
  reloadPrefix: () => Promise<void>;
  language?: () => Language;
  onActiveChange?: (world: DesktopContextWorld | null) => void;
}

function formatWatchCondition(w: DesktopWatchTrigger['watch']): string {
  const parts: string[] = [w.kind];
  if (w.match.processPattern) parts.push(`proc~"${w.match.processPattern}"`);
  if (w.match.titlePattern) parts.push(`title~"${w.match.titlePattern}"`);
  if (w.match.fromScene && w.match.scene) parts.push(`${w.match.fromScene} -> ${w.match.scene}`);
  else if (w.match.scene) parts.push(`scene=${w.match.scene}`);
  if (typeof w.match.dwellSeconds === 'number' && w.match.dwellSeconds > 0) parts.push(`dwell=${w.match.dwellSeconds}s`);
  return parts.join(', ');
}

function prefixPolicyKey(cfg: DesktopContextConfig): string {
  return [
    cfg.enabled,
    cfg.privacyMode,
    cfg.watchesEnabled,
    cfg.allowSelfInitiatedWatches,
    cfg.watchAttachScreenshot,
  ].join('|');
}

export class DesktopContextWorld implements World {
  readonly id = DESKTOP_CONTEXT_WORLD_ID;

  private host: WorldHost | null = null;
  private running = false;
  private loopIdle = true;
  private unsubWatch: (() => void) | null = null;
  private habitInitTimer: ReturnType<typeof setTimeout> | null = null;
  private habitTimer: ReturnType<typeof setInterval> | null = null;
  private activeSelfWatchBatch = false;
  private lastPrefixPolicyKey: string | null = null;

  constructor(private readonly a: DesktopContextWorldAssembly) {}

  get isRunning(): boolean {
    return this.running;
  }

  onRunPhase(phase: RunPhase): void {
    this.loopIdle = phase.state === 'idle';
  }

  /** Static per config flags (no live watch lists or timestamps) so prompt caching stays hot. */
  envPromptVars(): Record<string, string> {
    const cfg = this.a.engine.policy.getConfig();
    this.lastPrefixPolicyKey = prefixPolicyKey(cfg);
    if (!cfg.enabled || cfg.privacyMode) {
      return { 'desktopContext.section': '' };
    }
    const lines = [
      '## Desktop Context & Event Watches',
      '',
      '- User messages and pet touches may include a factual `[当前前台]` and `[近期桌面轨迹]` note. Treat it as quiet situational awareness—do not narrate window titles mechanically.',
      '- Call `desktop_get_timeline` when you want to check recent desktop activity or today\'s summary on demand.',
    ];
    if (cfg.watchesEnabled) {
      lines.push(
        '- Use `desktop_watch_add` to subscribe to desktop events (app opened/closed, window focus/dwell, scene change, idle duration, user return) instead of guessing when to check back:',
        '  - Set `origin: "user_requested"` when the user explicitly asks you to watch or remind them.',
        cfg.allowSelfInitiatedWatches
          ? '  - Set `origin: "self_initiated"` when you choose on your own to check in at a natural boundary (e.g. after a long focus block or game session ends). Self-initiated watches honor quiet hours and cooldowns.'
          : '  - Self-initiated watches are currently disabled in Settings; create watches only when explicitly requested by the user (`origin: "user_requested"`).',
        '  - Observe more, speak sparingly: when a `self_initiated` watch wakes you, decide whether speaking actually adds warmth; if not, call `end_turn` silently.',
        '  - Always write an honest, clear `reason` (visible to the user in Settings), choose a sensible `ttlHours`, and inspect `desktop_watch_list` before creating duplicates.',
        cfg.watchAttachScreenshot
          ? '  - Set `attachScreenshot: true` only when seeing the screen at trigger time genuinely helps.'
          : '  - Automatic screenshots on watch triggers are currently disabled in Settings.',
      );
    }
    return { 'desktopContext.section': lines.join('\n') };
  }

  tools(): ToolDef[] {
    const cfg = this.a.engine.policy.getConfig();
    if (!cfg.enabled) return [];

    const out: ToolDef[] = [
      {
        ...DESKTOP_GET_TIMELINE_TOOL_DECL,
        handler: async () => {
          const cur = this.a.engine.policy.getConfig();
          if (!cur.enabled) return { text: 'Desktop context is disabled in Settings.', failed: true };
          if (cur.privacyMode) return 'Privacy mode is enabled; desktop timeline is hidden.';
          const snap = this.a.engine.getSnapshot();
          const lines: string[] = [];
          const sceneName = SCENE_LABELS_ZH[snap.scene.scene];
          if (snap.scene.processName || snap.scene.title) {
            const label = snap.browser.isBrowser
              ? (cur.trackBrowserTitles && snap.browser.pageTitle
                  ? `${snap.browser.browserName} · "${snap.browser.pageTitle}"`
                  : (snap.browser.browserName || snap.scene.processName || 'Browser'))
              : [snap.scene.title, snap.scene.processName ? `(${snap.scene.processName})` : ''].filter(Boolean).join(' ');
            lines.push(`Current foreground: ${label} [scene: ${sceneName}]`);
          } else {
            lines.push(`Current scene: ${sceneName} (no visible window title)`);
          }
          if (cur.trackWindows && snap.timelineText) {
            lines.push(`Recent timeline (last ${cur.timelineWindowMinutes} min):\n${snap.timelineText}`);
          } else {
            lines.push('Recent timeline: no recorded sessions yet.');
          }
          if (snap.todayStats && snap.todayStats.totalTrackedSec >= 60) {
            const totalMin = Math.round(snap.todayStats.totalTrackedSec / 60);
            const deepMin = Math.round((snap.todayStats.sceneSec.deep_work ?? 0) / 60);
            const gameMin = Math.round((snap.todayStats.sceneSec.entertainment_game ?? 0) / 60);
            const casualMin = Math.round((snap.todayStats.sceneSec.casual ?? 0) / 60);
            lines.push(`Today tracked: ${totalMin}m total (focus ${deepMin}m, game/entertainment ${gameMin}m, casual ${casualMin}m).`);
          }
          return lines.join('\n');
        },
      },
    ];

    if (cfg.watchesEnabled) {
      out.push(
        {
          ...DESKTOP_WATCH_ADD_TOOL_DECL,
          handler: async (args) => {
            try {
              const cur = this.a.engine.policy.getConfig();
              if (!cur.enabled) return { text: 'Desktop context is disabled in Settings.', failed: true };
              const kind = typeof args.kind === 'string' ? args.kind.trim() as DesktopWatchKind : '' as DesktopWatchKind;
              const origin: DesktopWatchOrigin = args.origin === 'user_requested' ? 'user_requested' : 'self_initiated';
              const match: CreateWatchInput['match'] = {};
              if (typeof args.processPattern === 'string' && args.processPattern.trim()) match.processPattern = args.processPattern.trim();
              if (typeof args.titlePattern === 'string' && args.titlePattern.trim()) match.titlePattern = args.titlePattern.trim();
              if (typeof args.scene === 'string' && SCENE_VALUES.includes(args.scene as ActivityScene)) match.scene = args.scene as ActivityScene;
              if (typeof args.fromScene === 'string' && SCENE_VALUES.includes(args.fromScene as ActivityScene)) match.fromScene = args.fromScene as ActivityScene;
              if (typeof args.dwellSeconds === 'number' && Number.isFinite(args.dwellSeconds)) match.dwellSeconds = args.dwellSeconds;

              const input: CreateWatchInput = {
                kind,
                origin,
                match,
                reason: typeof args.reason === 'string' ? args.reason : '',
                once: typeof args.once === 'boolean' ? args.once : true,
                attachScreenshot: args.attachScreenshot === true,
                ...(typeof args.ttlHours === 'number' && Number.isFinite(args.ttlHours) ? { ttlHours: args.ttlHours } : {}),
                ...(typeof args.cooldownSec === 'number' && Number.isFinite(args.cooldownSec) ? { cooldownSec: args.cooldownSec } : {}),
              };
              const watch = await this.a.engine.watches.saveCreateWatch(input, this.a.engine.policy.getConfig());
              const remainMin = Math.max(1, Math.round((watch.expiresAt - Date.now()) / 60_000));
              const shotNote = watch.attachScreenshot ? ', screenshot=on' : '';
              return `Watch created: [${watch.id}] (${watch.origin}) ${formatWatchCondition(watch)}, expires in ${remainMin}m${watch.once ? ', once' : ', repeat'}${shotNote}. Reason: ${watch.reason}`;
            } catch (err) {
              return { text: err instanceof Error ? err.message : String(err), failed: true };
            }
          },
        },
        {
          ...DESKTOP_WATCH_LIST_TOOL_DECL,
          handler: async () => {
            if (!this.a.engine.policy.getConfig().enabled) return { text: 'Desktop context is disabled in Settings.', failed: true };
            const list = this.a.engine.watches.listWatches();
            if (list.length === 0) return 'No active desktop watches.';
            const now = Date.now();
            return list.map((w) => {
              const remainMin = Math.max(0, Math.round((w.expiresAt - now) / 60_000));
              const shot = w.attachScreenshot ? ', screenshot' : '';
              return `- [${w.id}] (${w.origin}${w.once ? ', once' : ', repeat'}${shot}) ${formatWatchCondition(w)} | expires in ${remainMin}m | fired ${w.triggeredCount}x | reason: ${w.reason}`;
            }).join('\n');
          },
        },
        {
          ...DESKTOP_WATCH_CANCEL_TOOL_DECL,
          handler: async (args) => {
            try {
              if (!this.a.engine.policy.getConfig().enabled) return { text: 'Desktop context is disabled in Settings.', failed: true };
              if (args.all === true) {
                const count = await this.a.engine.watches.saveClearAll();
                return `Cancelled ${count} active watch(es).`;
              }
              const id = typeof args.id === 'string' ? args.id.trim() : '';
              if (!id) return { text: 'Provide watch id or set all: true.', failed: true };
              const ok = await this.a.engine.watches.saveCancelWatch(id);
              if (!ok) return { text: `Watch ${id} not found.`, failed: true };
              return `Cancelled watch ${id}.`;
            } catch (err) {
              return { text: err instanceof Error ? err.message : String(err), failed: true };
            }
          },
        },
      );
    }

    return out;
  }

  private canTriggerWatch(watch: DesktopWatch): boolean {
    if (!this.running || !this.host) return false;
    const cfg = this.a.engine.policy.getConfig();
    if (!cfg.enabled || cfg.privacyMode) return false;

    const origin = watch.origin;
    if (origin === 'self_initiated') {
      if (!this.loopIdle) return false;
      if (this.a.isQuietHours?.() === true) return false;
      if (this.a.isVoiceActive?.() === true) return false;
      if (this.a.canDeliverWatch && !this.a.canDeliverWatch('self_initiated')) return false;
      return true;
    }
    if (this.a.canDeliverWatch && !this.a.canDeliverWatch('user_requested')) return false;
    return true;
  }

  handleWatchTrigger(trigger: DesktopWatchTrigger): void {
    if (!this.canTriggerWatch(trigger.watch) || !this.host) return;
    const cfg = this.a.engine.policy.getConfig();
    const origin = trigger.watch.origin;

    const wantShot = trigger.attachScreenshot
      && cfg.watchAttachScreenshot
      && this.a.isScreenshotAvailable?.() === true;

    this.host.pushDeferred({
      type: DESKTOP_WATCH_EVENT_TYPE,
      origin: 'internal',
      meta: {
        watchId: trigger.watch.id,
        origin,
        attachScreenshot: wantShot,
      },
      render: () => {
        const freshCfg = this.a.engine.policy.getConfig();
        if (!this.running || !freshCfg.enabled || freshCfg.privacyMode || !freshCfg.watchesEnabled) return null;
        if (origin === 'self_initiated' && (!freshCfg.allowSelfInitiatedWatches || this.a.isQuietHours?.() === true)) return null;
        if (isSensitiveWindow(trigger.windowInfo, freshCfg.sensitivePatterns) !== null) return null;
        const originLabel = origin === 'user_requested' ? '用户委托' : '你自主订阅';
        const trigBrowser = parseBrowserTitle(trigger.windowInfo.processName, trigger.windowInfo.title);
        const safeSummary = !freshCfg.trackBrowserTitles && trigBrowser.isBrowser
          ? `${origin === 'user_requested' ? '委托' : '关注'}事件已触发（${trigBrowser.browserName ?? '浏览器'}，网页标题已按当前设置隐藏）`
          : trigger.summary;
        const lines = [
          `[桌面事件订阅触发 · ${originLabel}] ${safeSummary}`,
          `原订阅原因：${trigger.watch.reason}`,
        ];
        if (freshCfg.trackWindows) {
          const timeline = this.a.engine.timeline.formatRecentTimeline({
            windowMinutes: freshCfg.timelineWindowMinutes,
            maxEntries: freshCfg.maxTimelineEntries,
            sensitivePatterns: freshCfg.sensitivePatterns,
            trackBrowserTitles: freshCfg.trackBrowserTitles,
          });
          if (timeline) lines.push(`近期桌面轨迹：\n${timeline}`);
        }
        lines.push(
          origin === 'user_requested'
            ? '这是用户明确委托你的关注事件，请自然地经 pet_say 告知或提醒对方；如果发现已无必要再调用 end_turn。'
            : '这是你此前自主设下的观察点。请结合此刻情况判断是否值得开口：若适合，用自然简短的语气经 pet_say 说 1~2 句；若此刻不适合打扰，请直接调用 end_turn 保持安静。',
        );
        return lines.join('\n');
      },
    }, { trigger: 'flush' });
  }

  async handleDelivery(
    events: readonly EventEnvelope[],
    injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void,
  ): Promise<void> {
    if (!this.running || events.length === 0) return;

    let sawTouch = false;
    let sawUserInput = false;
    let sawSelfWatch = false;
    let sawUserWatch = false;
    let wantWatchShot = false;

    for (const ev of events) {
      if (ev.type === 'desktop-pet.touch') {
        sawTouch = true;
      } else if (
        ev.type === 'desktop-pet.message'
        || ev.type === 'desktop-pet.speech'
        || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true)
      ) {
        sawUserInput = true;
      } else if (ev.type === DESKTOP_WATCH_EVENT_TYPE) {
        if (ev.meta?.origin === 'self_initiated') sawSelfWatch = true;
        else if (ev.meta?.origin === 'user_requested') sawUserWatch = true;
        if (ev.meta?.attachScreenshot === true) wantWatchShot = true;
      }
    }

    this.activeSelfWatchBatch = sawSelfWatch && !sawUserWatch && !sawUserInput && !sawTouch;

    const cfg = this.a.engine.policy.getConfig();
    if (!cfg.enabled || cfg.privacyMode) return;

    if (sawTouch || sawUserInput) {
      if (cfg.foregroundInjection) {
        const ctxText = this.a.engine.formatDeliveryContext();
        if (ctxText) injectInternal(ctxText, 'foreground_context');
      }
      if (sawTouch && !sawUserInput && cfg.touchAttachVisual && this.a.captureScreenshot) {
        try {
          const shot = await this.a.captureScreenshot('[当前屏幕画面] 已附带互动时的当前屏幕截图');
          const afterCfg = this.a.engine.policy.getConfig();
          if (this.running && afterCfg.enabled && !afterCfg.privacyMode && afterCfg.touchAttachVisual && shot && shot.blobs.length > 0) {
            injectInternal(shot.text, 'touch_visual', shot.blobs);
          }
        } catch (err) {
          console.warn('[desktop-context] touch screenshot failed:', err instanceof Error ? err.message : String(err));
        }
      }
    }

    if (wantWatchShot && cfg.watchAttachScreenshot && this.a.captureScreenshot) {
      try {
        const shot = await this.a.captureScreenshot('[订阅触发画面] 已附带事件触发时的当前屏幕截图');
        const afterCfg = this.a.engine.policy.getConfig();
        if (this.running && afterCfg.enabled && !afterCfg.privacyMode && afterCfg.watchAttachScreenshot && shot && shot.blobs.length > 0) {
          injectInternal(shot.text, 'watch_visual', shot.blobs);
        }
      } catch (err) {
        console.warn('[desktop-context] watch screenshot failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  isPureSelfWatchBatch(): boolean {
    return this.activeSelfWatchBatch;
  }

  onBatchOrTurnEnded(): void {
    this.activeSelfWatchBatch = false;
  }

  /** Checks whether yesterday has a pending desktop habit digest and ingests it into `MemoryEngine` once. */
  maybeIngestDailyHabitDigest(nowMs = Date.now()): boolean {
    if (!this.running) return false;
    const cfg = this.a.engine.policy.getConfig();
    if (!cfg.enabled || !cfg.habitSummaryEnabled || cfg.privacyMode) return false;
    const mem = this.a.getMemory?.() ?? null;
    if (!mem || !mem.store.getConfig().enabled) return false;
    const pendingDate = this.a.engine.timeline.getPendingHabitDigestDate(nowMs);
    if (!pendingDate) return false;
    const digest = this.a.engine.timeline.buildDailyHabitDigest(pendingDate);
    if (!digest) return false;
    mem.ingestHabitDigest(digest, pendingDate);
    this.a.engine.timeline.markHabitDigestConsumed(pendingDate);
    return true;
  }

  private buildStatus() {
    const snap = this.a.engine.getSnapshot();
    return {
      ...snap,
      ...(this.running ? {} : { recentSessions: [], timelineText: null }),
      worldRunning: this.running,
      visionAvailable: this.a.isScreenshotAvailable?.() === true,
      memoryAvailable: Boolean(this.a.getMemory?.()),
      pendingHabitDate: this.a.engine.timeline.getPendingHabitDigestDate(),
      lastDigestDate: this.a.engine.timeline.getLastDigestDate(),
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = DESKTOP_CONTEXT_UI_TEXT[language] ?? DESKTOP_CONTEXT_UI_TEXT.en;
    return {
      label: ui.label,
      promptDocs: [
        {
          key: 'desktop-context.envPrompt',
          title: ui.envTitle,
          description: ui.envDesc,
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            {
              name: 'desktopContext.section',
              description: ui.varDesc,
              multiline: true,
            },
          ],
        },
      ],
      panels: [
        { id: 'context', title: ui.title, getMethods: ['status'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'context') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.buildStatus();
        if (method === 'savePolicy') {
          const patch = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Partial<DesktopContextConfig>;
          const next = await this.a.engine.policy.save(patch);
          const nextKey = prefixPolicyKey(next);
          if (this.running) {
            if (this.lastPrefixPolicyKey !== null && nextKey !== this.lastPrefixPolicyKey) {
              this.lastPrefixPolicyKey = nextKey;
              void this.a.reloadPrefix().catch((err) => {
                console.warn('[desktop-context] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
              });
            } else {
              this.lastPrefixPolicyKey = nextKey;
            }
          }
          return this.buildStatus();
        }
        if (method === 'cancelWatch') {
          await this.a.engine.watches.saveCancelWatch(String(args[0] ?? ''));
          return this.buildStatus();
        }
        if (method === 'clearWatches') {
          await this.a.engine.watches.saveClearAll();
          return this.buildStatus();
        }
        if (method === 'createWatch') {
          const input = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as CreateWatchInput;
          const watch = await this.a.engine.watches.saveCreateWatch(input, this.a.engine.policy.getConfig());
          return { watch, status: this.buildStatus() };
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(host: WorldHost): Promise<void> {
    if (this.running) {
      this.host = host;
      return;
    }
    this.host = host;
    this.running = true;
    this.lastPrefixPolicyKey = prefixPolicyKey(this.a.engine.policy.getConfig());
    // Subscribe listener and delivery gate BEFORE engine.start() because start() executes tick 1 synchronously.
    this.unsubWatch?.();
    this.unsubWatch = this.a.engine.onWatchTriggered((trigger) => this.handleWatchTrigger(trigger));
    this.a.engine.setWatchDeliveryGate((watch) => this.canTriggerWatch(watch));
    this.a.engine.start();
    this.a.onActiveChange?.(this);

    this.habitInitTimer = setTimeout(() => {
      this.habitInitTimer = null;
      this.maybeIngestDailyHabitDigest();
    }, HABIT_INITIAL_DELAY_MS);
    this.habitInitTimer.unref?.();

    this.habitTimer = setInterval(() => {
      this.maybeIngestDailyHabitDigest();
    }, HABIT_CHECK_INTERVAL_MS);
    this.habitTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.loopIdle = true;
    this.activeSelfWatchBatch = false;
    this.a.engine.setWatchDeliveryGate(null);
    this.unsubWatch?.();
    this.unsubWatch = null;
    if (this.habitInitTimer) {
      clearTimeout(this.habitInitTimer);
      this.habitInitTimer = null;
    }
    if (this.habitTimer) {
      clearInterval(this.habitTimer);
      this.habitTimer = null;
    }
    this.a.onActiveChange?.(null);
    this.host = null;
    this.a.engine.stop();
    await this.a.engine.flush();
  }
}

const DESKTOP_CONTEXT_UI_TEXT: Readonly<Record<Language, {
  label: string;
  title: string;
  envTitle: string;
  envDesc: string;
  varDesc: string;
}>> = {
  zh: {
    label: '桌面感知',
    title: '桌面感知与关注',
    envTitle: '桌面感知与事件订阅说明',
    envDesc: '说明近期桌面轨迹注入与自主事件订阅工具的使用原则。',
    varDesc: '当前桌面感知与订阅工具的使用指导；关闭或隐私模式下为空。',
  },
  'zh-Hant': {
    label: '桌面感知',
    title: '桌面感知與關注',
    envTitle: 'Desktop context prompt',
    envDesc: 'Guidance for desktop timeline and event watches.',
    varDesc: 'Desktop context guidance; empty when disabled or in privacy mode.',
  },
  en: {
    label: 'Desktop Context',
    title: 'Desktop Context & Watches',
    envTitle: 'Desktop context prompt',
    envDesc: 'Guidance for desktop timeline and event watches.',
    varDesc: 'Desktop context guidance; empty when disabled or in privacy mode.',
  },
  ja: {
    label: 'Desktop Context',
    title: 'Desktop Context & Watches',
    envTitle: 'Desktop context prompt',
    envDesc: 'Guidance for desktop timeline and event watches.',
    varDesc: 'Desktop context guidance; empty when disabled or in privacy mode.',
  },
  ko: {
    label: 'Desktop Context',
    title: 'Desktop Context & Watches',
    envTitle: 'Desktop context prompt',
    envDesc: 'Guidance for desktop timeline and event watches.',
    varDesc: 'Desktop context guidance; empty when disabled or in privacy mode.',
  },
  fr: {
    label: 'Desktop Context',
    title: 'Desktop Context & Watches',
    envTitle: 'Desktop context prompt',
    envDesc: 'Guidance for desktop timeline and event watches.',
    varDesc: 'Desktop context guidance; empty when disabled or in privacy mode.',
  },
  de: {
    label: 'Desktop Context',
    title: 'Desktop Context & Watches',
    envTitle: 'Desktop context prompt',
    envDesc: 'Guidance for desktop timeline and event watches.',
    varDesc: 'Desktop context guidance; empty when disabled or in privacy mode.',
  },
  'es-419': {
    label: 'Desktop Context',
    title: 'Desktop Context & Watches',
    envTitle: 'Desktop context prompt',
    envDesc: 'Guidance for desktop timeline and event watches.',
    varDesc: 'Desktop context guidance; empty when disabled or in privacy mode.',
  },
  'pt-BR': {
    label: 'Desktop Context',
    title: 'Desktop Context & Watches',
    envTitle: 'Desktop context prompt',
    envDesc: 'Guidance for desktop timeline and event watches.',
    varDesc: 'Desktop context guidance; empty when disabled or in privacy mode.',
  },
  it: {
    label: 'Desktop Context',
    title: 'Desktop Context & Watches',
    envTitle: 'Desktop context prompt',
    envDesc: 'Guidance for desktop timeline and event watches.',
    varDesc: 'Desktop context guidance; empty when disabled or in privacy mode.',
  },
  ru: {
    label: 'Desktop Context',
    title: 'Desktop Context & Watches',
    envTitle: 'Desktop context prompt',
    envDesc: 'Guidance for desktop timeline and event watches.',
    varDesc: 'Desktop context guidance; empty when disabled or in privacy mode.',
  },
};

const DESCRIBE: WorldDescribe = {
  tools: describeTools(
    [
      DESKTOP_WATCH_ADD_TOOL_DECL,
      DESKTOP_WATCH_LIST_TOOL_DECL,
      DESKTOP_WATCH_CANCEL_TOOL_DECL,
      DESKTOP_GET_TIMELINE_TOOL_DECL,
    ],
    {
      desktop_watch_add: {
        zh: '订阅一个桌面事件（打开/关闭应用、切换/停留窗口、场景变化、空闲或归来），满足条件时唤醒 Coo。',
        en: 'Subscribe to a local desktop event condition to wake Coo when triggered.',
      },
      desktop_watch_list: {
        zh: '查看当前所有活跃的桌面事件订阅及其原因和剩余有效期。',
        en: 'List active desktop event watches and their metadata.',
      },
      desktop_watch_cancel: {
        zh: '取消指定的桌面事件订阅，或清空全部订阅。',
        en: 'Cancel one or all active desktop event watches.',
      },
      desktop_get_timeline: {
        zh: '按需读取当前前台应用/网页标题、近期活动轨迹和今日汇总。',
        en: 'Read the current foreground window/browser tab, recent timeline, and today summary.',
      },
    },
  ),
  events: [
    {
      type: DESKTOP_WATCH_EVENT_TYPE,
      description: {
        zh: '桌面事件订阅满足条件时投递的唤醒事件（区分用户委托与 Coo 自主关注）。',
        en: 'Wake event delivered when a desktop event watch triggers.',
      },
      trigger: 'flush',
    },
  ],
};

export function desktopContextWorldDefinition(assembly: DesktopContextWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: DESKTOP_CONTEXT_WORLD_ID,
    get label() {
      const lang = assembly.language?.() ?? 'zh';
      return (DESKTOP_CONTEXT_UI_TEXT[lang] ?? DESKTOP_CONTEXT_UI_TEXT.en).label;
    },
    defaults: () => ({ enabled: true }),
    create: () => {
      assembly.onActiveChange?.(null);
      return new DesktopContextWorld(assembly);
    },
    describe: DESCRIBE,
  };
}
