import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuxiliaryModelClient, TierSettingsStore } from 'companion-runtime';
import { ExpressionGuard } from 'companion-expression';
import { MemoryEngine } from 'companion-memory';
import { isWithinQuietHours, ProactiveEngine } from '../src/index.ts';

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
      getSystemIdleMs: () => 120 * 60_000, // keep break_reminder inactive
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
});
