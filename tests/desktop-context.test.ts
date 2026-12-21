import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderWorldEnvPrompt } from 'cortico/core/prefix.ts';
import type { BlobInput, EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultDesktopContextConfig,
  DesktopContextEngine,
  isForegroundVideoContext,
  isVideoPlaybackActive,
  resolveEffectiveAfkMinutes,
  sanitizeDesktopContextConfig,
  TransitionDetector,
  type DesktopSensorProvider,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
} from 'companion-context';
import { classifyScene, ProactiveEngine, type ProactiveCandidate } from 'companion-proactive';
import { DecisionLogStore, type AuxiliaryModelClient, type CompanionGuardrailsReader } from 'companion-runtime';
import {
  DESKTOP_WATCH_EVENT_TYPE,
  DesktopContextWorld,
  ScreenVisionWorld,
  ContextRouterWorld,
  ScreenVisionController,
  ScreenSnapshotArchive,
  createInternalCompanionBus,
  type ScreenVisionTransport,
} from 'cortico-world-companion';
import { CompanionGuardrails } from '../core/guardrails.ts';

function makeTempDir(prefix = 'coo-dc-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeSensors(state: {
  fg: ForegroundWindowInfo;
  visible?: ForegroundWindowInfo[];
  input?: Partial<InputActivitySnapshot>;
}): DesktopSensorProvider {
  return {
    start() {},
    stop() {},
    readForegroundWindow: (includeTitle) => (includeTitle
      ? state.fg
      : { title: null, processName: null, processPath: null, fullscreen: state.fg.fullscreen, fullscreenKind: state.fg.fullscreenKind }),
    readVisibleWindows: (includeTitle) => (state.visible ?? [state.fg]).map((w) => (includeTitle
      ? w
      : { title: null, processName: null, processPath: null, fullscreen: w.fullscreen, fullscreenKind: w.fullscreenKind })),
    isFullscreenActive: () => state.fg.fullscreen,
    getSystemIdleMs: () => state.input?.idleMs ?? 1000,
    readInputActivity: () => ({
      idleMs: 1000,
      keyboardMouseIdleMs: 1000,
      gamepadIdleMs: null,
      gamepadActive: false,
      intensity: 'medium',
      activeTicksInWindow: 5,
      windowSec: 30,
      ...state.input,
    }),
  };
}

function makeFakeHost() {
  const pushed: Array<{ event: Record<string, unknown>; opts: unknown }> = [];
  const host = {
    pushDeferred: (event: Record<string, unknown>, opts: unknown) => {
      pushed.push({ event, opts });
    },
  } as unknown as WorldHost;
  return { host, pushed };
}

