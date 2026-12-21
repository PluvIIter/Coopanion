/**
 * Standalone Cortico World Plugin: `cortico-world-desktop-context` (桌面感知)
 *
 * Owns foreground window tracking, browser title parsing, input/gamepad activity,
 * scene classification rules, timeline & daily stats, and local desktop event watches
 * (`desktop_watch_*`). Zero dependency on screen vision or proactive companion.
 *
 * Registers:
 * - `bus.desktopContext` (`InternalDesktopContextService`)
 * - `bus.blocks`: `desktop.foreground`, `desktop.timeline`
 */
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import {
  formatClockHM,
  isSensitiveWindow,
  parseBrowserTitle,
  type ActivityScene,
  type CreateWatchInput,
  type DesktopContextConfig,
  type DesktopContextEngine,
  type DesktopSensorProvider,
  type DesktopTransitionEvent,
  type DesktopWatch,
  type DesktopWatchKind,
  type DesktopWatchOrigin,
  type DesktopWatchTrigger,
} from 'companion-context';
import {
  createInternalCompanionBus,
  type InternalCompanionBus,
  type InternalDesktopContextService,
  type InternalDesktopTransitionEvent,
} from '../internal-bus.ts';

export const DESKTOP_CONTEXT_WORLD_ID = 'desktop-context';
export const DESKTOP_WATCH_EVENT_TYPE = 'desktop-context.watch';
export const COMPANION_EVENT_POLL_MS = 1_000;
export const WINDOW_SWITCH_DWELL_MS = 1_500;

const WATCH_KINDS: readonly DesktopWatchKind[] = [
  'app_opened', 'app_closed', 'window_focus', 'window_dwell', 'scene_change', 'idle_for', 'user_return',
];
const SCENE_VALUES: readonly ActivityScene[] = ['entertainment_game', 'deep_work', 'casual', 'away'];
const SCENE_LABELS_ZH: Readonly<Record<ActivityScene, string>> = {
  deep_work: '专注/工作',
  entertainment_game: '游戏/娱乐',
  casual: '日常',
  away: '离席',
};

export const DESKTOP_GET_TIMELINE_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_get_timeline',
  tags: ['read', 'snapshot'],
  description: 'Read current foreground window, classified scene, recent desktop timeline, and today\'s tracked duration breakdown.',
  parameters: { type: 'object', properties: {}, required: [] },
};

export const DESKTOP_WATCH_ADD_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_watch_add',
  tags: ['write'],
  description: 'Subscribe to a local desktop event so Core wakes you when it happens. Waiting costs zero tokens and respects privacy mode and quiet hours for self_initiated watches.',
  parameters: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: [...WATCH_KINDS] },
      origin: { type: 'string', enum: ['user_requested', 'self_initiated'] },
      processPattern: { type: 'string' },
      titlePattern: { type: 'string' },
      scene: { type: 'string', enum: [...SCENE_VALUES] },
      fromScene: { type: 'string', enum: [...SCENE_VALUES] },
      dwellSeconds: { type: 'integer', minimum: 0, maximum: 7200 },
      once: { type: 'boolean' },
      permanent: { type: 'boolean' },
      delaySeconds: { type: 'integer', minimum: 0, maximum: 600 },
      ttlHours: { type: 'number', minimum: 0.1, maximum: 24 },
      cooldownSec: { type: 'integer', minimum: 5, maximum: 86400 },
      reason: { type: 'string' },
    },
    required: ['kind', 'reason'],
  },
};

export const DESKTOP_WATCH_LIST_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_watch_list',
  tags: ['read'],
  description: 'List active desktop event watches.',
  parameters: { type: 'object', properties: {}, required: [] },
};

export const DESKTOP_WATCH_CANCEL_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'desktop_watch_cancel',
  tags: ['write'],
  description: 'Cancel one desktop watch by id or all watches.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string' }, all: { type: 'boolean' } },
    required: [],
  },
};

function formatWatchCondition(w: DesktopWatch): string {
  const parts: string[] = [w.kind];
  if (w.match.processPattern) parts.push(`process~"${w.match.processPattern}"`);
  if (w.match.titlePattern) parts.push(`title~"${w.match.titlePattern}"`);
  if (w.match.fromScene) parts.push(`from=${w.match.fromScene}`);
  if (w.match.scene) parts.push(`scene=${w.match.scene}`);
  if (w.match.dwellSeconds) parts.push(`dwell=${w.match.dwellSeconds}s`);
  if (w.permanent) parts.push('permanent');
  if (w.delaySeconds && w.delaySeconds > 0) parts.push(`delay=${w.delaySeconds}s`);
  return parts.join(', ');
}

