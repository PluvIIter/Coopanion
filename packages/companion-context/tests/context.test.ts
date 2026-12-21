import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ActivityTimeline,
  defaultDesktopContextConfig,
  DesktopContextEngine,
  DesktopContextPolicyStore,
  findSensitiveWindow,
  isSensitiveWindow,
  parseBrowserTitle,
  TransitionDetector,
  WatchManager,
  type DesktopSensorEvent,
  type DesktopSensorProvider,
  type DesktopTransitionEvent,
  type DesktopWatchTrigger,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
} from '../src/index.ts';

function makeWin(patch: Partial<ForegroundWindowInfo> = {}): ForegroundWindowInfo {
  return {
    title: null,
    processName: null,
    processPath: null,
    fullscreen: false,
    fullscreenKind: 'none',
    ...patch,
  };
}

function makeInput(patch: Partial<InputActivitySnapshot> = {}): InputActivitySnapshot {
  return {
    idleMs: 1_000,
    keyboardMouseIdleMs: 1_000,
    gamepadIdleMs: null,
    gamepadActive: false,
    intensity: 'medium',
    activeTicksInWindow: 10,
    windowSec: 30,
    ...patch,
  };
}

describe('companion-context', () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const d = mkdtempSync(join(tmpdir(), 'companion-ctx-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('parses browser window titles cleanly without leaking suffix noise', () => {
    expect(parseBrowserTitle('msedge.exe', '(3) TypeScript Handbook - 个人 - Microsoft Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: 'TypeScript Handbook',
    });
    expect(parseBrowserTitle('chrome.exe', 'Documentation - Google Chrome')).toEqual({
      isBrowser: true,
      browserName: 'Chrome',
      pageTitle: 'Documentation',
    });
    expect(parseBrowserTitle('msedge.exe', 'Reading Notes 和另外 4 个页面 - Microsoft Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: 'Reading Notes',
    });
    expect(parseBrowserTitle('msedge.exe', 'MUSIC PARTY 和另外 4 个页面 - 个人 - Microsoft\u200B Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: 'MUSIC PARTY',
    });
    expect(parseBrowserTitle('msedge.exe', 'Docs - Microsoft Edge \u200B')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: 'Docs',
    });
    expect(parseBrowserTitle('msedge.exe', '\u200B  (3) Docs - 个人 1 - Microsoft\u200B Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: 'Docs',
    });
    expect(parseBrowserTitle('msedge.exe', '\u200B - 个人 - Microsoft\u200B Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: null,
    });
    expect(parseBrowserTitle('msedge.exe', 'Microsoft\u200B Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: null,
    });
    expect(parseBrowserTitle('chrome.exe', 'Work - Google Chrome')).toEqual({
      isBrowser: true,
      browserName: 'Chrome',
      pageTitle: 'Work',
    });
    expect(parseBrowserTitle('msedge.exe', 'Docs and 1 more page - Work - Microsoft\u200B Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: 'Docs',
    });
    expect(parseBrowserTitle('msedge.exe', 'Inbox - Personal 2 - Microsoft\u200B Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: 'Inbox',
    });
    expect(parseBrowserTitle('msedge.exe', '新聞 和其他 2 個頁面 - 個人 - Microsoft\u200B Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: '新聞',
    });
    expect(parseBrowserTitle('msedge.exe', '新聞 和其他 2 個頁面 - 設定檔 1 - Microsoft\u200B Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: '新聞',
    });
    expect(parseBrowserTitle('chrome.exe', 'کتاب\u200Cها - Google Chrome')).toEqual({
      isBrowser: true,
      browserName: 'Chrome',
      pageTitle: 'کتاب\u200Cها',
    });
    expect(parseBrowserTitle('msedge.exe', 'Family 👨‍👩‍👧 Notes - 个人 - Microsoft\u200B Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: 'Family 👨‍👩‍👧 Notes',
    });
    expect(parseBrowserTitle('msedge.exe', '关于和另外2个页面 - Microsoft Edge')).toEqual({
      isBrowser: true,
      browserName: 'Edge',
      pageTitle: '关于和另外2个页面',
    });
    expect(parseBrowserTitle('Code.exe', 'engine.ts - Coopanion')).toEqual({
      isBrowser: false,
      browserName: null,
      pageTitle: null,
    });
  });

  it('validates unified policy store, seeds legacy flags once, guards startup readError, and checks sensitivity', async () => {
    const dir = makeDir();
    const store = new DesktopContextPolicyStore(dir, {
      afkMinutes: 15,
      sensitivePatterns: ['工资表', '工资表', '  '],
    });
    expect(store.getConfig().afkMinutes).toBe(15);
    expect(store.getConfig().sensitivePatterns).toEqual(['工资表']);

    // Strict boolean + numeric clamping
    await store.save({
      trackWindows: 'yes' as unknown as boolean,
      maxActiveWatches: 99,
      minDwellSec: 0,
    });
    expect(store.getConfig().trackWindows).toBe(true);
    expect(store.getConfig().maxActiveWatches).toBe(16);
    expect(store.getConfig().minDwellSec).toBe(2);
    await store.flush();

    expect(isSensitiveWindow({ processName: 'msedge.exe', title: 'InPrivate 浏览' })).toBeTruthy();
    expect(isSensitiveWindow({ processName: 'excel.exe', title: '2026年工资表.xlsx' }, ['工资表'])).toBe('工资表');
    expect(findSensitiveWindow(
      { processName: 'Code.exe', title: 'main.ts' },
      ['机密'],
      [{ processName: 'notepad.exe', title: '项目机密备忘' }],
    )).toBe('机密');

    // Startup readError prevents overwrite
    const blockedDir = join(dir, 'blocked');
    mkdirSync(join(blockedDir, 'context_config.json'), { recursive: true });
    const blockedStore = new DesktopContextPolicyStore(blockedDir);
    expect(blockedStore.isLoadBlocked()).toBe(true);
    await expect(blockedStore.save({ trackWindows: false })).rejects.toThrow(/启动读取失败/);
    expect(statSync(join(blockedDir, 'context_config.json')).isDirectory()).toBe(true);
  });

  it('debounces short window switches, excludes sensitive windows, and builds daily habit digest', async () => {
    const dir = makeDir();
    const policy = defaultDesktopContextConfig();
    policy.minDwellSec = 5;
    const timeline = new ActivityTimeline(dir);
    const t0 = new Date(2026, 11, 18, 10, 0, 0).getTime();

    // Dwell on VS Code for 20 minutes
    for (let s = 0; s <= 1200; s += 10) {
      timeline.observe({
        nowMs: t0 + s * 1000,
        windowInfo: makeWin({ processName: 'Code.exe', title: 'index.ts - Coopanion' }),
        scene: 'deep_work',
        intensity: 'medium',
        policy,
      });
    }
    // Brief 3-second Alt+Tab flicker must NOT create a session
    timeline.observe({
      nowMs: t0 + 1203_000,
      windowInfo: makeWin({ processName: 'explorer.exe', title: 'Downloads' }),
      scene: 'casual',
      intensity: 'low',
      policy,
    });
    // Back to VS Code
    timeline.observe({
      nowMs: t0 + 1206_000,
      windowInfo: makeWin({ processName: 'Code.exe', title: 'index.ts - Coopanion' }),
      scene: 'deep_work',
      intensity: 'medium',
      policy,
    });
    // Sensitive window closes active session and records nothing
    timeline.observe({
      nowMs: t0 + 1210_000,
      windowInfo: makeWin({ processName: '1password.exe', title: 'Vault' }),
      scene: 'casual',
      intensity: 'low',
      policy,
    });

    const text = timeline.formatRecentTimeline({ windowMinutes: 30, maxEntries: 10, nowMs: t0 + 1220_000 });
    expect(text).toContain('Code');
    expect(text).not.toContain('Downloads');
    expect(text).not.toContain('Vault');

    await timeline.flush();
    const rawStats = readFileSync(join(dir, 'daily_stats.json'), 'utf8');
    expect(rawStats).not.toContain('Vault');
    expect(rawStats).not.toContain('1password');

    const yesterdayKey = '2026-12-18';
    const nextDayNoon = new Date(2026, 11, 19, 12, 0, 0).getTime();
    expect(timeline.getPendingHabitDigestDate(nextDayNoon)).toBe(yesterdayKey);
    const digest = timeline.buildDailyHabitDigest(yesterdayKey);
    expect(digest).toContain('桌面行为摘要');
    expect(digest).toContain('专注');
    timeline.markHabitDigestConsumed(yesterdayKey);
    expect(timeline.getPendingHabitDigestDate(nextDayNoon)).toBeNull();
  });

  it('detects long focus end, game session end, return from away, and late-night active transitions', () => {
    const policy = defaultDesktopContextConfig();
    policy.afkMinutes = 10;
    const detector = new TransitionDetector();
    const base = new Date(2026, 11, 19, 10, 0, 0).getTime();

    expect(detector.observe({ nowMs: base, scene: 'deep_work', idleMs: 1_000, processName: 'Code.exe', title: 'a.ts', policy })).toEqual([]);
    // Leave after 50 minutes -> pending exit not yet confirmed at 5s
    expect(detector.observe({ nowMs: base + 50 * 60_000, scene: 'casual', idleMs: 1_000, processName: 'explorer.exe', title: 'Desktop', policy })).toEqual([]);
    const focusEnd = detector.observe({ nowMs: base + 50 * 60_000 + 20_000, scene: 'casual', idleMs: 1_000, processName: 'explorer.exe', title: 'Desktop', policy });
    expect(focusEnd.map((e) => e.kind)).toEqual(['long_focus_ended']);

    // Away for 12 minutes, then return
    detector.observe({ nowMs: base + 60 * 60_000, scene: 'away', idleMs: 12 * 60_000, processName: null, title: null, policy });
    detector.observe({ nowMs: base + 60 * 60_000 + 20_000, scene: 'away', idleMs: 12 * 60_000, processName: null, title: null, policy });
    const returned = detector.observe({ nowMs: base + 75 * 60_000, scene: 'casual', idleMs: 500, processName: 'explorer.exe', title: 'Desktop', policy });
    expect(returned.map((e) => e.kind)).toEqual(['returned_from_away']);

    // Late night activity (01:00 -> 01:25)
    const nightDetector = new TransitionDetector();
    const night = new Date(2026, 11, 19, 1, 0, 0).getTime();
    expect(nightDetector.observe({ nowMs: night, scene: 'casual', idleMs: 1_000, processName: 'Code.exe', title: 'n.ts', policy })).toEqual([]);
    expect(nightDetector.observe({ nowMs: night + 10_000, scene: 'casual', idleMs: 1_000, processName: 'Code.exe', title: 'n.ts', policy })).toEqual([]);
    const late = nightDetector.observe({ nowMs: night + 25 * 60_000, scene: 'casual', idleMs: 1_000, processName: 'Code.exe', title: 'n.ts', policy });
    expect(late.map((e) => e.kind)).toEqual(['late_night_active']);
  });

  it('evaluates all 7 watch kinds with TTL, cap, privacy blackout, and self-initiated toggle', async () => {
    const dir = makeDir();
    const policy = defaultDesktopContextConfig();
    policy.maxActiveWatches = 3;
    const wm = new WatchManager(dir);
    const t0 = 1_700_000_000_000;

    // Self-initiated blocked when allowSelfInitiatedWatches is false
    expect(() => wm.createWatch({
      kind: 'app_closed',
      origin: 'self_initiated',
      match: { processPattern: 'game' },
      reason: 'check after game',
    }, { ...policy, allowSelfInitiatedWatches: false }, t0)).toThrow(/自主创建/);

    const wOpen = wm.createWatch({
      kind: 'app_opened',
      origin: 'user_requested',
      match: { processPattern: 'editor' },
      reason: 'remind on open',
    }, policy, t0);
    const wDwell = wm.createWatch({
      kind: 'window_dwell',
      origin: 'user_requested',
      match: { titlePattern: 'video', dwellSeconds: 10 },
      reason: 'remind after 10s video',
      attachScreenshot: true,
    }, policy, t0);
    wm.createWatch({
      kind: 'scene_change',
      origin: 'self_initiated',
      match: { fromScene: 'deep_work', scene: 'casual' },
      reason: 'greet after work',
      ttlHours: 1,
    }, policy, t0);

    // Cap enforcement
    expect(() => wm.createWatch({
      kind: 'idle_for',
      match: { dwellSeconds: 120 },
      reason: 'over cap',
    }, policy, t0)).toThrow(/上限/);

    // Privacy blackout blocks all triggers
    expect(wm.evaluate({
      nowMs: t0 + 1_000,
      windowInfo: makeWin({ processName: 'editor.exe', title: 'notes' }),
      scene: 'casual',
      prevScene: 'deep_work',
      idleMs: 1_000,
      prevIdleMs: 1_000,
      sensorEvents: [{ kind: 'app_opened', ts: t0 + 1_000, processName: 'editor.exe', title: 'notes' }],
      policy,
      privacyMode: true,
    })).toEqual([]);

    // Matching app_opened + scene_change fires both; once watches are removed
    const trig1 = wm.evaluate({
      nowMs: t0 + 2_000,
      windowInfo: makeWin({ processName: 'msedge.exe', title: 'fun video - Microsoft Edge' }),
      scene: 'casual',
      prevScene: 'deep_work',
      idleMs: 1_000,
      prevIdleMs: 1_000,
      sensorEvents: [{ kind: 'app_opened', ts: t0 + 2_000, processName: 'editor.exe', title: 'notes' }],
      policy,
    });
    expect(trig1.map((t) => t.watch.id)).toContain(wOpen.id);
    expect(trig1.some((t) => t.watch.kind === 'scene_change')).toBe(true);

    // Dwell accumulates and fires after >= 10s with attachScreenshot=true
    expect(wm.evaluate({
      nowMs: t0 + 13_000,
      windowInfo: makeWin({ processName: 'msedge.exe', title: 'fun video - Microsoft Edge' }),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 1_000,
      prevIdleMs: 1_000,
      sensorEvents: [],
      policy,
    }).map((t) => t.watch.id)).toContain(wDwell.id);
    expect(wm.listWatches(t0 + 14_000)).toHaveLength(0);

    // Remaining kinds: app_closed, window_focus, idle_for, user_return
    wm.createWatch({ kind: 'app_closed', origin: 'user_requested', match: { processPattern: 'runner' }, reason: 'done' }, { ...policy, maxActiveWatches: 6 }, t0 + 20_000);
    wm.createWatch({ kind: 'window_focus', origin: 'user_requested', match: { titlePattern: 'build log' }, reason: 'focus' }, { ...policy, maxActiveWatches: 6 }, t0 + 20_000);
    wm.createWatch({ kind: 'idle_for', origin: 'user_requested', match: { dwellSeconds: 60 }, reason: 'idle' }, { ...policy, maxActiveWatches: 6 }, t0 + 20_000);
    wm.createWatch({ kind: 'user_return', origin: 'user_requested', match: { dwellSeconds: 120 }, reason: 'back' }, { ...policy, maxActiveWatches: 6 }, t0 + 20_000);

    const trig2 = wm.evaluate({
      nowMs: t0 + 25_000,
      windowInfo: makeWin({ processName: 'term.exe', title: 'build log' }),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 90_000,
      prevIdleMs: 1_000,
      sensorEvents: [
        { kind: 'app_closed', ts: t0 + 25_000, processName: 'runner.exe', title: 'task' },
        { kind: 'window_switched', ts: t0 + 25_000, processName: 'term.exe', title: 'build log' },
      ],
      policy: { ...policy, maxActiveWatches: 6 },
    });
    expect(trig2.map((t) => t.watch.kind).sort()).toEqual(['app_closed', 'idle_for', 'window_focus']);

    const trig3 = wm.evaluate({
      nowMs: t0 + 30_000,
      windowInfo: makeWin({ processName: 'term.exe', title: 'shell' }),
      scene: 'casual',
      prevScene: 'away',
      idleMs: 500,
      prevIdleMs: 180_000,
      sensorEvents: [],
      policy: { ...policy, maxActiveWatches: 6 },
    });
    expect(trig3.map((t) => t.watch.kind)).toEqual(['user_return']);

    await wm.flush();
  });

  it('DesktopContextEngine wires sensor diffs, timeline formatting, transitions, and watch callbacks', async () => {
    const dir = makeDir();
    let curWin = makeWin({ processName: 'Code.exe', title: 'app.ts - Coopanion' });
    let curVisible = [curWin];
    const sensors: DesktopSensorProvider = {
      start() {},
      stop() {},
      readForegroundWindow: (inc) => (inc ? curWin : makeWin()),
      readVisibleWindows: (inc) => (inc ? curVisible : []),
      isFullscreenActive: () => false,
      getSystemIdleMs: () => 500,
      readInputActivity: () => makeInput(),
    };
    const engine = new DesktopContextEngine({ dir, sensors });
    const seenSensor: DesktopSensorEvent[] = [];
    const seenWatches: DesktopWatchTrigger[] = [];
    const seenTransitions: DesktopTransitionEvent[] = [];
    engine.onSensorEvent((e) => seenSensor.push(e));
    engine.onWatchTriggered((w) => seenWatches.push(w));
    engine.onTransition((t) => seenTransitions.push(t));

    const t0 = 1_700_000_100_000;
    engine.watches.createWatch({
      kind: 'app_opened',
      origin: 'user_requested',
      match: { processPattern: 'player' },
      reason: 'notify when player launches',
    }, engine.policy.getConfig(), t0);

    // Baseline tick 1
    engine.tick(t0);
    // Tick 2..4 keep VS Code so timeline commits it
    for (let i = 1; i <= 3; i++) engine.tick(t0 + i * 2_000);
    // Switch foreground + open player.exe on tick 5 (visible diff runs every 5 ticks)
    curWin = makeWin({ processName: 'player.exe', title: 'Now Playing' });
    curVisible = [makeWin({ processName: 'Code.exe', title: 'app.ts - Coopanion' }), curWin];
    engine.tick(t0 + 8_000);

    expect(seenSensor.some((e) => e.kind === 'window_switched')).toBe(true);
    expect(seenSensor.some((e) => e.kind === 'app_opened' && e.processName === 'player.exe')).toBe(true);
    expect(seenWatches).toHaveLength(1);
    expect(seenTransitions).toEqual([]);

    const summary = engine.readSanitizedActivitySummary();
    expect(summary).toContain('player.exe');
    const timeline = engine.getSnapshot(t0 + 10_000).timelineText ?? '';
    expect(timeline).toContain('Code');
    expect(timeline).toContain('当前（已持续');
    expect(timeline).not.toMatch(/\d{2}:\d{2}–/);
    await engine.flush();
  });

  it('passes configured intensityWindowSeconds and intenseThresholdPct to readInputActivity and maps temporary DND to focusLock', async () => {
    const dir = makeDir();
    const seenArgs: Array<{ windowSec?: number; intenseThresholdPct?: number }> = [];
    const sensors: DesktopSensorProvider = {
      start: () => {},
      stop: () => {},
      readForegroundWindow: () => makeWin({ processName: 'chrome.exe', title: 'Reading' }),
      readVisibleWindows: () => [],
      readInputActivity: (windowSec, intenseThresholdPct) => {
        seenArgs.push({ windowSec, intenseThresholdPct });
        return makeInput({ windowSec: windowSec ?? 15 });
      },
      isFullscreenActive: () => false,
      getSystemIdleMs: () => 500,
    };
    let dndActive = false;
    const engine = new DesktopContextEngine({
      dir,
      sensors,
      isPrivacyMode: () => false,
      getTemporaryDnd: () => (dndActive ? { active: true, label: 'Pomodoro' } : { active: false }),
    });
    const def = defaultDesktopContextConfig();
    expect(def.afkMinutes).toBe(3);
    expect(def.watchCooldownSec).toBe(30);
    expect(def.intensityWindowSeconds).toBe(15);
    expect(def.intenseThresholdPct).toBe(75);
    expect('watchAttachScreenshot' in def).toBe(false);
    expect('foregroundInjection' in def).toBe(false);
    expect('touchAttachVisual' in def).toBe(false);
    expect('smartVisualAttachEnabled' in def).toBe(false);
    expect('habitSummaryEnabled' in def).toBe(false);

    engine.policy.update({ intensityWindowSeconds: 20, intenseThresholdPct: 82 });
    engine.tick(10_000);
    expect(seenArgs.at(-1)).toEqual({ windowSec: 20, intenseThresholdPct: 82 });
    expect(engine.getSnapshot(10_000).scene.scene).toBe('casual');

    dndActive = true;
    engine.tick(12_000);
    expect(engine.getSnapshot(12_000).scene.scene).toBe('deep_work');

    // trackWindows: false redacts scene process/title and browser fields in getSnapshot()
    engine.policy.update({ trackWindows: false });
    const noWinSnap = engine.getSnapshot(12_000);
    expect(noWinSnap.scene.processName).toBeNull();
    expect(noWinSnap.scene.title).toBeNull();
    expect(noWinSnap.browser.isBrowser).toBe(false);
    await engine.flush();
  });

  it('supports permanent watches with independent quota and persistence across reloads', async () => {
    const dir = makeDir();
    const policy = { ...defaultDesktopContextConfig(), maxActiveWatches: 1, maxPermanentWatches: 2 };
    const t0 = Date.now();
    const wm = new WatchManager(dir);

    const p1 = await wm.saveCreateWatch({
      kind: 'app_opened',
      origin: 'self_initiated',
      match: { processPattern: 'favorite-game' },
      reason: 'Track favorite game launch',
      permanent: true,
    }, policy, t0);
    expect(p1.permanent).toBe(true);
    expect(p1.expiresAt).toBeNull();
    expect(p1.once).toBe(false);

    await wm.saveCreateWatch({
      kind: 'app_closed',
      origin: 'self_initiated',
      match: { processPattern: 'favorite-game' },
      reason: 'Track favorite game close',
      permanent: true,
    }, policy, t0);

    // 3rd permanent watch rejected by maxPermanentWatches=2
    expect(() => wm.createWatch({
      kind: 'app_opened',
      origin: 'self_initiated',
      match: { processPattern: 'other' },
      reason: 'Overflow permanent',
      permanent: true,
    }, policy, t0)).toThrow(/长期订阅/);

    // Temporary quota (maxActiveWatches=1) is independent of permanent watches
    const temp = await wm.saveCreateWatch({
      kind: 'app_opened',
      origin: 'user_requested',
      match: { processPattern: 'temp-app' },
      reason: 'Temporary watch',
    }, policy, t0);
    expect(temp.permanent).toBe(false);
    expect(temp.expiresAt).toBeGreaterThan(t0);

    // Far in the future, permanent watches survive while temporary watch expires
    expect(wm.listWatches(t0 + 365 * 24 * 3600_000)).toHaveLength(2);
    await wm.flush();

    // Reload from disk preserves permanent watches
    const wmReloaded = new WatchManager(dir);
    const loaded = wmReloaded.listWatches(t0 + 365 * 24 * 3600_000);
    expect(loaded).toHaveLength(2);
    expect(loaded.every((w) => w.permanent && w.expiresAt === null)).toBe(true);
    await wmReloaded.flush();
  });

  it('delays watch firing by delaySeconds, uses fresh window/sensitivity on fire, supports cancel and stale discard', async () => {
    const dir = makeDir();
    const policy = { ...defaultDesktopContextConfig(), watchCooldownSec: 60 };
    const t0 = Date.now();
    const wm = new WatchManager(dir);

    const w = wm.createWatch({
      kind: 'app_opened',
      origin: 'user_requested',
      match: { processPattern: 'eldenring' },
      reason: 'Check screen after launch splash',
      delaySeconds: 30,
      attachScreenshot: true,
    }, policy, t0);

    // Initial match arms pending delay instead of firing immediately
    expect(wm.evaluate({
      nowMs: t0,
      windowInfo: makeWin({ processName: 'steam.exe', title: 'Steam' }),
      scene: 'entertainment_game',
      prevScene: 'casual',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [{ kind: 'app_opened', ts: t0, processName: 'eldenring.exe', title: 'ELDEN RING' }],
      policy,
    })).toEqual([]);
    expect(wm.listWatches(t0 + 1_000)).toHaveLength(1);

    // Before delay elapses -> still waiting
    expect(wm.evaluate({
      nowMs: t0 + 29_000,
      windowInfo: makeWin({ processName: 'eldenring.exe', title: 'Loading' }),
      scene: 'entertainment_game',
      prevScene: 'entertainment_game',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [],
      policy,
    })).toEqual([]);

    // At delay maturity -> fires with FRESH foreground window & scene
    const fired = wm.evaluate({
      nowMs: t0 + 30_000,
      windowInfo: makeWin({ processName: 'eldenring.exe', title: 'ELDEN RING - Main Menu', fullscreen: true }),
      scene: 'entertainment_game',
      prevScene: 'entertainment_game',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [],
      policy,
    });
    expect(fired).toHaveLength(1);
    expect(fired[0]!.watch.id).toBe(w.id);
    expect(fired[0]!.windowInfo.title).toBe('ELDEN RING - Main Menu');
    expect(fired[0]!.attachScreenshot).toBe(true);
    expect(wm.listWatches(t0 + 31_000)).toHaveLength(0);

    // Sensitivity re-check at fire time defers firing while sensitive window is active, then fires safely once exited
    const wSens = wm.createWatch({
      kind: 'app_opened',
      origin: 'user_requested',
      match: { processPattern: 'launcher' },
      reason: 'Check launcher after login',
      delaySeconds: 10,
      attachScreenshot: true,
    }, policy, t0 + 40_000);
    expect(wm.evaluate({
      nowMs: t0 + 41_000,
      windowInfo: makeWin({ processName: 'launcher.exe', title: 'Launcher' }),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [{ kind: 'app_opened', ts: t0 + 41_000, processName: 'launcher.exe', title: 'Launcher' }],
      policy,
    })).toEqual([]);
    expect(wm.evaluate({
      nowMs: t0 + 51_000,
      windowInfo: makeWin({ processName: 'bitwarden.exe', title: 'Bitwarden Vault' }),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [],
      policy,
    })).toEqual([]);
    expect(wm.listWatches(t0 + 52_000).some((x) => x.id === wSens.id)).toBe(true);
    const afterSensExit = wm.evaluate({
      nowMs: t0 + 55_000,
      windowInfo: makeWin({ processName: 'launcher.exe', title: 'Launcher Ready' }),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [],
      policy,
    });
    expect(afterSensExit).toHaveLength(1);
    expect(afterSensExit[0]!.watch.id).toBe(wSens.id);
    expect(afterSensExit[0]!.attachScreenshot).toBe(true);

    // window_dwell + delaySeconds attaches eventWindowInfo for retroactive privacy checks
    wm.createWatch({
      kind: 'window_dwell',
      origin: 'user_requested',
      match: { processPattern: 'chrome', dwellSeconds: 5 },
      reason: 'Check tab dwell',
      delaySeconds: 10,
    }, policy, t0 + 56_000);
    wm.evaluate({
      nowMs: t0 + 56_000,
      windowInfo: makeWin({ processName: 'chrome.exe', title: 'PrivateTab - Google Chrome' }),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [],
      policy,
    });
    wm.evaluate({
      nowMs: t0 + 62_000,
      windowInfo: makeWin({ processName: 'chrome.exe', title: 'PrivateTab - Google Chrome' }),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [],
      policy,
    });
    const dwellFired = wm.evaluate({
      nowMs: t0 + 73_000,
      windowInfo: makeWin({ processName: 'notepad.exe', title: 'Notes' }),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [],
      policy,
    });
    expect(dwellFired).toHaveLength(1);
    expect(dwellFired[0]!.eventWindowInfo).toEqual({ processName: 'chrome.exe', title: 'PrivateTab - Google Chrome' });

    // idle_for + delaySeconds cancels cleanly if user returns during delay
    wm.createWatch({
      kind: 'idle_for',
      origin: 'user_requested',
      match: { dwellSeconds: 60 },
      reason: 'Check idle after delay',
      delaySeconds: 30,
    }, policy, t0 + 80_000);
    wm.evaluate({
      nowMs: t0 + 80_000,
      windowInfo: makeWin(),
      scene: 'away',
      prevScene: 'casual',
      idleMs: 120_000,
      prevIdleMs: 120_000,
      sensorEvents: [],
      policy,
    });
    expect(wm.evaluate({
      nowMs: t0 + 120_000,
      windowInfo: makeWin(),
      scene: 'casual',
      prevScene: 'away',
      idleMs: 1_000,
      prevIdleMs: 120_000,
      sensorEvents: [],
      policy,
    })).toEqual([]);

    // Cancel clears pending delay before it fires; stale (>5m past fireAt) delay is discarded
    const wCancel = wm.createWatch({
      kind: 'app_opened',
      origin: 'user_requested',
      match: { processPattern: 'foo' },
      reason: 'Will cancel',
      delaySeconds: 10,
    }, policy, t0 + 60_000);
    wm.evaluate({
      nowMs: t0 + 61_000,
      windowInfo: makeWin(),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [{ kind: 'app_opened', ts: t0 + 61_000, processName: 'foo.exe', title: 'Foo' }],
      policy,
    });
    expect(wm.cancelWatch(wCancel.id)).toBe(true);

    wm.createWatch({
      kind: 'app_opened',
      origin: 'user_requested',
      match: { processPattern: 'bar' },
      reason: 'Will go stale',
      delaySeconds: 10,
    }, policy, t0 + 70_000);
    wm.evaluate({
      nowMs: t0 + 71_000,
      windowInfo: makeWin(),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [{ kind: 'app_opened', ts: t0 + 71_000, processName: 'bar.exe', title: 'Bar' }],
      policy,
    });
    // Jump 6 minutes past fireAt -> discarded cleanly
    expect(wm.evaluate({
      nowMs: t0 + 71_000 + 6 * 60_000,
      windowInfo: makeWin(),
      scene: 'casual',
      prevScene: 'casual',
      idleMs: 500,
      prevIdleMs: 500,
      sensorEvents: [],
      policy,
    })).toEqual([]);

    await wm.flush();
  });

  it('formats relative ages in Chinese cleanly for model-facing context', async () => {
    const { formatClockHM, formatRelativeAgeZh } = await import('../src/timeline.ts');
    expect(formatRelativeAgeZh(0)).toBe('刚刚');
    expect(formatRelativeAgeZh(9_000)).toBe('刚刚');
    expect(formatRelativeAgeZh(35_000)).toBe('35秒前');
    expect(formatRelativeAgeZh(6 * 60_000)).toBe('6分钟前');
    expect(formatRelativeAgeZh(95 * 60_000)).toBe('1小时35分钟前');
    expect(formatRelativeAgeZh(7 * 3600_000)).toBe('7小时前');
    expect(formatClockHM(new Date('2026-12-21T00:30:00').getTime())).toBe('00:30');
  });
});
