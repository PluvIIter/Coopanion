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
  /** Layer-0 temporary focus/DND lock reader (e.g. Pomodoro). */
  getTemporaryDnd?: (nowMs?: number) => { active: boolean; ownerId?: string; label?: string; expiresAtMs?: number };
  /** Reads whether non-ignored system media is currently playing (e.g. from OS sensors). */
  readMediaPlaying?: () => boolean;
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
  private readonly getTemporaryDndFn?: (nowMs?: number) => { active: boolean; ownerId?: string; label?: string; expiresAtMs?: number };
  private readonly readMediaPlayingFn?: () => boolean;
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
    this.getTemporaryDndFn = opts.getTemporaryDnd;
    this.readMediaPlayingFn = opts.readMediaPlaying;
    this.now = opts.now ?? Date.now;
  }

  private readVideoSignals(privacy: boolean): { displayKeepAwake: boolean; mediaPlaying: boolean; sessionLocked: boolean } {
    const sessionLocked = this.sensors.isSessionLocked?.() === true;
    if (privacy || sessionLocked) {
      return { displayKeepAwake: false, mediaPlaying: false, sessionLocked };
    }
    return {
      displayKeepAwake: this.sensors.isDisplayKeepAwakeActive?.() === true,
      mediaPlaying: this.readMediaPlayingFn?.() === true,
      sessionLocked,
    };
  }

  /** Evaluates the unified AFK verdict with current policy and video-playback signals. */
  isAwayNow(nowMs = this.now()): boolean {
    const cfg = this.policy.getConfig();
    if (!cfg.enabled || !cfg.afkDeferEnabled) return false;
    const privacy = this.isPrivacyMode();
    const rawWin = this.sensors.readForegroundWindow(!privacy);
    const { windowInfo, sensitive } = this.sanitizeWindowForPolicy(rawWin, cfg);
    const input = this.sensors.readInputActivity(cfg.intensityWindowSeconds, cfg.intenseThresholdPct);
    const video = this.readVideoSignals(privacy || sensitive);
    return classifyScene({
      windowInfo,
      input,
      afkDeferEnabled: cfg.afkDeferEnabled,
      afkMinutes: cfg.afkMinutes,
      afkVideoExtendEnabled: cfg.afkVideoExtendEnabled,
      afkVideoMinutes: cfg.afkVideoMinutes,
      ...video,
      privacyMode: sensitive,
      rules: cfg.sceneRules,
      focusLock: this.resolveFocusLock(nowMs),
      nowMs,
    }).scene === 'away';
  }

  private resolveFocusLock(nowMs: number) {
    const busLock = this.focusBus.getActiveLock(nowMs);
    if (busLock?.locked) return busLock;
    const dnd = this.getTemporaryDndFn?.(nowMs);
    if (dnd?.active) {
      return {
        locked: true,
        source: dnd.ownerId ?? 'host_dnd',
        label: dnd.label ?? 'Focus',
        expiresAtMs: dnd.expiresAtMs ?? (nowMs + 60_000),
      };
    }
    return null;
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
    const allow = includeTitle && cfg.enabled && !privacy && cfg.trackWindows;
    const raw = this.sensors.readForegroundWindow(allow);
    if (!cfg.enabled || privacy || !cfg.trackWindows) {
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
    const input = this.sensors.readInputActivity(cfg.intensityWindowSeconds, cfg.intenseThresholdPct);
    const { windowInfo, sensitive } = this.sanitizeWindowForPolicy(rawWin, cfg);

    this.lastWindowInfo = windowInfo;
    this.lastInput = input;

    const video = this.readVideoSignals(privacy || sensitive);
    const sceneInfo = classifyScene({
      windowInfo,
      input,
      afkDeferEnabled: cfg.afkDeferEnabled,
      afkMinutes: cfg.afkMinutes,
      afkVideoExtendEnabled: cfg.afkVideoExtendEnabled,
      afkVideoMinutes: cfg.afkVideoMinutes,
      ...video,
      privacyMode: sensitive,
      rules: cfg.sceneRules,
      focusLock: this.resolveFocusLock(nowMs),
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

  /** Returns the current engine clock timestamp in milliseconds. */
  nowMs(): number {
    return this.now();
  }

  getSnapshot(nowMs = this.now()): DesktopContextSnapshot {
    const cfg = this.policy.getConfig();
    const { windowInfo, sensitive } = this.sanitizeWindowForPolicy(this.lastWindowInfo, cfg);
    const privacy = this.isPrivacyMode();
    const video = this.readVideoSignals(privacy || sensitive);
    const scene = classifyScene({
      windowInfo,
      input: this.lastInput,
      afkDeferEnabled: cfg.afkDeferEnabled,
      afkMinutes: cfg.afkMinutes,
      afkVideoExtendEnabled: cfg.afkVideoExtendEnabled,
      afkVideoMinutes: cfg.afkVideoMinutes,
      ...video,
      privacyMode: sensitive,
      rules: cfg.sceneRules,
      focusLock: this.resolveFocusLock(nowMs),
      nowMs,
    });
    const browser = sensitive
      ? { isBrowser: false, browserName: null, pageTitle: null }
      : parseBrowserTitle(windowInfo.processName, windowInfo.title);
    const showWindows = cfg.enabled && !privacy && cfg.trackWindows;
    const redactedScene = !showWindows
      ? { ...scene, processName: null, title: null }
      : (!cfg.trackBrowserTitles && browser.isBrowser ? { ...scene, title: null } : scene);
    const redactedBrowser = !showWindows
      ? { isBrowser: false, browserName: null, pageTitle: null }
      : (!cfg.trackBrowserTitles && browser.isBrowser ? { ...browser, pageTitle: null } : browser);
    const showTimeline = showWindows;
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
      scene: redactedScene,
      browser: redactedBrowser,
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