const DESKTOP_CONTEXT_ENV_PATH = fileURLToPath(new URL('../companion-env.md', import.meta.url));

const LABELS: Readonly<Record<Language, string>> = {
  zh: '桌面感知',
  'zh-Hant': '桌面感知',
  en: 'Desktop Context',
  ja: 'Desktop Context',
  ko: 'Desktop Context',
  fr: 'Desktop Context',
  de: 'Desktop Context',
  'es-419': 'Desktop Context',
  'pt-BR': 'Desktop Context',
  it: 'Desktop Context',
  ru: 'Desktop Context',
};

export interface DesktopContextWorldAssembly {
  engine: DesktopContextEngine;
  sensors: DesktopSensorProvider;
  bus?: InternalCompanionBus;
  canDeliverWatch?: (origin: DesktopWatchOrigin) => boolean;
  onTransition?: (ev: DesktopTransitionEvent) => void;
  language?: () => Language;
  reloadPrefix?: () => Promise<void>;
  onActiveChange?: (world: DesktopContextWorld | null) => void;
}

export class DesktopContextWorld implements World {
  readonly id = DESKTOP_CONTEXT_WORLD_ID;
  private readonly bus: InternalCompanionBus;
  private host: WorldHost | null = null;
  private running = false;
  private loopIdle = true;
  private unsubWatch: (() => void) | null = null;
  private unsubTransition: (() => void) | null = null;
  private serviceInstance: InternalDesktopContextService | null = null;
  private transitionListeners = new Set<(ev: InternalDesktopTransitionEvent) => void>();
  private disposers: Array<() => void> = [];
  private signalTimer: ReturnType<typeof setInterval> | null = null;
  private lastStableWinKey = '';
  private pendingWinKey = '';
  private pendingWinSince = 0;
  private pendingWinSummary = '';
  private wasIntense = false;
  private pauseSince = 0;
  private burstPauseFired = false;

  constructor(private readonly a: DesktopContextWorldAssembly) {
    this.bus = a.bus ?? createInternalCompanionBus();
  }

  get isRunning(): boolean {
    return this.running;
  }

  private isPrivacy(): boolean {
    return Boolean(this.bus.guardrails?.isPrivacyMode());
  }

  onRunPhase(phase: RunPhase): void {
    this.loopIdle = phase.state === 'idle';
  }

  formatForegroundBlock(): string | null {
    const cfg = this.a.engine.policy.getConfig();
    if (!this.running || !cfg.enabled || this.isPrivacy()) return null;
    const snap = this.a.engine.getSnapshot();
    const tempDnd = this.bus.guardrails?.getTemporaryDnd?.();
    const lock = tempDnd?.active ? { locked: true, label: tempDnd.label } : undefined;
    const lockSuffix = lock?.locked ? (lock.label ? ` · ${lock.label}` : ' · 专注中') : '';
    const sceneText = SCENE_LABELS_ZH[snap.scene.scene];
    if (cfg.trackWindows && (snap.scene.processName || snap.scene.title)) {
      const label = snap.browser.isBrowser
        ? (cfg.trackBrowserTitles && snap.browser.pageTitle
          ? `${snap.browser.browserName} · 网页「${snap.browser.pageTitle.slice(0, 60)}」`
          : (snap.browser.browserName || snap.scene.processName || '浏览器'))
        : [snap.scene.title, snap.scene.processName ? `(${snap.scene.processName})` : ''].filter(Boolean).join(' ');
      return `[当前前台] ${label} · 场景：${sceneText}${snap.input.gamepadActive ? ' · 手柄活跃' : ''}${lockSuffix}`;
    }
    if (lock?.locked || snap.input.gamepadActive) {
      const bits: string[] = [];
      if (snap.input.gamepadActive) bits.push('手柄活跃');
      if (lock?.locked) bits.push(lock.label || '专注中');
      return `[当前环境] ${bits.join(' · ')}`;
    }
    return null;
  }

