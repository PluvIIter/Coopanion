/**
 * Unified desktop context engine (`companion-context`).
 *
 * Single owner of desktop polling/diffing, privacy gate, scene assessment,
 * FocusSignalBus, debounced activity timeline, high-signal transitions,
 * and LLM autonomous event watches.
 */
import { parseBrowserTitle } from './browser.ts';
import { DesktopContextPolicyStore, isSensitiveWindow } from './policy.ts';
import { classifyScene, FocusSignalBus } from './scene.ts';
import { ActivityTimeline } from './timeline.ts';
import { TransitionDetector } from './transitions.ts';
import type {
  ActivityScene,
  DesktopContextConfig,
  DesktopContextSnapshot,
  DesktopSensorEvent,
  DesktopSensorProvider,
  DesktopTransitionEvent,
  DesktopWatch,
  DesktopWatchTrigger,
  ForegroundWindowInfo,
  InputActivitySnapshot,
} from './types.ts';
import { WatchManager } from './watch.ts';

const TICK_MS = 500;
const VISIBLE_DIFF_EVERY_TICKS = 5;

export interface DesktopContextEngineOptions {
  dir: string;
  sensors: DesktopSensorProvider;
  focusBus?: FocusSignalBus;
  /** Layer-0 global privacy mode reader (defaults to false in isolated tests). */
  isPrivacyMode?: () => boolean;
  legacySeed?: Partial<DesktopContextConfig>;
  now?: () => number;
}

export class DesktopContextEngine {
  readonly policy: DesktopContextPolicyStore;
  readonly focusBus: FocusSignalBus;
  readonly timeline: ActivityTimeline;
  readonly transitions: TransitionDetector;
  readonly watches: WatchManager;

  private readonly sensors: DesktopSensorProvider;
  private readonly isPrivacyModeFn: () => boolean;
  private readonly now: () => number;
  private readonly watchListeners = new Set<(trigger: DesktopWatchTrigger) => void>();
  private readonly transitionListeners = new Set<(ev: DesktopTransitionEvent) => void>();
  private readonly sensorListeners = new Set<(ev: DesktopSensorEvent) => void>();
  private watchDeliveryGate: ((watch: DesktopWatch, scene: ActivityScene) => boolean) | null = null;

  private timer: ReturnType<typeof setInterval> | null = null;
  private tickCount = 0;
  private prevFgKey = '';
  private prevProc: string | null = null;
  private prevTitle: string | null = null;
  private prevFullscreen = false;
  private prevScene: ActivityScene | null = null;
  private prevIdleMs: number | null = null;
  private prevVisibleApps = new Map<string, { processName: string; title: string | null }>();
  private hasVisibleBaseline = false;

  private lastWindowInfo: ForegroundWindowInfo = {
    title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none',
  };
  private lastInput: InputActivitySnapshot = {
    idleMs: null, keyboardMouseIdleMs: null, gamepadIdleMs: null, gamepadActive: false, intensity: 'idle', activeTicksInWindow: 0, windowSec: 30,
  };

  constructor(opts: DesktopContextEngineOptions) {
    this.policy = new DesktopContextPolicyStore(opts.dir, opts.legacySeed);
    this.focusBus = opts.focusBus ?? new FocusSignalBus();
    this.timeline = new ActivityTimeline(opts.dir);
    this.transitions = new TransitionDetector();
    this.watches = new WatchManager(opts.dir);
    this.sensors = opts.sensors;
    this.isPrivacyModeFn = opts.isPrivacyMode ?? (() => false);
    this.now = opts.now ?? Date.now;
  }

  /** Strict boolean view of Layer-0 global privacyMode. */
  isPrivacyMode(): boolean {
    return this.isPrivacyModeFn() === true;
  }

  /** Clears transient baselines and closes active timeline session immediately on global privacy toggle. */
  onPrivacyChanged(nowMs = this.now()): void {
    this.clearTransientState(nowMs);
  }

  onWatchTriggered(listener: (trigger: DesktopWatchTrigger) => void): () => void {
    this.watchListeners.add(listener);
    return () => { this.watchListeners.delete(listener); };
  }

  onTransition(listener: (ev: DesktopTransitionEvent) => void): () => void {
    this.transitionListeners.add(listener);
    return () => { this.transitionListeners.delete(listener); };
  }

  onSensorEvent(listener: (ev: DesktopSensorEvent) => void): () => void {
    this.sensorListeners.add(listener);
    return () => { this.sensorListeners.delete(listener); };
  }

  /** Registers a pre-fire delivery gate so blocked watches stay armed instead of being consumed. */
  setWatchDeliveryGate(gate: ((watch: DesktopWatch, scene: ActivityScene) => boolean) | null): void {
    this.watchDeliveryGate = gate;
  }

