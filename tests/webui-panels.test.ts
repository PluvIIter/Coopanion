// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LANGUAGES, type Language } from 'cortico/core/language.ts';
import { panelText } from '../core/webui/strings.ts';
import { COMPANION_STRINGS } from '../packages/cortico-world-expression/src/webui/strings.ts';
import { TIERS_STRINGS } from '../packages/cortico-world-companion/src/webui/models/tiers-strings.ts';
import { POMODORO_TEXT } from '../packages/cortico-world-pomodoro/src/webui/strings.ts';
import { DESKTOP_CONTEXT_TEXT } from '../packages/cortico-world-companion/src/webui/desktop-context/strings.ts';
import { SCREEN_VISION_TEXT } from '../packages/cortico-world-companion/src/webui/screen-vision/strings.ts';
import { CONTEXT_ATTACH_TEXT } from '../packages/cortico-world-companion/src/webui/context-attach/strings.ts';
import { TTS_TEXT } from '../packages/cortico-world-tts/src/webui/strings.ts';
import { WEBDAV_SYNC_TEXT } from '../packages/cortico-world-webdav-sync/src/webui/strings.ts';
import { WEB_SEARCH_TEXT } from '../packages/cortico-world-web-search/src/webui/strings.ts';

interface PanelLike {
  mount(ctx: Record<string, unknown>): void | Promise<void>;
}

interface BundleLike {
  panels: Record<string, PanelLike>;
}

interface MountedPanel {
  root: HTMLElement;
  unmount: () => void;
  leaveGuards: Array<() => string | null>;
  refreshCalls: () => number;
}

// Dynamic runtime import keeps browser DOM/JSX modules out of the Node `tsconfig.json` typecheck unit,
// while `tsconfig.web.json` strictly checks `core/webui/**/*.ts` and `console/**/*.ts`.
async function loadBrowserModule<T>(relPath: string): Promise<T> {
  const url = new URL(relPath, import.meta.url).href;
  return await import(/* @vite-ignore */ url) as T;
}

let createConsoleUi!: (deps: {
  doc: Document;
  overlayHost: HTMLElement;
  signal: AbortSignal;
  memo: { get<T>(k: string, fallback: T): T; set(k: string, v: unknown): void };
}) => unknown;
let coopanionBundle!: BundleLike;
let auxModelsBundle!: BundleLike;
let expressionBundle!: BundleLike;
let desktopContextBundle!: BundleLike;
let screenVisionBundle!: BundleLike;
let contextAttachBundle!: BundleLike;
let proactiveBundle!: BundleLike;
let pomodoroBundle!: BundleLike;
let ttsBundle!: BundleLike;
let webdavBundle!: BundleLike;
let searchBundle!: BundleLike;

beforeAll(async () => {
  const uiMod = await loadBrowserModule<{ createConsoleUi: typeof createConsoleUi }>('../console/base/ui/index.ts');
  createConsoleUi = uiMod.createConsoleUi;
  coopanionBundle = (await loadBrowserModule<{ default: BundleLike }>('../core/webui/client.ts')).default;
  auxModelsBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-companion/src/webui/models/client.ts')).default;
  expressionBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-expression/src/webui/client.ts')).default;
  desktopContextBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-companion/src/webui/desktop-context/client.ts')).default;
  screenVisionBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-companion/src/webui/screen-vision/client.ts')).default;
  contextAttachBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-companion/src/webui/context-attach/client.ts')).default;
  proactiveBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-companion/src/webui/proactive/client.ts')).default;
  pomodoroBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-pomodoro/src/webui/client.ts')).default;
  ttsBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-tts/src/webui/client.ts')).default;
  webdavBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-webdav-sync/src/webui/client.ts')).default;
  searchBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-web-search/src/webui/client.ts')).default;
});

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
  window.location.hash = '';
  vi.unstubAllGlobals();
});