  formatTimelineBlock(maxEntries?: number, nowMs?: number): string | null {
    const cfg = this.a.engine.policy.getConfig();
    if (!this.running || !cfg.enabled || this.isPrivacy() || !cfg.trackWindows) return null;
    const effectiveNow = nowMs ?? this.a.engine.nowMs();
    const raw = this.a.engine.getSnapshot(effectiveNow).timelineText;
    if (!raw) return null;
    const timeline = maxEntries
      ? raw.split('\n').slice(-Math.max(1, Math.min(maxEntries, cfg.maxTimelineEntries))).join('\n')
      : raw;
    if (!timeline) return null;
    return `[近期桌面轨迹（最近${cfg.timelineWindowMinutes}分钟，当前 ${formatClockHM(effectiveNow)}）]\n${timeline}`;
  }

  private createService(): InternalDesktopContextService {
    return {
      isAvailable: () => this.running && this.a.engine.policy.getConfig().enabled,
      getAfkPolicy: () => {
        const p = this.a.engine.policy.getConfig();
        return {
          afkDeferEnabled: p.enabled && p.afkDeferEnabled,
          afkMinutes: p.afkMinutes,
          afkVideoExtendEnabled: p.afkVideoExtendEnabled,
          afkVideoMinutes: p.afkVideoMinutes,
        };
      },
      getSceneRules: () => this.a.engine.policy.getConfig().sceneRules,
      getSensitivePatterns: () => this.a.engine.policy.getConfig().sensitivePatterns,
      readSanitizedForegroundWindow: (includeTitle) => this.a.engine.readSanitizedForegroundWindow(includeTitle),
      readSanitizedActivitySummary: () => (this.running ? this.a.engine.readSanitizedActivitySummary() : null),
      readSanitizedTimelineSummary: (maxEntries = 8) => this.formatTimelineBlock(maxEntries),
      readInputActivity: (windowSec, intenseThresholdPct) => this.a.sensors.readInputActivity(windowSec, intenseThresholdPct),
      isFullscreenActive: () => this.a.sensors.isFullscreenActive(),
      getSystemIdleMs: () => this.a.sensors.getSystemIdleMs(),
      isUserAway: () => this.running && this.a.engine.isAwayNow(),
      isDisplayKeepAwakeActive: () => this.a.sensors.isDisplayKeepAwakeActive?.() === true,
      isSessionLocked: () => this.a.sensors.isSessionLocked?.() === true,
      isSensitiveForeground: () => {
        const cfg = this.a.engine.policy.getConfig();
        const raw = this.a.sensors.readForegroundWindow(true);
        return isSensitiveWindow(raw, cfg.sensitivePatterns) !== null;
      },
      isTrackWindowsEnabled: () => this.running && this.a.engine.policy.getConfig().enabled && this.a.engine.policy.getConfig().trackWindows,
      isTrackBrowserTitlesEnabled: () => this.a.engine.policy.getConfig().trackBrowserTitles,
      getCurrentScene: () => this.a.engine.getSnapshot().scene.scene,
      isGamepadActive: () => this.a.sensors.readInputActivity(this.a.engine.policy.getConfig().intensityWindowSeconds).gamepadActive,
      onTransition: (listener) => {
        this.transitionListeners.add(listener);
        return () => { this.transitionListeners.delete(listener); };
      },
    };
  }

  private canTriggerWatch(watch: DesktopWatch): boolean {
    if (!this.running || !this.host) return false;
    const cfg = this.a.engine.policy.getConfig();
    if (!cfg.enabled || this.isPrivacy()) return false;
    if (watch.origin === 'self_initiated') {
      if (!cfg.allowSelfInitiatedWatches) return false;
      if (!this.loopIdle) return false;
      if (this.bus.guardrails?.isQuietHours()) return false;
      if (this.bus.isVoiceActive?.() === true) return false;
      if (this.a.canDeliverWatch && !this.a.canDeliverWatch('self_initiated')) return false;
    } else if (this.a.canDeliverWatch && !this.a.canDeliverWatch('user_requested')) {
      return false;
    }
    return true;
  }