  private sanitizeWindowForPolicy(raw: ForegroundWindowInfo, cfg: DesktopContextConfig): {
    windowInfo: ForegroundWindowInfo;
    sensitive: boolean;
  } {
    const includeTitle = cfg.enabled && !this.isPrivacyMode();
    const sensitive = !includeTitle || isSensitiveWindow(raw, cfg.sensitivePatterns) !== null;
    if (sensitive) {
      return {
        windowInfo: { title: null, processName: null, processPath: null, fullscreen: raw.fullscreen, fullscreenKind: raw.fullscreenKind },
        sensitive: true,
      };
    }
    if (!cfg.trackBrowserTitles && parseBrowserTitle(raw.processName, raw.title).isBrowser) {
      return {
        windowInfo: { ...raw, title: null },
        sensitive: false,
      };
    }
    return { windowInfo: raw, sensitive: false };
  }

  private clearTransientState(nowMs = this.now()): void {
    this.prevFgKey = '';
    this.prevProc = null;
    this.prevTitle = null;
    this.prevFullscreen = false;
    this.prevScene = null;
    this.prevIdleMs = null;
    this.hasVisibleBaseline = false;
    this.prevVisibleApps.clear();
    this.lastWindowInfo = {
      title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none',
    };
    this.timeline.closeActiveNow(nowMs);
    this.transitions.reset();
    this.watches.resetTransientState();
  }

  /** Policy-sanitized foreground window reader for sibling Worlds (e.g. `world:proactive`). */
  readSanitizedForegroundWindow(includeTitle: boolean): ForegroundWindowInfo {
    const cfg = this.policy.getConfig();
    const privacy = this.isPrivacyMode();
    const raw = this.sensors.readForegroundWindow(includeTitle && cfg.enabled && !privacy);
    if (!cfg.enabled || privacy) {
      return { title: null, processName: null, processPath: null, fullscreen: raw.fullscreen, fullscreenKind: raw.fullscreenKind };
    }
    const { windowInfo, sensitive } = this.sanitizeWindowForPolicy(raw, cfg);
    if (sensitive || !includeTitle) {
      return { title: null, processName: null, processPath: null, fullscreen: raw.fullscreen, fullscreenKind: raw.fullscreenKind };
    }
    return windowInfo;
  }

  /** Policy-sanitized one-line foreground summary for sibling Worlds (never leaks sensitive or disabled browser titles). */
  readSanitizedActivitySummary(): string | null {
    const cfg = this.policy.getConfig();
    if (!cfg.enabled || this.isPrivacyMode() || !cfg.trackWindows) return null;
    const raw = this.sensors.readForegroundWindow(true);
    const { windowInfo, sensitive } = this.sanitizeWindowForPolicy(raw, cfg);
    if (sensitive || (!windowInfo.processName && !windowInfo.title)) return null;
    const browser = parseBrowserTitle(windowInfo.processName, windowInfo.title);
    if (browser.isBrowser) {
      return cfg.trackBrowserTitles && browser.pageTitle
        ? `${browser.browserName} · 网页「${browser.pageTitle.slice(0, 60)}」`
        : (browser.browserName || windowInfo.processName || null);
    }
    return [windowInfo.title, windowInfo.processName ? `(${windowInfo.processName})` : ''].filter(Boolean).join(' ') || null;
  }

  start(): void {
    if (this.timer) return;
    this.sensors.start();
    this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.clearTransientState();
  }