function mountPanel(
  panel: PanelLike,
  opts: {
    pageId?: string;
    panelId?: string;
    language?: Language;
    invoke: (method: string, args?: unknown[]) => Promise<unknown>;
  },
): MountedPanel {
  const doc = document;
  const controller = new AbortController();
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const leaveGuards: Array<() => string | null> = [];
  let refreshCount = 0;

  const root = doc.createElement('div');
  doc.body.append(root);

  const memoStore = new Map<string, unknown>();
  const memo = {
    get: <T,>(k: string, fallback: T) => (memoStore.has(k) ? memoStore.get(k) as T : fallback),
    set: (k: string, v: unknown) => { memoStore.set(k, v); },
  };
  const ui = createConsoleUi({ doc, overlayHost: doc.body, signal: controller.signal, memo });

  const ctx = {
    pageId: opts.pageId ?? 'world:test',
    panelId: opts.panelId ?? 'main',
    language: opts.language ?? 'zh',
    root,
    signal: controller.signal,
    invoke: <T,>(method: string, args?: unknown[]) => opts.invoke(method, args) as Promise<T>,
    invokeBinary: async () => new Blob([]),
    pickPath: async () => null,
    setConfig: async () => '',
    stream: () => ({ dispose() {}, send() {}, open: false }),
    interval: (fn: () => void, ms: number) => {
      const id = setInterval(fn, ms);
      timers.push(id);
      return { dispose: () => clearInterval(id) };
    },
    timeout: (fn: () => void, ms: number) => {
      const id = setTimeout(fn, ms);
      return { dispose: () => clearTimeout(id) };
    },
    frame: () => ({ dispose() {} }),
    own: <T extends { dispose(): void }>(d: T): T => {
      controller.signal.addEventListener('abort', () => d.dispose(), { once: true });
      return d;
    },
    memo,
    guardLeave: (fn: () => string | null) => {
      leaveGuards.push(fn);
      return {
        dispose: () => {
          const i = leaveGuards.indexOf(fn);
          if (i >= 0) leaveGuards.splice(i, 1);
        },
      };
    },
    scope: {},
    mountSlot: async () => ({ dispose() {} }),
    ui,
    refresh: async () => { refreshCount += 1; },
  };

  void panel.mount(ctx);

  const unmount = () => {
    controller.abort();
    timers.forEach(clearInterval);
    root.remove();
  };
  cleanups.push(unmount);
  return { root, unmount, leaveGuards, refreshCalls: () => refreshCount };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function sampleEnvironmentStatus(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    guardrails: {
      privacyMode: false,
      quietHoursEnabled: true,
      quietStartHour: 23,
      quietEndHour: 8,
    },
    policy: {
      enabled: true,
      trackWindows: true,
      trackBrowserTitles: true,
      foregroundInjection: true,
      touchAttachVisual: false,
      minDwellSec: 5,
      timelineWindowMinutes: 30,
      maxTimelineEntries: 12,
      habitSummaryEnabled: true,
      watchesEnabled: true,
      allowSelfInitiatedWatches: true,
      maxActiveWatches: 6,
      maxPermanentWatches: 3,
      defaultWatchTtlHours: 6,
      watchAttachScreenshot: true,
      watchCooldownSec: 120,
      afkDeferEnabled: true,
      afkMinutes: 10,
      sensitivePatterns: ['secret-bank'],
      sceneRules: [{ id: 'r1', pattern: 'existing.exe', mode: 'entertainment_game' as const }],
    },
    vision: {
      config: {
        screenVisionEnabled: true,
        rollingVideoEnabled: false,
        snapshotArchiveEnabled: false,
        snapshotIntervalSec: 60,
        snapshotMaxCount: 120,
        videoDurationSec: 15,
        videoRetentionSec: 60,
        videoFps: 2,
        maxWidth: 1280,
        maxHeight: 720,
        jpegQuality: 75,
        sensitivePatterns: ['secret-bank'],
      },
      recorderActive: false,
      recorderRunning: false,
      recorderError: null,
      pausedReason: null,
      sensitivePatternCount: 1,
      policyManagedExternally: true,
      modelAcceptsVideo: false,
    },
    snapshotArchive: {
      count: 0,
      totalBytes: 0,
      oldestAt: null,
      newestAt: null,
    },
    scene: {
      scene: 'deep_work' as const,
      reason: 'editor',
      source: 'builtin_rule' as const,
      processName: 'code.exe',
      title: 'main.ts - VS Code',
      fullscreen: false,
      gamepadActive: false,
      intensity: 'medium' as const,
      idleMs: 1000,
    },
    browser: { isBrowser: false, browserName: null, pageTitle: null },
    input: {
      idleMs: 1000,
      keyboardMouseIdleMs: 1000,
      gamepadIdleMs: null,
      gamepadActive: false,
      intensity: 'medium' as const,
      activeTicksInWindow: 5,
      windowSec: 30,
    },
    recentSessions: [
      {
        id: 's1',
        startedAt: now - 300_000,
        endedAt: now,
        durationSec: 300,
        processName: 'chrome.exe',
        appLabel: 'Chrome',
        title: 'Docs - Chrome',
        browserPageTitle: 'TypeScript Handbook',
        scene: 'casual' as const,
        intensity: 'low' as const,
      },
    ],
    timelineText: '- 10:00–现在 Chrome · 网页「TypeScript Handbook」（日常，5分钟）',
    watches: [
      {
        id: 'w_self',
        kind: 'app_opened' as const,
        origin: 'self_initiated' as const,
        match: { processPattern: 'steam' },
        reason: 'Check in when gaming starts',
        once: true,
        attachScreenshot: true,
        cooldownSec: 120,
        createdAt: now - 60_000,
        expiresAt: now + 3_600_000,
        triggeredCount: 0,
        lastTriggeredAt: null,
      },
      {
        id: 'w_user',
        kind: 'window_dwell' as const,
        origin: 'user_requested' as const,
        match: { processPattern: 'code', dwellSeconds: 1800 },
        reason: 'Remind me to stretch',
        once: true,
        attachScreenshot: false,
        cooldownSec: 120,
        createdAt: now - 60_000,
        expiresAt: now + 3_600_000,
        triggeredCount: 0,
        lastTriggeredAt: null,
      },
      {
        id: 'w_perm',
        kind: 'app_opened' as const,
        origin: 'self_initiated' as const,
        match: { processPattern: 'favgame' },
        reason: 'Always greet on favorite game',
        once: false,
        permanent: true,
        delaySeconds: 25,
        attachScreenshot: true,
        cooldownSec: 120,
        createdAt: now - 60_000,
        expiresAt: null,
        triggeredCount: 0,
        lastTriggeredAt: null,
      },
    ],
    todayStats: {
      dateKey: '2026-12-19',
      totalTrackedSec: 1800,
      sceneSec: { deep_work: 1200, entertainment_game: 300, casual: 300, away: 0 },
      hourlyActiveMin: new Array<number>(24).fill(0),
      apps: {},
      firstActiveAt: now - 1800_000,
      lastActiveAt: now,
    },
    worldRunning: true,
    pendingHabitDate: null,
    lastDigestDate: '2026-12-18',
    ...overrides,
  };
}