  handleWatchTrigger(trigger: DesktopWatchTrigger): void {
    if (!this.canTriggerWatch(trigger.watch) || !this.host) return;
    const origin = trigger.watch.origin;

    this.host.pushDeferred({
      type: DESKTOP_WATCH_EVENT_TYPE,
      origin: 'internal',
      meta: { watchId: trigger.watch.id, origin },
      render: () => {
        const freshCfg = this.a.engine.policy.getConfig();
        if (!this.running || !freshCfg.enabled || this.isPrivacy() || !freshCfg.watchesEnabled) return null;
        if (origin === 'self_initiated' && (!freshCfg.allowSelfInitiatedWatches || this.bus.guardrails?.isQuietHours())) return null;
        if (isSensitiveWindow(trigger.windowInfo, freshCfg.sensitivePatterns) !== null) return null;
        if (trigger.eventWindowInfo && isSensitiveWindow(trigger.eventWindowInfo, freshCfg.sensitivePatterns) !== null) return null;
        const originLabel = origin === 'user_requested' ? '用户委托' : '你自主订阅';
        const targetWin = trigger.eventWindowInfo ?? trigger.windowInfo;
        const trigBrowser = parseBrowserTitle(targetWin.processName, targetWin.title);
        const safeSummary = !freshCfg.trackBrowserTitles && trigBrowser.isBrowser
          ? `${origin === 'user_requested' ? '委托' : '关注'}事件已触发（${trigBrowser.browserName ?? '浏览器'}，网页标题已按当前设置隐藏）`
          : trigger.summary;
        const lines = [
          `[桌面事件订阅触发 · ${originLabel}] ${safeSummary}`,
          `原订阅原因：${trigger.watch.reason}`,
        ];
        const tl = this.formatTimelineBlock();
        if (tl) lines.push(tl);
        return lines.join('\n');
      },
    }, { trigger: 'flush' });
  }

  envPromptVars(): Record<string, string> | null {
    if (!this.running || this.isPrivacy()) return null;
    const cfg = this.a.engine.policy.getConfig();
    if (!cfg.enabled) return null;
    const lines: string[] = ['## Desktop Context'];
    lines.push('- Call `desktop_get_timeline` to inspect the current foreground window, recent timeline, and today\'s tracked duration.');
    if (cfg.watchesEnabled) {
      lines.push('- Use `desktop_watch_add` / `desktop_watch_list` / `desktop_watch_cancel` to subscribe to desktop events (app open/close, focus, dwell, scene change, idle, user return). Use `permanent: true` for long-lived recurring favorites and `delaySeconds` when waiting for an app/game window to load.');
    }
    return { 'desktop.section': lines.join('\n') };
  }