  /** Runs one deterministic observation tick (also callable directly in unit tests). */
  tick(nowMs = this.now()): void {
    this.tickCount += 1;
    const cfg = this.policy.getConfig();
    if (!cfg.enabled) {
      this.clearTransientState(nowMs);
      return;
    }

    const privacy = this.isPrivacyMode();
    const includeTitle = !privacy;
    const rawWin = this.sensors.readForegroundWindow(includeTitle);
    const input = this.sensors.readInputActivity(30);
    const { windowInfo, sensitive } = this.sanitizeWindowForPolicy(rawWin, cfg);

    this.lastWindowInfo = windowInfo;
    this.lastInput = input;

    const sceneInfo = classifyScene({
      windowInfo,
      input,
      afkDeferEnabled: cfg.afkDeferEnabled,
      afkMinutes: cfg.afkMinutes,
      privacyMode: sensitive,
      rules: cfg.sceneRules,
      focusLock: this.focusBus.getActiveLock(nowMs),
      nowMs,
    });

    const events: DesktopSensorEvent[] = [];
    if (includeTitle && !sensitive && (cfg.trackWindows || cfg.watchesEnabled || this.sensorListeners.size > 0)) {
      const fgKey = `${(windowInfo.processName ?? '').toLowerCase()}||${windowInfo.title ?? ''}`;
      if (this.prevFgKey && fgKey !== this.prevFgKey) {
        if ((windowInfo.processName ?? '').toLowerCase() !== (this.prevProc ?? '').toLowerCase()) {
          events.push({
            kind: 'window_switched',
            ts: nowMs,
            processName: windowInfo.processName,
            title: windowInfo.title,
            prevProcessName: this.prevProc,
            prevTitle: this.prevTitle,
          });
        } else if (windowInfo.title !== this.prevTitle) {
          events.push({
            kind: 'title_changed',
            ts: nowMs,
            processName: windowInfo.processName,
            title: windowInfo.title,
            prevProcessName: this.prevProc,
            prevTitle: this.prevTitle,
          });
        }
      }
      if (windowInfo.fullscreen !== this.prevFullscreen) {
        events.push({
          kind: 'fullscreen_changed',
          ts: nowMs,
          processName: windowInfo.processName,
          title: windowInfo.title,
          fullscreen: windowInfo.fullscreen,
        });
      }
      this.prevFgKey = fgKey;
      this.prevProc = windowInfo.processName;
      this.prevTitle = windowInfo.title;
      this.prevFullscreen = windowInfo.fullscreen;

      if (this.tickCount === 1 || this.tickCount % VISIBLE_DIFF_EVERY_TICKS === 0) {
        const visible = this.sensors.readVisibleWindows?.(true);
        if (Array.isArray(visible)) {
          const nextApps = new Map<string, { processName: string; title: string | null }>();
          const sensitiveKeys = new Set<string>();
          for (const w of visible) {
            if (!w.processName) continue;
            const k = w.processName.toLowerCase();
            if (isSensitiveWindow(w, cfg.sensitivePatterns)) {
              sensitiveKeys.add(k);
              // Keep process presence without exposing sensitive title so switching tabs doesn't emit fake app_closed/app_opened.
              const prev = this.prevVisibleApps.get(k);
              if (prev && !nextApps.has(k)) nextApps.set(k, { processName: prev.processName, title: null });
              continue;
            }
            const safeTitle = !cfg.trackBrowserTitles && parseBrowserTitle(w.processName, w.title).isBrowser
              ? null
              : w.title;
            if (!nextApps.has(k)) nextApps.set(k, { processName: w.processName, title: safeTitle });
          }
          if (this.hasVisibleBaseline) {
            for (const [k, info] of nextApps) {
              if (!this.prevVisibleApps.has(k) && !sensitiveKeys.has(k)) {
                events.push({ kind: 'app_opened', ts: nowMs, processName: info.processName, title: info.title });
              }
            }
            for (const [k, info] of this.prevVisibleApps) {
              if (!nextApps.has(k) && !sensitiveKeys.has(k)) {
                if (isSensitiveWindow({ processName: info.processName, title: info.title }, cfg.sensitivePatterns)) continue;
                const closedTitle = !cfg.trackBrowserTitles && parseBrowserTitle(info.processName, info.title).isBrowser
                  ? null
                  : info.title;
                events.push({ kind: 'app_closed', ts: nowMs, processName: info.processName, title: closedTitle });
              }
            }
          }
          this.prevVisibleApps = nextApps;
          this.hasVisibleBaseline = true;
        }
      }
    } else {
      this.prevFgKey = '';
      this.prevProc = null;
      this.prevTitle = null;
      this.prevFullscreen = false;
      this.hasVisibleBaseline = false;
      this.prevVisibleApps.clear();
    }

    for (const ev of events) {
      for (const fn of this.sensorListeners) {
        try { fn(ev); } catch { /* isolate listener error */ }
      }
    }

    this.timeline.observe({
      nowMs,
      windowInfo,
      scene: sceneInfo.scene,
      intensity: input.intensity,
      policy: cfg,
      privacyMode: privacy,
      sensitive,
    });

    const transitionEvents = this.transitions.observe({
      nowMs,
      scene: sceneInfo.scene,
      idleMs: input.idleMs,
      processName: windowInfo.processName,
      title: windowInfo.title,
      policy: cfg,
      privacyMode: privacy,
      sensitive: sensitive && sceneInfo.scene !== 'away',
    });
    for (const tr of transitionEvents) {
      for (const fn of this.transitionListeners) {
        try { fn(tr); } catch { /* isolate listener error */ }
      }
    }

    const triggers = this.watches.evaluate({
      nowMs,
      windowInfo,
      scene: sceneInfo.scene,
      prevScene: this.prevScene,
      idleMs: input.idleMs,
      prevIdleMs: this.prevIdleMs,
      sensorEvents: events,
      policy: cfg,
      privacyMode: privacy,
      fgSensitive: sensitive,
      canTrigger: this.watchDeliveryGate ?? undefined,
    });
    for (const trig of triggers) {
      for (const fn of this.watchListeners) {
        try { fn(trig); } catch { /* isolate listener error */ }
      }
    }

    if (privacy) {
      this.prevScene = null;
      this.prevIdleMs = null;
    } else {
      if (!sensitive || sceneInfo.scene === 'away') this.prevScene = sceneInfo.scene;
      this.prevIdleMs = input.idleMs;
    }
  }