function samplePomodoroStatus(enabled = true) {
  return {
    config: {
      enabled,
      focusMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      roundsBeforeLongBreak: 4,
      autoContinue: false,
      lockDeepWorkOnFocus: true,
      announceTransitions: true,
    },
    phase: 'idle' as const,
    pausedFrom: null,
    task: '',
    remainingSeconds: 1500,
    totalSeconds: 1500,
    roundInCycle: 0,
    today: { date: '2026-12-18', completedFocus: 1, focusedMinutes: 25 },
    week: { completedFocus: 4, focusedMinutes: 100, days: [] },
  };
}

function sampleTtsStatus(overrides?: Partial<{
  mode: 'off' | 'muted' | 'edge_tts' | 'openai_compat';
  hasApiKey: boolean;
  edgeVoice: string;
  edgePitch: string;
  oaUrl: string;
  shortClauseSplit: boolean;
  protectInterruptDuringSpeech: boolean;
  syncBubbleWithSpeech: boolean;
}>) {
  return {
    config: {
      mode: overrides?.mode ?? 'openai_compat',
      speed: 1.0,
      volume: 0.85,
      shortClauseSplit: overrides?.shortClauseSplit ?? false,
      protectInterruptDuringSpeech: overrides?.protectInterruptDuringSpeech ?? false,
      syncBubbleWithSpeech: overrides?.syncBubbleWithSpeech ?? false,
      openai: {
        baseUrl: overrides?.oaUrl ?? 'https://example.invalid/v1',
        model: 'tts-1',
        voice: 'nova',
        format: 'mp3' as const,
      },
      edge: {
        voice: overrides?.edgeVoice ?? 'zh-CN-XiaoxiaoNeural',
        pitch: overrides?.edgePitch ?? '+0Hz',
      },
    },
    hasApiKey: overrides?.hasApiKey ?? true,
    speaking: false,
    lastError: null,
  };
}

function sampleWebSearchStatus(enabled = true) {
  return {
    config: {
      enabled,
      engine: 'gemini_google' as const,
      maxResults: 5,
      gemini: {
        usePrimaryEndpoint: true,
        baseUrl: '',
        model: 'gemini-2.5-flash',
        enableUrlContext: true,
      },
      deepseek: {
        usePrimaryEndpoint: true,
        baseUrl: '',
        model: '',
        searchMode: 'enable_search' as const,
        extraBodyJson: '',
      },
      tavily: { baseUrl: 'https://api.tavily.com' },
      bocha: { baseUrl: 'https://api.bochaai.com/v1/web-search' },
      searxng: { baseUrl: '' },
    },
    primaryGeminiReady: true,
    primaryGeminiModel: 'gemini-2.5-flash',
    primaryDeepSeekReady: false,
    primaryDeepSeekModel: '',
    hasSecrets: { gemini: false, deepseek: false, tavily: false, bocha: false },
  };
}

function sampleDesktopContextStatus(overrides: Record<string, unknown> = {}) {
  return {
    worldRunning: true,
    privacyMode: false,
    policy: sampleEnvironmentStatus().policy,
    watches: sampleEnvironmentStatus().watches,
    foreground: 'VS Code',
    ...overrides,
  };
}

function sampleScreenVisionStatus(overrides: Record<string, unknown> = {}) {
  return {
    worldRunning: true,
    privacyMode: false,
    vision: sampleEnvironmentStatus().vision,
    snapshots: { count: 0, totalBytes: 0, oldestAt: null, newestAt: null },
    ...overrides,
  };
}

function sampleContextAttachStatus(overrides: Record<string, unknown> = {}) {
  return {
    worldRunning: true,
    privacyMode: false,
    config: {
      enabled: true,
      userMessage: { enabled: true, contextBlocks: ['desktop.foreground'], visualMode: 'off' },
      petTouch: { enabled: true, contextBlocks: ['desktop.foreground'], visualMode: 'off' },
      desktopWatch: { enabled: true, contextBlocks: [], visualMode: 'screenshot' },
    },
    blocks: [
      { id: 'desktop.foreground', label: '当前前台窗口', kind: 'text', pluginId: 'desktop-context', available: true },
    ],
    decisionSlotBound: false,
    visionAvailable: true,
    modelSlots: null,
    ...overrides,
  };
}