  tools(): ToolDef[] {
    if (!this.running) return [];
    const cfg = this.a.engine.policy.getConfig();
    if (!cfg.enabled) return [];
    const out: ToolDef[] = [{
      ...DESKTOP_GET_TIMELINE_TOOL_DECL,
      handler: async () => {
        if (this.isPrivacy()) return 'Global privacy mode is enabled; desktop timeline is hidden.';
        const cur = this.a.engine.policy.getConfig();
        const snap = this.a.engine.getSnapshot();
        const lines: string[] = [];
        const sceneName = SCENE_LABELS_ZH[snap.scene.scene];
        if (snap.scene.processName || snap.scene.title) {
          const label = snap.browser.isBrowser
            ? (cur.trackBrowserTitles && snap.browser.pageTitle ? `${snap.browser.browserName} · "${snap.browser.pageTitle}"` : (snap.browser.browserName || snap.scene.processName || 'Browser'))
            : [snap.scene.title, snap.scene.processName ? `(${snap.scene.processName})` : ''].filter(Boolean).join(' ');
          lines.push(`Current foreground: ${label} [scene: ${sceneName}]`);
        } else {
          lines.push(`Current scene: ${sceneName}`);
        }
        const tl = this.formatTimelineBlock();
        if (tl) lines.push(tl);
        if (snap.todayStats && snap.todayStats.totalTrackedSec >= 60) {
          const totalMin = Math.round(snap.todayStats.totalTrackedSec / 60);
          const deepMin = Math.round((snap.todayStats.sceneSec.deep_work ?? 0) / 60);
          const gameMin = Math.round((snap.todayStats.sceneSec.entertainment_game ?? 0) / 60);
          const casualMin = Math.round((snap.todayStats.sceneSec.casual ?? 0) / 60);
          lines.push(`Today tracked: ${totalMin}m total (focus ${deepMin}m, game/entertainment ${gameMin}m, casual ${casualMin}m).`);
        }
        return lines.join('\n');
      },
    }];

    if (cfg.watchesEnabled) {
      out.push(
        {
          ...DESKTOP_WATCH_ADD_TOOL_DECL,
          handler: async (args) => {
            try {
              const kind = args.kind as DesktopWatchKind;
              if (!WATCH_KINDS.includes(kind)) return { text: `Invalid watch kind "${String(args.kind)}"`, failed: true };
              const origin: DesktopWatchOrigin = args.origin === 'user_requested' ? 'user_requested' : 'self_initiated';
              const match: CreateWatchInput['match'] = {};
              if (typeof args.processPattern === 'string' && args.processPattern.trim()) match.processPattern = args.processPattern.trim();
              if (typeof args.titlePattern === 'string' && args.titlePattern.trim()) match.titlePattern = args.titlePattern.trim();
              if (typeof args.scene === 'string' && SCENE_VALUES.includes(args.scene as ActivityScene)) match.scene = args.scene as ActivityScene;
              if (typeof args.fromScene === 'string' && SCENE_VALUES.includes(args.fromScene as ActivityScene)) match.fromScene = args.fromScene as ActivityScene;
              if (typeof args.dwellSeconds === 'number' && Number.isFinite(args.dwellSeconds)) match.dwellSeconds = args.dwellSeconds;
              const watch = await this.a.engine.watches.saveCreateWatch({
                kind,
                origin,
                match,
                reason: typeof args.reason === 'string' ? args.reason : '',
                ...(typeof args.once === 'boolean' ? { once: args.once } : {}),
                ...(args.permanent === true ? { permanent: true } : {}),
                ...(typeof args.delaySeconds === 'number' && Number.isFinite(args.delaySeconds) ? { delaySeconds: args.delaySeconds } : {}),
                attachScreenshot: false,
                ...(typeof args.ttlHours === 'number' && Number.isFinite(args.ttlHours) ? { ttlHours: args.ttlHours } : {}),
                ...(typeof args.cooldownSec === 'number' && Number.isFinite(args.cooldownSec) ? { cooldownSec: args.cooldownSec } : {}),
              }, this.a.engine.policy.getConfig());
              return `Watch created: [${watch.id}] (${watch.origin}) ${formatWatchCondition(watch)}. Reason: ${watch.reason}`;
            } catch (err) {
              return { text: err instanceof Error ? err.message : String(err), failed: true };
            }
          },
        },
        {
          ...DESKTOP_WATCH_LIST_TOOL_DECL,
          handler: async () => {
            const list = this.a.engine.watches.listWatches();
            if (list.length === 0) return 'No active desktop watches.';
            return list.map((w) => `- [${w.id}] (${w.origin}) ${formatWatchCondition(w)} | fired ${w.triggeredCount}x | reason: ${w.reason}`).join('\n');
          },
        },
        {
          ...DESKTOP_WATCH_CANCEL_TOOL_DECL,
          handler: async (args) => {
            try {
              if (args.all === true) {
                const n = await this.a.engine.watches.saveClearAll();
                return `Cancelled ${n} active watch(es).`;
              }
              const id = typeof args.id === 'string' ? args.id.trim() : '';
              if (!id) return { text: 'Provide watch id or set all: true.', failed: true };
              const ok = await this.a.engine.watches.saveCancelWatch(id);
              return ok ? `Cancelled watch ${id}.` : { text: `Watch ${id} not found.`, failed: true };
            } catch (err) {
              return { text: err instanceof Error ? err.message : String(err), failed: true };
            }
          },
        },
      );
    }
    return out;
  }

  private buildStatus() {
    const privacy = this.isPrivacy();
    const snap = this.a.engine.getSnapshot();
    return {
      worldRunning: this.running,
      privacyMode: privacy,
      policy: this.a.engine.policy.getConfig(),
      watches: privacy ? [] : this.a.engine.watches.listWatches(),
      foreground: this.formatForegroundBlock(),
      scene: snap.scene.scene,
      todayStats: privacy ? null : snap.todayStats,
    };
  }