function makeFakeClient(): AuxiliaryModelClient {
  return {
    hasDecisionModel: vi.fn(() => false),
    decisionLog: new DecisionLogStore(),
    decide: vi.fn(async () => ({ ok: false, error: 'no_model' })),
  } as unknown as AuxiliaryModelClient;
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function makeTestGuardrails(opts: { privacyMode?: boolean; quietStartHour?: number; quietEndHour?: number } = {}) {
  const cfg = {
    privacyMode: opts.privacyMode ?? false,
    quietStartHour: opts.quietStartHour ?? 0,
    quietEndHour: opts.quietEndHour ?? 0,
  };
  const guardrails = new CompanionGuardrails(cfg);
  guardrails.attachConfig(cfg);
  return { guardrails, cfg };
}

/** Test rig mounting all 3 standalone context/vision Worlds over a shared `InternalCompanionBus`. */
function makeEnvRig(opts: {
  deployDir?: string;
  engine: DesktopContextEngine;
  vision: ScreenVisionController;
  snapshots?: ScreenSnapshotArchive;
  sensors: DesktopSensorProvider;
  guardrails: CompanionGuardrailsReader;
  isVoiceActive?: () => boolean;
  canDeliverWatch?: () => boolean;
  reloadPrefix?: () => Promise<void>;
  client?: AuxiliaryModelClient;
  readRecentDialogue?: (limit: number) => string[];
}) {
  const bus = createInternalCompanionBus({ guardrails: opts.guardrails });
  if (opts.client) bus.auxClient = opts.client;
  if (opts.isVoiceActive) bus.isVoiceActive = opts.isVoiceActive;
  if (opts.readRecentDialogue) bus.readRecentDialogue = opts.readRecentDialogue;
  bus.readAuthorizedContextSnapshot = async (nowMs = Date.now()) => {
    const dcSvc = bus.desktopContext;
    const fg = dcSvc?.readSanitizedActivitySummary() ?? null;
    const tl = dcSvc?.readSanitizedTimelineSummary(8) ?? null;
    return {
      foreground: fg,
      timeline: tl ? { text: tl, updatedAt: nowMs, fresh: true } : null,
      media: null,
      hardware: null,
      notifications: null,
      clipboard: null,
    };
  };
  const dc = new DesktopContextWorld({
    engine: opts.engine,
    sensors: opts.sensors,
    bus,
    canDeliverWatch: opts.canDeliverWatch,
    reloadPrefix: opts.reloadPrefix,
  });
  const sv = new ScreenVisionWorld({
    vision: opts.vision,
    snapshots: opts.snapshots,
    readVisibleWindows: (inc) => opts.sensors.readVisibleWindows?.(inc) ?? [],
    readForegroundWindowFresh: (inc) => (
      opts.sensors.readForegroundWindowFresh
        ? opts.sensors.readForegroundWindowFresh(inc)
        : Promise.resolve(opts.sensors.readForegroundWindow(inc))
    ),
    bus,
    reloadPrefix: opts.reloadPrefix,
  });
  const ca = new ContextRouterWorld({
    deployDir: opts.deployDir ?? makeTempDir('coo-ca-rig-'),
    bus,
  });
  return {
    bus,
    dc,
    sv,
    ca,
    tools: () => [...dc.tools(), ...sv.tools()],
    start: async (host: WorldHost) => {
      await dc.start(host);
      await sv.start(host);
      await ca.start(host);
    },
    stop: async () => {
      await ca.stop();
      await sv.stop();
      await dc.stop();
    },
    onGuardrailsChanged: () => {
      bus.emitGuardrailsChanged();
    },
    onRunPhase: (phase: Parameters<typeof dc.onRunPhase>[0]) => {
      dc.onRunPhase(phase);
      sv.onRunPhase(phase);
    },
    handleWatchTrigger: (trigger: Parameters<typeof dc.handleWatchTrigger>[0]) => dc.handleWatchTrigger(trigger),
    handleDelivery: async (
      events: readonly EventEnvelope[],
      inject: (text: string, kind?: string, blobs?: BlobInput[]) => void,
    ) => {
      sv.handleDelivery(events);
      await ca.handleDelivery(events, inject);
    },
    markUserSpeechStart: (at?: number) => sv.onSpeechStart(at),
    maybeCaptureArchiveSnapshot: (nowMs?: number) => sv.maybeCaptureArchiveSnapshot(nowMs),
    envPromptVars: () => {
      const d = dc.envPromptVars();
      const v = sv.envPromptVars();
      if (!d && !v) return null;
      return { ...(d ?? {}), ...(v ?? {}) };
    },
    webUi: () => dc.webUi(),
    visionWebUi: () => sv.webUi(),
  };
}

describe('DesktopContextWorld + ScreenVisionWorld + ContextRouterWorld integration', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function setup(opts: {
    nowMs?: number;
    fg?: ForegroundWindowInfo;
    visible?: ForegroundWindowInfo[];
    isQuietHours?: () => boolean;
    isVoiceActive?: () => boolean;
    screenshot?: { text: string; blobs: BlobInput[] } | null;
  } = {}) {
    const dir = makeTempDir();
    dirs.push(dir);
    let nowMs = opts.nowMs ?? Date.parse('2026-12-19T14:00:00');
    const sensorState = {
      fg: opts.fg ?? {
        title: 'TypeScript Docs - Google Chrome',
        processName: 'chrome.exe',
        processPath: 'C:\\Chrome\\chrome.exe',
        fullscreen: false,
        fullscreenKind: 'none' as const,
      },
      visible: opts.visible,
      input: {} as Partial<InputActivitySnapshot>,
    };
    const sensors = makeFakeSensors(sensorState);
    const { guardrails, cfg: guardCfg } = makeTestGuardrails();
    const guardReader = opts.isQuietHours
      ? {
          isPrivacyMode: () => guardrails.isPrivacyMode(),
          isQuietHours: () => opts.isQuietHours!(),
          getSnapshot: () => guardrails.getSnapshot(),
        }
      : guardrails;
    const engine = new DesktopContextEngine({
      dir: join(dir, 'context'),
      sensors,
      isPrivacyMode: () => guardReader.isPrivacyMode(),
      now: () => nowMs,
    });
    const shotData = opts.screenshot?.blobs?.[0];
    const captureScreenshot = vi.fn(async () => (
      shotData && 'bytes' in shotData
        ? { ok: true, jpegBase64: Buffer.from(shotData.bytes).toString('base64'), width: 1280, height: 720 }
        : { ok: false, error: 'no screenshot' }
    ));
    const transport: ScreenVisionTransport = {
      captureScreenshot,
      configureRecorder: vi.fn(),
      captureClip: vi.fn(async () => ({ ok: false })),
      dispose: vi.fn(),
    };
    const vision = new ScreenVisionController(join(dir, 'vision'), transport, {
      getSensitivePatterns: () => engine.policy.getConfig().sensitivePatterns,
    });
    if (opts.screenshot) {
      vision.updateConfig({ screenVisionEnabled: true });
    }
    const world = makeEnvRig({
      deployDir: dir,
      engine,
      vision,
      sensors,
      guardrails: guardReader,
      isVoiceActive: opts.isVoiceActive ?? (() => false),
      canDeliverWatch: () => true,
      reloadPrefix: async () => {},
    });
    const { host, pushed } = makeFakeHost();
    const origHost = {
      ...host,
      modelFacts: { model: () => 'test-model', contextWindow: () => 128_000, accepts: (m: string) => m.startsWith('image/') },
    } as unknown as WorldHost;
    return {
      dir,
      engine,
      vision,
      world,
      guardrails,
      guardCfg,
      host: origHost,
      pushed,
      sensorState,
      captureScreenshot,
      setNow: (ms: number) => { nowMs = ms; },
      advanceMs: (delta: number) => { nowMs += delta; },
    };
  }

  it('supports desktop_watch_add, desktop_watch_list, desktop_watch_cancel and enforces policy gates', async () => {
    const { world, engine, host } = setup();
    await world.start(host);
    try {
      const tools = Object.fromEntries(world.tools().map((t) => [t.name, t]));

    const call = (name: string, args: Record<string, unknown> = {}) => tools[name]!.handler(args, {} as never);

    const addSelf = await call('desktop_watch_add', {
      kind: 'app_opened',
      origin: 'self_initiated',
      processPattern: 'steam',
      reason: 'Check in when the user opens Steam',
    });
    expect(String(addSelf)).toContain('self_initiated');

    const addUser = await call('desktop_watch_add', {
      kind: 'window_dwell',
      origin: 'user_requested',
      processPattern: 'code',
      dwellSeconds: 600,
      reason: 'Remind user after coding for 10 min',
    });
    expect(String(addUser)).toContain('user_requested');

    const listed = await call('desktop_watch_list');
    expect(String(listed)).toContain('steam');
    expect(String(listed)).toContain('code');

    // Disable self-initiated watches -> self_initiated blocked, user_requested still allowed
    engine.policy.update({ allowSelfInitiatedWatches: false });
    const blocked = await call('desktop_watch_add', {
      kind: 'idle_for',
      origin: 'self_initiated',
      dwellSeconds: 300,
      reason: 'Should be blocked',
    });
    expect(blocked).toMatchObject({ failed: true });

    const allowedUser = await call('desktop_watch_add', {
      kind: 'idle_for',
      origin: 'user_requested',
      dwellSeconds: 300,
      reason: 'User explicitly asked',
    });
    expect(String(allowedUser)).toContain('Watch created:');

    // Cancel one, then clear all
    const firstId = engine.watches.listWatches()[0]!.id;
    const cancelOne = await call('desktop_watch_cancel', { id: firstId });
    expect(String(cancelOne)).toContain(firstId);
    expect(engine.watches.listWatches()).toHaveLength(2);

    const cancelAll = await call('desktop_watch_cancel', { all: true });
    expect(String(cancelAll)).toContain('Cancelled 2');
    expect(engine.watches.listWatches()).toHaveLength(0);

    // Master switch off hides watch tools
    engine.policy.update({ watchesEnabled: false });
    const toolNames = world.tools().map((t) => t.name);
    expect(toolNames).toContain('desktop_get_timeline');
    expect(toolNames).not.toContain('desktop_watch_add');
    await engine.flush();
    } finally {
      await world.stop();
      await engine.flush();
    }
  });

  it('triggers deferred watch wake, attaches screenshot on delivery, and respects origin rules', async () => {
    let quiet = false;
    const shotBlob: BlobInput = {
      bytes: Buffer.from([1, 2, 3]),
      mime: 'image/jpeg',
      name: 'watch.jpg',
      fallbackText: 'watch',
    };
    const { world, engine, host, pushed, sensorState, captureScreenshot, advanceMs } = setup({
      isQuietHours: () => quiet,
      screenshot: { text: '[订阅触发画面] 已附带事件触发时的当前屏幕截图', blobs: [shotBlob] },
      visible: [{ title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }],
    });
    await world.start(host);
    try {
      const wSelf = engine.watches.createWatch({
        kind: 'app_opened',
        origin: 'self_initiated',
        match: { processPattern: 'eldenring' },
        reason: 'Notice when user launches Elden Ring',
        attachScreenshot: true,
      }, engine.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));

      // Quiet hours suppress self_initiated watch trigger
      quiet = true;
      world.handleWatchTrigger({
        watch: wSelf,
        at: Date.now(),
        summary: '检测到打开了：eldenring.exe',
        attachScreenshot: true,
        windowInfo: sensorState.fg,
        scene: 'entertainment_game',
      });
      expect(pushed).toHaveLength(0);

      // user_requested watch still delivers during quiet hours
      const wUser = engine.watches.createWatch({
        kind: 'app_opened',
        origin: 'user_requested',
        match: { processPattern: 'eldenring' },
        reason: 'User asked to be reminded',
        attachScreenshot: false,
      }, engine.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));
      world.handleWatchTrigger({
        watch: wUser,
        at: Date.now(),
        summary: '检测到打开了：eldenring.exe',
        attachScreenshot: false,
        windowInfo: sensorState.fg,
        scene: 'entertainment_game',
      });
      expect(pushed).toHaveLength(1);
      expect(pushed[0]!.opts).toEqual({ trigger: 'flush' });

      // Outside quiet hours, real sensor app_opened triggers self_initiated watch on visible-diff tick (every 5 ticks)
      quiet = false;
      advanceMs(3000);
      sensorState.visible = [
        { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
        { title: 'ELDEN RING', processName: 'eldenring.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' },
      ];
      for (let i = 0; i < 5; i++) engine.tick();
      // Both wUser and wSelf match the real app_opened event (+1 prior manual wUser call = 3)
      expect(pushed).toHaveLength(3);
      const selfPush = pushed.find((p) => (p.event.meta as { origin?: string })?.origin === 'self_initiated');
      expect(selfPush).toBeDefined();
      const rendered = (selfPush!.event.render as () => string | null)();
      expect(rendered).toContain('你自主订阅');
      expect(rendered).toContain('Notice when user launches Elden Ring');

      await world.ca.saveConfig({ watchVisualPolicy: 'screenshot' });
      // handleDelivery captures screenshot for watch event with attachScreenshot: true
      const injected: Array<{ text: string; kind?: string; blobs?: BlobInput[] }> = [];
      const watchEv = {
        type: DESKTOP_WATCH_EVENT_TYPE,
        origin: 'internal',
        ts: new Date().toISOString(),
        meta: { watchId: wSelf.id, origin: 'self_initiated', attachScreenshot: true },
      } as unknown as EventEnvelope;
      await world.handleDelivery([watchEv], (text, kind, blobs) => injected.push({ text, kind, blobs }));
      expect(captureScreenshot).toHaveBeenCalledTimes(1);
      expect(injected.some((i) => i.kind === 'context_visual' && i.blobs?.length === 1)).toBe(true);
    } finally {
      await world.stop();
      await engine.flush();
    }
  });

  it('injects piggyback foreground + browser title + timeline, touch screenshot, and respects privacyMode', async () => {
    const shotBlob: BlobInput = {
      bytes: Buffer.from([9, 8, 7]),
      mime: 'image/jpeg',
      name: 'touch.jpg',
      fallbackText: 'touch',
    };
    const { world, engine, guardCfg, host, advanceMs, captureScreenshot } = setup({
      screenshot: { text: '[当前屏幕画面] 已附带互动时的当前屏幕截图', blobs: [shotBlob] },
    });
    engine.policy.update({ minDwellSec: 2 });
    await world.ca.saveConfig({
      enabled: true,
      chatVisualPolicy: 'off',
      touchVisualPolicy: 'screenshot',
      contextOverride: 'all_authorized',
    });
    await world.start(host);
    try {
      // Dwell >= minDwellSec so timeline records a session
      advanceMs(3000);
      engine.tick();
      advanceMs(5000);
      engine.tick();

      const injected: Array<{ text: string; kind?: string; blobs?: BlobInput[] }> = [];
      await world.handleDelivery(
        [{ type: 'desktop-pet.message', origin: 'external', ts: new Date().toISOString() } as unknown as EventEnvelope],
        (text, kind, blobs) => injected.push({ text, kind, blobs }),
      );
      expect(injected).toHaveLength(1);
      expect(injected[0]!.kind).toBe('context_blocks');
      expect(injected[0]!.text).toContain('TypeScript Docs');
      expect(injected[0]!.text).toContain('近期桌面轨迹');
      expect(captureScreenshot).not.toHaveBeenCalled();

      // Pure touch attaches screenshot
      injected.length = 0;
      await world.handleDelivery(
        [{ type: 'desktop-pet.touch', origin: 'external', ts: new Date().toISOString() } as unknown as EventEnvelope],
        (text, kind, blobs) => injected.push({ text, kind, blobs }),
      );
      expect(injected.some((i) => i.kind === 'context_blocks')).toBe(true);
      expect(injected.some((i) => i.kind === 'context_visual' && i.blobs?.length === 1)).toBe(true);

      // Privacy mode injects nothing
      guardCfg.privacyMode = true;
      world.onGuardrailsChanged();
      injected.length = 0;
      await world.handleDelivery(
        [{ type: 'desktop-pet.touch', origin: 'external', ts: new Date().toISOString() } as unknown as EventEnvelope],
        (text, kind, blobs) => injected.push({ text, kind, blobs }),
      );
      expect(injected).toHaveLength(0);
    } finally {
      await world.stop();
      await engine.flush();
    }
  });

  it('routes desktop transitions into ProactiveEngine.notifyTransition and respects rule.transitionTriggersEnabled', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    let nowMs = Date.parse('2026-12-19T14:00:00');
    const delivered: Array<{ kind: string; topicKey: string; contextHint: string }> = [];
    const proactive = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeTestGuardrails().guardrails,
      client: makeFakeClient(),
      now: () => nowMs,
      canDeliver: () => true,
      readForegroundWindow: () => ({ title: 'Browser', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }),
      readInputActivity: () => ({
        idleMs: 10_000,
        keyboardMouseIdleMs: 10_000,
        gamepadIdleMs: null,
        gamepadActive: false,
        intensity: 'low',
        activeTicksInWindow: 1,
        windowSec: 30,
      }),
      deliverCandidate: async (cand: ProactiveCandidate) => {
        delivered.push({ kind: cand.kind, topicKey: cand.topicKey, contextHint: cand.contextHint });
        return { ok: true, reasonCode: 'delivered', topicKey: cand.topicKey };
      },
    });
    await proactive.saveConfig({ enabled: true, startupGreeting: false, transitionTriggersEnabled: true });
    // Advance past min spacing
    nowMs += 20 * 60_000;

    const ev = {
      kind: 'long_focus_ended' as const,
      at: nowMs,
      summary: '连续专注约 60 分钟后切换到日常浏览',
      durationMinutes: 60,
      fromScene: 'deep_work' as const,
      toScene: 'casual' as const,
      processName: 'chrome.exe',
      title: 'Browser',
    };

    proactive.notifyTransition(ev);
    const res = await proactive.tick(nowMs);
    expect(res?.ok).toBe(true);
    expect(res?.topicKey).toContain('transition:long_focus_ended');
    expect(delivered).toHaveLength(1);

    // Disabling transitionTriggersEnabled blocks subsequent transition triggers
    await proactive.saveConfig({ transitionTriggersEnabled: false, rule: { intervalMinutes: 120 } });
    nowMs += 3 * 60_000;
    proactive.notifyTransition({ ...ev, at: nowMs });
    const disabledRes = await proactive.tick(nowMs);
    expect(disabledRes).toBeNull();
    await proactive.flush();
  });

  it('propagates SSOT sensitivePatterns to ScreenVisionController and afk/sceneRules to ProactiveEngine', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    const engine = new DesktopContextEngine({
      dir: join(dir, 'context'),
      sensors: makeFakeSensors({ fg: { title: 'MyCustomApp - SecretDoc', processName: 'custom.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' } }),
    });
    const transport: ScreenVisionTransport = {
      captureScreenshot: vi.fn(async () => ({ ok: true, jpegBase64: Buffer.from([1]).toString('base64'), width: 100, height: 100 })),
      configureRecorder: vi.fn(),
      captureClip: vi.fn(async () => ({ ok: false })),
      dispose: vi.fn(),
    };
    const vision = new ScreenVisionController(join(dir, 'vision'), transport, {
      getSensitivePatterns: () => engine.policy.getConfig().sensitivePatterns,
    });
    vision.updateConfig({ screenVisionEnabled: true });

    const fg = { title: 'MyCustomApp - SecretDoc', processName: 'custom.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
    expect((await vision.captureScreen(fg, false)).ok).toBe(true);
    expect(vision.getStatus().policyManagedExternally).toBe(true);

    // Update SSOT sensitivePatterns without touching vision_config.json
    engine.policy.update({ sensitivePatterns: ['secretdoc'] });
    const blocked = await vision.captureScreen(fg, false);
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('secretdoc');
    expect(vision.getStatus().sensitivePatternCount).toBe(1);

    // Verify classifyScene reads SSOT afk policy & sceneRules
    const input = {
      idleMs: 120_000, // 2 minutes
      keyboardMouseIdleMs: 120_000,
      gamepadIdleMs: null,
      gamepadActive: false,
      intensity: 'idle' as const,
      activeTicksInWindow: 0,
      windowSec: 30,
    };
    const proactive = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeTestGuardrails().guardrails,
      client: makeFakeClient(),
      getAfkPolicy: () => ({
        afkDeferEnabled: engine.policy.getConfig().afkDeferEnabled,
        afkMinutes: engine.policy.getConfig().afkMinutes,
      }),
      getSceneRules: () => engine.policy.getConfig().sceneRules,
      readForegroundWindow: () => fg,
      readInputActivity: () => input,
      deliverCandidate: async () => ({ ok: false, reasonCode: 'delivery_failed' }),
    });
    expect(classifyScene({
      windowInfo: fg,
      input,
      afkDeferEnabled: engine.policy.getConfig().afkDeferEnabled,
      afkMinutes: engine.policy.getConfig().afkMinutes,
      privacyMode: false,
      focusLock: null,
      rules: engine.policy.getConfig().sceneRules,
    }).scene).toBe('casual');

    engine.policy.update({ afkDeferEnabled: true, afkMinutes: 1 });
    expect(classifyScene({
      windowInfo: fg,
      input,
      afkDeferEnabled: engine.policy.getConfig().afkDeferEnabled,
      afkMinutes: engine.policy.getConfig().afkMinutes,
      privacyMode: false,
      focusLock: null,
      rules: engine.policy.getConfig().sceneRules,
    }).scene).toBe('away');

    engine.policy.update({
      afkDeferEnabled: false,
      sceneRules: [{ id: 'r1', pattern: 'custom.exe', mode: 'deep_work' }],
    });
    const assessed = classifyScene({
      windowInfo: fg,
      input,
      afkDeferEnabled: engine.policy.getConfig().afkDeferEnabled,
      afkMinutes: engine.policy.getConfig().afkMinutes,
      privacyMode: false,
      focusLock: null,
      rules: engine.policy.getConfig().sceneRules,
    });
    expect(assessed.scene).toBe('deep_work');
    expect(assessed.source).toBe('user_rule');
    expect(proactive.getStatus().currentScene.scene).toBe('deep_work');

    vision.stop();
    await vision.flush();
    await proactive.flush();
    await engine.flush();
  });

  it('prevents raw browser titles leaking when trackBrowserTitles is false (P1-1)', async () => {
    const { world, engine, host, pushed, sensorState, advanceMs } = setup({
      fg: {
        title: 'Private Medical Article - Google Chrome',
        processName: 'chrome.exe',
        processPath: 'C:\\Chrome\\chrome.exe',
        fullscreen: false,
        fullscreenKind: 'none',
      },
    });
    engine.policy.update({ trackBrowserTitles: false, minDwellSec: 2 });
    await world.start(host);
    try {
      engine.watches.createWatch({
        kind: 'window_focus',
        origin: 'self_initiated',
        match: { titlePattern: 'medical' },
        reason: 'Should never match when browser titles are disabled',
      }, engine.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));

      advanceMs(3000);
      sensorState.fg = {
        title: 'Another Medical Page - Google Chrome',
        processName: 'chrome.exe',
        processPath: 'C:\\Chrome\\chrome.exe',
        fullscreen: false,
        fullscreenKind: 'none',
      };
      engine.tick();
      expect(pushed).toHaveLength(0);

      const snap = engine.getSnapshot();
      expect(snap.scene.title).toBeNull();
      const ctxText = world.dc.formatForegroundBlock();
      expect(ctxText).toContain('Chrome');
      expect(ctxText).not.toContain('Medical');

      const tlTool = world.tools().find((t) => t.name === 'desktop_get_timeline')!;
      const tlOut = String(await tlTool.handler({}, {} as never));
      expect(tlOut).toContain('Chrome');
      expect(tlOut).not.toContain('Medical');
    } finally {
      await world.stop();
      await engine.flush();
    }
  });

  it('blocks transition triggers while isVoiceActive() is true', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    let nowMs = Date.parse('2026-12-19T14:00:00');
    let voiceActive = false;
    const delivered: string[] = [];
    const proactive = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeTestGuardrails().guardrails,
      client: makeFakeClient(),
      now: () => nowMs,
      canDeliver: () => true,
      isVoiceActive: () => voiceActive,
      readForegroundWindow: () => ({ title: 'Desktop', processName: 'explorer.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }),
      readInputActivity: () => ({
        idleMs: 200,
        keyboardMouseIdleMs: 200,
        gamepadIdleMs: null,
        gamepadActive: false,
        intensity: 'low',
        activeTicksInWindow: 1,
        windowSec: 30,
      }),
      deliverCandidate: async (cand: ProactiveCandidate) => {
        delivered.push(cand.topicKey);
        return { ok: true, reasonCode: 'delivered', topicKey: cand.topicKey };
      },
    });
    await proactive.saveConfig({ enabled: true, startupGreeting: false, transitionTriggersEnabled: true });
    nowMs += 20 * 60_000;
    const ev = {
      kind: 'returned_from_away' as const,
      at: nowMs,
      summary: '用户离席约 15 分钟后刚刚回到电脑前',
      durationMinutes: 15,
      fromScene: 'away' as const,
      toScene: 'casual' as const,
      processName: 'explorer.exe',
      title: 'Desktop',
    };

    proactive.notifyTransition(ev);
    const okRes = await proactive.tick(nowMs);
    expect(okRes?.ok).toBe(true);
    expect(delivered[0]).toContain('transition:returned_from_away');

    // Voice activity still blocks transition triggers
    nowMs += 3 * 3600_000;
    voiceActive = true;
    proactive.notifyTransition({ ...ev, at: nowMs });
    const blockedRes = await proactive.tick(nowMs);
    expect(blockedRes).toBeNull();
    await proactive.flush();
  });

  it('keeps once watches armed when delivery gates block firing (P1-3) and guards sensitive/privacy/mixed batches (P2)', async () => {
    let quiet = true;
    const { world, engine, host, pushed, sensorState, advanceMs } = setup({
      isQuietHours: () => quiet,
      fg: { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
      visible: [{ title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }],
    });
    engine.policy.update({ minDwellSec: 2 });
    await world.start(host);
    try {
      // 1. P1-3: once self_initiated watch must stay armed during quiet hours
      const wOnce = engine.watches.createWatch({
        kind: 'app_opened',
        origin: 'self_initiated',
        match: { processPattern: 'eldenring' },
        reason: 'Greet after quiet hours',
        once: true,
      }, engine.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));

      advanceMs(3000);
      sensorState.visible = [
        { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
        { title: 'ELDEN RING', processName: 'eldenring.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' },
      ];
      for (let i = 0; i < 5; i++) engine.tick();
      expect(pushed).toHaveLength(0);
      expect(engine.watches.listWatches(Date.parse('2026-12-19T14:01:00')).some((w) => w.id === wOnce.id)).toBe(true);

      // Once quiet hours end, closing & reopening eldenring fires and consumes it
      quiet = false;
      advanceMs(3000);
      sensorState.visible = [{ title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }];
      for (let i = 0; i < 5; i++) engine.tick();
      advanceMs(3000);
      sensorState.visible = [
        { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
        { title: 'ELDEN RING', processName: 'eldenring.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' },
      ];
      for (let i = 0; i < 5; i++) engine.tick();
      expect(pushed).toHaveLength(1);
      expect(engine.watches.listWatches(Date.parse('2026-12-19T14:02:00')).some((w) => w.id === wOnce.id)).toBe(false);

      // 2. P2-4 / Round-2 P1-1: switching to a sensitive window must NOT fire a user_requested scene_change watch,
      // record a fake "桌面" session, or emit long_focus_ended
      const transitions: string[] = [];
      engine.onTransition((tr) => transitions.push(tr.kind));
      engine.watches.createWatch({
        kind: 'scene_change',
        origin: 'user_requested',
        match: { fromScene: 'deep_work', scene: 'casual' },
        reason: 'Must not fire on 1Password',
      }, engine.policy.getConfig(), Date.parse('2026-12-19T14:05:00'));
      sensorState.fg = { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      advanceMs(2000);
      engine.tick();
      advanceMs(50 * 60_000);
      engine.tick();
      sensorState.fg = { title: 'Vault - 1Password', processName: '1password.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      advanceMs(2000);
      engine.tick();
      advanceMs(20_000);
      engine.tick();
      expect(pushed).toHaveLength(1);
      expect(transitions).toEqual([]);
      expect(engine.getSnapshot().recentSessions.some((s) => s.appLabel === '桌面')).toBe(false);

      // 3. P2-9: trackWindows: false hides recentSessions and timelineText
      engine.policy.update({ trackWindows: false });
      expect(engine.getSnapshot().recentSessions).toEqual([]);
      expect(engine.getSnapshot().timelineText).toBeNull();
    } finally {
      await world.stop();
      await engine.flush();
    }
    // 5. P2-8: after stop(), lastWindowInfo is cleared
    expect(engine.getSnapshot().scene.processName).toBeNull();
    expect(engine.getSnapshot().scene.title).toBeNull();
  });

  it('sanitizes sibling readers, fires tick-1 persisted watches, preserves dwellStartMs while blocked, and retroactively redacts timeline (Round 2)', async () => {
    // A. Round-2 P1-2: readSanitizedForegroundWindow & readSanitizedActivitySummary scrub sensitive & disabled browser titles
    const { engine: engA, sensorState: stA } = setup({
      fg: { title: 'Secret Salary - Excel', processName: 'excel.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    engA.policy.update({ sensitivePatterns: ['salary'], trackBrowserTitles: false });
    expect(engA.readSanitizedForegroundWindow(true).title).toBeNull();
    expect(engA.readSanitizedActivitySummary()).toBeNull();
    stA.fg = { title: 'Private Health - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    expect(engA.readSanitizedForegroundWindow(true).title).toBeNull();
    expect(engA.readSanitizedActivitySummary()).toBe('Chrome');

    // B. Round-2 P1-3: persisted once idle_for watch fires on tick 1 inside world.start()
    const dirB = makeTempDir();
    dirs.push(dirB);
    const nowB = Date.now();
    const ctxDirB = join(dirB, 'context');
    mkdirSync(ctxDirB, { recursive: true });
    writeFileSync(join(ctxDirB, 'watches.json'), JSON.stringify({
      version: 1,
      watches: [{
        id: 'w_tick1',
        kind: 'idle_for',
        origin: 'user_requested',
        match: { dwellSeconds: 60 },
        reason: 'Tick 1 reminder',
        once: true,
        attachScreenshot: false,
        cooldownSec: 60,
        createdAt: nowB - 10_000,
        expiresAt: nowB + 3_600_000,
        triggeredCount: 0,
        lastTriggeredAt: null,
      }],
    }), 'utf8');
    const sensorsB = makeFakeSensors({
      fg: { title: 'Desktop', processName: 'explorer.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
      input: { idleMs: 120_000 },
    });
    const gB = makeTestGuardrails().guardrails;
    const engB = new DesktopContextEngine({
      dir: ctxDirB,
      sensors: sensorsB,
      isPrivacyMode: () => gB.isPrivacyMode(),
      now: () => nowB,
    });
    const visB = new ScreenVisionController(join(dirB, 'vision'), {
      captureScreenshot: async () => ({ ok: false }),
      configureRecorder: () => {},
      captureClip: async () => ({ ok: false }),
      dispose: () => {},
    });
    const worldB = makeEnvRig({ deployDir: dirB, engine: engB, vision: visB, sensors: sensorsB, guardrails: gB, canDeliverWatch: () => true, reloadPrefix: async () => {} });
    const hostB = makeFakeHost();
    await worldB.start(hostB.host);
    try {
      expect(hostB.pushed).toHaveLength(1);
      expect((hostB.pushed[0]!.event.meta as { watchId?: string }).watchId).toBe('w_tick1');
      expect(engB.watches.listWatches()).toHaveLength(0);
    } finally {
      await worldB.stop();
    }

    // C. Round-2 P2-2: window_dwell preserves dwellStartMs while delivery gate blocks firing
    const { world: wC, engine: engC, host: hC, pushed: pC, advanceMs: advC } = setup({
      fg: { title: 'Editor', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    await wC.start(hC);
    try {
      engC.watches.createWatch({
        kind: 'window_dwell',
        origin: 'self_initiated',
        match: { processPattern: 'code', dwellSeconds: 10 },
        reason: 'Check in after coding',
        once: true,
      }, engC.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));
      engC.tick();
      wC.onRunPhase({ state: 'running', turn: 1 } as never);
      advC(12_000);
      engC.tick(); // dwell reached, but loopIdle === false -> must NOT reset dwellStartMs
      expect(pC).toHaveLength(0);
      wC.onRunPhase({ state: 'idle' } as never);
      advC(500);
      engC.tick(); // fires immediately without waiting another 10s
      expect(pC).toHaveLength(1);
    } finally {
      await wC.stop();
    }

    // D. Round-2 P2-4: turning off trackBrowserTitles or adding sensitivePatterns retroactively redacts timeline
    const { world: wD, engine: engD, host: hD, sensorState: stD, advanceMs: advD } = setup({
      fg: { title: 'SecretBank - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    engD.policy.update({ minDwellSec: 2, trackBrowserTitles: true });
    await wD.start(hD);
    try {
      advD(3000);
      engD.tick();
      stD.fg = { title: 'Payroll 2026.xlsx - Excel', processName: 'excel.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      advD(3000);
      engD.tick();
      advD(3000);
      engD.tick();
      expect(engD.getSnapshot().timelineText).toContain('SecretBank');
      expect(engD.getSnapshot().timelineText).toContain('Payroll');

      engD.policy.update({ trackBrowserTitles: false, sensitivePatterns: ['payroll'] });
      const redacted = engD.getSnapshot();
      expect(redacted.timelineText).not.toContain('SecretBank');
      expect(redacted.timelineText).not.toContain('Payroll');
      expect(redacted.recentSessions.some((s) => s.processName === 'excel.exe')).toBe(false);
    } finally {
      await wD.stop();
    }
  });

  it('counts DailyAppStat.sessions, resets dwell/idle during cooldown, keeps watches alive when trackWindows is off, clears privacy baselines, and handles loadBlocked cancel (Round 3)', async () => {
    // A. Round-3 P1-1: DailyAppStat.sessions increments to 1 then 2
    const { world: wA, engine: engA, host: hA, sensorState: stA, advanceMs: advA } = setup({
      fg: { title: 'a.ts - VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    engA.policy.update({ minDwellSec: 2 });
    await wA.start(hA);
    try {
      advA(3000); engA.tick();
      advA(3000); engA.tick();
      expect(engA.getSnapshot().todayStats?.apps['code.exe']?.sessions).toBe(1);
      stA.fg = { title: 'b.ts - VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      advA(3000); engA.tick();
      advA(3000); engA.tick();
      expect(engA.getSnapshot().todayStats?.apps['code.exe']?.sessions).toBe(2);
    } finally {
      await wA.stop();
    }

    // B. Round-3 P1-2: cooldown must NOT skip resetting dwellStartMs or idleFired
    const { world: wB, engine: engB, host: hB, pushed: pB, sensorState: stB, advanceMs: advB } = setup({
      fg: { title: 'Docs', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    engB.policy.update({ watchCooldownSec: 60 });
    await wB.start(hB);
    try {
      // Trigger one self_initiated watch to activate global cooldown
      engB.watches.createWatch({
        kind: 'window_focus',
        origin: 'self_initiated',
        match: { processPattern: 'notepad' },
        reason: 'Trigger cooldown',
      }, engB.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));
      engB.watches.createWatch({
        kind: 'window_dwell',
        origin: 'self_initiated',
        match: { processPattern: 'chrome', dwellSeconds: 30 },
        reason: 'Dwell watch',
      }, engB.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));
      engB.tick(); // starts dwellStartMs for chrome
      stB.fg = { title: 'Note', processName: 'notepad.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      advB(10_000);
      engB.tick(); // fires notepad watch (global cooldown starts) AND must reset chrome dwellStartMs
      expect(pB).toHaveLength(1);
      advB(70_000); // cooldown expired
      stB.fg = { title: 'Docs', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      engB.tick(); // only 0s on chrome -> must NOT false-fire
      expect(pB).toHaveLength(1);
      advB(31_000);
      engB.tick(); // now genuinely 31s on chrome -> fires!
      expect(pB).toHaveLength(2);
    } finally {
      await wB.stop();
    }

    // Repeating idle_for resets idleFired when user returns during cooldown
    const { world: wI, engine: engI, host: hI, pushed: pI, sensorState: stI, advanceMs: advI } = setup({
      fg: { title: 'Desktop', processName: 'explorer.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    engI.policy.update({ watchCooldownSec: 60 });
    await wI.start(hI);
    try {
      engI.watches.createWatch({
        kind: 'idle_for',
        origin: 'user_requested',
        match: { dwellSeconds: 30 },
        reason: 'Repeat idle',
        once: false,
        cooldownSec: 120,
      }, engI.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));
      stI.input = { idleMs: 35_000, keyboardMouseIdleMs: 35_000 };
      advI(5_000);
      engI.tick(); // fires #1
      expect(pI).toHaveLength(1);
      // User returns during cooldown
      stI.input = { idleMs: 1_000, keyboardMouseIdleMs: 1_000 };
      advI(10_000);
      engI.tick();
      // User goes idle again past cooldown
      stI.input = { idleMs: 40_000, keyboardMouseIdleMs: 40_000 };
      advI(130_000);
      engI.tick(); // fires #2
      expect(pI).toHaveLength(2);
    } finally {
      await wI.stop();
    }

    // C. Round-3 P2-1: trackWindows: false still delivers app_opened watch while keeping timeline empty
    const { world: wT, engine: engT, host: hT, pushed: pT, sensorState: stT, advanceMs: advT } = setup({
      fg: { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
      visible: [{ title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }],
    });
    engT.policy.update({ trackWindows: false, watchesEnabled: true, minDwellSec: 2 });
    await wT.start(hT);
    try {
      engT.watches.createWatch({
        kind: 'app_opened',
        origin: 'user_requested',
        match: { processPattern: 'steam' },
        reason: 'Notify on Steam',
      }, engT.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));
      stT.visible = [
        { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
        { title: 'Steam', processName: 'steam.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
      ];
      for (let i = 0; i < 5; i++) { advT(1000); engT.tick(); }
      expect(pT).toHaveLength(1);
      expect(engT.getSnapshot().recentSessions).toEqual([]);
    } finally {
      await wT.stop();
    }

    // D. Round-3 P2-2: privacyMode clears prevScene & prevIdleMs so exiting does NOT false-fire scene_change / user_return
    const { world: wP, engine: engP, guardCfg: gCfgP, host: hP, pushed: pP, sensorState: stP, advanceMs: advP } = setup({
      fg: { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    await wP.start(hP);
    try {
      engP.watches.createWatch({
        kind: 'scene_change',
        origin: 'user_requested',
        match: { fromScene: 'deep_work', scene: 'casual' },
        reason: 'No privacy leak',
      }, engP.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));
      engP.watches.createWatch({
        kind: 'user_return',
        origin: 'user_requested',
        match: { dwellSeconds: 60 },
        reason: 'No privacy return leak',
      }, engP.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));
      gCfgP.privacyMode = true;
      wP.onGuardrailsChanged();
      stP.fg = { title: 'Explorer', processName: 'explorer.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      stP.input = { idleMs: 120_000, keyboardMouseIdleMs: 120_000 };
      advP(10_000);
      engP.tick();
      stP.input = { idleMs: 500, keyboardMouseIdleMs: 500 };
      gCfgP.privacyMode = false;
      wP.onGuardrailsChanged();
      advP(1000);
      engP.tick();
      expect(pP).toHaveLength(0);
    } finally {
      await wP.stop();
    }

    // E. Round-3 P2-3: desktop_watch_cancel returns { failed: true } on loadBlocked instead of throwing uncaught
    const dirE = makeTempDir();
    dirs.push(dirE);
    const ctxDirE = join(dirE, 'context');
    mkdirSync(ctxDirE, { recursive: true });
    writeFileSync(join(ctxDirE, 'watches.json'), '{broken json', 'utf8');
    const sensorsE = makeFakeSensors({ fg: { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' } });
    const gE = makeTestGuardrails().guardrails;
    const engE = new DesktopContextEngine({
      dir: ctxDirE,
      sensors: sensorsE,
      isPrivacyMode: () => gE.isPrivacyMode(),
    });
    const visE = new ScreenVisionController(join(dirE, 'vision'), {
      captureScreenshot: async () => ({ ok: false }),
      configureRecorder: () => {},
      captureClip: async () => ({ ok: false }),
      dispose: () => {},
    });
    const wE = makeEnvRig({ deployDir: dirE, engine: engE, vision: visE, sensors: sensorsE, guardrails: gE, reloadPrefix: async () => {} });
    await wE.start(makeFakeHost().host);
    const cancelTool = wE.tools().find((t) => t.name === 'desktop_watch_cancel')!;
    const resE = await cancelTool.handler({ all: true }, {} as never);
    expect(resE).toMatchObject({ failed: true });
    await wE.stop();
  });

  it('prevents fake app_closed/app_opened on sensitive tab, clamps cross-midnight firstActiveAt, avoids stale transition procs, and enforces policyStore non-object loadBlocked (Round 4)', async () => {
    // A. Round-4 P2-2: switching an open browser tab to a sensitive title does NOT emit fake app_closed / app_opened
    const { world: wA, engine: engA, host: hA, sensorState: stA, advanceMs: advA } = setup({
      fg: { title: 'Bilibili - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
      visible: [{ title: 'Bilibili - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }],
    });
    const sensorEvs: string[] = [];
    engA.onSensorEvent((ev) => {
      if (ev.kind === 'app_opened' || ev.kind === 'app_closed') sensorEvs.push(ev.kind);
    });
    await wA.start(hA);
    try {
      stA.visible = [{ title: '1Password - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }];
      for (let i = 0; i < 5; i++) { advA(1000); engA.tick(); }
      stA.visible = [{ title: 'Bilibili - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }];
      for (let i = 0; i < 5; i++) { advA(1000); engA.tick(); }
      expect(sensorEvs).toEqual([]);
    } finally {
      await wA.stop();
    }

    // B. Round-4 P2-3: cross-midnight session clamps day.firstActiveAt to local start of day
    const dirB = makeTempDir();
    dirs.push(dirB);
    const startMs = new Date(2026, 11, 18, 23, 55, 0).getTime();
    const afterMidnight = new Date(2026, 11, 19, 0, 10, 0).getTime();
    const engB = new DesktopContextEngine({
      dir: join(dirB, 'context'),
      sensors: makeFakeSensors({ fg: { title: 'Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' } }),
      now: () => startMs,
    });
    engB.policy.update({ minDwellSec: 2 });
    engB.tick(startMs);
    engB.tick(startMs + 3000);
    engB.tick(afterMidnight);
    const todayStats = engB.timeline.getTodayStats(afterMidnight);
    const dayStart = new Date(2026, 11, 19, 0, 0, 0).getTime();
    expect(todayStats?.firstActiveAt).toBe(dayStart);
    await engB.flush();

    // C. Round-4 P2-10: non-object top-level context_config.json sets loadBlocked = true
    const dirC = makeTempDir();
    dirs.push(dirC);
    const ctxDirC = join(dirC, 'context');
    mkdirSync(ctxDirC, { recursive: true });
    writeFileSync(join(ctxDirC, 'context_config.json'), '[]', 'utf8');
    const engC = new DesktopContextEngine({
      dir: ctxDirC,
      sensors: makeFakeSensors({ fg: { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' } }),
    });
    expect(engC.policy.isLoadBlocked()).toBe(true);
    await expect(engC.policy.save({ enabled: false })).rejects.toThrow();

    // D. Round-4 P2-9: disabled environment context blocks context/watch tools
    const { world: wD, engine: engD } = setup();
    engD.policy.update({ enabled: false });
    expect(wD.tools().map((t) => t.name)).not.toContain('desktop_watch_add');
    expect(wD.tools().map((t) => t.name)).not.toContain('desktop_get_timeline');
    await engD.flush();
  });

  it('prevents duplicate transition backoff, re-checks sensitivePatterns on deferred render, and updates scene on away under sensitive window (Round 5)', async () => {
    // A. Round-5 P2-1: duplicate transition returns no_candidate without setting global nextAttemptAt backoff
    const dirA = makeTempDir();
    dirs.push(dirA);
    let nowMs = Date.parse('2026-12-19T14:00:00');
    const proactive = new ProactiveEngine({
      dir: join(dirA, 'proactive'),
      guardrails: makeTestGuardrails().guardrails,
      client: makeFakeClient(),
      now: () => nowMs,
      canDeliver: () => true,
      readForegroundWindow: () => ({ title: 'Desktop', processName: 'explorer.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }),
      readInputActivity: () => ({ idleMs: 10_000, keyboardMouseIdleMs: 10_000, gamepadIdleMs: null, gamepadActive: false, intensity: 'low', activeTicksInWindow: 1, windowSec: 30 }),
      deliverCandidate: async (cand: ProactiveCandidate) => ({ ok: true, reasonCode: 'delivered', topicKey: cand.topicKey, text: '刚结束一段专注，要不要歇一会儿？' }),
    });
    await proactive.saveConfig({ enabled: true, startupGreeting: false, transitionTriggersEnabled: true, rule: { intervalMinutes: 120 } });
    nowMs += 20 * 60_000;
    const ev = {
      kind: 'long_focus_ended' as const,
      at: nowMs,
      summary: '连续专注结束',
      durationMinutes: 60,
      fromScene: 'deep_work' as const,
      toScene: 'casual' as const,
      processName: 'code.exe',
      title: 'Editor',
    };
    proactive.notifyTransition(ev);
    expect((await proactive.tick(nowMs))?.ok).toBe(true);
    nowMs += 5 * 60_000;
    proactive.notifyTransition(ev);
    const dupRes = await proactive.tick(nowMs);
    expect(dupRes).toBeNull();
    await proactive.flush();

    // B. Round-5 P2-2: newly added sensitivePatterns suppress already-queued deferred watch render()
    const { world: wB, engine: engB, host: hB, pushed: pB } = setup({
      fg: { title: '工资表.txt - Notepad', processName: 'notepad.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    await wB.start(hB);
    try {
      const w = engB.watches.createWatch({
        kind: 'window_focus',
        origin: 'user_requested',
        match: { processPattern: 'notepad' },
        reason: 'Watch notepad',
      }, engB.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));
      wB.handleWatchTrigger({
        watch: w,
        at: Date.now(),
        summary: '当前窗口切换到：notepad.exe · 工资表.txt',
        attachScreenshot: false,
        windowInfo: { title: '工资表.txt - Notepad', processName: 'notepad.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
        scene: 'casual',
      });
      expect(pB).toHaveLength(1);
      engB.policy.update({ sensitivePatterns: ['工资表'] });
      expect((pB[0]!.event.render as () => string | null)()).toBeNull();
    } finally {
      await wB.stop();
    }

    // C. Round-5 P2-3: going AFK while a sensitive window is focused updates prevScene to 'away'
    const { world: wC, engine: engC, host: hC, pushed: pC, sensorState: stC, advanceMs: advC } = setup({
      fg: { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    engC.policy.update({ afkDeferEnabled: true, afkMinutes: 1 });
    await wC.start(hC);
    try {
      engC.watches.createWatch({
        kind: 'scene_change',
        origin: 'user_requested',
        match: { fromScene: 'deep_work', scene: 'casual' },
        reason: 'Must not fire after AFK on sensitive window',
      }, engC.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));
      stC.fg = { title: 'Vault - 1Password', processName: '1password.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      stC.input = { idleMs: 120_000, keyboardMouseIdleMs: 120_000 };
      advC(120_000);
      engC.tick(); // enters 'away' even while sensitive window is focused
      stC.fg = { title: 'Desktop', processName: 'explorer.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      stC.input = { idleMs: 500, keyboardMouseIdleMs: 500 };
      advC(1000);
      engC.tick(); // away -> casual, NOT deep_work -> casual
      expect(pC).toHaveLength(0);
    } finally {
      await wC.stop();
    }
  });

  it('redacts and suppresses deferred watch render() using eventWindowInfo when policy tightens after app_opened (P1-1)', async () => {
    const { world, engine, host, pushed } = setup({
      fg: { title: 'main.ts - VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
    });
    await world.start(host);
    try {
      const w = engine.watches.createWatch({
        kind: 'app_opened',
        origin: 'user_requested',
        match: { processPattern: 'chrome' },
        reason: 'Watch browser open',
      }, engine.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));

      world.handleWatchTrigger({
        watch: w,
        at: Date.now(),
        summary: '检测到打开了：chrome.exe · SecretTab - Google Chrome',
        attachScreenshot: false,
        windowInfo: { title: 'main.ts - VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
        eventWindowInfo: { processName: 'chrome.exe', title: 'SecretTab - Google Chrome' },
        scene: 'deep_work',
      });
      expect(pushed).toHaveLength(1);
      const render = pushed[0]!.event.render as () => string | null;

      // Tightening trackBrowserTitles hides the browser tab title from eventWindowInfo
      engine.policy.update({ trackBrowserTitles: false });
      const redacted = render();
      expect(redacted).not.toBeNull();
      expect(redacted).not.toContain('SecretTab');

      // Adding SecretTab to sensitivePatterns suppresses render() even though foreground is VS Code
      engine.policy.update({ trackBrowserTitles: true, sensitivePatterns: ['secrettab'] });
      expect(render()).toBeNull();
    } finally {
      await world.stop();
      await engine.flush();
    }
  });

  it('sanitizes cached browser title on app_closed after trackBrowserTitles turns false (P1-D)', async () => {
    const { world, engine, host, pushed, sensorState, advanceMs } = setup({
      fg: { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
      visible: [
        { title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
        { title: 'Secret Topic - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' },
      ],
    });
    const closedEvents: Array<{ processName: string | null; title: string | null }> = [];
    engine.onSensorEvent((ev) => {
      if (ev.kind === 'app_closed') closedEvents.push({ processName: ev.processName, title: ev.title });
    });
    await world.start(host);
    try {
      engine.watches.createWatch({
        kind: 'app_closed',
        origin: 'user_requested',
        match: { titlePattern: 'Secret Topic' },
        reason: 'Must not fire when browser titles are off',
      }, engine.policy.getConfig(), Date.parse('2026-12-19T14:00:00'));

      // Disable browser title tracking, then close Chrome
      engine.policy.update({ trackBrowserTitles: false });
      sensorState.visible = [{ title: 'VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }];
      for (let i = 0; i < 5; i++) { advanceMs(1000); engine.tick(); }

      expect(closedEvents).toHaveLength(1);
      expect(closedEvents[0]!.processName).toBe('chrome.exe');
      expect(closedEvents[0]!.title).toBeNull();
      expect(pushed).toHaveLength(0);
    } finally {
      await world.stop();
      await engine.flush();
    }
  });

  it('archives periodic screenshots to disk, enforces eviction & retroactive privacy, serves look_screen_archive, and exposes permanent+delayed watch params', async () => {
    const dir = makeTempDir('coo-snap-test-');
    dirs.push(dir);
    const snapDir = join(dir, 'context', 'snapshots');
    const archive = new ScreenSnapshotArchive(snapDir);
    let now = Date.now() - 10 * 60_000;
    const sensorState: { fg: ForegroundWindowInfo; input: { idleMs: number } } = {
      fg: { title: 'Boss Arena - Game', processName: 'game.exe', processPath: null, fullscreen: true, fullscreenKind: 'borderless' },
      input: { idleMs: 500 },
    };
    const sensors = makeFakeSensors(sensorState);
    const { guardrails, cfg: gCfg } = makeTestGuardrails({ privacyMode: false });
    const engine = new DesktopContextEngine({ dir: join(dir, 'context'), sensors, isPrivacyMode: () => guardrails.isPrivacyMode(), now: () => now });
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]).toString('base64');
    const vision = new ScreenVisionController(join(dir, 'vision'), {
      captureScreenshot: async () => ({ ok: true, jpegBase64: fakeJpeg, width: 1280, height: 720 }),
      configureRecorder: () => {},
      captureClip: async () => ({ ok: false }),
      dispose: () => {},
    }, { getSensitivePatterns: () => engine.policy.getConfig().sensitivePatterns });
    let prefixReloads = 0;
    const pushedWatchEvents: Array<{ render: () => string | null }> = [];
    const world = makeEnvRig({
      deployDir: dir,
      engine,
      vision,
      snapshots: archive,
      sensors,
      guardrails,
      canDeliverWatch: () => true,
      reloadPrefix: async () => { prefixReloads += 1; },
    });
    const host = {
      pushDeferred: (ev: { render: () => string | null }) => { pushedWatchEvents.push(ev); },
      modelFacts: { accepts: () => true },
    } as unknown as WorldHost;

    await world.start(host);
    try {
      await vision.saveConfig({ screenVisionEnabled: false, rollingVideoEnabled: false, snapshotArchiveEnabled: true, snapshotIntervalSec: 30, snapshotMaxCount: 10 });
      expect(world.tools().some((t) => t.name === 'look_screen_archive')).toBe(true);
      const envVars = world.envPromptVars()!;
      expect(envVars['vision.section']).toContain('look_screen_archive');
      expect(envVars['desktop.section']).toContain('permanent: true');
      expect(envVars['desktop.section']).toContain('delaySeconds');
      expect(envVars['vision.section']).not.toContain('look_screen`');

      // Per-toggle omission & reloadPrefix checks via webUi RPC
      const invokeDc = world.webUi().invoke!;
      const invokeVis = world.visionWebUi().invoke!;
      const reloadsBefore = prefixReloads;
      await invokeVis('screen-vision', 'save', [{ screenVisionEnabled: true, rollingVideoEnabled: false }]);
      expect(prefixReloads).toBe(reloadsBefore + 1);
      const shotOnly = world.envPromptVars()!;
      expect(shotOnly['vision.section']).toContain('look_screen');
      expect(shotOnly['vision.section']).not.toContain('look_recent_video');

      await invokeVis('screen-vision', 'save', [{ screenVisionEnabled: false, rollingVideoEnabled: true }]);
      expect(prefixReloads).toBe(reloadsBefore + 2);
      const videoOnly = world.envPromptVars()!;
      expect(videoOnly['vision.section']).toContain('look_recent_video');
      expect(videoOnly['vision.section']).not.toContain('look_screen`');
      await invokeVis('screen-vision', 'save', [{ screenVisionEnabled: false, rollingVideoEnabled: false, snapshotArchiveEnabled: true }]);
      await invokeDc('desktop-context', 'save', [{ watchesEnabled: true }]);

      const reloadsBeforePolicy = prefixReloads;
      await invokeDc('desktop-context', 'save', [{
        trackWindows: false,
        allowSelfInitiatedWatches: false,
        maxPermanentWatches: 0,
      }]);
      expect(prefixReloads).toBe(reloadsBeforePolicy + 1);
      await invokeDc('desktop-context', 'save', [{ watchesEnabled: false }]);
      expect(prefixReloads).toBe(reloadsBeforePolicy + 2);
      expect(world.envPromptVars()!['desktop.section']).not.toContain('desktop_watch_add');

      await invokeDc('desktop-context', 'save', [{
        trackWindows: true,
        watchesEnabled: true,
        allowSelfInitiatedWatches: true,
        maxPermanentWatches: 3,
      }]);
      expect(world.envPromptVars()!['desktop.section']).toContain('permanent: true');

      const added = await world.tools().find((t) => t.name === 'desktop_watch_add')!.handler(
        { kind: 'app_opened', processPattern: 'code.exe', origin: 'user_requested', reason: 'test override' },
        {} as never,
      );
      expect(String(added)).toContain('Watch created:');
      sensorState.fg = { title: 'a.ts - VS Code', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      now += 3_000;
      for (let i = 0; i < 5; i++) engine.tick();
      expect(pushedWatchEvents.length).toBeGreaterThan(0);
      expect(pushedWatchEvents.at(-1)!.render()).toContain('test override');

      // Privacy toggle triggers reloadPrefix and returns null
      const reloadsBeforePriv = prefixReloads;
      gCfg.privacyMode = true;
      world.onGuardrailsChanged();
      expect(prefixReloads).toBeGreaterThanOrEqual(reloadsBeforePriv + 1);
      expect(world.envPromptVars()).toBeNull();
      gCfg.privacyMode = false;
      const reloadsBeforeUnpriv = prefixReloads;
      world.onGuardrailsChanged();
      expect(prefixReloads).toBeGreaterThanOrEqual(reloadsBeforeUnpriv + 1);
      pushedWatchEvents.length = 0;
      sensorState.fg = { title: 'Boss Arena - Game', processName: 'game.exe', processPath: null, fullscreen: true, fullscreenKind: 'borderless' };

      // Capture 1st snapshot
      expect(await world.maybeCaptureArchiveSnapshot(now)).toBe(true);
      // Within interval -> skipped
      expect(await world.maybeCaptureArchiveSnapshot(now + 10_000)).toBe(false);
      // AFK -> skipped
      sensorState.input.idleMs = 20 * 60_000;
      expect(await world.maybeCaptureArchiveSnapshot(now + 60_000)).toBe(false);
      sensorState.input.idleMs = 500;
      // Privacy -> skipped
      gCfg.privacyMode = true;
      expect(await world.maybeCaptureArchiveSnapshot(now + 60_000)).toBe(false);
      gCfg.privacyMode = false;

      // Capture a browser snapshot and sensitive snapshot
      now += 60_000;
      sensorState.fg = { title: 'Docs - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      expect(await world.maybeCaptureArchiveSnapshot(now)).toBe(true);
      now += 60_000;
      sensorState.fg = { title: 'SecretBank Login', processName: 'bank.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      expect(await world.maybeCaptureArchiveSnapshot(now)).toBe(true);

      // Query via look_screen_archive (list + frames + single frameId)
      const archiveTool = world.tools().find((t) => t.name === 'look_screen_archive')!;
      const listText = await archiveTool.handler({ mode: 'list', processPattern: 'game' }, {} as never) as string;
      expect(listText).toContain('game.exe');
      expect(listText).not.toContain('chrome.exe');

      const framesRes = await archiveTool.handler({ mode: 'frames', maxFrames: 2 }, {} as never) as { text: string; blobs?: BlobInput[] };
      expect(framesRes.blobs).toHaveLength(2);
      const firstBlob = framesRes.blobs![0]!;
      expect('mime' in firstBlob && firstBlob.mime).toBe('image/jpeg');

      // Retroactive sensitivePatterns hides bank.exe from archive queries
      engine.policy.update({ sensitivePatterns: ['secretbank'] });
      const afterSens = await archiveTool.handler({ mode: 'list', processPattern: 'bank' }, {} as never) as string;
      expect(afterSens).toContain('No archived screenshots matched');

      // Retroactive trackBrowserTitles=false scrubs Chrome page title
      engine.policy.update({ trackBrowserTitles: false });
      const chromeList = await archiveTool.handler({ mode: 'list', processPattern: 'chrome' }, {} as never) as string;
      expect(chromeList).not.toContain('Docs');

      // Invalid startTime returns explicit error instead of widening filter
      const badTime = await archiveTool.handler({ mode: 'list', startTime: '25:00' }, {} as never) as { failed?: boolean; text?: string };
      expect(badTime.failed).toBe(true);

      // null/empty snapshotMaxCount preserves existing value instead of clamping to 10
      const savedNull = await vision.saveConfig({ snapshotMaxCount: null as unknown as number });
      expect(savedNull.config.snapshotMaxCount).toBe(10);
      await vision.saveConfig({ snapshotMaxCount: 50 });
      expect((await vision.saveConfig({ snapshotMaxCount: '' as unknown as number })).config.snapshotMaxCount).toBe(50);

      // desktop_watch_add accepts permanent + delaySeconds
      const addTool = world.tools().find((t) => t.name === 'desktop_watch_add')!;
      const addRes = await addTool.handler({
        kind: 'app_opened',
        origin: 'self_initiated',
        processPattern: 'game.exe',
        permanent: true,
        delaySeconds: 25,
        reason: 'User loves this game',
      }, {} as never) as string;
      expect(addRes).toContain('permanent');
      expect(addRes).toContain('delay=25s');

      // Eviction cap & reload persistence
      for (let i = 0; i < 12; i++) {
        await archive.append({
          ts: now + (i + 1) * 1000,
          width: 1280,
          height: 720,
          processName: 'game.exe',
          title: `Frame ${i}`,
          browserPageTitle: null,
          appLabel: 'game.exe',
          scene: 'entertainment_game',
        }, Buffer.from([0xff, 0xd8, i]), 10);
      }
      expect(archive.getStats().count).toBe(10);
      await archive.flush();
      const reloaded = new ScreenSnapshotArchive(snapDir);
      expect(reloaded.getStats().count).toBe(10);

      // clearSnapshots RPC removes all files and resets stats on disk
      const cleared = await world.visionWebUi().invoke!('screen-vision', 'clearSnapshots', []) as { snapshots: { count: number } };
      expect(cleared.snapshots.count).toBe(0);
      expect(new ScreenSnapshotArchive(snapDir).query()).toHaveLength(0);
    } finally {
      await world.stop();
      await engine.flush();
      await vision.flush();
    }
  });

  it('anchors look_recent_video to user speech start by default, pins/clears freeze bookmarks, and honors explicit secondsAgo', async () => {
    const dir = makeTempDir('coo-anchor-test-');
    dirs.push(dir);
    const sensorState: { fg: ForegroundWindowInfo; input: { idleMs: number } } = {
      fg: { title: 'Dungeon Level 3', processName: 'game.exe', processPath: null, fullscreen: true, fullscreenKind: 'borderless' },
      input: { idleMs: 200 },
    };
    const sensors = makeFakeSensors(sensorState);
    const { guardrails, cfg: gCfg } = makeTestGuardrails({ privacyMode: false });
    const engine = new DesktopContextEngine({ dir: join(dir, 'context'), sensors, isPrivacyMode: () => guardrails.isPrivacyMode() });
    const capturedCalls: Array<{ targetEndAt?: number; bookmarkId?: string }> = [];
    const bookmarkOps: Array<{ action: string; id?: string; anchorAt?: number }> = [];
    const fakeVideo = Buffer.from('WEBM').toString('base64');
    const vision = new ScreenVisionController(join(dir, 'vision'), {
      captureScreenshot: async () => ({ ok: false }),
      configureRecorder: () => {},
      captureClip: async (o) => {
        capturedCalls.push({ targetEndAt: o.targetEndAt, bookmarkId: o.bookmarkId });
        const ref = o.targetEndAt ?? Date.now();
        return {
          ok: true,
          videoBase64: fakeVideo,
          videoMime: 'video/webm',
          durationSec: 15,
          clipStartAt: ref - 15_000,
          clipEndAt: ref,
          historySpanSec: 60,
        };
      },
      pinBookmark: (b) => { bookmarkOps.push({ action: 'pin', id: b.id, anchorAt: b.anchorAt }); },
      clearBookmark: (id) => { bookmarkOps.push({ action: 'clear', id }); },
      dispose: () => {},
    }, { getSensitivePatterns: () => engine.policy.getConfig().sensitivePatterns });
    let prefixReloads = 0;
    const world = makeEnvRig({
      deployDir: dir,
      engine,
      vision,
      sensors,
      guardrails,
      canDeliverWatch: () => true,
      reloadPrefix: async () => { prefixReloads += 1; },
    });
    const host = {
      pushDeferred: () => {},
      modelFacts: { accepts: (m: string) => m === 'video/webm' || m === 'image/jpeg' },
    } as unknown as WorldHost;

    await world.start(host);
    try {
      await vision.saveConfig({ rollingVideoEnabled: true, videoDurationSec: 15, videoRetentionSec: 60 });
      const invokeVis = world.visionWebUi().invoke!;
      const reloadsBefore = prefixReloads;
      await invokeVis('screen-vision', 'save', [{ videoRetentionSec: 90 }]);
      expect(prefixReloads).toBe(reloadsBefore + 1);
      expect(world.envPromptVars()!['vision.section']).toContain('90s');

      // Simulate user starting to complain via voice 18s ago, then ASR delivers desktop-pet.speech
      const speechStart = Date.now() - 18_000;
      world.markUserSpeechStart(speechStart);
      expect(bookmarkOps.at(-1)).toMatchObject({ action: 'pin', anchorAt: speechStart });
      expect(bookmarkOps.at(-1)!.id).toMatch(/^speech_/);

      await world.handleDelivery([{
        cursor: 1,
        type: 'desktop-pet.speech',
        ts: new Date(Date.now() - 12_000).toISOString(),
        source: 'desktop-pet.voice',
        origin: 'internal',
        text: '机关怎么没反应？',
      }], () => {});
      expect(bookmarkOps.at(-1)).toMatchObject({ action: 'pin', anchorAt: speechStart });
      expect(bookmarkOps.at(-1)!.id).toMatch(/^turn_/);

      const videoTool = world.tools().find((t) => t.name === 'look_recent_video')!;

      // 1. Default (no args) anchors to speechStart and passes turn bookmarkId
      const defRes = await videoTool.handler({}, {} as never) as { text: string };
      expect(capturedCalls[0]!.bookmarkId).toBe(bookmarkOps.at(-1)!.id);
      expect(Math.abs((capturedCalls[0]!.targetEndAt ?? 0) - speechStart)).toBeLessThan(1_000);
      expect(defRes.text).toContain('近期屏幕回放');

      // 2. Explicit secondsAgo: 0 queries live edge
      const beforeLive = Date.now();
      await videoTool.handler({ secondsAgo: 0 }, {} as never);
      expect(capturedCalls[1]!.bookmarkId).toBeUndefined();
      expect(capturedCalls[1]!.targetEndAt).toBeGreaterThanOrEqual(beforeLive);

      // 3. Explicit secondsAgo: 35 requests 35s ago
      const beforeBack = Date.now();
      const backRes = await videoTool.handler({ secondsAgo: 35 }, {} as never) as { text: string };
      expect(capturedCalls[2]!.bookmarkId).toBeUndefined();
      expect(Math.abs((capturedCalls[2]!.targetEndAt ?? 0) - (beforeBack - 35_000))).toBeLessThan(1_000);
      expect(backRes.text).toContain('回溯至约 35 秒前');

      // 4. Turn returning to idle clears turn anchor & bookmark
      world.onRunPhase({ state: 'running' } as never);
      world.onRunPhase({ state: 'idle' } as never);
      expect(bookmarkOps.at(-1)?.action).toBe('clear');
      await videoTool.handler({}, {} as never);
      expect(capturedCalls[3]!.targetEndAt).toBeUndefined();

      // 5. Typed message after a cancelled voice trigger supersedes stale pendingSpeechStarts
      const cancelledStart = Date.now() - 25_000;
      world.markUserSpeechStart(cancelledStart);
      const typedTs = Date.now() - 2_000;
      await world.handleDelivery([{
        cursor: 2,
        type: 'desktop-pet.message',
        ts: new Date(typedTs).toISOString(),
        source: 'desktop-pet.chat',
        origin: 'internal',
        text: '你好呀',
      }], () => {});
      expect(Math.abs((bookmarkOps.at(-1)?.anchorAt ?? 0) - typedTs)).toBeLessThan(1_000);
      // Subsequent speech delivery without markUserSpeechStart must NOT reuse cancelledStart
      const nextSpeechTs = Date.now() - 1_000;
      await world.handleDelivery([{
        cursor: 3,
        type: 'desktop-pet.speech',
        ts: new Date(nextSpeechTs).toISOString(),
        source: 'desktop-pet.voice',
        origin: 'internal',
        text: '看看画面',
      }], () => {});
      expect(Math.abs((bookmarkOps.at(-1)?.anchorAt ?? 0) - nextSpeechTs)).toBeLessThan(1_000);

      // 6. Overlapping voice utterances pair FIFO
      const utt1 = Date.now() - 20_000;
      const utt2 = Date.now() - 10_000;
      world.markUserSpeechStart(utt1);
      world.markUserSpeechStart(utt2);
      await world.handleDelivery([{
        cursor: 4,
        type: 'desktop-pet.speech',
        ts: new Date().toISOString(),
        source: 'desktop-pet.voice',
        origin: 'internal',
        text: '第一句',
      }], () => {});
      expect(bookmarkOps.at(-1)?.anchorAt).toBe(utt1);
      await world.handleDelivery([{
        cursor: 5,
        type: 'desktop-pet.speech',
        ts: new Date().toISOString(),
        source: 'desktop-pet.voice',
        origin: 'internal',
        text: '第二句',
      }], () => {});
      expect(bookmarkOps.at(-1)?.anchorAt).toBe(utt2);

      // 7. Follow-up markUserSpeechStart during active turn preserves active turn bookmark until idle;
      //    mid-turn non-user delivery (e.g. watch/timer) does NOT clear active turn bookmark.
      world.onRunPhase({ state: 'running' } as never);
      const activeTurnId = bookmarkOps.filter((b) => b.action === 'pin').at(-1)!.id;
      await world.handleDelivery([{
        cursor: 90,
        type: DESKTOP_WATCH_EVENT_TYPE,
        ts: new Date().toISOString(),
        source: 'environment',
        origin: 'internal',
        text: '[订阅触发]',
      }], () => {});
      expect(bookmarkOps.at(-1)?.id).toBe(activeTurnId);
      const followUp = Date.now() - 500;
      world.markUserSpeechStart(followUp);
      expect(bookmarkOps.filter((b) => b.action === 'pin').at(-1)!.id).toBe(activeTurnId);
      world.onRunPhase({ state: 'idle' } as never);
      expect(bookmarkOps.at(-1)).toMatchObject({ action: 'pin', anchorAt: followUp });
      expect(bookmarkOps.at(-1)!.id).toMatch(/^speech_/);

      // 8. Batched speech events drain matching FIFO count (non-vacuous with 2 distinct queued starts)
      await world.handleDelivery([
        { cursor: 5, type: 'desktop-pet.message', ts: new Date().toISOString(), source: 'desktop-pet.chat', origin: 'internal', text: 'reset' },
      ], () => {});
      const batchStart1 = Date.now() - 20_000;
      const batchStart2 = Date.now() - 12_000;
      world.markUserSpeechStart(batchStart1);
      world.markUserSpeechStart(batchStart2);
      await world.handleDelivery([
        { cursor: 6, type: 'desktop-pet.speech', ts: new Date().toISOString(), source: 'desktop-pet.voice', origin: 'internal', text: 'a' },
        { cursor: 7, type: 'desktop-pet.speech', ts: new Date().toISOString(), source: 'desktop-pet.voice', origin: 'internal', text: 'b' },
      ], () => {});
      expect(bookmarkOps.at(-1)?.anchorAt).toBe(batchStart1);
      const postBatchSpeech = Date.now() - 2_000;
      await world.handleDelivery([
        { cursor: 8, type: 'desktop-pet.speech', ts: new Date(postBatchSpeech).toISOString(), source: 'desktop-pet.voice', origin: 'internal', text: 'c' },
      ], () => {});
      expect(Math.abs((bookmarkOps.at(-1)?.anchorAt ?? 0) - postBatchSpeech)).toBeLessThan(1_000);

      // 9. Expiring stale queue head re-pins bookmark to surviving utterance start
      world.onRunPhase({ state: 'running' } as never);
      world.onRunPhase({ state: 'idle' } as never);
      const staleHead = Date.now() - 25_000;
      const freshTail = Date.now() - 3_000;
      world.markUserSpeechStart(staleHead);
      world.markUserSpeechStart(freshTail);
      expect(bookmarkOps.at(-1)).toMatchObject({ action: 'pin', anchorAt: staleHead });
      await world.handleDelivery([{
        cursor: 91,
        type: DESKTOP_WATCH_EVENT_TYPE,
        ts: new Date().toISOString(),
        source: 'environment',
        origin: 'internal',
        text: '[订阅触发]',
      }], () => {});
      expect(bookmarkOps.at(-1)).toMatchObject({ action: 'pin', anchorAt: freshTail });

      // 10. Privacy mode clears pending speech anchor & bookmark and ignores new speech starts
      world.markUserSpeechStart(Date.now());
      gCfg.privacyMode = true;
      world.onGuardrailsChanged();
      expect(bookmarkOps.at(-1)?.action).toBe('clear');
      const opsInPrivacy = bookmarkOps.length;
      world.markUserSpeechStart(Date.now() - 5_000);
      expect(bookmarkOps.length).toBe(opsInPrivacy);
      gCfg.privacyMode = false;
    } finally {
      await world.stop();
      await engine.flush();
      await vision.flush();
    }
  });

  it('attaches screenshot/recent_video automatically via Decisions and guards confidence/privacy', async () => {
    const dir = makeTempDir('coo-smart-vis-');
    dirs.push(dir);
    const sensorState: { fg: ForegroundWindowInfo; input: { idleMs: number } } = {
      fg: { title: 'Boss Arena', processName: 'game.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' },
      input: { idleMs: 500 },
    };
    const sensors = makeFakeSensors(sensorState);
    const { guardrails, cfg: gCfg } = makeTestGuardrails({ privacyMode: false });
    const engine = new DesktopContextEngine({ dir: join(dir, 'context'), sensors, isPrivacyMode: () => guardrails.isPrivacyMode() });
    engine.policy.update({ enabled: true });
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString('base64');
    const vision = new ScreenVisionController(join(dir, 'vision'), {
      captureScreenshot: async () => ({ ok: true, jpegBase64: fakeJpeg, width: 1280, height: 720 }),
      configureRecorder: () => {},
      captureClip: async () => ({ ok: false, error: 'no clip' }),
      dispose: () => {},
    });
    vision.updateConfig({ screenVisionEnabled: true, rollingVideoEnabled: false });

    let nextDecision: { choice: string; confidence: number } = { choice: 'screenshot', confidence: 0.9 };
    let flipPrivacyDuringDecide = false;
    const seenPromptTexts: string[] = [];
    const fakeClient = {
      hasDecisionModel: () => true,
      decisionLog: new DecisionLogStore(),
      decide: vi.fn(async (opts: { input: Array<{ type: string; text?: string }> }) => {
        seenPromptTexts.push(opts.input.map((b) => b.text ?? '').join('\n'));
        if (flipPrivacyDuringDecide) gCfg.privacyMode = true;
        return {
          model: 'gemini-decision-2',
          profileId: 'dec',
          inputTokens: 120,
          answers: {
            visual_need: { type: 'choice' as const, choice: nextDecision.choice, probabilities: {}, confidence: nextDecision.confidence },
          },
        };
      }),
    } as unknown as AuxiliaryModelClient;

    const world = makeEnvRig({
      deployDir: dir,
      engine,
      vision,
      sensors,
      guardrails,
      client: fakeClient,
      readRecentDialogue: () => ['User: 我在打 Boss'],
      reloadPrefix: async () => {},
    });
    await world.ca.saveConfig({
      enabled: true,
      chatVisualPolicy: 'decision_auto',
      touchVisualPolicy: 'off',
      contextOverride: 'manual',
      manualBlocks: ['desktop.foreground'],
    });
    await world.start({
      pushDeferred: () => {},
      modelFacts: { accepts: (m: string) => m.startsWith('image/') },
    } as unknown as WorldHost);

    try {
      const makeMsg = (text: string): EventEnvelope => ({
        cursor: 1,
        type: 'desktop-pet.message',
        ts: new Date().toISOString(),
        source: 'desktop-pet',
        origin: 'external',
        text,
      });

      // 1. High-confidence screenshot attaches directly
      const inj1: Array<{ text: string; kind?: string; blobs?: BlobInput[] }> = [];
      await world.handleDelivery([makeMsg('看看这个界面')], (t, k, b) => inj1.push({ text: t, kind: k, blobs: b }));
      expect(inj1.find((i) => i.kind === 'context_visual')?.blobs).toHaveLength(1);

      // 2. recent_video degrades cleanly to screenshot when rolling video is off
      nextDecision = { choice: 'recent_video', confidence: 0.85 };
      const inj2: Array<{ text: string; kind?: string; blobs?: BlobInput[] }> = [];
      await world.handleDelivery([makeMsg('刚才那波太离谱了')], (t, k, b) => inj2.push({ text: t, kind: k, blobs: b }));
      expect(inj2.find((i) => i.kind === 'context_visual')?.blobs).toHaveLength(1);

      // 3. Low confidence / none skips visual attachment
      nextDecision = { choice: 'screenshot', confidence: 0.3 };
      const inj3: Array<{ kind?: string }> = [];
      await world.handleDelivery([makeMsg('随便聊聊')], (_t, k) => inj3.push({ kind: k }));
      expect(inj3.some((i) => i.kind === 'context_visual')).toBe(false);

      nextDecision = { choice: 'none', confidence: 0.99 };
      const inj4: Array<{ kind?: string }> = [];
      await world.handleDelivery([makeMsg('今天吃啥')], (_t, k) => inj4.push({ kind: k }));
      expect(inj4.some((i) => i.kind === 'context_visual')).toBe(false);

      // 4. Privacy flipped mid-flight blocks visual attachment
      nextDecision = { choice: 'screenshot', confidence: 0.95 };
      flipPrivacyDuringDecide = true;
      const inj5: Array<{ kind?: string }> = [];
      await world.handleDelivery([makeMsg('帮我看下')], (_t, k) => inj5.push({ kind: k }));
      expect(inj5.some((i) => i.kind === 'context_visual')).toBe(false);
      flipPrivacyDuringDecide = false;
      gCfg.privacyMode = false;

      // 5. Sensitive window title & browser title (when trackBrowserTitles=false) are never sent to decide()
      sensorState.fg = { title: 'SecretBank Vault - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
      engine.policy.update({ trackBrowserTitles: false });
      await world.handleDelivery([makeMsg('看一下网页')], () => {});
      expect(seenPromptTexts.at(-1)).not.toContain('SecretBank');
    } finally {
      await world.stop();
      await engine.flush();
      await vision.flush();
    }
  });

  it('extends AFK during active video playback without affecting background music, lock, presentation, or privacy', () => {
    const defaults = defaultDesktopContextConfig();
    expect(defaults.afkVideoExtendEnabled).toBe(true);
    expect(defaults.afkVideoMinutes).toBe(30);

    expect(sanitizeDesktopContextConfig({ afkVideoMinutes: 1 }).afkVideoMinutes).toBe(5);
    expect(sanitizeDesktopContextConfig({ afkVideoMinutes: 999 }).afkVideoMinutes).toBe(180);
    expect(sanitizeDesktopContextConfig({ afkVideoExtendEnabled: false }).afkVideoExtendEnabled).toBe(false);

    const idle10m: InputActivitySnapshot = {
      idleMs: 10 * 60_000,
      keyboardMouseIdleMs: 10 * 60_000,
      gamepadIdleMs: null,
      gamepadActive: false,
      intensity: 'idle',
      activeTicksInWindow: 0,
      windowSec: 30,
    };
    const idle30m: InputActivitySnapshot = { ...idle10m, idleMs: 30 * 60_000, keyboardMouseIdleMs: 30 * 60_000 };
    const codeWin: ForegroundWindowInfo = { title: 'main.ts', processName: 'code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    const potWin: ForegroundWindowInfo = { title: 'movie.mkv - PotPlayer', processName: 'potplayermini64.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    const biliWin: ForegroundWindowInfo = { title: '测试视频 - 哔哩哔哩 - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    const borderlessWin: ForegroundWindowInfo = { title: 'Player', processName: 'customplayer.exe', processPath: null, fullscreen: true, fullscreenKind: 'borderless' };
    const presWin: ForegroundWindowInfo = { title: 'Slides', processName: 'powerpnt.exe', processPath: null, fullscreen: true, fullscreenKind: 'presentation' };

    // Display keep-awake extends AFK from 3m to 30m, then expires at 30m
    expect(classifyScene({
      windowInfo: codeWin, input: idle10m, afkDeferEnabled: true, afkMinutes: 3,
      afkVideoExtendEnabled: true, afkVideoMinutes: 30, displayKeepAwake: true, privacyMode: false, rules: [], focusLock: null,
    }).scene).not.toBe('away');
    expect(classifyScene({
      windowInfo: codeWin, input: idle30m, afkDeferEnabled: true, afkMinutes: 3,
      afkVideoExtendEnabled: true, afkVideoMinutes: 30, displayKeepAwake: true, privacyMode: false, rules: [], focusLock: null,
    }).scene).toBe('away');

    // Foreground video player / browser video tab / borderless fullscreen with mediaPlaying extends AFK
    for (const win of [potWin, biliWin, borderlessWin]) {
      expect(classifyScene({
        windowInfo: win, input: idle10m, afkDeferEnabled: true, afkMinutes: 3,
        afkVideoExtendEnabled: true, afkVideoMinutes: 30, mediaPlaying: true, privacyMode: false, rules: [], focusLock: null,
      }).scene).not.toBe('away');
    }

    // Background music playing while focused on editor/chat must NOT extend AFK
    expect(classifyScene({
      windowInfo: codeWin, input: idle10m, afkDeferEnabled: true, afkMinutes: 3,
      afkVideoExtendEnabled: true, afkVideoMinutes: 30, mediaPlaying: true, privacyMode: false, rules: [], focusLock: null,
    }).scene).toBe('away');

    // Session locked, presentation mode, privacy mode, or switch OFF must NOT extend AFK
    expect(isForegroundVideoContext(borderlessWin, true)).toBe(false);
    expect(isVideoPlaybackActive({ windowInfo: potWin, privacyMode: true, displayKeepAwake: true, mediaPlaying: true })).toBe(false);
    expect(isVideoPlaybackActive({ windowInfo: potWin, privacyMode: false, displayKeepAwake: true, mediaPlaying: true, sessionLocked: true })).toBe(false);
    expect(isVideoPlaybackActive({ windowInfo: presWin, privacyMode: false, displayKeepAwake: true, mediaPlaying: true })).toBe(false);
    expect(classifyScene({
      windowInfo: potWin, input: idle10m, afkDeferEnabled: true, afkMinutes: 3,
      afkVideoExtendEnabled: true, afkVideoMinutes: 30, displayKeepAwake: true, privacyMode: true, rules: [], focusLock: null,
    }).scene).toBe('away');
    expect(classifyScene({
      windowInfo: potWin, input: idle10m, afkDeferEnabled: true, afkMinutes: 3,
      afkVideoExtendEnabled: false, afkVideoMinutes: 30, displayKeepAwake: true, mediaPlaying: true, privacyMode: false, rules: [], focusLock: null,
    }).scene).toBe('away');

    // Normal afkMinutes > afkVideoMinutes must never shorten normal AFK
    expect(resolveEffectiveAfkMinutes({ afkDeferEnabled: true, afkMinutes: 45, afkVideoExtendEnabled: true, afkVideoMinutes: 30 }, true)).toBe(45);

    // TransitionDetector reports total idle duration across both initial and LEAVE_CONFIRM_MS paths
    const td = new TransitionDetector();
    const policy = sanitizeDesktopContextConfig({ afkMinutes: 3, afkVideoExtendEnabled: true, afkVideoMinutes: 30 });
    const t0 = 10_000_000;
    td.observe({ nowMs: t0, scene: 'away', idleMs: 30 * 60_000, processName: 'potplayermini64.exe', title: 'movie', policy });
    const ret = td.observe({ nowMs: t0 + 5 * 60_000, scene: 'entertainment_game', idleMs: 1_000, processName: 'potplayermini64.exe', title: 'movie', policy });
    expect(ret[0]?.kind).toBe('returned_from_away');
    expect(ret[0]?.durationMinutes).toBe(35);

    const tdConfirm = new TransitionDetector();
    tdConfirm.observe({ nowMs: t0, scene: 'entertainment_game', idleMs: 0, processName: 'potplayermini64.exe', title: 'movie', policy });
    tdConfirm.observe({ nowMs: t0 + 1_000, scene: 'away', idleMs: 30 * 60_000, processName: 'potplayermini64.exe', title: 'movie', policy });
    tdConfirm.observe({ nowMs: t0 + 20_000, scene: 'away', idleMs: 30 * 60_000, processName: 'potplayermini64.exe', title: 'movie', policy });
    const retConfirm = tdConfirm.observe({ nowMs: t0 + 20_000 + 5 * 60_000, scene: 'entertainment_game', idleMs: 1_000, processName: 'potplayermini64.exe', title: 'movie', policy });
    expect(retConfirm[0]?.kind).toBe('returned_from_away');
    expect(retConfirm[0]?.durationMinutes).toBe(35);

    // Non-finite idleMs falls back to policy.afkMinutes rather than propagating NaN
    const tdNan = new TransitionDetector();
    tdNan.observe({ nowMs: t0, scene: 'away', idleMs: Number.NaN, processName: 'potplayermini64.exe', title: 'movie', policy });
    const retNan = tdNan.observe({ nowMs: t0 + 5 * 60_000, scene: 'entertainment_game', idleMs: 1_000, processName: 'potplayermini64.exe', title: 'movie', policy });
    expect(retNan[0]?.durationMinutes).toBe(8);
  });

  it('propagates video-playback AFK verdict across DesktopContextEngine, ProactiveEngine, and ScreenVisionWorld', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    let mediaPlaying = true;
    let idleMs = 10 * 60_000;
    const fg: ForegroundWindowInfo = { title: 'video - 哔哩哔哩 - Google Chrome', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    const sensors: DesktopSensorProvider = {
      ...makeFakeSensors({ fg }),
      getSystemIdleMs: () => idleMs,
      readInputActivity: () => ({
        idleMs,
        keyboardMouseIdleMs: idleMs,
        gamepadIdleMs: null,
        gamepadActive: false,
        intensity: 'idle',
        activeTicksInWindow: 0,
        windowSec: 30,
      }),
      isDisplayKeepAwakeActive: () => false,
      isSessionLocked: () => false,
    };
    const engine = new DesktopContextEngine({
      dir: join(dir, 'context'),
      sensors,
      readMediaPlaying: () => mediaPlaying,
    });
    expect(engine.isAwayNow()).toBe(false);
    mediaPlaying = false;
    expect(engine.isAwayNow()).toBe(true);
    mediaPlaying = true;

    const bus = createInternalCompanionBus();
    bus.desktopContext = {
      isAvailable: () => true,
      getAfkPolicy: () => {
        const p = engine.policy.getConfig();
        return { afkDeferEnabled: p.afkDeferEnabled, afkMinutes: p.afkMinutes, afkVideoExtendEnabled: p.afkVideoExtendEnabled, afkVideoMinutes: p.afkVideoMinutes };
      },
      getSceneRules: () => [],
      readSanitizedForegroundWindow: () => fg,
      readSanitizedActivitySummary: () => 'Chrome · video',
      readSanitizedTimelineSummary: () => null,
      readInputActivity: (w, pct) => sensors.readInputActivity(w, pct),
      isFullscreenActive: () => false,
      getSystemIdleMs: () => idleMs,
      isUserAway: () => engine.isAwayNow(),
      isDisplayKeepAwakeActive: () => false,
      isSessionLocked: () => false,
      isSensitiveForeground: () => false,
      isTrackWindowsEnabled: () => true,
      isGamepadActive: () => false,
      onTransition: () => () => {},
    };
    const syncSpy = vi.fn();
    const transport: ScreenVisionTransport = {
      captureScreenshot: vi.fn(async () => ({ ok: true, jpegBase64: Buffer.from([1]).toString('base64'), width: 100, height: 100 })),
      configureRecorder: vi.fn(),
      captureClip: vi.fn(async () => ({ ok: false })),
      dispose: vi.fn(),
    };
    const visionCtrl = new ScreenVisionController(join(dir, 'vision'), transport);
    visionCtrl.updateConfig({ screenVisionEnabled: true, rollingVideoEnabled: true });
    vi.spyOn(visionCtrl, 'syncRecorderState').mockImplementation(syncSpy);
    const visWorld = new ScreenVisionWorld({ vision: visionCtrl, bus });
    await visWorld.start({} as WorldHost);
    syncSpy.mockClear();
    visWorld.syncRecorder();
    expect(syncSpy).toHaveBeenCalledWith(expect.objectContaining({ isAway: false }));
    mediaPlaying = false;
    visWorld.syncRecorder();
    expect(syncSpy).toHaveBeenCalledWith(expect.objectContaining({ isAway: true }));

    // ProactiveEngine delegates AFK verdict to DesktopContextEngine.isAwayNow()
    mediaPlaying = true;
    const proactive = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      client: makeFakeClient(),
      readForegroundWindow: () => engine.readSanitizedForegroundWindow(true),
      readInputActivity: (w, pct) => sensors.readInputActivity(w, pct),
      getAfkPolicy: () => bus.desktopContext!.getAfkPolicy(),
      isUserAway: () => engine.isAwayNow(),
      readVideoActivity: () => ({ mediaPlaying, displayKeepAwake: false, sessionLocked: false }),
      deliverCandidate: async () => ({ ok: false, reasonCode: 'disabled' }),
    });
    expect(proactive.getDebugSnapshot().currentScene.scene).not.toBe('away');
    mediaPlaying = false;
    expect(proactive.getDebugSnapshot().currentScene.scene).toBe('away');

    // Parity when trackWindows is false: browser video tab with mediaPlaying stays non-away in both
    mediaPlaying = true;
    await engine.policy.update({ trackWindows: false });
    expect(engine.isAwayNow()).toBe(false);
    expect(proactive.getDebugSnapshot().currentScene.scene).not.toBe('away');

    // Standalone ProactiveEngine (without isUserAway) uses readVideoActivity directly
    mediaPlaying = true;
    const standaloneProactive = new ProactiveEngine({
      dir: join(dir, 'proactive-standalone'),
      client: makeFakeClient(),
      readForegroundWindow: () => fg,
      readInputActivity: (w, pct) => sensors.readInputActivity(w, pct),
      getAfkPolicy: () => sanitizeDesktopContextConfig({ afkDeferEnabled: true, afkMinutes: 3, afkVideoExtendEnabled: true, afkVideoMinutes: 30 }),
      readVideoActivity: () => ({ mediaPlaying, displayKeepAwake: false, sessionLocked: false }),
      deliverCandidate: async () => ({ ok: false, reasonCode: 'disabled' }),
    });
    expect(standaloneProactive.getDebugSnapshot().currentScene.scene).not.toBe('away');
    mediaPlaying = false;
    expect(standaloneProactive.getDebugSnapshot().currentScene.scene).toBe('away');

    // Parity on sensitive foreground window: both return away even with displayKeepAwake active
    const keepAwakeSensors: DesktopSensorProvider = { ...sensors, isDisplayKeepAwakeActive: () => true };
    const sensEngine = new DesktopContextEngine({
      dir: join(dir, 'context-sens'),
      sensors: keepAwakeSensors,
      readMediaPlaying: () => true,
    });
    await sensEngine.policy.update({ sensitivePatterns: ['哔哩哔哩'] });
    const sensProactive = new ProactiveEngine({
      dir: join(dir, 'proactive-sens'),
      client: makeFakeClient(),
      readForegroundWindow: () => sensEngine.readSanitizedForegroundWindow(true),
      readInputActivity: (w, pct) => keepAwakeSensors.readInputActivity(w, pct),
      getAfkPolicy: () => sensEngine.policy.getConfig(),
      isUserAway: () => sensEngine.isAwayNow(),
      readVideoActivity: () => ({ mediaPlaying: true, displayKeepAwake: true, sessionLocked: false }),
      deliverCandidate: async () => ({ ok: false, reasonCode: 'disabled' }),
    });
    expect(sensEngine.isAwayNow()).toBe(true);
    expect(sensProactive.getDebugSnapshot().currentScene.scene).toBe('away');

    await visWorld.stop();
    await engine.flush();
    await sensEngine.flush();
    await visionCtrl.flush();
    await proactive.flush();
    await standaloneProactive.flush();
    await sensProactive.flush();
  });
});