describe('standalone desktop-context / screen-vision / context-attach panels', () => {
  it('mounts desktop-context panel and shows privacy notice when privacyMode is on', async () => {
    const { root } = mountPanel(desktopContextBundle.panels['desktop-context'], {
      language: 'zh',
      invoke: async () => sampleDesktopContextStatus({ privacyMode: true }),
    });
    const t = DESKTOP_CONTEXT_TEXT.zh;
    await vi.waitFor(() => {
      expect(root.textContent).toContain(t.title);
      expect(root.textContent).toContain(t.privacyNote);
    });
  });

  it('mounts screen-vision panel and saves snapshotIntervalSec', async () => {
    const saved: Array<Record<string, unknown>> = [];
    let cur = sampleScreenVisionStatus();
    const { root } = mountPanel(screenVisionBundle.panels['screen-vision'], {
      language: 'zh',
      invoke: async (method, args = []) => {
        if (method === 'status') return cur;
        if (method === 'save') {
          const patch = (args[0] ?? {}) as Record<string, unknown>;
          saved.push(patch);
          cur = {
            ...cur,
            vision: { ...cur.vision, config: { ...cur.vision.config, ...patch } },
          };
          return cur;
        }
        throw new Error(`unexpected method ${method}`);
      },
    });
    const t = SCREEN_VISION_TEXT.zh;
    await vi.waitFor(() => expect(root.textContent).toContain(t.title));
    const archCheck = [...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')][2]!;
    archCheck.checked = true;
    archCheck.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(saved).toContainEqual({ snapshotArchiveEnabled: true }));
  });

  it('mounts context-attach panel and renders available composable text blocks', async () => {
    const { root } = mountPanel(contextAttachBundle.panels['context-attach'], {
      language: 'zh',
      invoke: async () => sampleContextAttachStatus(),
    });
    const t = CONTEXT_ATTACH_TEXT.zh;
    await vi.waitFor(() => {
      expect(root.textContent).toContain(t.title);
      expect(root.textContent).toContain('当前前台窗口');
    });
  });
});

describe('pomodoro-client', () => {
  it('keeps startBtn disabled after callMethod finishes when returned status has enabled: false', async () => {
    const startRpc = deferred<ReturnType<typeof samplePomodoroStatus>>();
    const { root } = mountPanel(pomodoroBundle.panels.pomodoro, {
      language: 'en',
      invoke: async (method) => {
        if (method === 'status') return samplePomodoroStatus(true);
        if (method === 'start') return startRpc.promise;
        throw new Error(`unexpected method ${method}`);
      },
    });

    const startBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === POMODORO_TEXT.en.startBtn,
    )!;

    await vi.waitFor(() => expect(startBtn.disabled).toBe(false));
    startBtn.click();
    expect(startBtn.disabled).toBe(true);

    startRpc.resolve(samplePomodoroStatus(false));
    await vi.waitFor(() => expect(root.textContent).toContain(POMODORO_TEXT.en.disabledPill));
    expect(startBtn.disabled).toBe(true);
  });

  it('locks checkboxes during toggle RPC and syncs host manifest when enabled changes', async () => {
    const saveRpc = deferred<ReturnType<typeof samplePomodoroStatus>>();
    const mounted = mountPanel(pomodoroBundle.panels.pomodoro, {
      language: 'en',
      invoke: async (method) => {
        if (method === 'status') return samplePomodoroStatus(true);
        if (method === 'save') return saveRpc.promise;
        throw new Error(`unexpected method ${method}`);
      },
    });

    const checkboxes = [...mounted.root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    const enabledInput = checkboxes[0];
    await vi.waitFor(() => expect(enabledInput.checked).toBe(true));

    enabledInput.checked = false;
    enabledInput.dispatchEvent(new Event('change', { bubbles: true }));
    expect(checkboxes.every((c) => c.disabled)).toBe(true);

    saveRpc.resolve(samplePomodoroStatus(false));
    await vi.waitFor(() => expect(enabledInput.disabled).toBe(false));
    expect(mounted.refreshCalls()).toBe(1);
  });
});