  getDebugSnapshot(nowMs = Date.now()) {
    const privacy = this.isPrivacy();
    const cfg = this.a.engine.policy.getConfig();
    const sensorsActive = this.running && cfg.enabled && !privacy;
    const windowActive = sensorsActive && cfg.trackWindows;
    const rawFgRaw = windowActive ? this.a.sensors.readForegroundWindow(true) : null;
    const sensitiveHit = rawFgRaw ? isSensitiveWindow(rawFgRaw, cfg.sensitivePatterns) : null;
    const rawFg = !rawFgRaw || sensitiveHit
      ? null
      : (!cfg.trackBrowserTitles && parseBrowserTitle(rawFgRaw.processName, rawFgRaw.title).isBrowser
        ? { ...rawFgRaw, title: null }
        : rawFgRaw);
    const sanitizedFg = windowActive
      ? this.a.engine.readSanitizedForegroundWindow(true)
      : { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
    const snap = this.a.engine.getSnapshot(nowMs);
    const input = sensorsActive
      ? this.a.sensors.readInputActivity(cfg.intensityWindowSeconds, cfg.intenseThresholdPct)
      : {
        idleMs: null,
        keyboardMouseIdleMs: null,
        gamepadIdleMs: null,
        gamepadActive: false,
        intensity: 'idle' as const,
        activeTicksInWindow: 0,
        windowSec: cfg.intensityWindowSeconds,
      };
    return {
      running: this.running,
      privacyMode: privacy,
      policy: cfg,
      rawForeground: privacy || sensitiveHit ? null : rawFg,
      sanitizedForeground: sanitizedFg,
      sensitiveHit,
      scene: snap.scene,
      browser: snap.browser,
      input: {
        ...input,
        windowSec: cfg.intensityWindowSeconds,
        intenseThresholdPct: cfg.intenseThresholdPct,
      },
      burstPauseState: {
        wasIntense: this.wasIntense,
        pauseSince: this.pauseSince,
        burstPauseFired: this.burstPauseFired,
      },
      timelineText: this.formatTimelineBlock(cfg.maxTimelineEntries),
      watches: privacy ? [] : snap.watches,
      todayStats: privacy ? null : snap.todayStats,
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const label = LABELS[language] ?? LABELS.en;
    return {
      label,
      panels: [{ id: 'desktop-context', title: label, getMethods: ['status'] }],
      promptDocs: [{
        key: 'desktop.env',
        role: 'envPrompt',
        title: language === 'zh' || language === 'zh-Hant' ? '桌面感知提示词' : 'Desktop context prompt',
        description: language === 'zh' || language === 'zh-Hant'
          ? '启用桌面感知后注入系统前缀的工具说明。'
          : 'Injected when desktop context is enabled.',
        path: DESKTOP_CONTEXT_ENV_PATH,
        vars: [{ name: 'desktop.section', description: 'Active desktop context tool instructions.', multiline: true }],
      }],
      invoke: async (panel, method, args) => {
        if (panel !== 'desktop-context') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.buildStatus();
        if (method === 'save') {
          const patch = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Partial<DesktopContextConfig>;
          await this.a.engine.policy.save(patch);
          void this.a.reloadPrefix?.().catch(() => {});
          return this.buildStatus();
        }
        if (method === 'cancelWatch') {
          const id = typeof args[0] === 'string' ? args[0] : '';
          await this.a.engine.watches.saveCancelWatch(id);
          return this.buildStatus();
        }
        if (method === 'clearWatches') {
          await this.a.engine.watches.saveClearAll();
          return this.buildStatus();
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.running = true;
    this.serviceInstance = this.createService();
    this.bus.desktopContext = this.serviceInstance;
    this.disposers = [
      this.bus.onGuardrailsChange(() => {
        if (this.isPrivacy()) {
          this.lastStableWinKey = '';
          this.pendingWinKey = '';
          this.pendingWinSince = 0;
          this.pendingWinSummary = '';
          this.wasIntense = false;
          this.pauseSince = 0;
          this.burstPauseFired = false;
        }
        this.a.engine.onPrivacyChanged();
        void this.a.reloadPrefix?.().catch(() => {});
      }),
    ];
    this.unsubWatch?.();
    this.unsubWatch = this.a.engine.onWatchTriggered((trigger) => this.handleWatchTrigger(trigger));
    this.unsubTransition?.();
    this.unsubTransition = this.a.engine.onTransition((tr) => {
      this.a.onTransition?.(tr);
      const shared: InternalDesktopTransitionEvent = {
        kind: tr.kind,
        at: tr.at,
        summary: tr.summary,
        durationMinutes: tr.durationMinutes,
        fromScene: tr.fromScene,
        toScene: tr.toScene,
        processName: tr.processName,
        title: tr.title,
      };
      for (const fn of this.transitionListeners) {
        try { fn(shared); } catch { /* isolate */ }
      }
    });
    this.a.engine.setWatchDeliveryGate((w) => this.canTriggerWatch(w));
    this.a.engine.start();
    if (this.signalTimer) clearInterval(this.signalTimer);
    this.signalTimer = setInterval(() => this.sampleCompanionEvents(Date.now()), COMPANION_EVENT_POLL_MS);
    this.signalTimer.unref?.();
    this.a.onActiveChange?.(this);
  }

  private sampleCompanionEvents(nowMs: number): void {
    const cfg = this.a.engine.policy.getConfig();
    if (!this.running || !cfg.enabled || this.isPrivacy()) {
      this.lastStableWinKey = '';
      this.pendingWinKey = '';
      this.pendingWinSince = 0;
      this.pendingWinSummary = '';
      this.wasIntense = false;
      this.pauseSince = 0;
      this.burstPauseFired = false;
      return;
    }
    const rawFg = this.a.sensors.readForegroundWindow(true);
    if (isSensitiveWindow(rawFg, cfg.sensitivePatterns)) {
      this.lastStableWinKey = '';
      this.pendingWinKey = '';
      this.pendingWinSince = 0;
      this.pendingWinSummary = '';
      this.wasIntense = false;
      this.pauseSince = 0;
      this.burstPauseFired = false;
      return;
    }
    const snap = this.a.engine.getSnapshot();
    if (cfg.trackWindows) {
      const title = snap.browser.isBrowser
        ? (cfg.trackBrowserTitles ? (snap.browser.pageTitle ?? '') : '')
        : (snap.scene.title ?? '');
      const winKey = `${snap.scene.processName ?? ''}|${title}`;
      const summary = snap.browser.isBrowser
        ? (cfg.trackBrowserTitles && snap.browser.pageTitle
          ? `${snap.browser.browserName ?? '浏览器'} · ${snap.browser.pageTitle.slice(0, 60)}`
          : (snap.browser.browserName || snap.scene.processName || '浏览器'))
        : [snap.scene.processName, snap.scene.title?.slice(0, 60)].filter(Boolean).join(' — ');
      if (winKey !== this.lastStableWinKey) {
        if (winKey !== this.pendingWinKey) {
          this.pendingWinKey = winKey;
          this.pendingWinSince = nowMs;
          this.pendingWinSummary = summary;
        } else if (nowMs - this.pendingWinSince >= WINDOW_SWITCH_DWELL_MS) {
          const hadStable = this.lastStableWinKey !== '';
          this.lastStableWinKey = winKey;
          this.pendingWinKey = '';
          this.pendingWinSince = 0;
          if (hadStable && this.pendingWinSummary) {
            this.bus.emitCompanionEvent({ kind: 'window_switch', at: nowMs, summary: this.pendingWinSummary });
          }
        }
      } else {
        this.pendingWinKey = '';
        this.pendingWinSince = 0;
      }
    } else {
      this.lastStableWinKey = '';
      this.pendingWinKey = '';
      this.pendingWinSince = 0;
      this.pendingWinSummary = '';
    }
    if (snap.input.intensity === 'intense') {
      this.wasIntense = true;
      this.pauseSince = 0;
      this.burstPauseFired = false;
    } else if (this.wasIntense) {
      if (this.pauseSince === 0) {
        this.pauseSince = nowMs;
      } else if (!this.burstPauseFired && nowMs - this.pauseSince >= 2_500) {
        this.burstPauseFired = true;
        this.wasIntense = false;
        this.pauseSince = 0;
        const label = cfg.trackWindows && snap.scene.processName
          ? `高强度操作后停手（${snap.scene.processName}）`
          : '高强度操作后停手';
        this.bus.emitCompanionEvent({
          kind: 'burst_pause',
          at: nowMs,
          summary: label,
        });
      }
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.signalTimer) { clearInterval(this.signalTimer); this.signalTimer = null; }
    this.lastStableWinKey = '';
    this.pendingWinKey = '';
    this.pendingWinSince = 0;
    this.pendingWinSummary = '';
    this.wasIntense = false;
    this.pauseSince = 0;
    this.burstPauseFired = false;
    this.unsubWatch?.();
    this.unsubWatch = null;
    this.unsubTransition?.();
    this.unsubTransition = null;
    for (const d of this.disposers.splice(0)) d();
    this.a.engine.stop();
    if (this.serviceInstance && this.bus.desktopContext === this.serviceInstance) {
      this.bus.desktopContext = null;
    }
    this.serviceInstance = null;
    this.host = null;
    this.a.onActiveChange?.(null);
  }
}
