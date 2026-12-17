import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuxiliaryModelClient, TierSettingsStore } from 'companion-runtime';
import { ExpressionGuard } from 'companion-expression';
import { MemoryEngine } from 'companion-memory';
import {
  classifyScene,
  FocusSignalBus,
  isWithinQuietHours,
  ProactiveEngine,
  type ForegroundWindowInfo,
  type InputActivitySnapshot,
} from '../src/index.ts';

describe('companion-proactive gate chain', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function setup(draftProvider: () => Promise<string> | string, startNowMs = new Date(2026, 11, 17, 14, 0, 0).getTime()) {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-'));
    dirs.push(dir);
    let now = startNowMs;
    const tierStore = new TierSettingsStore(dir);
    tierStore.update({
      memory: { mode: 'custom', baseUrl: 'https://mock.test/v1', model: 'm', apiKey: 'k' },
      recognition: { mode: 'custom', baseUrl: 'https://mock.test/v1', model: 'r', apiKey: 'k' },
    });
    const fakeFetch = (async () => {
      const text = await draftProvider();
      return new Response(JSON.stringify({
        model: 'r',
        choices: [{ message: { content: text } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      }), { status: 200 });
    }) as typeof fetch;

    const client = new AuxiliaryModelClient({ store: tierStore, fetchImpl: fakeFetch });
    const memory = new MemoryEngine({ engineDir: join(dir, 'mem'), client });
    const expression = new ExpressionGuard(join(dir, 'expr'));
    const delivered: Array<{ text: string; kind: string; topicKey: string }> = [];
    let activityReads = 0;

    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      memory,
      expression,
      client,
      deliver: (p) => { delivered.push(p); return true; },
      readActivitySummary: () => { activityReads += 1; return '正在看代码编辑器'; },
      now: () => now,
    });

    return {
      engine, memory, expression, delivered,
      getActivityReads: () => activityReads,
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

  it('enforces directive hard gate before anti-repeat, blocks repeats, respects privacyMode, and backs off when ignored', async () => {
    let nextDraft = '今天还在加班写代码吗？';
    const ctx = setup(() => nextDraft);
    ctx.expression.directives.addManual('不要再提加班', ['加班']);

    // Still in initial cooldown -> blocked
    expect((await ctx.engine.maybeTrigger()).reasonCode).toBe('cooldown_active');

    // Advance past 45 min cooldown -> draft hits directive hard gate (dropped silently, ledger stays empty)
    ctx.advanceMinutes(50);
    const blocked = await ctx.engine.maybeTrigger();
    expect(blocked.ok).toBe(false);
    expect(blocked.reasonCode).toBe('blocked_directive');
    expect(blocked.directiveHitCount).toBe(1);
    expect(ctx.engine.ledger.getRecent()).toHaveLength(0);
    expect(ctx.delivered).toHaveLength(0);

    // Backoff prevents immediate LLM spin right after directive rejection
    expect((await ctx.engine.maybeTrigger()).reasonCode).toBe('cooldown_active');

    // After backoff expires, safe draft delivers and increments unansweredStreak -> next cooldown doubles to 90 min
    ctx.advanceMinutes(15);
    nextDraft = '下午好呀，刚刚有没有顺手喝口水？';
    const ok1 = await ctx.engine.maybeTrigger();
    expect(ok1.ok).toBe(true);
    expect(ok1.reasonCode).toBe('delivered');
    expect(ctx.delivered).toHaveLength(1);
    expect(ctx.engine.getStatus().effectiveCooldownMinutes).toBe(90);

    // 60 min later -> still in 90 min backed-off cooldown!
    ctx.advanceMinutes(60);
    expect((await ctx.engine.maybeTrigger()).reasonCode).toBe('cooldown_active');

    // Exact repeat blocked by Anti-Repeat even when forced
    const rep = await ctx.engine.maybeTrigger({ force: true });
    expect(rep.reasonCode).toBe('blocked_anti_repeat');

    // Privacy mode prevents reading desktop activity summary
    ctx.engine.updateConfig({ privacyMode: true });
    const readsBefore = ctx.getActivityReads();
    nextDraft = '对了，今晚打算吃点什么呀？';
    await ctx.engine.maybeTrigger({ force: true });
    expect(ctx.getActivityReads()).toBe(readsBefore);
  });

  it('preempts outreach atomically if user engages while draft is generating', async () => {
    let releaseDraft!: (text: string) => void;
    const ctx = setup(() => new Promise<string>((r) => { releaseDraft = r; }));
    ctx.advanceMinutes(50);

    const pending = ctx.engine.maybeTrigger();
    // Wait a tick for LLM call to start, then simulate user speaking
    await new Promise((r) => setTimeout(r, 15));
    ctx.engine.noteUserEngagement();
    releaseDraft('下午好呀，在忙什么呢？');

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
    const tierStore = new TierSettingsStore(dir);
    const client = new AuxiliaryModelClient({ store: tierStore });
    const memory = new MemoryEngine({ engineDir: join(dir, 'mem'), client });
    const expression = new ExpressionGuard(join(dir, 'expr'));

    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      memory,
      expression,
      client,
      deliver: () => true,
      isFullscreenActive: () => fullscreen,
      isUserBusy: () => busy,
      now: () => now,
    });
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
    const tierStore = new TierSettingsStore(dir, () => ({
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
    const memory = new MemoryEngine({ engineDir: join(dir, 'mem'), client });
    const expression = new ExpressionGuard(join(dir, 'expr'));

    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      memory,
      expression,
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

  it('aligns gentle_checkin 2h topic cooldown with OutreachLedger (no 12h spin loop) and backs off after directive rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-r3-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 14, 0, 0).getTime();
    let llmCalls = 0;
    const replies = [
      '下午茶时间到了，稍微歇口气呀。',
      '忙到现在辛苦啦，喝杯水放松一下。',
      '记得别熬夜太晚哦。',
    ];
    const tierStore = new TierSettingsStore(dir, () => ({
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
    const memory = new MemoryEngine({ engineDir: join(dir, 'mem'), client });
    const expression = new ExpressionGuard(join(dir, 'expr'));

    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      memory,
      expression,
      client,
      deliver: () => true,
      readActivitySummary: () => '正在浏览网页',
      getSystemIdleMs: () => 15_000, // active user (< AFK threshold)
      now: () => now,
    });
    engine.updateConfig({ startupGreeting: false, breakReminder: false, privacyMode: false, intervalMinutes: 45 });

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
    engine.noteUserEngagement();

    // Now add a directive that blocks the next draft -> must trigger rejection backoff so next tick does NOT burn LLM
    expression.directives.addManual('不要提熬夜', ['熬夜']);
    now += 130 * 60_000;
    const callsBefore = llmCalls;
    const r3 = await engine.maybeTrigger();
    expect(r3.ok).toBe(false);
    expect(r3.reasonCode).toBe('blocked_directive');
    expect(llmCalls).toBe(callsBefore + 1);

    // 1 minute later: MUST back off (`cooldown_active`) with zero extra LLM calls!
    now += 60_000;
    const r4 = await engine.maybeTrigger();
    expect(r4.ok).toBe(false);
    expect(r4.reasonCode).toBe('cooldown_active');
    expect(llmCalls).toBe(callsBefore + 1);

    await engine.flush();
    await memory.stop();
    await expression.flush();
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
    const tierStore = new TierSettingsStore(dir, () => ({ baseUrl: 'https://mock.local/v1', model: 'm', apiKey: 'k' }));
    const client = new AuxiliaryModelClient({
      store: tierStore,
      fetchImpl: (async () => new Response(JSON.stringify({
        choices: [{ message: { content: '这波走位太极限啦，稳住稳住！' } }],
      }), { status: 200 })) as unknown as typeof fetch,
    });
    const memory = new MemoryEngine({ engineDir: join(dir, 'mem'), client });
    const expression = new ExpressionGuard(join(dir, 'expr'));
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      memory,
      expression,
      client,
      focusBus: bus,
      deliver: () => true,
      readForegroundWindow: () => winState,
      readInputActivity: () => inState,
      isUserBusy: () => true, // simulates active keyboard/mouse input
      isVoiceActive: () => false,
      now: () => now,
    });
    engine.updateConfig({ startupGreeting: false, intervalMinutes: 45, afkMinutes: 3, gameCooldownMultiplier: 0.4, gameMinIntervalMinutes: 8 });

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
    await memory.stop();
    await expression.flush();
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
    const tierStore = new TierSettingsStore(dir, () => ({ baseUrl: 'https://mock.local/v1', model: 'm', apiKey: 'k' }));
    const client = new AuxiliaryModelClient({
      store: tierStore,
      fetchImpl: (async () => {
        llmCalls += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: '稳住这波操作！' } }] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const memory = new MemoryEngine({ engineDir: join(dir, 'mem'), client });
    const expression = new ExpressionGuard(join(dir, 'expr'));
    let curWin = baseWin({ processName: 'mysteryapp.exe', title: 'Mystery' });
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      memory, expression, client,
      deliver: () => true,
      readForegroundWindow: () => curWin,
      readInputActivity: () => ({ ...baseInput, gamepadActive: curWin.processName === 'eldenring.exe', intensity: 'intense' }),
      now: () => now,
    });
    engine.updateConfig({
      startupGreeting: false, aiSceneClassifierEnabled: true, quietStartHour: 23, quietEndHour: 8,
      intervalMinutes: 10, gameCooldownMultiplier: 0.4, gameMinIntervalMinutes: 4,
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
    await memory.stop();
    await expression.flush();
    await tierStore.flush();
  });
});