describe('tts-client', () => {
  it('mounts cleanly without ResizeObserver, restores key placeholder after clear, guards leave, and syncs Edge fields while OpenAI draft is dirty', async () => {
    vi.stubGlobal('ResizeObserver', undefined);

    let currentStatus = sampleTtsStatus({
      mode: 'openai_compat',
      hasApiKey: true,
      edgeVoice: 'zh-CN-XiaoxiaoNeural',
      edgePitch: '+0Hz',
    });
    let pollTrigger: (() => void) | null = null;
    const origSetInterval = globalThis.setInterval;
    vi.stubGlobal('setInterval', ((fn: () => void, ms: number) => {
      if (ms === 8_000) pollTrigger = fn;
      return origSetInterval(fn, ms);
    }) as typeof setInterval);

    const mounted = mountPanel(ttsBundle.panels.tts, {
      language: 'zh',
      invoke: async (method) => {
        if (method === 'status') return currentStatus;
        if (method === 'save') return currentStatus;
        throw new Error(`unexpected method ${method}`);
      },
    });

    const t = TTS_TEXT.zh;
    const oaKeyIn = mounted.root.querySelector<HTMLInputElement>('input[type="password"]')!;
    const clearKeyBtn = [...mounted.root.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === t.clearKeyBtn,
    )!;
    const edgeVoiceIn = mounted.root.querySelector<HTMLInputElement>(
      `input[placeholder="${t.placeholderEdgeVoice}"]`,
    )!;
    const edgePitchIn = mounted.root.querySelector<HTMLInputElement>(
      'input[placeholder="+0Hz / +10Hz / -5Hz"]',
    )!;

    await vi.waitFor(() => expect(clearKeyBtn.hidden).toBe(false));
    expect(oaKeyIn.placeholder).toBe(t.keySavedPlaceholder);
    expect(mounted.leaveGuards.some((g) => g() !== null)).toBe(false);

    // Click "clear saved key" -> placeholder switches to marked-clear & leave guard activates
    clearKeyBtn.click();
    expect(oaKeyIn.placeholder).toBe(t.keyMarkedClear);
    expect(mounted.leaveGuards.some((g) => g() === t.unsavedLeave)).toBe(true);

    // Type into oaKeyIn and clear it back to empty -> default placeholder must be restored
    oaKeyIn.value = 'sk-temp';
    oaKeyIn.dispatchEvent(new Event('input', { bubbles: true }));
    oaKeyIn.value = '';
    oaKeyIn.dispatchEvent(new Event('input', { bubbles: true }));
    expect(oaKeyIn.placeholder).toBe(t.keySavedPlaceholder);

    // While OpenAI draft is dirty (oaDirty === true), a status refresh must still sync Edge fields
    currentStatus = sampleTtsStatus({
      mode: 'openai_compat',
      hasApiKey: true,
      edgeVoice: 'ja-JP-NanamiNeural',
      edgePitch: '+5Hz',
    });
    expect(pollTrigger).not.toBeNull();
    pollTrigger!();
    await vi.waitFor(() => expect(edgeVoiceIn.value).toBe('ja-JP-NanamiNeural'));
    expect(edgePitchIn.value).toBe('+5Hz');
  });

  it('ttsPanel saves and rolls back shortClauseSplit, protectInterruptDuringSpeech, and syncBubbleWithSpeech toggles cleanly', async () => {
    vi.stubGlobal('ResizeObserver', undefined);
    let currentStatus = sampleTtsStatus({
      mode: 'openai_compat',
      shortClauseSplit: false,
      protectInterruptDuringSpeech: false,
      syncBubbleWithSpeech: false,
    });
    let failNextSave = false;
    const savedPatches: Array<Record<string, unknown>> = [];
    const mounted = mountPanel(ttsBundle.panels.tts, {
      pageId: 'world:tts',
      panelId: 'tts',
      language: 'zh',
      invoke: async (method, args) => {
        if (method === 'status') return currentStatus;
        if (method === 'save') {
          const patch = (args?.[0] ?? {}) as Record<string, unknown>;
          savedPatches.push(patch);
          if (failNextSave) {
            failNextSave = false;
            throw new Error('disk full');
          }
          currentStatus = sampleTtsStatus({
            mode: (patch.mode as 'openai_compat' | undefined) ?? currentStatus.config.mode,
            shortClauseSplit: typeof patch.shortClauseSplit === 'boolean'
              ? patch.shortClauseSplit
              : currentStatus.config.shortClauseSplit,
            protectInterruptDuringSpeech: typeof patch.protectInterruptDuringSpeech === 'boolean'
              ? patch.protectInterruptDuringSpeech
              : currentStatus.config.protectInterruptDuringSpeech,
            syncBubbleWithSpeech: typeof patch.syncBubbleWithSpeech === 'boolean'
              ? patch.syncBubbleWithSpeech
              : currentStatus.config.syncBubbleWithSpeech,
          });
          return currentStatus;
        }
        throw new Error(`unexpected method ${method}`);
      },
    });

    const t = TTS_TEXT.zh;
    const checkboxes = [...mounted.root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    const shortSw = checkboxes.find((c) => c.closest('label')?.textContent?.includes(t.swShortClause))!;
    const vadSw = checkboxes.find((c) => c.closest('label')?.textContent?.includes(t.swVadProtect))!;
    const bubbleSw = checkboxes.find((c) => c.closest('label')?.textContent?.includes(t.swBubbleSync))!;
    expect(shortSw).toBeDefined();
    expect(vadSw).toBeDefined();
    expect(bubbleSw).toBeDefined();
    // Wait for initial status hydration (not just default unchecked state)
    await vi.waitFor(() => {
      expect(mounted.root.textContent).toContain(t.pillCustomReady);
      expect(shortSw.closest('[hidden]')).toBeNull();
    });
    expect(shortSw.checked).toBe(false);
    expect(vadSw.checked).toBe(false);
    expect(bubbleSw.checked).toBe(false);

    // Enable shortClauseSplit -> saves exact boolean patch
    shortSw.checked = true;
    shortSw.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(savedPatches).toContainEqual({ shortClauseSplit: true }));
    expect(shortSw.checked).toBe(true);

    // Enable syncBubbleWithSpeech -> saves exact boolean patch and triggers prompt refresh
    const refreshesBefore = mounted.refreshCalls();
    bubbleSw.checked = true;
    bubbleSw.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(savedPatches).toContainEqual({ syncBubbleWithSpeech: true }));
    expect(bubbleSw.checked).toBe(true);
    expect(mounted.refreshCalls()).toBeGreaterThan(refreshesBefore);

    // Failed save on protectInterruptDuringSpeech rolls checkbox back to persisted false
    failNextSave = true;
    vadSw.checked = true;
    vadSw.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(savedPatches).toContainEqual({ protectInterruptDuringSpeech: true }));
    await vi.waitFor(() => expect(vadSw.checked).toBe(false));
  });
});

