import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuxiliaryModelClient, isWithinQuietHours, ModelPoolStore, type CompanionGuardrailsReader } from 'companion-runtime';
import {
  AntiRepeatLedger,
  classifyScene,
  FocusSignalBus,
  ProactiveEngine,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
} from '../src/index.ts';

function makeGuardrails(opts: { privacyMode?: boolean; quietHoursEnabled?: boolean; quietStartHour?: number; quietEndHour?: number } = {}): {
  reader: CompanionGuardrailsReader;
  state: { privacyMode: boolean; quietHoursEnabled: boolean; quietStartHour: number; quietEndHour: number };
} {
  const state = {
    privacyMode: opts.privacyMode ?? false,
    quietHoursEnabled: opts.quietHoursEnabled ?? true,
    quietStartHour: opts.quietStartHour ?? 23,
    quietEndHour: opts.quietEndHour ?? 8,
  };
  const reader: CompanionGuardrailsReader = {
    isPrivacyMode: () => state.privacyMode,
    isQuietHours: (hour = new Date().getHours()) =>
      state.quietHoursEnabled && isWithinQuietHours(hour, state.quietStartHour, state.quietEndHour),
    getSnapshot: () => ({ ...state }),
  };
  return { reader, state };
}

describe('companion-proactive gate chain', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function setup(
    opts: {
      startNowMs?: number;
      deliver?: (p: { contextHint: string; kind: string; topicKey: string }) => Promise<boolean | 'queued'> | boolean | 'queued';
      readActivitySummary?: () => string | null;
    } = {},
  ) {
    const startNowMs = opts.startNowMs ?? new Date(2026, 11, 17, 14, 0, 0).getTime();
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-'));
    dirs.push(dir);
    let now = startNowMs;
    let draftLlmCalls = 0;
    const tierStore = new ModelPoolStore(dir);
    tierStore.upsertProfile({ id: 'pro-dec', capability: 'decision', baseUrl: 'https://mock.test/v1beta', model: 'r', apiKey: 'k' });
    tierStore.bindSlot('proactive.scene', 'pro-dec');
    const fakeFetch = (async () => {
      draftLlmCalls += 1;
      return new Response(JSON.stringify({
        model: 'r',
        answers: { scene: { type: 'choice', choice: 'casual', confidence: 0.9 } },
        usage: { inputTokens: 10 },
      }), { status: 200 });
    }) as typeof fetch;

    const client = new AuxiliaryModelClient({ store: tierStore, fetchImpl: fakeFetch });
    const guardrails = makeGuardrails();
    const delivered: Array<{ contextHint: string; kind: string; topicKey: string }> = [];
    let activityReads = 0;

    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: guardrails.reader,
      getAfkPolicy: () => ({ afkDeferEnabled: true, afkMinutes: 3 }),
      client,
      deliver: (p) => {
        if (opts.deliver) return opts.deliver(p);
        delivered.push(p);
        return 'queued';
      },
      readActivitySummary: () => {
        activityReads += 1;
        return opts.readActivitySummary ? opts.readActivitySummary() : '正在看代码编辑器';
      },
      now: () => now,
    });

    return {
      engine, guardrails, delivered,
      getActivityReads: () => activityReads,
      getDraftLlmCalls: () => draftLlmCalls,
      advanceMinutes: (m: number) => { now += m * 60_000; },
      setTime: (ms: number) => { now = ms; },
    };
  }

  it('handles quiet hours across midnight correctly', () => {
    expect(isWithinQuietHours(23, 23, 8)).toBe(true);
    expect(isWithinQuietHours(3, 23, 8)).toBe(true);
    expect(isWithinQuietHours(8, 23, 8)).toBe(false);
    expect(isWithinQuietHours(15, 23, 8)).toBe(false);
    expect(isWithinQuietHours(14, 13, 15)).toBe(true);
  });

  it('hands objective cues directly to the main model (zero small-model drafting), enforces anti-repeat, respects privacyMode, and backs off when ignored', async () => {
    let activity = '正在看文档';
    const ctx = setup({ readActivitySummary: () => activity });
    ctx.engine.updateConfig({ startupGreeting: false, naturalRhythm: false });

    // Still in initial cooldown -> blocked
    expect((await ctx.engine.maybeTrigger()).reasonCode).toBe('cooldown_active');

    // Advance past 45 min cooldown -> queues for main model with zero small-model drafting calls
    ctx.advanceMinutes(50);
    const ok1 = await ctx.engine.maybeTrigger();
    expect(ok1.ok).toBe(true);
    expect(ok1.reasonCode).toBe('queued');
    expect(ctx.getDraftLlmCalls()).toBe(0);
    expect(ctx.delivered).toHaveLength(1);
    const spoken = '下午好呀，刚刚有没有顺手喝口水？';
    expect(ctx.engine.validateOutboundSpeech(spoken)).toEqual({ ok: true });
    ctx.engine.confirmPendingDelivery(spoken);
    expect(ctx.engine.getStatus().effectiveCooldownMinutes).toBe(90);

    // 60 min later -> still in 90 min backed-off cooldown!
    ctx.advanceMinutes(60);
    expect((await ctx.engine.maybeTrigger()).reasonCode).toBe('cooldown_active');

    // Forced trigger queues, and exact repeat from main model is blocked by outbound Anti-Repeat
    const rep = await ctx.engine.maybeTrigger({ force: true });
    expect(rep.ok).toBe(true);
    expect(ctx.engine.validateOutboundSpeech(spoken)).toEqual({ ok: false, reason: 'blocked_anti_repeat' });
    ctx.engine.abortPendingDelivery(0);

    // Global Layer-0 privacy mode prevents reading desktop activity summary while still allowing a generic check-in
    ctx.guardrails.state.privacyMode = true;
    const readsBefore = ctx.getActivityReads();
    const privRes = await ctx.engine.maybeTrigger({ force: true });
    expect(privRes.ok).toBe(true);
    expect(ctx.getActivityReads()).toBe(readsBefore);
  });

  it('preempts outreach atomically if user engages while delivery is in flight', async () => {
    let releaseDeliver!: (ok: boolean) => void;
    const ctx = setup({
      deliver: () => new Promise<boolean>((r) => { releaseDeliver = r; }),
    });
    ctx.advanceMinutes(50);

    const pending = ctx.engine.maybeTrigger();
    await new Promise((r) => setTimeout(r, 15));
    ctx.engine.noteUserEngagement();
    releaseDeliver(true);

    const res = await pending;
    expect(res.ok).toBe(false);
    expect(res.reasonCode).toBe('preempted_by_user');
    expect(ctx.delivered).toHaveLength(0);
    expect(ctx.engine.ledger.getRecent()).toHaveLength(0);
  });

  it('blocks proactive outreach when a fullscreen app/game is active or the user is actively typing/speaking', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-sense-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 15, 0, 0).getTime();
    let fullscreen = true;
    let busy = false;
    const tierStore = new ModelPoolStore(dir);
    const client = new AuxiliaryModelClient({ store: tierStore });

    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeGuardrails().reader,
      client,
      deliver: () => true,
      isFullscreenActive: () => fullscreen,
      isUserBusy: () => busy,
      now: () => now,
    });
    engine.updateConfig({ sceneAwareEnabled: false });
    now += 60 * 60_000;

    expect((await engine.maybeTrigger()).reasonCode).toBe('fullscreen_active');
    fullscreen = false;
    busy = true;
    expect((await engine.maybeTrigger()).reasonCode).toBe('user_busy');
    await engine.flush();
  });

  it('fires startup greeting shortly after launch without 45m lock, suppresses delayed greeting after user engagement, and resets AFK break timer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-p1-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 14, 0, 0).getTime();
    let idleMs = 10_000;
    const tierStore = new ModelPoolStore(dir, () => ({
      baseUrl: 'https://mock.local/v1',
      model: 'm',
      apiKey: 'k',
    }));
    const client = new AuxiliaryModelClient({
      store: tierStore,
      fetchImpl: (async () => new Response(JSON.stringify({
        choices: [{ message: { content: '下午好呀，刚忙完一阵吗？' } }],
      }), { status: 200 })) as unknown as typeof fetch,
    });
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeGuardrails().reader,
      getAfkPolicy: () => ({ afkDeferEnabled: true, afkMinutes: 3 }),
      client,
      deliver: () => true,
      getSystemIdleMs: () => idleMs,
      now: () => now,
    });

    // 20s after launch -> startup greeting fires immediately (not stuck behind 45m cooldown)
    now += 20_000;
    const greet = await engine.maybeTrigger();
    expect(greet.ok).toBe(true);
    expect(greet.topicKey).toMatch(/^greeting:/);

    // Simulate user AFK overnight (2 hours OS idle) -> continuous desk session timer resets so break reminder won't false-alarm!
    now += 180 * 60_000;
    idleMs = 120 * 60_000;
    const afterAfk = await engine.maybeTrigger();
    // Should NOT pick break_reminder after AFK reset!
    expect(afterAfk.topicKey).not.toBe('break:reminder');

    await engine.flush();
  });

  it('aligns gentle_checkin 2h topic cooldown with OutreachLedger (no 12h spin loop)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-r3-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 14, 0, 0).getTime();
    let llmCalls = 0;
    const replies = [
      '下午茶时间到了，稍微歇口气呀。',
      '忙到现在辛苦啦，喝杯水放松一下。',
    ];
    const tierStore = new ModelPoolStore(dir, () => ({
      baseUrl: 'https://mock.local/v1',
      model: 'm',
      apiKey: 'k',
    }));
    const client = new AuxiliaryModelClient({
      store: tierStore,
      fetchImpl: (async () => {
        const text = replies[Math.min(llmCalls, replies.length - 1)]!;
        llmCalls += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeGuardrails().reader,
      getAfkPolicy: () => ({ afkDeferEnabled: true, afkMinutes: 3 }),
      client,
      deliver: () => true,
      readActivitySummary: () => '正在浏览网页',
      getSystemIdleMs: () => 15_000, // active user (< AFK threshold)
      now: () => now,
    });
    engine.updateConfig({ startupGreeting: false, breakReminder: false, intervalMinutes: 45, naturalRhythm: false });

    // First gentle_checkin after 50m -> succeeds
    now += 50 * 60_000;
    const r1 = await engine.maybeTrigger();
    expect(r1.ok).toBe(true);
    expect(r1.topicKey).toBe('checkin:gentle');
    engine.noteUserEngagement();

    // 2h 10m later (well under 12h default!) -> gentle_checkin MUST succeed instead of hitting blocked_anti_repeat
    now += 130 * 60_000;
    const r2 = await engine.maybeTrigger();
    expect(r2.ok).toBe(true);
    expect(r2.topicKey).toBe('checkin:gentle');

    await engine.flush();
    await tierStore.flush();
  });

  it('classifies scenes across 4-level waterfall (AFK, FocusLock, user rules, gamepad/D3D/path, apps/browser) and accelerates game companion while quieting deep work', async () => {
    const baseInput = (patch: Partial<InputActivitySnapshot> = {}): InputActivitySnapshot => ({
      idleMs: 1_000,
      keyboardMouseIdleMs: 1_000,
      gamepadIdleMs: null,
      gamepadActive: false,
      intensity: 'medium',
      activeTicksInWindow: 15,
      windowSec: 30,
      ...patch,
    });
    const baseWin = (patch: Partial<ForegroundWindowInfo> = {}): ForegroundWindowInfo => ({
      title: 'Untitled',
      processName: 'unknown.exe',
      processPath: null,
      fullscreen: false,
      fullscreenKind: 'none',
      ...patch,
    });

    // 1. AFK overrides everything
    expect(classifyScene({
      windowInfo: baseWin({ fullscreen: true, fullscreenKind: 'd3d_game' }),
      input: baseInput({ idleMs: 5 * 60_000, gamepadActive: false }),
      afkDeferEnabled: true,
      afkMinutes: 3,
      privacyMode: false,
      rules: [],
      focusLock: null,
    }).scene).toBe('away');

    // 2. FocusSignalBus lock overrides game/browser into deep_work
    const bus = new FocusSignalBus();
    bus.setFocusLock('world:pomodoro', true, { label: '番茄钟专注中' });
    expect(classifyScene({
      windowInfo: baseWin({ processName: 'chrome.exe', title: '哔哩哔哩' }),
      input: baseInput(),
      afkDeferEnabled: true,
      afkMinutes: 3,
      privacyMode: false,
      rules: [],
      focusLock: bus.getActiveLock(),
    })).toMatchObject({ scene: 'deep_work', source: 'focus_lock' });
    bus.setFocusLock('world:pomodoro', false);

    // 3. Hardware signals: gamepad & Steam path & presentation mode
    expect(classifyScene({
      windowInfo: baseWin(),
      input: baseInput({ gamepadActive: true, gamepadIdleMs: 500 }),
      afkDeferEnabled: true,
      afkMinutes: 3,
      privacyMode: true, // works even in privacyMode!
      rules: [],
      focusLock: null,
    })).toMatchObject({ scene: 'entertainment_game', source: 'hardware_signal' });

    expect(classifyScene({
      windowInfo: baseWin({ processName: 'MyNewGame-Win64-Shipping.exe', processPath: 'D:\\Steam\\steamapps\\common\\BrandNew\\MyNewGame-Win64-Shipping.exe' }),
      input: baseInput(),
      afkDeferEnabled: true,
      afkMinutes: 3,
      privacyMode: false,
      rules: [],
      focusLock: null,
    })).toMatchObject({ scene: 'entertainment_game', source: 'hardware_signal' });

    expect(classifyScene({
      windowInfo: baseWin({ fullscreen: true, fullscreenKind: 'presentation' }),
      input: baseInput(),
      afkDeferEnabled: true,
      afkMinutes: 3,
      privacyMode: true,
      rules: [],
      focusLock: null,
    })).toMatchObject({ scene: 'deep_work', source: 'hardware_signal' });

    // 4. Built-in apps & browser heuristics + user rule override
    expect(classifyScene({
      windowInfo: baseWin({ processName: 'Code.exe', title: 'engine.ts - Coopanion' }),
      input: baseInput(),
      afkDeferEnabled: true,
      afkMinutes: 3,
      privacyMode: false,
      rules: [],
      focusLock: null,
    }).scene).toBe('deep_work');

    expect(classifyScene({
      windowInfo: baseWin({ processName: 'msedge.exe', title: '黑神话悟空 Boss 攻略 - 哔哩哔哩' }),
      input: baseInput(),
      afkDeferEnabled: true,
      afkMinutes: 3,
      privacyMode: false,
      rules: [],
      focusLock: null,
    }).scene).toBe('entertainment_game');

    expect(classifyScene({
      windowInfo: baseWin({ processName: 'msedge.exe', title: 'Pull Request #42 · GitHub' }),
      input: baseInput(),
      afkDeferEnabled: true,
      afkMinutes: 3,
      privacyMode: false,
      rules: [],
      focusLock: null,
    }).scene).toBe('deep_work');

    expect(classifyScene({
      windowInfo: baseWin({ processName: 'Code.exe', title: 'MyGame' }),
      input: baseInput(),
      afkDeferEnabled: true,
      afkMinutes: 3,
      privacyMode: false,
      rules: [{ id: 'r1', pattern: 'Code.exe', mode: 'entertainment_game' }],
      focusLock: null,
    })).toMatchObject({ scene: 'entertainment_game', source: 'user_rule' });

    // 5. End-to-end ProactiveEngine: AFK defers infinitely, deep_work quiets, fullscreen D3D game accelerates pacing!
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-2a-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 15, 0, 0).getTime();
    let winState: ForegroundWindowInfo = baseWin({ processName: 'Code.exe', title: 'index.ts' });
    let inState: InputActivitySnapshot = baseInput({ idleMs: 10 * 60_000, intensity: 'idle' });
    const tierStore = new ModelPoolStore(dir, () => ({ baseUrl: 'https://mock.local/v1', model: 'm', apiKey: 'k' }));
    const client = new AuxiliaryModelClient({
      store: tierStore,
      fetchImpl: (async () => new Response(JSON.stringify({
        choices: [{ message: { content: '这波走位太极限啦，稳住稳住！' } }],
      }), { status: 200 })) as unknown as typeof fetch,
    });
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeGuardrails().reader,
      getAfkPolicy: () => ({ afkDeferEnabled: true, afkMinutes: 3 }),
      client,
      focusBus: bus,
      deliver: () => true,
      readForegroundWindow: () => winState,
      readInputActivity: () => inState,
      isUserBusy: () => true, // simulates active keyboard/mouse input
      isVoiceActive: () => false,
      now: () => now,
    });
    engine.updateConfig({ startupGreeting: false, intervalMinutes: 45, gameCooldownMultiplier: 0.4, gameMinIntervalMinutes: 8, naturalRhythm: false });

    // 5a. AFK (10 min idle) -> indefinitely deferred (`user_away`) even after 2 hours
    now += 120 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('user_away');

    // 5b. User returns in VS Code -> silenced (`deep_work_quiet`)
    inState = baseInput({ idleMs: 500, intensity: 'medium' });
    expect((await engine.maybeTrigger()).reasonCode).toBe('deep_work_quiet');

    // 5c. User launches fullscreen D3D game with intense gamepad play -> accelerates cooldown!
    // Base 45m * 0.4 * 0.75 (intense) = 13.5m (~14m), so after 15m since user engagement it MUST fire!
    engine.noteUserEngagement();
    winState = baseWin({ processName: 'eldenring.exe', title: 'ELDEN RING', fullscreen: true, fullscreenKind: 'd3d_game' });
    inState = baseInput({ idleMs: 200, gamepadIdleMs: 200, gamepadActive: true, intensity: 'intense', activeTicksInWindow: 25 });
    now += 15 * 60_000;
    const gameRes = await engine.maybeTrigger();
    expect(gameRes.ok).toBe(true);
    expect(gameRes.topicKey).toBe('companion:game');

    await engine.flush();
    await tierStore.flush();
  });

  it('respects custom ignore rules, does not auto-tag javaw.exe as game, honors gameMinIntervalMinutes < 10, and gates AI classifier behind quiet hours', async () => {
    const baseInput: InputActivitySnapshot = {
      idleMs: 1_000, keyboardMouseIdleMs: 1_000, gamepadIdleMs: null, gamepadActive: false,
      intensity: 'medium', activeTicksInWindow: 15, windowSec: 30,
    };
    const baseWin = (patch: Partial<ForegroundWindowInfo>): ForegroundWindowInfo => ({
      title: 'App', processName: 'unknown.exe', processPath: null, fullscreen: false, fullscreenKind: 'none', ...patch,
    });

    // `ignore` rule ("不干预，交给自动判断") stops custom-rule override and hands off to Level 1/2 automatic detection
    expect(classifyScene({
      windowInfo: baseWin({ processName: 'Code.exe', title: 'notes.md' }),
      input: baseInput,
      afkDeferEnabled: true, afkMinutes: 3, privacyMode: false,
      rules: [
        { id: 'r1', pattern: 'Code.exe', mode: 'ignore' },
        { id: 'r2', pattern: 'Code.exe', mode: 'entertainment_game' },
      ],
      focusLock: null,
    })).toMatchObject({ scene: 'deep_work', source: 'builtin_rule' });

    // `javaw.exe` (Java desktop apps) is NOT blindly tagged as entertainment_game
    expect(classifyScene({
      windowInfo: baseWin({ processName: 'javaw.exe', title: 'DBeaver' }),
      input: baseInput,
      afkDeferEnabled: true, afkMinutes: 3, privacyMode: false, rules: [], focusLock: null,
    }).scene).toBe('casual');

    // `gameMinIntervalMinutes = 4` fires after 5 min (not clamped to 10!) and quiet hours block AI classifier LLM calls
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-audit-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 2, 0, 0).getTime(); // 02:00 AM (quiet hours 23..8)
    let llmCalls = 0;
    const tierStore = new ModelPoolStore(dir, () => ({ baseUrl: 'https://mock.local/v1', model: 'm', apiKey: 'k' }));
    const client = new AuxiliaryModelClient({
      store: tierStore,
      fetchImpl: (async () => {
        llmCalls += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: '稳住这波操作！' } }] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    let curWin = baseWin({ processName: 'mysteryapp.exe', title: 'Mystery' });
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeGuardrails({ quietStartHour: 23, quietEndHour: 8 }).reader,
      getAfkPolicy: () => ({ afkDeferEnabled: true, afkMinutes: 3 }),
      client,
      deliver: () => true,
      readForegroundWindow: () => curWin,
      readInputActivity: () => ({ ...baseInput, gamepadActive: curWin.processName === 'eldenring.exe', intensity: 'intense' }),
      now: () => now,
    });
    engine.updateConfig({
      startupGreeting: false, aiSceneClassifierEnabled: true,
      intervalMinutes: 10, gameCooldownMultiplier: 0.4, gameMinIntervalMinutes: 4, naturalRhythm: false,
    });

    // At 02:00 AM during quiet hours -> zero AI scene classifier calls!
    now += 60 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('quiet_hours');
    expect(llmCalls).toBe(0);

    // Move to 15:00 PM in game -> after 5 min (> gameMinIntervalMinutes 4), game_companion triggers cleanly
    now = new Date(2026, 11, 17, 15, 0, 0).getTime();
    engine.noteUserEngagement();
    curWin = baseWin({ processName: 'eldenring.exe', title: 'ELDEN RING', fullscreen: true, fullscreenKind: 'd3d_game' });
    now += 5 * 60_000;
    const res = await engine.maybeTrigger();
    expect(res.ok).toBe(true);
    expect(res.topicKey).toBe('companion:game');

    await engine.flush();
    await tierStore.flush();
  });

  it('guards readError, ignores topicCooldownMs<=0 on clock skew, re-validates after AI classification, prevents double-commit, scrubs privacyMode, recognizes macOS/Linux apps, and emits factual signals', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-reg-'));
    dirs.push(dir);
    const { mkdirSync, statSync } = await import('node:fs');

    // 1. P0-4: AntiRepeatLedger refuses overwrite on startup readError
    const blockedDir = join(dir, 'blocked');
    mkdirSync(join(blockedDir, 'proactive_history.json'), { recursive: true });
    const blockedLedger = new AntiRepeatLedger(blockedDir);
    expect(blockedLedger.isLoadBlocked()).toBe(true);
    blockedLedger.recordDelivered({ text: 'hi', topicKey: 't1', deliveredAt: '2026-12-17T10:00:00Z' });
    await blockedLedger.flush();
    expect(statSync(join(blockedDir, 'proactive_history.json')).isDirectory()).toBe(true);

    // 2. P2-7: topicCooldownMs <= 0 does NOT falsely trigger even under backward clock skew
    const ledger = new AntiRepeatLedger(join(dir, 'ledger'));
    const futureMs = Date.parse('2026-12-17T12:00:00Z');
    const skewedPastMs = futureMs - 60_000;
    ledger.recordDelivered({ text: 'earlier greeting', topicKey: 'topic:x', deliveredAt: new Date(futureMs).toISOString() });
    expect(ledger.isTopicOnCooldown('topic:x', 0, skewedPastMs)).toBe(false);
    expect(ledger.check('brand new draft', 'topic:x', skewedPastMs, 0).allowed).toBe(true);
    expect(ledger.isTopicOnCooldown('topic:x', 60_000, futureMs + 10_000)).toBe(true);
    await ledger.flush();

    // 3. Cross-platform macOS/Linux app names & defensive privacyMode scrubbing
    const baseIn: InputActivitySnapshot = {
      idleMs: 500, keyboardMouseIdleMs: 500, gamepadIdleMs: null, gamepadActive: false,
      intensity: 'medium', activeTicksInWindow: 10, windowSec: 30,
    };
    expect(classifyScene({
      windowInfo: { title: 'App.swift', processName: 'Xcode', processPath: null, fullscreen: false, fullscreenKind: 'none' },
      input: baseIn, afkDeferEnabled: true, afkMinutes: 3, privacyMode: false, rules: [], focusLock: null,
    }).scene).toBe('deep_work');
    expect(classifyScene({
      windowInfo: { title: 'Movie.mkv', processName: 'mpv', processPath: null, fullscreen: false, fullscreenKind: 'none' },
      input: baseIn, afkDeferEnabled: true, afkMinutes: 3, privacyMode: false, rules: [], focusLock: null,
    }).scene).toBe('entertainment_game');
    const privAssess = classifyScene({
      windowInfo: { title: 'Secret Bank', processName: 'chrome.exe', processPath: '/secret/path', fullscreen: false, fullscreenKind: 'none' },
      input: baseIn, afkDeferEnabled: true, afkMinutes: 3, privacyMode: true, rules: [], focusLock: null,
    });
    expect(privAssess.title).toBeNull();
    expect(privAssess.processName).toBeNull();

    // 4. P1-8: Re-validates preemption & fresh window after async AI scene classification; plus clampInt/Float & double-commit guard & factual hints
    let now = new Date(2026, 11, 17, 15, 0, 0).getTime();
    let releaseAi!: () => void;
    let curWin: ForegroundWindowInfo = { title: 'Mystery', processName: 'mystery.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    const tierStore = new ModelPoolStore(dir);
    tierStore.upsertProfile({ id: 'scene-dec', capability: 'decision', baseUrl: 'https://mock.local/v1beta', model: 'gemini-decision-2', apiKey: 'k' });
    tierStore.bindSlot('proactive.scene', 'scene-dec');
    const client = new AuxiliaryModelClient({
      store: tierStore,
      fetchImpl: (async (_url: unknown, init?: { body?: string }) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { questions?: Record<string, unknown> };
        if (body.questions?.scene) {
          await new Promise<void>((r) => { releaseAi = r; });
          return new Response(JSON.stringify({
            answers: { scene: { type: 'choice', choice: 'casual', confidence: 0.9 } },
            usage: { inputTokens: 10 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ answers: { ping: { type: 'noul', noul: 0.5, confidence: 0.5 } } }), { status: 200 });
      }) as typeof fetch,
    });
    let engineRef!: ProactiveEngine;
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeGuardrails({ quietStartHour: 0, quietEndHour: 0 }).reader,
      getAfkPolicy: () => ({ afkDeferEnabled: true, afkMinutes: 3 }),
      client,
      deliver: (p) => {
        // Simulate a host that synchronously confirms delivery AND returns true
        engineRef.confirmPendingDelivery(p.contextHint);
        return true;
      },
      readForegroundWindow: () => curWin,
      readInputActivity: () => baseIn,
      now: () => now,
    });
    engineRef = engine;
    engine.updateConfig({ startupGreeting: false, aiSceneClassifierEnabled: true, intervalMinutes: 30, naturalRhythm: false });

    // P2-1: clampInt/Float reject null/empty/boolean
    const cfgBefore = engine.getConfig();
    const badPatch: Record<string, unknown> = {
      intervalMinutes: null,
      breakMinutes: '',
      gameCooldownMultiplier: false,
    };
    engine.updateConfig(badPatch);
    expect(engine.getConfig().intervalMinutes).toBe(cfgBefore.intervalMinutes);
    expect(engine.getConfig().breakMinutes).toBe(cfgBefore.breakMinutes);
    expect(engine.getConfig().gameCooldownMultiplier).toBe(cfgBefore.gameCooldownMultiplier);

    // Trigger AI classification, then switch foreground to VS Code while AI classification is in flight -> MUST block as deep_work_quiet!
    now += 40 * 60_000;
    const pendingTrigger = engine.maybeTrigger();
    await new Promise((r) => setTimeout(r, 15));
    curWin = { title: 'main.ts', processName: 'Code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    releaseAi();
    const afterSwitch = await pendingTrigger;
    expect(afterSwitch.ok).toBe(false);
    expect(afterSwitch.reasonCode).toBe('deep_work_quiet');

    // Honest epistemology: game_companion contextHint reports verifiable signals without speculative "激战" narrative
    const gameCand = engine.selectCandidate(now, true, {
      scene: 'entertainment_game',
      source: 'hardware_signal',
      reason: 'gamepad',
      processName: 'eldenring.exe',
      title: 'ELDEN RING',
      fullscreen: true,
      gamepadActive: true,
      intensity: 'intense',
      idleMs: 100,
    });
    expect(gameCand?.kind).toBe('game_companion');
    expect(gameCand?.contextHint).toContain('ELDEN RING');
    expect(gameCand?.contextHint).toContain('高频输入');
    expect(gameCand?.contextHint).not.toContain('激战');

    // Synchronous confirmPendingDelivery inside deliver() MUST NOT double-commit ledger or streak
    curWin = { title: 'Notes', processName: 'notepad.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    const delivered = await engine.maybeTrigger({ force: true });
    expect(delivered.ok).toBe(true);
    expect(engine.ledger.getRecent()).toHaveLength(1);
    expect(engine.getStatus().unansweredStreak).toBe(1);

    engine.dispose();
    await engine.flush();
    await tierStore.flush();
  });

  it('applies per-cycle cooldown jitter and state-recovery buffer when naturalRhythm is enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-rhythm-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 14, 0, 0).getTime();
    const rngSeq = [0, 1, 0.5, 0.5]; // 0 -> 0.75x (34m), 1 -> 1.30x (59m), 0.5 -> 90s recovery buffer
    let rngIdx = 0;
    const rng = () => rngSeq[Math.min(rngIdx++, rngSeq.length - 1)]!;

    const tierStore = new ModelPoolStore(dir);
    const client = new AuxiliaryModelClient({ store: tierStore });
    const bus = new FocusSignalBus();

    let curWin: ForegroundWindowInfo = {
      title: 'Browser', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none',
    };
    let curIn: InputActivitySnapshot = {
      idleMs: 10_000, keyboardMouseIdleMs: 10_000, gamepadIdleMs: null, gamepadActive: false,
      intensity: 'low', activeTicksInWindow: 3, windowSec: 30,
    };

    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeGuardrails({ quietStartHour: 0, quietEndHour: 0 }).reader,
      getAfkPolicy: () => ({ afkDeferEnabled: true, afkMinutes: 3 }),
      client, focusBus: bus,
      deliver: () => true,
      readActivitySummary: () => '正在浏览网页',
      readForegroundWindow: () => curWin,
      readInputActivity: () => curIn,
      now: () => now,
      random: rng,
    });

    // Enabled by default
    expect(engine.getConfig().naturalRhythm).toBe(true);
    engine.updateConfig({ startupGreeting: false, breakReminder: false, intervalMinutes: 45 });

    // Cycle 1: rng=0 -> 0.75x * 45 = 34 min
    expect(engine.getStatus().effectiveCooldownMinutes).toBe(34);
    now += 33 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('cooldown_active');
    now += 2 * 60_000; // 35m >= 34m
    expect((await engine.maybeTrigger()).ok).toBe(true);

    // After delivery, rng=1 -> 1.30x * (45 * 2 streak) = 117 min
    expect(engine.getStatus().effectiveCooldownMinutes).toBe(117);
    // User engagement resets streak to 0 and re-rolls rng=0.5 -> 1.025x * 45 = 46 min
    engine.noteUserEngagement();
    expect(engine.getStatus().effectiveCooldownMinutes).toBe(46);

    // Enter deep_work while both cooldown and 2h gentle_checkin topic cooldown expire
    curWin = { title: 'app.ts', processName: 'Code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    now += 130 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('deep_work_quiet');

    // Return to casual -> recovery buffer (rng=0.5 -> 90s) prevents instant popup
    curWin = { title: 'Browser', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    expect((await engine.maybeTrigger()).reasonCode).toBe('cooldown_active');
    now += 60_000; // 60s < 90s
    expect((await engine.maybeTrigger()).reasonCode).toBe('cooldown_active');
    now += 35_000; // 95s >= 90s -> fires naturally!
    expect((await engine.maybeTrigger()).ok).toBe(true);

    // FocusSignalBus break_started clears recovery hold immediately
    engine.noteUserEngagement();
    curWin = { title: 'app.ts', processName: 'Code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    now += 130 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('deep_work_quiet');
    bus.notifyBreakStarted('pomodoro');
    curWin = { title: 'Browser', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    expect((await engine.maybeTrigger()).ok).toBe(true);

    // workQuietEnabled: false while remaining in a deep_work app MUST NOT starve outreach across ticks
    engine.noteUserEngagement();
    engine.updateConfig({ workQuietEnabled: false });
    curWin = { title: 'app.ts', processName: 'Code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    now += 10 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('cooldown_active');
    now += 130 * 60_000;
    expect((await engine.maybeTrigger()).ok).toBe(true);
    engine.updateConfig({ workQuietEnabled: true });

    // Turning naturalRhythm off reverts strictly to deterministic base interval
    engine.noteUserEngagement();
    engine.updateConfig({ naturalRhythm: false });
    expect(engine.getStatus().effectiveCooldownMinutes).toBe(45);

    // Startup greeting also honors recovery buffer after returning from away
    const dir2 = mkdtempSync(join(tmpdir(), 'companion-proactive-rhythm-greet-'));
    dirs.push(dir2);
    let now2 = new Date(2026, 11, 17, 14, 0, 0).getTime();
    let idleMs2 = 10 * 60_000; // starts away
    const ts2 = new ModelPoolStore(dir2);
    const cl2 = new AuxiliaryModelClient({ store: ts2 });
    const eng2 = new ProactiveEngine({
      dir: join(dir2, 'proactive'),
      guardrails: makeGuardrails().reader,
      getAfkPolicy: () => ({ afkDeferEnabled: true, afkMinutes: 3 }),
      client: cl2,
      deliver: () => true,
      readForegroundWindow: () => ({ title: 'Browser', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }),
      readInputActivity: () => ({
        idleMs: idleMs2, keyboardMouseIdleMs: idleMs2, gamepadIdleMs: null, gamepadActive: false,
        intensity: idleMs2 < 5_000 ? 'medium' : 'idle', activeTicksInWindow: 1, windowSec: 30,
      }),
      now: () => now2,
      random: () => 0.5, // 90s recovery buffer
    });
    now2 += 30_000;
    expect((await eng2.maybeTrigger()).reasonCode).toBe('user_away');
    idleMs2 = 1_000;
    expect((await eng2.maybeTrigger()).reasonCode).toBe('cooldown_active');
    now2 += 95_000;
    const greetRes = await eng2.maybeTrigger();
    expect(greetRes.ok).toBe(true);
    expect(greetRes.topicKey).toMatch(/^greeting:/);
    eng2.dispose();
    await eng2.flush();
    await ts2.flush();

    engine.dispose();
    await engine.flush();
    await tierStore.flush();
  });

  it('keeps cooldown ticking during away, decouples recoveryBufferEnabled from naturalRhythm, and honors custom rhythm & buffer ranges', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-custom-rhythm-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 14, 0, 0).getTime();
    let idleMs = 1_000;
    const tierStore = new ModelPoolStore(dir);
    const client = new AuxiliaryModelClient({ store: tierStore });

    const makeEng = (randVal: number) => new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeGuardrails({ quietStartHour: 0, quietEndHour: 0 }).reader,
      getAfkPolicy: () => ({ afkDeferEnabled: true, afkMinutes: 3 }),
      client,
      deliver: () => true,
      readActivitySummary: () => '正在浏览网页',
      readForegroundWindow: () => ({ title: 'Browser', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' }),
      readInputActivity: () => ({
        idleMs, keyboardMouseIdleMs: idleMs, gamepadIdleMs: null, gamepadActive: false,
        intensity: idleMs < 5_000 ? 'medium' : 'idle', activeTicksInWindow: 1, windowSec: 30,
      }),
      now: () => now,
      random: () => randVal,
    });

    const engine = makeEng(0.5);
    // 1. Custom natural rhythm multiplier range + min <= max clamping invariants
    const c1 = engine.updateConfig({
      startupGreeting: false,
      breakReminder: false,
      intervalMinutes: 40,
      naturalRhythm: true,
      naturalRhythmMinMultiplier: 1.5, // > old max 1.3 -> raises max to 1.5
    });
    expect(c1.naturalRhythmMinMultiplier).toBe(1.5);
    expect(c1.naturalRhythmMaxMultiplier).toBe(1.5);
    expect(engine.getStatus().effectiveCooldownMinutes).toBe(60); // 40 * 1.5

    const c2 = engine.updateConfig({ naturalRhythmMinMultiplier: 1.0, naturalRhythmMaxMultiplier: 2.0 });
    expect(c2.naturalRhythmMinMultiplier).toBe(1.0);
    expect(c2.naturalRhythmMaxMultiplier).toBe(2.0);
    // rng=0.5 -> 1.5x * 40 = 60 min
    expect(engine.getStatus().effectiveCooldownMinutes).toBe(60);

    // Partial max < old min pulls min down; full inverted patch swaps; invalid values fall back cleanly
    const c2b = engine.updateConfig({ naturalRhythmMaxMultiplier: 0.6 });
    expect(c2b.naturalRhythmMinMultiplier).toBe(0.6);
    expect(c2b.naturalRhythmMaxMultiplier).toBe(0.6);
    const c2c = engine.updateConfig({ naturalRhythmMinMultiplier: 2.2, naturalRhythmMaxMultiplier: 0.8 });
    expect(c2c.naturalRhythmMinMultiplier).toBe(0.8);
    expect(c2c.naturalRhythmMaxMultiplier).toBe(2.2);
    const c2d = engine.updateConfig({
      naturalRhythmMinMultiplier: Number.NaN,
      naturalRhythmMaxMultiplier: 99,
      recoveryBufferMinSeconds: -10,
      recoveryBufferMaxSeconds: 9999,
    });
    expect(c2d.naturalRhythmMinMultiplier).toBe(0.8);
    expect(c2d.naturalRhythmMaxMultiplier).toBe(2.5);
    expect(c2d.recoveryBufferMinSeconds).toBe(0);
    expect(c2d.recoveryBufferMaxSeconds).toBe(600);

    // JSON array/object payloads must NOT coerce via Number([]) === 0
    const badJsonPatch = JSON.parse('{"naturalRhythmMinMultiplier":[],"naturalRhythmMaxMultiplier":[],"recoveryBufferMaxSeconds":[]}');
    const c2e = engine.updateConfig(badJsonPatch);
    expect(c2e.naturalRhythmMinMultiplier).toBe(0.8);
    expect(c2e.naturalRhythmMaxMultiplier).toBe(2.5);
    expect(c2e.recoveryBufferMinSeconds).toBe(0);
    expect(c2e.recoveryBufferMaxSeconds).toBe(600);

    // 2. Cooldown timer keeps running during away; with recoveryBufferEnabled=false, returning fires immediately!
    engine.updateConfig({ naturalRhythm: false, recoveryBufferEnabled: false, intervalMinutes: 40 });
    expect(engine.getStatus().effectiveCooldownMinutes).toBe(40);
    idleMs = 10 * 60_000; // user goes away (e.g. shower)
    now += 50 * 60_000; // 50 min > 40 min cooldown elapses while away
    expect((await engine.maybeTrigger()).reasonCode).toBe('user_away');
    idleMs = 1_000; // user returns -> timer already elapsed, fires immediately with no buffer!
    expect((await engine.maybeTrigger()).ok).toBe(true);

    // 3. Recovery buffer works independently when naturalRhythm=false with custom [min, max] seconds
    engine.noteUserEngagement();
    const c3 = engine.updateConfig({
      naturalRhythm: false,
      recoveryBufferEnabled: true,
      recoveryBufferMinSeconds: 10,
      recoveryBufferMaxSeconds: 20,
    });
    expect(c3.recoveryBufferMinSeconds).toBe(10);
    expect(c3.recoveryBufferMaxSeconds).toBe(20);
    idleMs = 10 * 60_000;
    now += 130 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('user_away');
    idleMs = 1_000;
    // rng=0.5 in [10, 20] -> 15s hold
    expect((await engine.maybeTrigger()).reasonCode).toBe('cooldown_active');
    now += 10_000; // 10s < 15s
    expect((await engine.maybeTrigger()).reasonCode).toBe('cooldown_active');
    now += 6_000; // 16s >= 15s -> fires!
    expect((await engine.maybeTrigger()).ok).toBe(true);

    // 3b. Zero-second [0, 0] buffer fires immediately; mid-hold max decrease clamps hold; disabling clears hold
    engine.noteUserEngagement();
    const cZero = engine.updateConfig({ recoveryBufferMinSeconds: 0, recoveryBufferMaxSeconds: 0 });
    expect(cZero.recoveryBufferMinSeconds).toBe(0);
    expect(cZero.recoveryBufferMaxSeconds).toBe(0);
    idleMs = 10 * 60_000;
    now += 130 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('user_away');
    idleMs = 1_000;
    expect((await engine.maybeTrigger()).ok).toBe(true);

    engine.noteUserEngagement();
    engine.updateConfig({ recoveryBufferEnabled: true, recoveryBufferMinSeconds: 100, recoveryBufferMaxSeconds: 200 });
    idleMs = 10 * 60_000;
    now += 130 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('user_away');
    idleMs = 1_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('cooldown_active'); // 150s hold armed
    // Decreasing max to 20s mid-hold clamps active hold down to 20s (also lowers min to 20s)
    const cClamped = engine.updateConfig({ recoveryBufferMaxSeconds: 20 });
    expect(cClamped.recoveryBufferMinSeconds).toBe(20);
    expect(cClamped.recoveryBufferMaxSeconds).toBe(20);
    now += 21_000;
    expect((await engine.maybeTrigger()).ok).toBe(true);

    engine.noteUserEngagement();
    engine.updateConfig({ recoveryBufferEnabled: true, recoveryBufferMinSeconds: 120, recoveryBufferMaxSeconds: 120 });
    idleMs = 10 * 60_000;
    now += 130 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('user_away');
    idleMs = 1_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('cooldown_active'); // 120s hold armed
    engine.updateConfig({ recoveryBufferEnabled: false }); // disabling mid-hold clears immediately
    expect((await engine.maybeTrigger()).ok).toBe(true);

    // 4. Persisted custom naturalRhythm range takes effect immediately on fresh restart (Cycle 1)
    engine.updateConfig({
      naturalRhythm: true,
      naturalRhythmMinMultiplier: 0.5,
      naturalRhythmMaxMultiplier: 0.5,
      intervalMinutes: 40,
    });
    await engine.flush();
    engine.dispose();

    const rebooted = makeEng(0.5);
    expect(rebooted.getConfig().naturalRhythmMinMultiplier).toBe(0.5);
    expect(rebooted.getStatus().effectiveCooldownMinutes).toBe(20); // 40 * 0.5 immediately on startup
    rebooted.dispose();
    await rebooted.flush();
    await tierStore.flush();
  });

  it('exposes accurate read-only countdown snapshot across all admission gates and timers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-countdown-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 14, 0, 0).getTime();
    let idleMs = 1_000;
    let deliverable = true;
    let busy = false;
    let voiceActive = false;
    let deliverMode: boolean | 'queued' = true;
    let curWin: ForegroundWindowInfo = {
      title: 'Browser', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none',
    };

    const tierStore = new ModelPoolStore(dir);
    const client = new AuxiliaryModelClient({ store: tierStore });
    const bus = new FocusSignalBus();

    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeGuardrails({ quietStartHour: 23, quietEndHour: 8 }).reader,
      getAfkPolicy: () => ({ afkDeferEnabled: true, afkMinutes: 3 }),
      client, focusBus: bus,
      deliver: () => deliverMode,
      canDeliver: () => deliverable,
      isUserBusy: () => busy,
      isVoiceActive: () => voiceActive,
      readActivitySummary: () => '正在浏览网页',
      readForegroundWindow: () => curWin,
      readInputActivity: () => ({
        idleMs, keyboardMouseIdleMs: idleMs, gamepadIdleMs: null, gamepadActive: false,
        intensity: idleMs < 5_000 ? 'medium' : 'idle', activeTicksInWindow: 1, windowSec: 30,
      }),
      now: () => now,
      random: () => 0.5, // 90s recovery buffer in [30, 150]
    });

    engine.updateConfig({ naturalRhythm: false, intervalMinutes: 30 });

    // 1. Startup greeting warmup (first 15s after launch) & backoff precedence over warmup
    now += 5_000;
    let cd = engine.getStatus().countdown;
    expect(cd.kind).toBe('startup_warmup');
    expect(cd.remainingMs).toBe(10_000);
    expect(cd.computedAtMs).toBe(now);

    now += 15_000; // 20s since launch -> ready for startup greeting; repeated getStatus() has zero side effects
    expect(engine.getStatus().countdown.kind).toBe('ready');
    expect(engine.getStatus().countdown.remainingMs).toBe(0);

    // Failed startup greeting sets 5m backoff which takes precedence over 0ms warmup
    deliverMode = false;
    expect((await engine.maybeTrigger()).reasonCode).toBe('delivery_failed');
    cd = engine.getStatus().countdown;
    expect(cd.kind).toBe('backoff');
    expect(cd.remainingMs).toBe(5 * 60_000);
    expect(cd.cooldownRemainingMs).toBeGreaterThan(0); // main cooldown still > 0, yet startup backoff leads to ready
    now += 5 * 60_000;
    expect(engine.getStatus().countdown.kind).toBe('ready');

    // 2. Queued pending delivery -> in_flight; expired (>5m) orphaned pending delivery reports read-only 10m backoff without mutating state
    deliverMode = 'queued';
    expect((await engine.maybeTrigger()).reasonCode).toBe('queued');
    expect(engine.getStatus().countdown.kind).toBe('in_flight');
    now += 6 * 60_000; // exceeds 5m TTL
    cd = engine.getStatus().countdown;
    expect(cd.kind).toBe('backoff');
    expect(cd.backoffRemainingMs).toBe(10 * 60_000);
    // Repeated getStatus() did NOT mutate pendingDelivery; maybeTrigger still sees expiry and returns cooldown_active
    expect((await engine.maybeTrigger()).reasonCode).toBe('cooldown_active');
    now += 10 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('queued');
    engine.confirmPendingDelivery('下午好呀');

    // 3. Normal cooldown after delivery (streak=1 -> 60m)
    cd = engine.getStatus().countdown;
    expect(cd.kind).toBe('cooldown');
    expect(cd.effectiveCooldownMinutes).toBe(60);
    expect(cd.remainingMs).toBe(60 * 60_000);
    expect(cd.cooldownRemainingMs).toBe(60 * 60_000);

    // 4. Disabled, delivery_unavailable, quiet_hours, deep_work_quiet, fullscreen_active, user_busy, gameCompanion & sceneAware=false
    engine.updateConfig({ enabled: false });
    expect(engine.getStatus().countdown.kind).toBe('disabled');
    engine.updateConfig({ enabled: true });

    deliverable = false;
    expect(engine.getStatus().countdown.kind).toBe('delivery_unavailable');
    deliverable = true;

    curWin = { title: 'app.ts', processName: 'Code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    expect(engine.getStatus().countdown.kind).toBe('deep_work_quiet');

    // Casual mode aligns with game companion: allows fullscreen & typing busy, pauses only for active mic voice
    curWin = { title: 'Unknown', processName: 'mystery.exe', processPath: null, fullscreen: true, fullscreenKind: 'borderless' };
    busy = true;
    expect(engine.getStatus().countdown.kind).toBe('cooldown');
    voiceActive = true;
    expect(engine.getStatus().countdown.kind).toBe('user_busy');
    voiceActive = false;

    // Game companion mode allows fullscreen & typing busy, but still pauses for active mic voice
    curWin = { title: 'ELDEN RING', processName: 'eldenring.exe', processPath: 'C:\\SteamLibrary\\steamapps\\common\\ELDEN RING\\eldenring.exe', fullscreen: true, fullscreenKind: 'borderless' };
    busy = true;
    expect(engine.getStatus().countdown.kind).toBe('cooldown');
    voiceActive = true;
    expect(engine.getStatus().countdown.kind).toBe('user_busy');
    voiceActive = false;

    // With sceneAwareEnabled: false, fullscreen game falls back to fullscreen_active and busy blocks as user_busy
    engine.updateConfig({ sceneAwareEnabled: false });
    expect(engine.getStatus().countdown.kind).toBe('fullscreen_active');
    curWin = { title: 'Browser', processName: 'chrome.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
    expect(engine.getStatus().countdown.kind).toBe('user_busy');
    busy = false;
    engine.updateConfig({ sceneAwareEnabled: true });

    // FocusSignalBus lock produces deep_work_quiet
    bus.setFocusLock('pomodoro', true, { expiresAtMs: now + 30 * 60_000 });
    expect(engine.getStatus().countdown.kind).toBe('deep_work_quiet');
    bus.setFocusLock('pomodoro', false);

    const savedNow = now;
    now = new Date(2026, 11, 17, 23, 30, 0).getTime();
    expect(engine.getStatus().countdown.kind).toBe('quiet_hours');
    now = savedNow;

    // 5. Away: main cooldown keeps counting down to 0 while away
    engine.noteUserEngagement(); // resets streak to 0 -> 30m cycle
    now += 10 * 60_000;
    idleMs = 10 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('user_away');
    cd = engine.getStatus().countdown;
    expect(cd.kind).toBe('away');
    expect(cd.cooldownRemainingMs).toBe(20 * 60_000);

    now += 25 * 60_000; // total 35m > 30m while still away
    cd = engine.getStatus().countdown;
    expect(cd.kind).toBe('away');
    expect(cd.cooldownRemainingMs).toBe(0);

    // 6. User returns -> repeated getStatus() shows pending recovery_buffer with zero side effects until tick arms 90s hold
    idleMs = 1_000;
    expect(engine.getStatus().countdown).toMatchObject({ kind: 'recovery_buffer', remainingMs: 0, cooldownRemainingMs: 0 });
    expect(engine.getStatus().countdown).toMatchObject({ kind: 'recovery_buffer', remainingMs: 0, recoveryRemainingMs: 0 });

    expect((await engine.maybeTrigger()).reasonCode).toBe('cooldown_active'); // arms 90s hold
    cd = engine.getStatus().countdown;
    expect(cd.kind).toBe('recovery_buffer');
    expect(cd.remainingMs).toBe(90_000);
    expect(cd.recoveryRemainingMs).toBe(90_000);

    // FocusSignalBus break_started clears active recovery buffer immediately
    bus.notifyBreakStarted('pomodoro');
    expect(engine.getStatus().countdown.kind).toBe('ready');

    // 7. Failed delivery sets 5-minute backoff
    deliverMode = false;
    expect((await engine.maybeTrigger()).reasonCode).toBe('delivery_failed');
    cd = engine.getStatus().countdown;
    expect(cd.kind).toBe('backoff');
    expect(cd.remainingMs).toBe(5 * 60_000);
    expect(cd.backoffRemainingMs).toBe(5 * 60_000);

    engine.dispose();
    await engine.flush();
    await tierStore.flush();
  });

  it('aligns casual with game mode, honors custom breakResetAwayMinutes, and forwards clamped intenseThresholdPct', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-tuning-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 15, 0, 0).getTime();
    let idleMs = 1_000;
    let voiceActive = false;
    const sensorCalls: Array<{ windowSec: number; intenseThresholdPct?: number }> = [];
    const delivered: Array<{ kind: string; contextHint: string }> = [];

    const tierStore = new ModelPoolStore(dir);
    const client = new AuxiliaryModelClient({ store: tierStore });
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      guardrails: makeGuardrails({ quietStartHour: 23, quietEndHour: 8 }).reader,
      client,
      deliver: (payload) => {
        delivered.push({ kind: payload.kind, contextHint: payload.contextHint });
        return true;
      },
      isUserBusy: () => true,
      isVoiceActive: () => voiceActive,
      readForegroundWindow: () => ({
        title: 'Browser Tab',
        processName: 'chrome.exe',
        processPath: null,
        fullscreen: true,
        fullscreenKind: 'borderless',
      }),
      readInputActivity: (windowSec, intenseThresholdPct) => {
        sensorCalls.push({ windowSec, intenseThresholdPct });
        return {
          idleMs,
          keyboardMouseIdleMs: idleMs,
          gamepadIdleMs: null,
          gamepadActive: false,
          intensity: 'medium',
          activeTicksInWindow: 10,
          windowSec,
        };
      },
      now: () => now,
      random: () => 0.5,
    });

    // Clamps intenseThresholdPct to [35, 95] and forwards it to readInputActivity
    engine.updateConfig({
      naturalRhythm: false,
      startupGreeting: false,
      breakReminder: true,
      breakMinutes: 60,
      breakResetAwayMinutes: 5,
      intervalMinutes: 10,
      intenseThresholdPct: 120,
    });
    expect(engine.getConfig().intenseThresholdPct).toBe(95);
    engine.getStatus();
    expect(sensorCalls.at(-1)).toEqual({ windowSec: 30, intenseThresholdPct: 95 });

    engine.updateConfig({ intenseThresholdPct: 10 });
    expect(engine.getConfig().intenseThresholdPct).toBe(35);
    engine.getStatus();
    expect(sensorCalls.at(-1)).toEqual({ windowSec: 30, intenseThresholdPct: 35 });

    // Casual fullscreen + active kb/mouse (isUserBusy=true) triggers normally; voice pauses it
    now += 11 * 60_000;
    voiceActive = true;
    expect((await engine.maybeTrigger()).reasonCode).toBe('user_busy');
    voiceActive = false;
    const out = await engine.maybeTrigger();
    expect(out.ok).toBe(true);
    expect(out.scene).toBe('casual');

    // Custom breakResetAwayMinutes (5m): idle >= 5m resets continuous desk session timer
    // Advance past 60m breakMinutes while keeping idle=6m (>= 5m configured threshold, < old hardcoded 15m)
    now += 55 * 60_000; // 66m since launch (> 60m breakMinutes)
    idleMs = 6 * 60_000;
    const afterReset = await engine.maybeTrigger();
    expect(afterReset.reasonCode).toBe('no_candidate'); // break timer reset, checkin:gentle still on 2h cooldown
    expect(delivered.filter((d) => d.kind === 'break_reminder')).toHaveLength(0);

    // Stay active (idle=1s) for 50m (< 60m breakMinutes since reset) -> still no break reminder
    idleMs = 1_000;
    now += 50 * 60_000;
    expect((await engine.maybeTrigger()).reasonCode).toBe('no_candidate');
    expect(delivered.filter((d) => d.kind === 'break_reminder')).toHaveLength(0);

    // Advance 15m more (65m since reset >= 60m breakMinutes) -> break_reminder now fires
    now += 15 * 60_000;
    const breakOut = await engine.maybeTrigger();
    expect(breakOut.ok).toBe(true);
    expect(delivered.at(-1)?.kind).toBe('break_reminder');

    engine.dispose();
    await engine.flush();
    await tierStore.flush();
  });

  it('enforces visual watch minSilence, static delta + sparse fallback, sliding hourly budget, dynamic threshold, and preserves startup/break', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-vw-'));
    const store = new ModelPoolStore(dir);
    let now = Date.parse('2026-12-19T14:00:00');
    store.upsertProfile({ id: 'dec-w', capability: 'decision', baseUrl: 'https://dec.test/v1', model: 'gemini-decision-2', apiKey: 'k' });
    store.bindSlot('proactive.watch', 'dec-w');

    let decisionResp = { moment: 3.0, interrupt: 2.0, prob: 0.65, conf: 0.85 };
    let decideCalls = 0;
    const client = new AuxiliaryModelClient({
      store,
      fetchImpl: async () => {
        decideCalls += 1;
        return new Response(JSON.stringify({
          answers: {
            moment_value: { type: 'score', score: decisionResp.moment, probabilities: {}, confidence: 0.9 },
            interrupt_cost: { type: 'score', score: decisionResp.interrupt, probabilities: {}, confidence: 0.9 },
            speak_now: { type: 'noul', noul: decisionResp.prob, confidence: decisionResp.conf },
          },
          usage: { inputTokens: 800, outputTokens: 0 },
        }), { status: 200 });
      },
    });

    let delta = 0.01;
    const delivered: Array<{ kind: string; blobCount: number }> = [];
    const engine = new ProactiveEngine({
      dir: join(dir, 'pro'),
      client,
      now: () => now,
      isVisionAvailable: () => true,
      sampleVisualPulse: async () => ({
        visualDelta: delta,
        frames: [
          { at: now - 10_000, jpegBase64: Buffer.from([1, 2]).toString('base64'), width: 640, height: 360 },
          { at: now, jpegBase64: Buffer.from([3, 4]).toString('base64'), width: 640, height: 360 },
        ],
      }),
      readRecentDialogue: () => ['User: 开打了'],
      readForegroundWindow: () => ({ title: 'Boss', processName: 'game.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' }),
      deliver: (p) => {
        delivered.push({ kind: p.kind, blobCount: p.preCapturedVisual?.blobs.length ?? 0 });
        return 'queued';
      },
    });
    engine.updateConfig({
      enabled: true,
      decisionWatchEnabled: true,
      decisionMinSilenceSeconds: 30,
      decisionHourlyBudget: 3,
      decisionVisualDeltaThreshold: 0.06,
      decisionConfirmDelaySeconds: 0,
      decisionSensitivity: 'balanced',
      startupGreeting: true,
      breakReminder: true,
    });

    // Startup greeting stays intact; blind game_companion is suppressed when visual watch is ready
    expect(engine.selectCandidate(now, false, {
      scene: 'entertainment_game',
      reason: 'game',
      source: 'user_rule',
      processName: 'game.exe',
      title: 'Boss',
      fullscreen: true,
      gamepadActive: false,
      intensity: 'medium',
      idleMs: 1_000,
    })?.kind).toBe('startup_greeting');
    engine.noteUserEngagement(); // mark engaged
    // Disable startup greeting so we verify blind game_companion is suppressed while visual watch is ready
    engine.updateConfig({ startupGreeting: false });
    expect(engine.selectCandidate(now, false, {
      scene: 'entertainment_game',
      reason: 'game',
      source: 'user_rule',
      processName: 'game.exe',
      title: 'Boss',
      fullscreen: true,
      gamepadActive: false,
      intensity: 'medium',
      idleMs: 1_000,
    })).toBeNull();

    // 1. Inside 30s min silence -> skipped without calling Decisions
    now += 10_000;
    const s1 = await engine.evaluateVisualWatchPulse();
    expect(s1.reason).toBe('min_silence');
    expect(decideCalls).toBe(0);

    // 2. Past 30s silence with static delta -> skipped twice, then sparse fallback on 3rd
    now += 30_000;
    expect((await engine.evaluateVisualWatchPulse()).reason).toBe('static_screen');
    expect((await engine.evaluateVisualWatchPulse()).reason).toBe('static_screen');
    expect(decideCalls).toBe(0);
    const s3 = await engine.evaluateVisualWatchPulse(); // 3rd poll triggers sparse fallback
    expect(decideCalls).toBe(1);
    // Early threshold (~0.93) blocks ordinary moment (3.0 / 2.0 / 0.65 -> net ~0.65)
    expect(s3.triggered).toBe(false);
    expect(s3.reason).toBe('below_threshold');

    // 3. Highlight breaks through early threshold with exact 2 pre-captured frames
    delta = 0.2;
    decisionResp = { moment: 5.0, interrupt: 1.0, prob: 0.92, conf: 0.95 };
    const s4 = await engine.evaluateVisualWatchPulse();
    expect(s4.triggered).toBe(true);
    expect(delivered.at(-1)).toEqual({ kind: 'visual_watch', blobCount: 2 });
    engine.abortPendingDelivery(0);

    // 4. Peak interrupt cost blocks even high prob unless extreme highlight
    decisionResp = { moment: 3.5, interrupt: 4.6, prob: 0.9, conf: 0.9 };
    const s5 = await engine.evaluateVisualWatchPulse();
    expect(s5.triggered).toBe(false);
    expect(s5.reason).toBe('high_interrupt_cost');

    // 5. Hourly budget exhausted after 3 calls
    const s6 = await engine.evaluateVisualWatchPulse();
    expect(s6.reason).toBe('budget_exhausted');
    expect(engine.getDecisionBudgetStatus(now).usedLastHour).toBe(3);

    // 6. After 61 minutes, sliding window clears budget
    now += 61 * 60_000;
    expect(engine.getDecisionBudgetStatus(now).usedLastHour).toBe(0);

    // 7. Unlimited budget (0) permits calls & dryRun does not burn budget or overwrite lastDecisionEval
    engine.updateConfig({ decisionHourlyBudget: 0 });
    const prevEval = engine.getStatus().lastDecisionEval;
    const dry = await engine.evaluateVisualWatchPulse({ dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(engine.getDecisionBudgetStatus(now).usedLastHour).toBe(0);
    expect(engine.getStatus().lastDecisionEval).toEqual(prevEval);

    engine.dispose();
    await engine.flush();
    await store.flush();
    rmSync(dir, { recursive: true, force: true });
  });

  it('allows evaluateVisualWatchPulse without optional vision callbacks and blocks when revoked mid-sample', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-watch-rev-'));
    const store = new ModelPoolStore(dir);
    const dec = store.upsertProfile({
      id: 'dec-rev', capability: 'decision', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-decision-2', apiKey: 'k',
    }).profile;
    store.bindSlot('proactive.watch', dec.id);
    let now = new Date(2026, 11, 19, 14, 0, 0).getTime();
    let decideCalls = 0;
    const client = new AuxiliaryModelClient({
      store,
      fetchImpl: async () => {
        decideCalls += 1;
        return new Response(JSON.stringify({
          answers: {
            moment_value: { type: 'score', score: 5, confidence: 0.9 },
            interrupt_cost: { type: 'score', score: 1, confidence: 0.9 },
            speak_now: { type: 'noul', noul: 0.95, confidence: 0.95 },
          },
          usage: { inputTokens: 100, outputTokens: 0 },
        }), { status: 200 });
      },
    });
    const noCbEngine = new ProactiveEngine({
      dir: join(dir, 'p1'),
      guardrails: makeGuardrails().reader,
      client,
      now: () => now,
      readForegroundWindow: () => ({ title: 'Game', processName: 'game.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' }),
      sampleVisualPulse: async () => ({ frames: [{ at: now, jpegBase64: 'AAAA', width: 640, height: 360 }], visualDelta: 0.5 }),
      deliver: () => 'queued',
    });
    noCbEngine.updateConfig({ enabled: true, decisionWatchEnabled: true, decisionMinSilenceSeconds: 5, decisionHourlyBudget: 0, decisionConfirmDelaySeconds: 0 });
    now += 10_000;
    expect((await noCbEngine.evaluateVisualWatchPulse()).triggered).toBe(true);
    expect(decideCalls).toBe(1);
    noCbEngine.dispose();

    let shotOk = true;
    const revEngine = new ProactiveEngine({
      dir: join(dir, 'p2'),
      guardrails: makeGuardrails().reader,
      client,
      now: () => now,
      readForegroundWindow: () => ({ title: 'Game', processName: 'game.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' }),
      isScreenshotAvailable: () => shotOk,
      sampleVisualPulse: async () => {
        shotOk = false;
        return { frames: [{ at: now, jpegBase64: 'AAAA', width: 640, height: 360 }], visualDelta: 0.5 };
      },
      deliver: () => 'queued',
    });
    revEngine.updateConfig({ enabled: true, decisionWatchEnabled: true, decisionMinSilenceSeconds: 5, decisionHourlyBudget: 0, decisionConfirmDelaySeconds: 0 });
    now += 10_000;
    const revSnap = await revEngine.evaluateVisualWatchPulse();
    expect(revSnap.triggered).toBe(false);
    expect(revSnap.reason).toBe('preempted_or_blocked');
    expect(decideCalls).toBe(1);
    revEngine.dispose();
    await noCbEngine.flush();
    await revEngine.flush();
    await store.flush();
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs Catch-and-Confirm delay on deltaHit/winChanged, skips on intensityDropped/sparseHit, and aborts on privacy or engagement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-confirm-'));
    const store = new ModelPoolStore(dir);
    const dec = store.upsertProfile({
      id: 'dec-cc', capability: 'decision', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-decision-2', apiKey: 'k',
    }).profile;
    store.bindSlot('proactive.watch', dec.id);
    const g = makeGuardrails();
    let now = new Date(2026, 11, 19, 14, 0, 0).getTime();
    let delta = 0.25;
    let intensity: 'idle' | 'medium' | 'intense' = 'medium';
    const sleeps: number[] = [];
    let decideBodies: Array<{ input: Array<{ type: string; data?: string }> }> = [];
    let engageDuringSleep = false;
    let privacyDuringSleep = false;
    const client = new AuxiliaryModelClient({
      store,
      fetchImpl: async (_url, init) => {
        if (init?.body) decideBodies.push(JSON.parse(String(init.body)) as { input: Array<{ type: string; data?: string }> });
        return new Response(JSON.stringify({
          answers: {
            moment_value: { type: 'score', score: 5, confidence: 0.9 },
            interrupt_cost: { type: 'score', score: 1, confidence: 0.9 },
            speak_now: { type: 'noul', noul: 0.95, confidence: 0.95 },
          },
          usage: { inputTokens: 80, outputTokens: 0 },
        }), { status: 200 });
      },
    });
    let frameSeq = 0;
    const engine = new ProactiveEngine({
      dir: join(dir, 'p'),
      guardrails: g.reader,
      client,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
        if (engageDuringSleep) engine.noteUserEngagement();
        if (privacyDuringSleep) g.state.privacyMode = true;
      },
      readForegroundWindow: () => ({ title: 'Arena', processName: 'game.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' }),
      readInputActivity: () => ({
        idleMs: 100, keyboardMouseIdleMs: 100, gamepadIdleMs: null, gamepadActive: false, intensity, activeTicksInWindow: 5, windowSec: 30,
      }),
      sampleVisualPulse: async () => {
        frameSeq += 1;
        return {
          frames: [{ at: now + frameSeq, jpegBase64: Buffer.from(`F${frameSeq}`).toString('base64'), width: 640, height: 360 }],
          visualDelta: delta,
        };
      },
      deliver: () => 'queued',
    });
    engine.updateConfig({
      enabled: true,
      decisionWatchEnabled: true,
      decisionMinSilenceSeconds: 5,
      decisionHourlyBudget: 0,
      decisionVisualDeltaThreshold: 0.06,
      decisionConfirmDelaySeconds: 2.5,
    });
    expect(engine.getConfig().decisionConfirmDelaySeconds).toBe(2.5);
    expect(engine.updateConfig({ decisionConfirmDelaySeconds: 2.7 }).decisionConfirmDelaySeconds).toBe(2.5);

    // 1. deltaHit triggers Catch-and-Confirm sleep(2500) and sends T0 + T1 (2 images)
    now += 10_000;
    const r1 = await engine.evaluateVisualWatchPulse();
    expect(r1.triggered).toBe(true);
    expect(sleeps).toEqual([2500]);
    expect(decideBodies).toHaveLength(1);
    const imgCount = decideBodies[0]!.input.filter((x) => x.type === 'image').length;
    expect(imgCount).toBe(2);
    engine.abortPendingDelivery(0);

    // 2. intensityDropped skips sleep completely
    sleeps.length = 0;
    intensity = 'intense';
    delta = 0.01;
    now += 10_000;
    await engine.evaluateVisualWatchPulse(); // primes lastWatchIntensity = 'intense'
    intensity = 'medium';
    now += 10_000;
    const rDrop = await engine.evaluateVisualWatchPulse();
    expect(rDrop.triggered).toBe(true);
    expect(sleeps).toEqual([]);
    engine.abortPendingDelivery(0);

    // 3. sparseHit skips sleep completely
    sleeps.length = 0;
    delta = 0.01;
    now += 10_000;
    expect((await engine.evaluateVisualWatchPulse()).reason).toBe('static_screen');
    expect((await engine.evaluateVisualWatchPulse()).reason).toBe('static_screen');
    const rSparse = await engine.evaluateVisualWatchPulse();
    expect(rSparse.triggered).toBe(true);
    expect(sleeps).toEqual([]);
    engine.abortPendingDelivery(0);

    // 4. User engagement during wait aborts without burning Decisions call
    delta = 0.3;
    engageDuringSleep = true;
    const beforeAbort = decideBodies.length;
    now += 10_000;
    const rEng = await engine.evaluateVisualWatchPulse();
    expect(rEng.reason).toBe('preempted_or_blocked');
    expect(decideBodies.length).toBe(beforeAbort);
    engageDuringSleep = false;

    // 5. Privacy mode flipped during wait aborts without calling Decisions
    privacyDuringSleep = true;
    now += 10_000;
    const rPriv = await engine.evaluateVisualWatchPulse();
    expect(rPriv.reason).toBe('preempted_or_blocked');
    expect(decideBodies.length).toBe(beforeAbort);
    privacyDuringSleep = false;
    g.state.privacyMode = false;

    // 6. Legacy attachVisual stays synced with recipes.game_companion.visualMode
    engine.updateConfig({ attachVisual: false });
    expect(engine.getConfig().recipes.game_companion.visualMode).toBe('off');
    engine.updateConfig({ recipes: { ...engine.getConfig().recipes, game_companion: { enabled: true, contextBlocks: ['os.media'], visualMode: 'screenshot' } } });
    expect(engine.getConfig().attachVisual).toBe(true);
    expect(engine.getConfig().recipes.game_companion.contextBlocks).toEqual(['os.media']);

    engine.dispose();
    await engine.flush();
    await store.flush();
    rmSync(dir, { recursive: true, force: true });
  });
});