  /** Builds a concise factual foreground + recent-timeline hint for piggyback delivery injection. */
  formatDeliveryContext(nowMs = this.now()): string | null {
    const cfg = this.policy.getConfig();
    if (!cfg.enabled || this.isPrivacyMode() || !cfg.foregroundInjection) return null;

    const snap = this.getSnapshot(nowMs);
    const parts: string[] = [];
    const focusLock = this.focusBus.getActiveLock(nowMs);
    const lockSuffix = focusLock?.locked ? (focusLock.label ? ` · ${focusLock.label}` : ' · 专注中') : '';
    const sceneText = snap.scene.scene === 'entertainment_game'
      ? '游戏/娱乐'
      : snap.scene.scene === 'deep_work'
        ? '工作/专注'
        : snap.scene.scene === 'away'
          ? '离席'
          : '日常';

    if (snap.scene.processName || snap.scene.title) {
      const label = snap.browser.isBrowser
        ? (cfg.trackBrowserTitles && snap.browser.pageTitle
            ? `${snap.browser.browserName} · 网页「${snap.browser.pageTitle.slice(0, 60)}」`
            : (snap.browser.browserName || snap.scene.processName || '浏览器'))
        : [snap.scene.title, snap.scene.processName ? `(${snap.scene.processName})` : ''].filter(Boolean).join(' ');
      parts.push(`[当前前台] ${label} · 场景：${sceneText}${snap.input.gamepadActive ? ' · 手柄活跃' : ''}${lockSuffix}`);
    } else if (focusLock?.locked || snap.input.gamepadActive) {
      const envBits: string[] = [];
      if (snap.input.gamepadActive) envBits.push('手柄活跃');
      if (focusLock?.locked) envBits.push(focusLock.label || '专注中');
      parts.push(`[当前环境] ${envBits.join(' · ')}`);
    }

    if (cfg.trackWindows && snap.timelineText) {
      parts.push(`[近期桌面轨迹（最近${cfg.timelineWindowMinutes}分钟）]\n${snap.timelineText}`);
    }

    return parts.length > 0 ? parts.join('\n') : null;
  }

  getSnapshot(nowMs = this.now()): DesktopContextSnapshot {
    const cfg = this.policy.getConfig();
    const { windowInfo, sensitive } = this.sanitizeWindowForPolicy(this.lastWindowInfo, cfg);
    const scene = classifyScene({
      windowInfo,
      input: this.lastInput,
      afkDeferEnabled: cfg.afkDeferEnabled,
      afkMinutes: cfg.afkMinutes,
      privacyMode: sensitive,
      rules: cfg.sceneRules,
      focusLock: this.focusBus.getActiveLock(nowMs),
      nowMs,
    });
    const browser = sensitive
      ? { isBrowser: false, browserName: null, pageTitle: null }
      : parseBrowserTitle(windowInfo.processName, windowInfo.title);
    const privacy = this.isPrivacyMode();
    const showTimeline = cfg.enabled && !privacy && cfg.trackWindows;
    const timelineFilter = { sensitivePatterns: cfg.sensitivePatterns, trackBrowserTitles: cfg.trackBrowserTitles };
    const recentSessions = showTimeline
      ? this.timeline.getRecentSessions(cfg.timelineWindowMinutes, cfg.maxTimelineEntries, nowMs, timelineFilter)
      : [];
    const timelineText = showTimeline
      ? this.timeline.formatRecentTimeline({
          windowMinutes: cfg.timelineWindowMinutes,
          maxEntries: cfg.maxTimelineEntries,
          nowMs,
          ...timelineFilter,
        })
      : null;
    return {
      policy: cfg,
      privacyMode: privacy,
      scene,
      browser,
      input: { ...this.lastInput },
      recentSessions,
      timelineText,
      watches: this.watches.listWatches(nowMs),
      todayStats: this.timeline.getTodayStats(nowMs),
    };
  }

  async flush(): Promise<void> {
    await Promise.all([
      this.policy.flush(),
      this.timeline.flush(),
      this.watches.flush(),
    ]);
  }
}