describe('web-search-client and atomic companion panel bundles', () => {
  it('separates expression, desktop-context, screen-vision, context-attach, proactive, coopanion (alarms), and aux-models (tiers)', () => {
    expect(Object.keys(expressionBundle.panels)).toEqual(['expression']);
    expect(Object.keys(desktopContextBundle.panels)).toEqual(['desktop-context']);
    expect(Object.keys(screenVisionBundle.panels)).toEqual(['screen-vision']);
    expect(Object.keys(contextAttachBundle.panels)).toEqual(['context-attach']);
    expect(Object.keys(proactiveBundle.panels)).toEqual(['proactive']);
    expect(Object.keys(coopanionBundle.panels)).toEqual(['alarms']);
    expect(Object.keys(auxModelsBundle.panels)).toEqual(['tiers']);
  });

  it('web-search disables both saveBtn and testBtn during save and guards unsaved edits', async () => {
    const saveRpc = deferred<ReturnType<typeof sampleWebSearchStatus>>();
    const mounted = mountPanel(searchBundle.panels.search, {
      language: 'en',
      invoke: async (method) => {
        if (method === 'status') return sampleWebSearchStatus(true);
        if (method === 'save') return saveRpc.promise;
        throw new Error(`unexpected method ${method}`);
      },
    });

    const t = WEB_SEARCH_TEXT.en;
    const saveBtn = [...mounted.root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t.saveBtn)!;
    const testBtn = [...mounted.root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t.testBtn)!;
    const maxResIn = mounted.root.querySelector<HTMLInputElement>('input[type="number"]')!;

    await vi.waitFor(() => expect(maxResIn.value).toBe('5'));

    maxResIn.value = '7';
    maxResIn.dispatchEvent(new Event('input', { bubbles: true }));
    expect(mounted.leaveGuards.some((g) => g() === t.unsavedLeave)).toBe(true);

    saveBtn.click();
    expect(saveBtn.disabled).toBe(true);
    expect(testBtn.disabled).toBe(true);

    saveRpc.resolve(sampleWebSearchStatus(true));
    await vi.waitFor(() => expect(saveBtn.disabled).toBe(false));
    expect(testBtn.disabled).toBe(false);
    expect(mounted.leaveGuards.some((g) => g() !== null)).toBe(false);
  });

  it('renders all 8 panel bundles cleanly across all 11 languages without missing keys', async () => {
    vi.stubGlobal('ResizeObserver', undefined);

    for (const lang of LANGUAGES) {
      expect(panelText(lang).title).toBeTruthy();
      expect(COMPANION_STRINGS[lang].memTitle).toBeTruthy();
      expect(TIERS_STRINGS[lang].title).toBeTruthy();
      expect(POMODORO_TEXT[lang].title).toBeTruthy();
      expect(DESKTOP_CONTEXT_TEXT[lang].title).toBeTruthy();
      expect(SCREEN_VISION_TEXT[lang].title).toBeTruthy();
      expect(CONTEXT_ATTACH_TEXT[lang].title).toBeTruthy();
      expect(TTS_TEXT[lang].title).toBeTruthy();
      expect(WEBDAV_SYNC_TEXT[lang].title).toBeTruthy();
      expect(WEB_SEARCH_TEXT[lang].title).toBeTruthy();

      const alarms = mountPanel(coopanionBundle.panels.alarms, {
        language: lang,
        invoke: async () => ({ alarms: [], timezone: 'UTC' }),
      });
      await vi.waitFor(() => expect(alarms.root.textContent).toContain(panelText(lang).empty));
      alarms.unmount();

      const tiers = mountPanel(auxModelsBundle.panels.tiers, {
        language: lang,
        invoke: async () => ({
          primary: { available: false, model: '', kind: '', providerName: '', hasGeminiKey: false },
          primaryThinking: false,
          profiles: [],
          bindings: {},
          slots: [],
        }),
      });
      await vi.waitFor(() => expect(tiers.root.textContent).toContain(TIERS_STRINGS[lang].title));
      tiers.unmount();

      const proactive = mountPanel(proactiveBundle.panels.proactive, {
        language: lang,
        invoke: async () => ({
          config: {
            enabled: true,
            intervalMinutes: 30,
            naturalRhythm: true,
            naturalRhythmMinMultiplier: 0.75,
            naturalRhythmMaxMultiplier: 1.3,
            recoveryBufferEnabled: true,
            recoveryBufferMinSeconds: 30,
            recoveryBufferMaxSeconds: 150,
            startupGreeting: true,
            breakReminder: true,
            breakMinutes: 90,
            breakResetAwayMinutes: 15,
            sceneAwareEnabled: true,
            gameCompanionEnabled: true,
            attachVisual: true,
            workQuietEnabled: true,
            aiSceneClassifierEnabled: false,
            transitionTriggersEnabled: true,
            intensityWindowSeconds: 30,
            intenseThresholdPct: 75,
            gameCooldownMultiplier: 0.5,
            gameMinIntervalMinutes: 8,
          },
          guardrails: {
            privacyMode: false,
            quietHoursEnabled: true,
            quietStartHour: 23,
            quietEndHour: 8,
          },
          unansweredStreak: 0,
          effectiveCooldownMinutes: 30,
          recentOutreach: [],
          worldRunning: true,
          environmentAvailable: true,
          visionAvailable: true,
        }),
      });
      await vi.waitFor(() => expect(proactive.root.textContent).toContain(COMPANION_STRINGS[lang].proTitle));
      proactive.unmount();

      const pomo = mountPanel(pomodoroBundle.panels.pomodoro, {
        language: lang,
        invoke: async () => samplePomodoroStatus(true),
      });
      await vi.waitFor(() => expect(pomo.root.textContent).toContain(POMODORO_TEXT[lang].title));
      pomo.unmount();

      const dc = mountPanel(desktopContextBundle.panels['desktop-context'], {
        language: lang,
        invoke: async () => sampleDesktopContextStatus(),
      });
      await vi.waitFor(() => expect(dc.root.textContent).toContain(DESKTOP_CONTEXT_TEXT[lang].title));
      dc.unmount();

      const sv = mountPanel(screenVisionBundle.panels['screen-vision'], {
        language: lang,
        invoke: async () => sampleScreenVisionStatus(),
      });
      await vi.waitFor(() => expect(sv.root.textContent).toContain(SCREEN_VISION_TEXT[lang].title));
      sv.unmount();

      const ca = mountPanel(contextAttachBundle.panels['context-attach'], {
        language: lang,
        invoke: async () => sampleContextAttachStatus(),
      });
      await vi.waitFor(() => expect(ca.root.textContent).toContain(CONTEXT_ATTACH_TEXT[lang].title));
      ca.unmount();

      const tts = mountPanel(ttsBundle.panels.tts, {
        language: lang,
        invoke: async () => sampleTtsStatus(),
      });
      await vi.waitFor(() => expect(tts.root.textContent).toContain(TTS_TEXT[lang].title));
      tts.unmount();

      const webdav = mountPanel(webdavBundle.panels.sync, {
        language: lang,
        invoke: async (method) => {
          if (method === 'list') return { items: [] };
          return {
            config: {
              url: '',
              username: '',
              remoteDir: 'Coopanion',
              includeApiKeys: false,
              includeChatHistory: true,
              includeFigures: true,
              includeWorkspaceGit: false,
              keepCount: 5,
              autoBackupOnShutdown: false,
              autoBackupIntervalMinutes: 0,
              autoBackupAfterTurn: false,
              autoBackupOnSettingsChange: false,
              checkRemoteOnStartup: true,
              autoRestoreOnStartup: false,
            },
            hasPassword: false,
            worldRunning: true,
            busyOp: null,
            pendingRemoteUpdate: null,
            state: {
              deviceId: 'a1b2c3d4e5f6',
              lastBackupAt: null,
              lastBackupFile: null,
              lastBackupBytes: null,
              lastRestoreAt: null,
              lastRestoreFile: null,
              dismissedRemoteFile: null,
              lastError: null,
            },
          };
        },
      });
      await vi.waitFor(() => expect(webdav.root.textContent).toContain(WEBDAV_SYNC_TEXT[lang].title));
      webdav.unmount();

      const search = mountPanel(searchBundle.panels.search, {
        language: lang,
        invoke: async () => sampleWebSearchStatus(true),
      });
      await vi.waitFor(() => expect(search.root.textContent).toContain(WEB_SEARCH_TEXT[lang].title));
      search.unmount();
    }
  });

  it('webdav-sync panel locks inputs while loading/saving, recovers busyPollTimer across save/errors, and re-syncs status on RPC rejection', async () => {
    vi.useFakeTimers();
    try {
      const makeStatus = (overrides?: Partial<{
        worldRunning: boolean;
        busyOp: 'backup' | 'restore' | 'delete' | null;
        lastError: string | null;
        pendingRemoteUpdate: { filename: string; size: number; lastModified: string | null } | null;
      }>) => ({
        config: {
          url: 'https://dav.example/dav',
          username: 'alice',
          remoteDir: 'Coopanion',
          includeApiKeys: false,
          includeChatHistory: true,
          includeFigures: true,
          includeWorkspaceGit: false,
          keepCount: 5,
          autoBackupOnShutdown: false,
          autoBackupIntervalMinutes: 0,
          autoBackupAfterTurn: false,
          autoBackupOnSettingsChange: false,
          checkRemoteOnStartup: true,
          autoRestoreOnStartup: false,
        },
        hasPassword: true,
        worldRunning: overrides?.worldRunning ?? true,
        busyOp: overrides?.busyOp ?? null,
        pendingRemoteUpdate: overrides?.pendingRemoteUpdate ?? null,
        state: {
          deviceId: 'a1b2c3d4e5f6',
          lastBackupAt: null,
          lastBackupFile: null,
          lastBackupBytes: null,
          lastRestoreAt: null,
          lastRestoreFile: null,
          dismissedRemoteFile: null,
          lastError: overrides?.lastError ?? null,
        },
      });

      const initStatus = deferred<ReturnType<typeof makeStatus>>();
      const stalePollDef = deferred<ReturnType<typeof makeStatus>>();
      const saveDef = deferred<ReturnType<typeof makeStatus>>();
      let statusPollCount = 0;
      let listCount = 0;
      let worldActive = true;

      const mounted = mountPanel(webdavBundle.panels.sync, {
        language: 'zh',
        invoke: async (method) => {
          if (method === 'status') {
            statusPollCount += 1;
            if (statusPollCount === 1) return initStatus.promise;
            if (statusPollCount === 2) return stalePollDef.promise;
            if (statusPollCount === 3) throw new Error('transient network blip');
            if (statusPollCount === 4) return makeStatus({ busyOp: null, worldRunning: true });
            return makeStatus({ busyOp: null, worldRunning: worldActive });
          }
          if (method === 'save') return saveDef.promise;
          if (method === 'list') {
            listCount += 1;
            return { items: [] };
          }
          if (method === 'test') {
            worldActive = false;
            throw new Error('WebDAV sync extension is disabled');
          }
          return {};
        },
      });

      const urlInput = mounted.root.querySelector<HTMLInputElement>('input')!;
      const findBtn = (label: string) =>
        [...mounted.root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!;
      const pill = mounted.root.querySelector<HTMLElement>('.pill')!;

      // Inputs & buttons start locked while initial status is pending
      expect(urlInput.disabled).toBe(true);
      expect(findBtn(WEBDAV_SYNC_TEXT.zh.saveBtn).disabled).toBe(true);

      // Initial mount sees a background backup running
      initStatus.resolve(makeStatus({ busyOp: 'backup' }));
      await vi.advanceTimersByTimeAsync(0);

      expect(urlInput.disabled).toBe(false);
      expect(pill.textContent).toBe(WEBDAV_SYNC_TEXT.zh.pillBusy);
      expect(findBtn(WEBDAV_SYNC_TEXT.zh.backupBtn).disabled).toBe(true);

      // Let busy poll #2 start in flight, then user saves a new URL BEFORE stale poll #2 resolves
      await vi.advanceTimersByTimeAsync(2000);
      expect(statusPollCount).toBe(2);

      urlInput.value = 'https://new-dav.example/dav';
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
      findBtn(WEBDAV_SYNC_TEXT.zh.saveBtn).click();
      await vi.advanceTimersByTimeAsync(0);
      expect(urlInput.disabled).toBe(true);

      const savedStatus = makeStatus({ busyOp: 'backup' });
      savedStatus.config.url = 'https://new-dav.example/dav';
      saveDef.resolve(savedStatus);
      await vi.advanceTimersByTimeAsync(0);
      expect(urlInput.disabled).toBe(false);
      expect(urlInput.value).toBe('https://new-dav.example/dav');
      expect(pill.textContent).toBe(WEBDAV_SYNC_TEXT.zh.pillBusy);

      // Stale in-flight poll #2 resolves now with old URL -> MUST be ignored by statusSeq
      stalePollDef.resolve(makeStatus({ busyOp: 'backup' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(urlInput.value).toBe('https://new-dav.example/dav');

      // Next poll (#3) throws transient error -> must reschedule, NOT get stuck
      await vi.advanceTimersByTimeAsync(2000);
      expect(statusPollCount).toBe(3);
      expect(pill.textContent).toBe(WEBDAV_SYNC_TEXT.zh.pillBusy);

      // Poll #4 returns busyOp: null -> pill recovers to ready & snapshots refresh
      const listsBefore = listCount;
      await vi.advanceTimersByTimeAsync(2000);
      expect(statusPollCount).toBe(4);
      expect(pill.textContent).toBe(WEBDAV_SYNC_TEXT.zh.pillReady);
      expect(findBtn(WEBDAV_SYNC_TEXT.zh.backupBtn).disabled).toBe(false);
      expect(listCount).toBeGreaterThan(listsBefore);

      // Test connection rejects because World was deactivated externally -> status re-syncs, pill flips to stopped, snapshots show disabled
      findBtn(WEBDAV_SYNC_TEXT.zh.testBtn).click();
      await vi.advanceTimersByTimeAsync(0);
      expect(pill.textContent).toBe(WEBDAV_SYNC_TEXT.zh.pillStopped);
      expect(mounted.root.textContent).toContain(WEBDAV_SYNC_TEXT.zh.snapshotsDisabled);
      expect(findBtn(WEBDAV_SYNC_TEXT.zh.backupBtn).disabled).toBe(true);

      mounted.unmount();

      // Verify startup updateBanner visibility and doDismissUpdate hiding the banner
      const pendingItem = {
        filename: 'coopanion-state-20261219T000000Z-bbbbbb-1234.tar.gz',
        size: 2048,
        lastModified: '2026-12-19T00:00:00.000Z',
      };
      let currentPending: typeof pendingItem | null = pendingItem;
      const mountedBanner = mountPanel(webdavBundle.panels.sync, {
        language: 'zh',
        invoke: async (method, args) => {
          if (method === 'status') return makeStatus({ pendingRemoteUpdate: currentPending });
          if (method === 'list') return { items: currentPending ? [currentPending] : [] };
          if (method === 'dismissRemoteUpdate') {
            expect(args?.[0]).toBe(pendingItem.filename);
            currentPending = null;
            return makeStatus({ pendingRemoteUpdate: null });
          }
          if (method === 'deleteRemote') {
            currentPending = null;
            return { ok: true };
          }
          return {};
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      const bannerEl = mountedBanner.root.querySelector<HTMLElement>('.sheet')!;
      expect(bannerEl.hidden).toBe(false);
      expect(bannerEl.textContent).toContain(pendingItem.filename);

      // Clicking dismiss hides the banner cleanly
      const dismissBtn = [...bannerEl.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent === WEBDAV_SYNC_TEXT.zh.dismissUpdateBtn,
      )!;
      dismissBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(bannerEl.hidden).toBe(true);
      mountedBanner.unmount();

      // Deleting the pending snapshot via snapshot list also re-syncs status and hides the banner
      currentPending = pendingItem;
      const mountedDel = mountPanel(webdavBundle.panels.sync, {
        language: 'zh',
        invoke: async (method) => {
          if (method === 'status') return makeStatus({ pendingRemoteUpdate: currentPending });
          if (method === 'list') return { items: currentPending ? [currentPending] : [] };
          if (method === 'deleteRemote') {
            currentPending = null;
            return { ok: true };
          }
          return {};
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      const delBannerEl = mountedDel.root.querySelector<HTMLElement>('.sheet')!;
      expect(delBannerEl.hidden).toBe(false);
      const delBtn = [...mountedDel.root.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent === WEBDAV_SYNC_TEXT.zh.deleteBtn,
      )!;
      delBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      // Confirm inside the modal overlay
      const confirmDangerBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.className.includes('danger') && b !== delBtn,
      );
      confirmDangerBtn?.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(delBannerEl.hidden).toBe(true);
      mountedDel.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
