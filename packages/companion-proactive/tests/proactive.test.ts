import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuxiliaryModelClient,
  DecisionLogStore,
  ModelPoolStore,
  type HostPetDirector,
} from 'companion-runtime';
import {
  defaultProactiveConfig,
  presetDefaults,
  PROACTIVE_DECISION_TIMEOUT_MS,
  ProactiveEngine,
  ProactiveTriggerBus,
  sanitizeProactiveConfig,
  type ProactiveCandidate,
} from '../src/index.ts';

const dirs: string[] = [];
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'coo-pro-eng-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ProactiveConfig one-way legacy migration', () => {
  it('migrates flat v1 config cleanly without keeping zombie attachVisual/recipes/aiSceneClassifier fields', () => {
    const migrated = sanitizeProactiveConfig({
      enabled: true,
      intervalMinutes: 30,
      decisionSensitivity: 'lively',
      decisionHourlyBudget: 99,
      decisionMinSilenceSeconds: 20,
      gameCooldownMultiplier: 0.35,
      gameMinIntervalMinutes: 6,
      recipes: { game_companion: { visualMode: 'screenshot' } },
      aiSceneClassifierEnabled: true,
      attachVisual: false,
    }, defaultProactiveConfig());

    expect(migrated.activityPreset).toBe('lively');
    expect(migrated.decision.hourlyBudget).toBe(99);
    expect(migrated.decision.minSilenceSeconds).toBe(20);
    expect(migrated.rule.intervalMinutes).toBe(30);
    expect(migrated.rule.visualMode).toBe('screenshot');
    expect('recipes' in migrated).toBe(false);
    expect('aiSceneClassifierEnabled' in migrated).toBe(false);
    expect('attachVisual' in migrated).toBe(false);
  });
});

describe('ProactiveTriggerBus', () => {
  it('coalesces fast events by priority and switches heartbeat interval for game/high-activity mode', () => {
    const bus = new ProactiveTriggerBus();
    const cfg = { ...defaultProactiveConfig().decision, normalHeartbeatEnabled: true };
    const t0 = 1_000_000;

    // Initial poll fires immediately as heartbeat
    expect(bus.pollDue({ nowMs: t0, highActivity: false, cfg })?.reason).toBe('heartbeat_normal');
    // Second poll right after does nothing
    expect(bus.pollDue({ nowMs: t0 + 2_000, highActivity: false, cfg })).toBeNull();

    // Fast event coalescing picks highest priority
    bus.enqueue('media_changed', 'song A', t0 + 3_000);
    bus.enqueue('visual_spike', 'big flash', t0 + 4_000);
    expect(bus.pollDue({ nowMs: t0 + 5_000, highActivity: false, cfg })).toBeNull();
    expect(bus.pollDue({ nowMs: t0 + 9_000, highActivity: false, cfg })?.reason).toBe('visual_spike');

    // Game high-activity uses shorter heartbeat than normal
    expect(bus.pollDue({ nowMs: t0 + 9_000 + (cfg.gameHeartbeatSeconds - 1) * 1000, highActivity: true, cfg })).toBeNull();
    expect(bus.pollDue({ nowMs: t0 + 9_000 + cfg.gameHeartbeatSeconds * 1000, highActivity: true, cfg })?.reason).toBe('heartbeat_game');
  });
});

describe('ProactiveEngine unified single-driver behavior', () => {
  it('routes exclusively to Decision Brain when active and executes react_only micro-reactions without speaking', async () => {
    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    await pool.upsertProfile({
      id: 'dec-1',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const log = new DecisionLogStore();
    const client = new AuxiliaryModelClient({
      store: pool,
      decisionLog: log,
      fetchImpl: (async () => new Response(JSON.stringify({
        answers: {
          moment_value: { type: 'score', score: 3.6, confidence: 0.85 },
          interrupt_cost: { type: 'score', score: 3.2, confidence: 0.85 },
          action_mode: { type: 'choice', choice: 'react_only', probabilities: { react_only: 0.72 }, confidence: 0.72 },
          pet_move: { type: 'choice', choice: 'jump_active_window', confidence: 0.8 },
          pet_vibe: { type: 'choice', choice: 'curious', confidence: 0.8 },
          visual_for_main: { type: 'choice', choice: 'none', confidence: 0.9 },
        },
        usage: { inputTokens: 80 },
      }), { status: 200 })) as typeof fetch,
    });

    const reacted: Array<{ move?: string; vibe?: string }> = [];
    const director: HostPetDirector = {
      getState: () => ({ connected: true, onDesktop: true, quietActive: false }),
      performReaction: async (req) => { reacted.push(req); return { ok: true }; },
    };

    const delivered: ProactiveCandidate[] = [];
    let now = 1_000_000;
    const engine = new ProactiveEngine({
      dir,
      client,
      petDirector: () => director,
      now: () => now,
      readForegroundWindow: () => ({ title: 'Game', processName: 'Game.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' }),
      readInputActivity: () => ({ idleMs: 2_000, keyboardMouseIdleMs: 2_000, gamepadIdleMs: null, gamepadActive: false, intensity: 'medium', activeTicksInWindow: 3, windowSec: 30 }),
      deliverCandidate: async (c) => { delivered.push(c); return { ok: true, reasonCode: 'delivered', text: 'hi' }; },
    });

    expect(engine.getActiveDriver()).toBe('decision');
    now += 60_000;
    const out = await engine.tick(now);
    expect(out).toMatchObject({ ok: true, reasonCode: 'reacted' });
    expect(reacted).toEqual([{ move: 'jump_active_window', vibe: 'curious' }]);
    expect(delivered).toHaveLength(0);
    expect(log.list({ outcome: 'react_only' })[0]?.routeSelected?.petMove).toBe('jump_active_window');

    // Explicit driverMode 'rule' switches cleanly to pure rule engine without calling Decisions API
    await engine.saveConfig({ driverMode: 'rule', startupGreeting: true });
    expect(engine.getActiveDriver()).toBe('rule');
    const ruleOut = await engine.tick(now + 1000);
    expect(ruleOut?.reasonCode).toBe('delivered');
    expect(delivered[0]?.kind).toBe('startup_greeting');

    await engine.flush();
    await pool.flush();
  });

  it('aborts in-flight Decision speak if user interacts mid-await (engagementSeq preemption)', async () => {
    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    await pool.upsertProfile({
      id: 'dec-p',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    let resolveFetch!: (res: Response) => void;
    const client = new AuxiliaryModelClient({
      store: pool,
      fetchImpl: (async () => new Promise<Response>((r) => { resolveFetch = r; })) as typeof fetch,
    });

    let now = 1_000_000;
    let delivered = 0;
    const engine = new ProactiveEngine({
      dir,
      client,
      now: () => now,
      deliverCandidate: async () => { delivered += 1; return { ok: true, reasonCode: 'delivered', text: 'msg' }; },
    });

    now += 60_000;
    const tickPromise = engine.tick(now);
    await new Promise((r) => setTimeout(r, 15));
    engine.notifyUserActivity(now + 10);
    resolveFetch(new Response(JSON.stringify({
      answers: {
        moment_value: { type: 'score', score: 5, confidence: 0.99 },
        interrupt_cost: { type: 'score', score: 1, confidence: 0.99 },
        action_mode: { type: 'choice', choice: 'speak', probabilities: { speak: 0.99 }, confidence: 0.99 },
        pet_move: { type: 'choice', choice: 'stay', confidence: 0.9 },
        pet_vibe: { type: 'choice', choice: 'amused', confidence: 0.9 },
        visual_for_main: { type: 'choice', choice: 'none', confidence: 0.9 },
      },
      usage: { inputTokens: 10 },
    }), { status: 200 }));

    const out = await tickPromise;
    expect(out?.reasonCode).toBe('preempted_by_user');
    expect(delivered).toBe(0);
    await engine.flush();
    await pool.flush();
  });

  it('refuses to overwrite corrupt proactive/config.json (loadBlocked)', async () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'config.json'), '{not-json', 'utf8');
    const engine = new ProactiveEngine({
      dir,
      client: new AuxiliaryModelClient({ store: new ModelPoolStore(dir) }),
      deliverCandidate: async () => ({ ok: false, reasonCode: 'disabled' }),
    });
    expect(engine.isLoadBlocked()).toBe(true);
    await expect(engine.saveConfig({ enabled: false })).rejects.toThrow();
  });

  it('preserves high-priority pending event on heartbeat expiry and skips consuming on peekDue', () => {
    const bus = new ProactiveTriggerBus();
    const dec = defaultProactiveConfig().decision;
    bus.enqueue('burst_pause', 'Pause after intense play', 1_000);
    const peeked = bus.peekDue({ nowMs: 1_000, highActivity: true, cfg: dec });
    expect(peeked?.event.reason).toBe('burst_pause');
    expect(bus.hasPending()).toBe(true);
    bus.consumeDue(peeked!, 1_000);
    expect(bus.hasPending()).toBe(false);
    expect(bus.nextHeartbeatInMs(1_000, true, dec)).toBeGreaterThan(0);
  });

  it('ignores notifyTransition while disabled or privacy mode is active', async () => {
    const dir = makeDir();
    let privacy = false;
    const engine = new ProactiveEngine({
      dir,
      client: new AuxiliaryModelClient({ store: new ModelPoolStore(dir) }),
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
      deliverCandidate: async () => ({ ok: true, reasonCode: 'delivered' }),
    });
    const ev = {
      kind: 'long_focus_ended' as const,
      at: Date.now(),
      summary: 'Focus ended',
      durationMinutes: 60,
      fromScene: 'deep_work' as const,
      toScene: 'casual' as const,
      processName: 'code.exe',
      title: 'IDE',
    };
    await engine.saveConfig({ enabled: false });
    engine.notifyTransition(ev);
    expect(await engine.tick(ev.at + 1000)).toBeNull();

    await engine.saveConfig({ enabled: true, driverMode: 'rule', startupGreeting: false });
    privacy = true;
    engine.notifyTransition(ev);
    privacy = false;
    expect(await engine.tick(ev.at + 10_000)).toBeNull();
    await engine.flush();
  });

  it('deduplicates repeated min_silence blocks and lets calibrated 0..4 scores pass speak/react', async () => {
    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    await pool.upsertProfile({
      id: 'dec-cal',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const log = new DecisionLogStore();
    const client = new AuxiliaryModelClient({
      store: pool,
      decisionLog: log,
      fetchImpl: (async () => new Response(JSON.stringify({
        answers: {
          moment_value: { type: 'score', score: 2.0, probabilities: { 0: 0.05, 1: 0.25, 2: 0.5, 3: 0.2, 4: 0 }, confidence: 0.7 },
          interrupt_cost: { type: 'score', score: 1, probabilities: { 0: 0.3, 1: 0.5, 2: 0.2, 3: 0, 4: 0 }, confidence: 0.7 },
          action_mode: { type: 'choice', choice: 'speak', probabilities: { silent: 0.3, speak: 0.45, react_only: 0.25 }, confidence: 0.45 },
          pet_move: { type: 'choice', choice: 'stay', confidence: 0.9 },
          pet_vibe: { type: 'choice', choice: 'curious', confidence: 0.9 },
          visual_for_main: { type: 'choice', choice: 'none', confidence: 0.9 },
        },
        usage: { inputTokens: 20 },
      }), { status: 200 })) as typeof fetch,
    });
    let now = 2_000_000;
    const engine = new ProactiveEngine({
      dir,
      client,
      now: () => now,
      deliverCandidate: async () => ({ ok: true, reasonCode: 'delivered', text: 'hey' }),
    });
    await engine.applyPreset('lively');
    await engine.saveConfig({ enabled: true, decision: { normalHeartbeatEnabled: true, minSilenceSeconds: 15 } });

    // Repeated ticks during min_silence only log once
    expect(await engine.tick(now + 2_000)).toBeNull();
    expect(await engine.tick(now + 4_000)).toBeNull();
    expect(await engine.tick(now + 6_000)).toBeNull();
    expect(log.list({ outcome: 'blocked' }).filter((e) => e.reason === 'min_silence')).toHaveLength(1);

    // After silence passes, real-shape 0..4 score (mapped to 2.5 / 2.0) passes lively speak threshold
    const out = await engine.tick(now + 60_000);
    expect(out?.reasonCode).toBe('delivered');
    await engine.flush();
    await pool.flush();
  });

  it('expires stale pending events in TriggerBus, omits interrupt_cost, allows speak when probSplit is moderate, and never inflates lastProactiveAt on silent decision exits', async () => {
    const bus = new ProactiveTriggerBus();
    const dec = { ...defaultProactiveConfig().decision, normalHeartbeatEnabled: true };
    bus.enqueue('visual_spike', 'stale flash', 1_000);
    // After 95s (> 90s TTL), stale pending event is pruned so fresh heartbeat fires instead
    const peeked = bus.peekDue({ nowMs: 96_000, highActivity: false, cfg: dec });
    expect(peeked?.event.reason).toBe('heartbeat_normal');

    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    await pool.upsertProfile({
      id: 'dec-def',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const log = new DecisionLogStore();
    let mode: 'prob_speak' | 'speak' | 'silent' = 'prob_speak';
    const seenQuestionKeys: string[][] = [];
    const client = new AuxiliaryModelClient({
      store: pool,
      decisionLog: log,
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { questions?: Record<string, unknown> };
        seenQuestionKeys.push(Object.keys(body.questions ?? {}));
        return new Response(JSON.stringify({
          answers: mode === 'silent'
            ? {
              moment_value: { type: 'score', score: 1, confidence: 0.9 },
              action_mode: { type: 'choice', choice: 'silent', probabilities: { speak: 0.05, react_only: 0.05, silent: 0.9 }, confidence: 0.9 },
              pet_move: { type: 'choice', choice: 'stay', confidence: 0.9 },
              pet_vibe: { type: 'choice', choice: 'chill_sit', confidence: 0.9 },
              visual_for_main: { type: 'choice', choice: 'none', confidence: 0.9 },
            }
            : mode === 'prob_speak'
            ? {
              moment_value: { type: 'score', score: 3.5, confidence: 0.9 },
              action_mode: { type: 'choice', choice: 'react_only', probabilities: { speak: 0.4, react_only: 0.45, silent: 0.15 }, confidence: 0.45 },
              pet_move: { type: 'choice', choice: 'jump_active_window', confidence: 0.9 },
              pet_vibe: { type: 'choice', choice: 'curious', confidence: 0.9 },
              visual_for_main: { type: 'choice', choice: 'recent_video', confidence: 0.9 },
            }
            : {
              moment_value: { type: 'score', score: 4.5, confidence: 0.95 },
              action_mode: { type: 'choice', choice: 'speak', probabilities: { speak: 0.9, react_only: 0.05, silent: 0.05 }, confidence: 0.9 },
              pet_move: { type: 'choice', choice: 'stay', confidence: 0.9 },
              pet_vibe: { type: 'choice', choice: 'amused', confidence: 0.9 },
              visual_for_main: { type: 'choice', choice: 'none', confidence: 0.9 },
            },
          usage: { total_input_tokens: 55 },
        }), { status: 200 });
      }) as typeof fetch,
    });

    let now = 5_000_000;
    const queued: ProactiveCandidate[] = [];
    const engine = new ProactiveEngine({
      dir,
      client,
      now: () => now,
      petDirector: () => ({
        getState: () => ({ connected: true, onDesktop: true, quietActive: false }),
        performReaction: async () => ({ ok: true }),
      }),
      deliverCandidate: async (c) => { queued.push(c); return { ok: true, reasonCode: 'queued' }; },
    });
    await engine.applyPreset('lively');
    await engine.saveConfig({ decision: { normalHeartbeatEnabled: true, minSilenceSeconds: 10 }, startupGreeting: false });

    // No interrupt_cost question sent; react_only ahead of speak still speaks when speakProb >= 0.25, momentValue >= 2.0 & netScore >= threshold
    now += 60_000;
    expect(await engine.tick(now)).toMatchObject({ ok: true, reasonCode: 'queued' });
    expect(seenQuestionKeys[0]).not.toContain('interrupt_cost');
    expect(queued).toHaveLength(1);
    const prevLastProactive = engine.getDebugSnapshot(now).timers.lastProactiveAt;
    engine.commitDeferredProactive(queued[0]!, now);
    // Silent exit in decision mode does NOT inflate lastProactiveAt
    engine.clearPendingProactive(now);
    expect(engine.getDebugSnapshot(now).timers.lastProactiveAt).toBe(prevLastProactive);
    expect(log.list({ outcome: 'silent' })[0]?.reason).toBe('llm_chose_silence');

    // When LLM speaks, outreach is recorded and lastProactiveAt advances
    mode = 'speak';
    now += 60_000;
    expect(await engine.tick(now)).toMatchObject({ ok: true, reasonCode: 'queued' });
    engine.commitDeferredProactive(queued[1]!, now);
    engine.commitProactiveSpeech('first line about this build', now + 100);
    engine.commitProactiveSpeech('first line about this build', now + 200);
    expect(engine.antiRepeat.getRecent(5).some((e) => e.text === 'first line about this build')).toBe(true);
    expect(engine.getDebugSnapshot(now + 200).timers.lastProactiveAt).toBe(now + 100);
    engine.clearPendingProactive();

    // startup_greeting evaluated as silent must NOT spam Decision API on subsequent ticks
    await engine.saveConfig({ startupGreeting: true });
    mode = 'silent';
    const callsBefore = log.list({}).length;
    now += 60_000;
    await engine.tick(now);
    const callsAfterFirst = log.list({}).length;
    now += 10_000;
    await engine.tick(now);
    expect(log.list({}).length).toBe(callsAfterFirst);
    expect(callsAfterFirst).toBeGreaterThanOrEqual(callsBefore);

    await engine.flush();
    await pool.flush();
  });

  it('clears pending proactive state on notifyUserActivity, keeps react_only during cooldown, and honors speakThreshold=0.95', async () => {
    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    await pool.upsertProfile({
      id: 'dec-c',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const log = new DecisionLogStore();
    const seenActionCriteria: string[][] = [];
    let replyAction: 'react_only' | 'speak' = 'react_only';
    const client = new AuxiliaryModelClient({
      store: pool,
      decisionLog: log,
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { questions?: { action_mode?: { criteria?: Record<string, string> } } };
        if (body.questions?.action_mode?.criteria) {
          seenActionCriteria.push(Object.keys(body.questions.action_mode.criteria));
        }
        return new Response(JSON.stringify({
          answers: replyAction === 'react_only'
            ? {
              moment_value: { type: 'score', score: 3, confidence: 0.9 },
              interrupt_cost: { type: 'score', score: 1, confidence: 0.9 },
              action_mode: { type: 'choice', choice: 'react_only', probabilities: { speak: 0.1, react_only: 0.85, silent: 0.05 }, confidence: 0.85 },
              pet_move: { type: 'choice', choice: 'stay', confidence: 0.9 },
              pet_vibe: { type: 'choice', choice: 'amused', confidence: 0.9 },
              visual_for_main: { type: 'choice', choice: 'none', confidence: 0.9 },
            }
            : {
              moment_value: { type: 'score', score: 5, confidence: 0.95 },
              interrupt_cost: { type: 'score', score: 1, confidence: 0.95 },
              action_mode: { type: 'choice', choice: 'speak', probabilities: { speak: 0.8, react_only: 0.1, silent: 0.1 }, confidence: 0.8 },
              pet_move: { type: 'choice', choice: 'stay', confidence: 0.9 },
              pet_vibe: { type: 'choice', choice: 'amused', confidence: 0.9 },
              visual_for_main: { type: 'choice', choice: 'none', confidence: 0.9 },
            },
        }), { status: 200 });
      }) as typeof fetch,
    });

    let now = 8_000_000;
    let reactionCalls = 0;
    const queued: ProactiveCandidate[] = [];
    const engine = new ProactiveEngine({
      dir,
      client,
      now: () => now,
      petDirector: () => ({
        getState: () => ({ connected: true, onDesktop: true, quietActive: false }),
        performReaction: async () => { reactionCalls += 1; return { ok: true }; },
      }),
      deliverCandidate: async (c) => { queued.push(c); return { ok: true, reasonCode: 'queued' }; },
    });
    await engine.applyPreset('lively');
    await engine.saveConfig({
      startupGreeting: false,
      allowMicroReactions: true,
      decision: { normalHeartbeatEnabled: true, minSilenceSeconds: 5, microReactionCooldownSeconds: 120, speakThreshold: 0.95 },
    });

    // First micro-reaction includes react_only and starts cooldown
    now += 60_000;
    await engine.tick(now);
    expect(seenActionCriteria[0]).toContain('react_only');
    expect(reactionCalls).toBe(1);

    // During micro-reaction cooldown, react_only stays in criteria to prevent probability shift into speak,
    // while local gate blocks execution and records blocked/micro_reaction_cooldown.
    now += 30_000;
    engine.notifyFastEvent('window_switch', 'switched window', now);
    const cdOutcome = await engine.tick(now);
    expect(cdOutcome).toMatchObject({ ok: false, reasonCode: 'cooldown_active' });
    expect(seenActionCriteria[1]).toContain('react_only');
    expect(reactionCalls).toBe(1);
    expect(engine.getStatus().lastDecisionEval).toMatchObject({ action: 'silent', reason: 'micro_reaction_cooldown' });
    const cdLog = log.list({ limit: 5 }).find((e) => e.triggerReason === 'window_switch');
    expect(cdLog).toMatchObject({ outcome: 'blocked', reason: 'micro_reaction_cooldown' });

    // Explicitly disabling allowMicroReactions omits react_only from criteria
    await engine.saveConfig({ allowMicroReactions: false });
    await engine.previewDecisionNow();
    expect(seenActionCriteria.at(-1)).not.toContain('react_only');
    await engine.saveConfig({ allowMicroReactions: true });

    // speakThreshold = 0.95 blocks netScore = (5-1)*0.15 + 0.8*0.40 = 0.92 < 0.95
    replyAction = 'speak';
    const evalHigh = await engine.previewDecisionNow();
    expect(evalHigh.threshold).toBeCloseTo(0.95, 2);
    expect(evalHigh.action).not.toBe('speak');

    // manual_trigger still exposes and executes react_only even during cooldown
    replyAction = 'react_only';
    await engine.triggerDecisionNow();
    expect(seenActionCriteria.at(-1)).toContain('react_only');
    expect(reactionCalls).toBe(2);

    // notifyUserActivity clears pendingProactiveTopic & pendingProactiveTurn so user reply isn't counted
    const fakeCand: ProactiveCandidate = {
      kind: 'decision_companion',
      topicKey: 'decision:window_switch:code',
      topicCooldownMs: 0,
      contextHint: 'test',
      visualChoice: 'none',
    };
    engine.commitDeferredProactive(fakeCand, now);
    engine.notifyUserActivity(now + 100, true);
    engine.commitProactiveSpeech('user reply text', now + 300);
    expect(engine.antiRepeat.getRecent(5).some((e) => e.text === 'user reply text')).toBe(false);

    await engine.flush();
    await pool.flush();
  });

  it('does not spin-loop rule candidates when main LLM exits a deferred turn silently', async () => {
    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    const log = new DecisionLogStore();
    const client = new AuxiliaryModelClient({ store: pool, decisionLog: log });

    let now = 10_000_000;
    const queued: ProactiveCandidate[] = [];
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      client,
      now: () => now,
      rng: () => 0.5,
      deliverCandidate: async (c) => { queued.push(c); return { ok: true, reasonCode: 'queued' }; },
    });
    await engine.saveConfig({
      driverMode: 'rule',
      startupGreeting: true,
      breakReminder: true,
      breakMinutes: 15,
      transitionTriggersEnabled: true,
      rule: {
        intervalMinutes: 30,
        naturalRhythm: false,
      },
    });
    expect(engine.getActiveDriver()).toBe('rule');

    // 1. startup_greeting: queued -> active turn blocks ticks -> silent exit marks startupGreeted
    now += 20_000;
    expect(await engine.tick(now)).toMatchObject({ ok: true, reasonCode: 'queued' });
    expect(queued).toHaveLength(1);
    expect(queued[0]!.kind).toBe('startup_greeting');
    engine.commitDeferredProactive(queued[0]!, now);
    expect(await engine.tick(now + 3_000)).toBeNull();
    engine.clearPendingProactive();
    for (const delta of [3_000, 30_000, 60_000]) {
      now += delta;
      expect(await engine.tick(now)).toBeNull();
    }
    expect(queued).toHaveLength(1);

    // 2. transition: queued -> silent exit clears pendingTransition
    engine.notifyTransition({
      kind: 'long_focus_ended',
      at: now,
      summary: 'Finished 50m focus',
      durationMinutes: 50,
      fromScene: 'deep_work',
      toScene: 'casual',
      processName: 'code.exe',
      title: 'IDE',
    });
    now += 3_000;
    expect(await engine.tick(now)).toMatchObject({ ok: true, reasonCode: 'queued' });
    expect(queued).toHaveLength(2);
    expect(queued[1]!.contextHint).toBe('Finished 50m focus');
    engine.commitDeferredProactive(queued[1]!, now);
    engine.clearPendingProactive();
    now += 3_000;
    expect(await engine.tick(now)).toBeNull();
    expect(queued).toHaveLength(2);

    // 3. break_reminder: accumulate >= 15m continuous activity -> silent exit enforces 10m retry cooldown
    for (let i = 0; i < 8; i += 1) {
      now += 120_000;
      const out = await engine.tick(now);
      if (out) {
        expect(queued[queued.length - 1]!.kind).toBe('break_reminder');
        break;
      }
    }
    expect(queued).toHaveLength(3);
    expect(queued[2]!.kind).toBe('break_reminder');
    engine.commitDeferredProactive(queued[2]!, now);
    engine.clearPendingProactive();
    now += 3_000;
    expect(await engine.tick(now)).toBeNull();
    now += 60_000;
    expect(await engine.tick(now)).toBeNull();
    expect(queued).toHaveLength(3);

    // 4. gentle_checkin: after interval cooldown -> silent exit advances lastProactiveAt (no spin)
    await engine.saveConfig({ breakReminder: false });
    now += 31 * 60_000;
    expect(await engine.tick(now)).toMatchObject({ ok: true, reasonCode: 'queued' });
    expect(queued).toHaveLength(4);
    expect(queued[3]!.kind).toBe('gentle_checkin');
    engine.commitDeferredProactive(queued[3]!, now);
    engine.clearPendingProactive(now);
    now += 3_000;
    expect(await engine.tick(now)).toBeNull();
    expect(queued).toHaveLength(4);

    await engine.flush();
    await pool.flush();
  });

  it('supports independent game/normal heartbeat switches while preserving fast-track events and preset toggles', async () => {
    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    await pool.upsertProfile({
      id: 'dec-hb',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const bus = new ProactiveTriggerBus();
    const baseCfg = defaultProactiveConfig().decision;

    // Disabling game heartbeat suppresses heartbeat_game while normal heartbeat and fast events keep firing
    const noGame = { ...baseCfg, gameHeartbeatEnabled: false, normalHeartbeatEnabled: true };
    expect(bus.nextHeartbeatInMs(10_000, true, noGame)).toBeNull();
    expect(bus.peekDue({ nowMs: 10_000, highActivity: true, cfg: noGame })).toBeNull();
    expect(bus.peekDue({ nowMs: 10_000, highActivity: false, cfg: noGame })?.event.reason).toBe('heartbeat_normal');
    bus.enqueue('window_switch', 'switched app', 10_000);
    expect(bus.peekDue({ nowMs: 10_000, highActivity: true, cfg: noGame })?.event.reason).toBe('window_switch');
    bus.clearPending();

    // Disabling both heartbeats returns null for both modes while fast-track events still fire
    const noBoth = { ...baseCfg, gameHeartbeatEnabled: false, normalHeartbeatEnabled: false };
    expect(bus.nextHeartbeatInMs(10_000, true, noBoth)).toBeNull();
    expect(bus.nextHeartbeatInMs(10_000, false, noBoth)).toBeNull();
    expect(bus.peekDue({ nowMs: 10_000, highActivity: true, cfg: noBoth })).toBeNull();
    expect(bus.peekDue({ nowMs: 10_000, highActivity: false, cfg: noBoth })).toBeNull();
    bus.enqueue('window_switch', 'still works', 12_000);
    expect(bus.peekDue({ nowMs: 12_000, highActivity: false, cfg: noBoth })?.event.reason).toBe('window_switch');

    // applyPreset preserves explicit heartbeat enable/disable toggles
    const log = new DecisionLogStore();
    const seenTriggers: string[] = [];
    const client = new AuxiliaryModelClient({
      store: pool,
      decisionLog: log,
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input?: Array<{ text?: string }> };
        seenTriggers.push(body.input?.[0]?.text ?? '');
        return new Response(JSON.stringify({
          answers: {
            moment_value: { type: 'score', score: 1, confidence: 0.9 },
            interrupt_cost: { type: 'score', score: 4, confidence: 0.9 },
            action_mode: { type: 'choice', choice: 'silent', probabilities: { silent: 0.9 }, confidence: 0.9 },
          },
        }), { status: 200 });
      }) as typeof fetch,
    });
    let now = 20_000_000;
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      client,
      now: () => now,
      deliverCandidate: async () => ({ ok: true, reasonCode: 'queued' }),
    });
    await engine.saveConfig({
      startupGreeting: false,
      decision: { gameHeartbeatEnabled: false, normalHeartbeatEnabled: false, minSilenceSeconds: 5 },
    });
    await engine.applyPreset('lively');
    expect(engine.getConfig().decision.gameHeartbeatEnabled).toBe(false);
    expect(engine.getConfig().decision.normalHeartbeatEnabled).toBe(false);

    // No heartbeat fires when idle
    now += 120_000;
    expect(await engine.tick(now)).toBeNull();
    expect(seenTriggers).toHaveLength(0);

    // Fast-track event still invokes Decision Brain
    engine.notifyFastEvent('window_switch', 'opened editor', now);
    now += 10_000;
    await engine.tick(now);
    expect(seenTriggers).toHaveLength(1);
    expect(seenTriggers[0]).toContain('window_switch');

    // triggerDecisionNow() blocks while pendingProactiveTurn is active, and tick() safety expiry logs pending_turn_timeout with explicit nowMs
    const latestLogId = log.list({ source: 'proactive' })[0]?.id;
    engine.commitDeferredProactive({
      kind: 'decision_companion',
      topicKey: 'decision:active:test',
      topicCooldownMs: 600_000,
      contextHint: 'in-flight turn',
      visualChoice: 'none',
      logId: latestLogId,
    }, now);
    const blockedNow = await engine.triggerDecisionNow();
    expect(blockedNow.reason).toBe('in_flight');
    const expiredAt = now + 185_000;
    expect(await engine.tick(expiredAt)).toBeNull();
    expect(log.list({ source: 'proactive' }).find((e) => e.id === latestLogId)?.reason).toBe('pending_turn_timeout');

    await engine.flush();
    await pool.flush();
  });

  it('passes local hour (0..23) to isQuietHours, honors transitionTriggersEnabled in Decision mode, ignores legacy anti-interruption keys, and uses updated defaults', async () => {
    const def = defaultProactiveConfig();
    expect(def.uiAdvancedMode).toBe(false);
    expect(def.activityPreset).toBe('lively');
    expect(def.transitionTriggersEnabled).toBe(true);
    expect(def.decision.normalHeartbeatEnabled).toBe(false);
    expect(def.decision.gameHeartbeatEnabled).toBe(true);
    expect(def.decision.gameHeartbeatSeconds).toBe(20);
    expect(def.decision.visualDeltaThreshold).toBe(0.15);
    expect(def.decision.hourlyBudget).toBe(240);
    expect('maxInterruptCost' in def.decision).toBe(false);
    expect('workQuietEnabled' in def.rule).toBe(false);
    expect('recoveryBufferEnabled' in def.rule).toBe(false);
    expect('sceneAwareEnabled' in def.rule).toBe(false);
    expect('intensityWindowSeconds' in def.rule).toBe(false);
    expect('intenseThresholdPct' in def.rule).toBe(false);

    // Legacy keys are silently ignored / migrated cleanly
    const legacy = sanitizeProactiveConfig({
      decision: { maxInterruptCost: 2 },
      rule: { transitionTriggersEnabled: false, workQuietEnabled: true, recoveryBufferEnabled: true },
    } as unknown as Record<string, unknown>, def);
    expect(legacy.transitionTriggersEnabled).toBe(false);
    expect('maxInterruptCost' in legacy.decision).toBe(false);
    expect('workQuietEnabled' in legacy.rule).toBe(false);

    // Preset gameHeartbeatSeconds stays monotonic: quiet > balanced > lively
    const quietDef = presetDefaults('quiet');
    const balancedDef = presetDefaults('balanced');
    expect(quietDef.decision.gameHeartbeatSeconds).toBeGreaterThan(balancedDef.decision.gameHeartbeatSeconds);
    expect(balancedDef.decision.gameHeartbeatSeconds).toBeGreaterThan(def.decision.gameHeartbeatSeconds);

    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    await pool.upsertProfile({
      id: 'dec-reg',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const log = new DecisionLogStore();
    let decideCalls = 0;
    const client = new AuxiliaryModelClient({
      store: pool,
      decisionLog: log,
      fetchImpl: (async () => {
        decideCalls += 1;
        return new Response(JSON.stringify({
          answers: {
            moment_value: { type: 'score', score: 2, confidence: 0.9 },
            interrupt_cost: { type: 'score', score: 2, confidence: 0.9 },
            action_mode: { type: 'choice', choice: 'silent', confidence: 0.9 },
          },
          usage: { inputTokens: 20 },
        }), { status: 200 });
      }) as typeof fetch,
    });

    const seenHours: Array<number | undefined> = [];
    let fg = { title: 'Editor', processName: 'Code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' as const };
    let now = new Date('2026-12-20T14:30:00').getTime();
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      client,
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: (h) => { seenHours.push(h); return false; },
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: true, quietStartHour: 3, quietEndHour: 6 }),
      },
      now: () => now,
      rng: () => 0.5,
      readForegroundWindow: () => fg,
      getSceneRules: () => [{ id: 'w1', pattern: 'code.exe', mode: 'deep_work' }],
      deliverCandidate: async () => ({ ok: true, reasonCode: 'queued' }),
    });
    await engine.saveConfig({ startupGreeting: false, transitionTriggersEnabled: false });

    // Transition suppressed in Decision mode when transitionTriggersEnabled=false
    engine.notifyTransition({
      kind: 'long_focus_ended',
      at: now,
      summary: 'Finished focus',
      durationMinutes: 45,
      fromScene: 'deep_work',
      toScene: 'casual',
      processName: 'chrome.exe',
      title: 'Browser',
    });
    await engine.tick(now + 10_000);
    expect(decideCalls).toBe(0);
    expect(seenHours.length).toBeGreaterThan(0);
    expect(seenHours.every((h) => h === 14)).toBe(true);

    // Verify deep_work does NOT block rule mode now that heuristic anti-interruption is removed
    await engine.saveConfig({ driverMode: 'rule', startupGreeting: true });
    now += 20_000;
    const ruleOut = await engine.tick(now);
    expect(ruleOut?.reasonCode).toBe('queued');

    await engine.flush();
    await pool.flush();
  });

  it('aborts previewDecisionNow and keeps lastDecisionEval clean if privacy flips ON mid-flight', async () => {
    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    await pool.upsertProfile({
      id: 'dec-priv',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const log = new DecisionLogStore();
    let privacy = false;
    const client = new AuxiliaryModelClient({
      store: pool,
      decisionLog: log,
      fetchImpl: (async () => {
        privacy = true;
        return new Response(JSON.stringify({
          answers: {
            moment_value: { type: 'score', score: 3, confidence: 0.9 },
            interrupt_cost: { type: 'score', score: 1, confidence: 0.9 },
            action_mode: { type: 'choice', choice: 'speak', confidence: 0.9 },
          },
          usage: { inputTokens: 15 },
        }), { status: 200 });
      }) as typeof fetch,
    });
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      client,
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
      readAuthorizedContext: async () => ({
        foreground: '[Foreground] Editor',
        timeline: null,
        media: null,
        hardware: null,
        notifications: null,
        clipboard: null,
      }),
      deliverCandidate: async () => ({ ok: true, reasonCode: 'queued' }),
    });
    const prev = await engine.previewDecisionNow();
    expect(prev.reason).toBe('privacy_mode');
    expect(engine.readRecentOutreachSummary(6)).toEqual([]);
    privacy = false;
    expect(engine.getStatus().lastDecisionEval).toBeNull();
    await engine.flush();
    await pool.flush();
  });

  it('uses 2+2 default dual-scale frames, 15s decision timeout, and deduplicates already-injected clipboard snippets', async () => {
    const def = defaultProactiveConfig();
    expect(def.decision.longFrameCount).toBe(2);
    expect(def.decision.shortFrameCount).toBe(2);
    expect(PROACTIVE_DECISION_TIMEOUT_MS).toBe(15_000);

    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    await pool.upsertProfile({
      id: 'dec-clip',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const log = new DecisionLogStore();
    const sawNeedClipboard: boolean[] = [];
    const seenTimeoutMs: number[] = [];
    const client = new AuxiliaryModelClient({
      store: pool,
      decisionLog: log,
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { questions?: Record<string, unknown> };
        sawNeedClipboard.push(Boolean(body.questions && 'need_clipboard' in body.questions));
        return new Response(JSON.stringify({
          answers: {
            moment_value: { type: 'score', score: 4, confidence: 0.9 },
            action_mode: { type: 'choice', choice: 'speak', probabilities: { speak: 0.85, react_only: 0.1, silent: 0.05 }, confidence: 0.85 },
            pet_move: { type: 'choice', choice: 'stay', confidence: 0.9 },
            pet_vibe: { type: 'choice', choice: 'curious', confidence: 0.9 },
            visual_for_main: { type: 'choice', choice: 'none', confidence: 0.9 },
            need_clipboard: { type: 'noul', probability: 0.95, confidence: 0.95 },
          },
        }), { status: 200 });
      }) as typeof fetch,
    });
    const origDecide = client.decide.bind(client);
    client.decide = (opts) => {
      seenTimeoutMs.push(opts.timeoutMs);
      return origDecide(opts);
    };

    let now = 20_000_000;
    let clipboard: { text: string; updatedAt: number; fresh: boolean } | null = {
      text: '[剪贴板摘录] share-link-1',
      updatedAt: now - 5_000,
      fresh: true,
    };
    const queued: ProactiveCandidate[] = [];
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      client,
      now: () => now,
      readAuthorizedContext: async () => ({
        foreground: '[Foreground] Edge',
        timeline: null,
        media: null,
        hardware: null,
        notifications: null,
        clipboard,
      }),
      deliverCandidate: async (c) => {
        queued.push(c);
        engine.commitDeferredProactive(c, now);
        return { ok: true, reasonCode: 'queued' };
      },
    });
    await engine.saveConfig({ startupGreeting: false, decision: { minSilenceSeconds: 5, speakThreshold: 0.3 } });

    // First proactive call includes need_clipboard and records it when committed
    now += 20_000;
    engine.notifyFastEvent('clipboard_updated', 'share-link-1', now);
    await engine.tick(now);
    engine.clearPendingProactive(now);
    expect(sawNeedClipboard[0]).toBe(true);
    expect(seenTimeoutMs[0]).toBe(15_000);
    expect(queued[0]?.selectedBlocks).toContain('os.clipboard');

    // Second proactive call with the exact same clipboard snippet omits need_clipboard
    now += 20_000;
    engine.notifyFastEvent('window_switch', 'switched', now);
    await engine.tick(now);
    engine.clearPendingProactive(now);
    expect(sawNeedClipboard[1]).toBe(false);

    // previewDecisionNow matches live proactive dedup and omits need_clipboard
    await engine.previewDecisionNow();
    expect(sawNeedClipboard[2]).toBe(false);

    // Copying a new snippet re-enables need_clipboard
    clipboard = { text: '[剪贴板摘录] share-link-2', updatedAt: now + 1_000, fresh: true };
    now += 20_000;
    engine.notifyFastEvent('clipboard_updated', 'share-link-2', now);
    await engine.tick(now);
    expect(sawNeedClipboard[3]).toBe(true);

    await engine.flush();
    await pool.flush();
  });

  it('sanitizes personaHint and silence decay config fields and preserves them across preset switches', async () => {
    const base = defaultProactiveConfig();
    const longHint = `  爱吐槽\n\t爱点评  ${'a'.repeat(260)}`;
    const sanitized = sanitizeProactiveConfig({
      ...base,
      decision: {
        ...base.decision,
        personaHint: longHint,
        silenceDecayEnabled: false,
        silenceDecayStartMinutes: 99,
        silenceDecayMax: 0.9,
      },
    }, base);
    expect(sanitized.decision.personaHint.length).toBe(240);
    expect(sanitized.decision.personaHint.startsWith('爱吐槽 爱点评 ')).toBe(true);
    expect(sanitized.decision.silenceDecayEnabled).toBe(false);
    expect(sanitized.decision.silenceDecayStartMinutes).toBe(60);
    expect(sanitized.decision.silenceDecayMax).toBe(0.35);

    const cleared = sanitizeProactiveConfig({
      ...sanitized,
      decision: {
        ...sanitized.decision,
        personaHint: '   ',
        silenceDecayStartMinutes: 0,
        silenceDecayMax: -0.2,
      },
    }, sanitized);
    expect(cleared.decision.personaHint).toBe('');
    expect(cleared.decision.silenceDecayStartMinutes).toBe(1);
    expect(cleared.decision.silenceDecayMax).toBe(0);

    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      client: new AuxiliaryModelClient({ store: pool }),
      deliverCandidate: async () => ({ ok: false, reasonCode: 'disabled' }),
    });
    await engine.saveConfig({
      decision: {
        personaHint: '毒舌吐槽向',
        silenceDecayEnabled: false,
        silenceDecayStartMinutes: 7,
        silenceDecayMax: 0.2,
      },
    });
    await engine.applyPreset('quiet');
    const afterPreset = engine.getConfig();
    expect(afterPreset.activityPreset).toBe('quiet');
    expect(afterPreset.decision.personaHint).toBe('毒舌吐槽向');
    expect(afterPreset.decision.silenceDecayEnabled).toBe(false);
    expect(afterPreset.decision.silenceDecayStartMinutes).toBe(7);
    expect(afterPreset.decision.silenceDecayMax).toBe(0.2);
    await engine.flush();
    await pool.flush();
  });

  it('allows probSpeak in the 0.25–0.35 band below momentValue 3.0, blocks silent/low-value moments, applies silence decay, and injects personaHint once', async () => {
    const dir = makeDir();
    const pool = new ModelPoolStore(dir);
    await pool.upsertProfile({
      id: 'dec-willingness',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const log = new DecisionLogStore();
    const seenBodies: Array<{
      input?: Array<{ type?: string; text?: string }>;
      questions?: { action_mode?: { instructions?: string; criteria?: Record<string, string> } };
    }> = [];
    let nextAns: {
      momentValue: number;
      rawMode: 'silent' | 'react_only' | 'speak';
      speakProb: number;
      reactProb: number;
      silentProb: number;
      confidence?: number;
    } = {
      momentValue: 2.6,
      rawMode: 'react_only',
      speakProb: 0.30,
      reactProb: 0.60,
      silentProb: 0.10,
    };
    let nextProbsOverride: Record<string, number> | null = null;

    const client = new AuxiliaryModelClient({
      store: pool,
      decisionLog: log,
      fetchImpl: (async (_url, init) => {
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')));
        const probabilities = nextProbsOverride ?? {
          speak: nextAns.speakProb,
          react_only: nextAns.reactProb,
          silent: nextAns.silentProb,
        };
        const confidence = nextAns.confidence ?? Math.max(...Object.values(probabilities));
        return new Response(JSON.stringify({
          answers: {
            moment_value: { type: 'score', score: nextAns.momentValue, confidence: 0.7 },
            action_mode: {
              type: 'choice',
              choice: nextAns.rawMode,
              probabilities,
              confidence,
            },
            pet_move: { type: 'choice', choice: 'stay', confidence: 0.9 },
            pet_vibe: { type: 'choice', choice: 'curious', confidence: 0.9 },
            visual_for_main: { type: 'choice', choice: 'none', confidence: 0.9 },
          },
          usage: { inputTokens: 30 },
        }), { status: 200 });
      }) as typeof fetch,
    });

    let now = 30_000_000;
    const engine = new ProactiveEngine({
      dir: join(dir, 'proactive'),
      client,
      now: () => now,
      deliverCandidate: async () => ({ ok: true, reasonCode: 'delivered', text: 'hey' }),
    });
    // Explicitly mark user activity (also sets lastRealChatAt) before stepping through the ramp
    engine.notifyUserActivity(now);
    await engine.saveConfig({
      startupGreeting: false,
      decision: {
        speakThreshold: 0.38,
        silenceDecayEnabled: true,
        silenceDecayStartMinutes: 5,
        silenceDecayMax: 0.12,
        personaHint: '毒舌爱吐槽，哪怕日常切网页也乐于点评',
      },
    });
    // At 4 min (outside 3 min hot chat, below 5 min decay start): silenceBonus === 0 (0.38 + 0.10*exp(-240/180) ≈ 0.41)
    now += 240_000;
    const preDecay = await engine.previewDecisionNow();
    expect(preDecay.threshold).toBeCloseTo(0.41, 2);

    // Lower start to 3 min and advance to 10 min total silence: intermediate ramp (strictly between 0.26 and 0.38)
    await engine.saveConfig({ decision: { silenceDecayStartMinutes: 3 } });
    now += 360_000;
    const spoke = await engine.previewDecisionNow();
    expect(spoke.action).toBe('speak');
    expect(spoke.reason).toBe('speak_prob_passed');
    expect(spoke.threshold).toBeGreaterThan(0.26);
    expect(spoke.threshold).toBeLessThan(0.34);
    const firstBody = seenBodies.at(-1)!;
    expect(firstBody.input?.[0]?.text).toContain('Companion persona & speaking preference: "毒舌爱吐槽，哪怕日常切网页也乐于点评"');
    expect(firstBody.questions?.action_mode?.instructions).not.toContain('毒舌爱吐槽');
    expect(firstBody.questions?.action_mode?.instructions).toContain('following the companion persona & speaking preference above');
    expect(firstBody.questions?.action_mode?.criteria?.silent).toContain('persona prefers staying quiet');
    expect(firstBody.questions?.action_mode?.criteria?.speak).toContain('fits the companion persona');

    // rawMode === 'silent' must not speak even if speakProb >= 0.25 and netScore >= threshold
    nextAns = { momentValue: 2.6, rawMode: 'silent', speakProb: 0.25, reactProb: 0.05, silentProb: 0.70 };
    const silentBlocked = await engine.previewDecisionNow();
    expect(silentBlocked.action).not.toBe('speak');

    // rawMode === 'react_only' with silentProb > speakProb must not speak
    nextAns = { momentValue: 2.8, rawMode: 'react_only', speakProb: 0.25, reactProb: 0.38, silentProb: 0.37 };
    const silentBeatsSpeak = await engine.previewDecisionNow();
    expect(silentBeatsSpeak.action).not.toBe('speak');

    // 3-way tie with rawMode === 'speak' is blocked from speaking by speakMargin < 0.15
    nextAns = { momentValue: 2.8, rawMode: 'speak', speakProb: 0.34, reactProb: 0.33, silentProb: 0.33 };
    const lowConfSpeak = await engine.previewDecisionNow();
    expect(lowConfSpeak.action).not.toBe('speak');

    // 3-way tie with rawMode === 'react_only' must likewise be blocked from speaking by speakMargin < 0.15
    nextAns = { momentValue: 2.8, rawMode: 'react_only', speakProb: 0.33, reactProb: 0.34, silentProb: 0.33 };
    const lowConfReactSpeak = await engine.previewDecisionNow();
    expect(lowConfReactSpeak.action).not.toBe('speak');

    // 2-way coin flip (0.52 / 0 / 0.48) is blocked from speaking by speakMargin < 0.15 (and becomes silent when allowMicroReactions is false)
    nextAns = { momentValue: 3.2, rawMode: 'speak', speakProb: 0.52, reactProb: 0, silentProb: 0.48 };
    const coinFlipBlocked = await engine.previewDecisionNow();
    expect(coinFlipBlocked.action).not.toBe('speak');

    await engine.saveConfig({ allowMicroReactions: false });
    nextAns = { momentValue: 3.2, rawMode: 'speak', speakProb: 0.52, reactProb: 0, silentProb: 0.48 };
    nextProbsOverride = { speak: 0.52, silent: 0.48 };
    const twoWayCoinFlipBlocked = await engine.previewDecisionNow();
    nextProbsOverride = null;
    await engine.saveConfig({ allowMicroReactions: true });
    expect(twoWayCoinFlipBlocked.action).toBe('silent');

    // react_only with 0 < speakMargin < 0.15 must stay blocked (pins >= 0.15, not just >= 0)
    nextAns = { momentValue: 3.0, rawMode: 'react_only', speakProb: 0.35, reactProb: 0.40, silentProb: 0.25 };
    const narrowMarginBlocked = await engine.previewDecisionNow();
    expect(narrowMarginBlocked.action).not.toBe('speak');

    // Exact IEEE-754 boundary: 0.35 - 0.20 = 0.14999999999999997 must round to 0.15 and pass
    await engine.saveConfig({ decision: { speakThreshold: 0.36, silenceDecayEnabled: false } });
    nextAns = { momentValue: 3.0, rawMode: 'react_only', speakProb: 0.35, reactProb: 0.45, silentProb: 0.20 };
    const exactMarginAllowed = await engine.previewDecisionNow();
    expect(exactMarginAllowed.action).toBe('speak');
    expect(exactMarginAllowed.reason).toBe('speak_prob_passed');

    // Exact IEEE-754 boundary on downgraded_to_react_moderate: 0.30 + 0.15 = 0.44999999999999996 rounds to 0.45
    nextAns = { momentValue: 2.5, rawMode: 'speak', speakProb: 0.30, reactProb: 0.15, silentProb: 0.55 };
    const exactReactBoundary = await engine.previewDecisionNow();
    expect(exactReactBoundary.action).toBe('react_only');
    expect(exactReactBoundary.reason).toBe('downgraded_to_react_moderate');

    // Partial map omitting react_only ({ speak: 0.50, silent: 0.06 }) still passes directSpeak
    nextAns = { momentValue: 2.83, rawMode: 'speak', speakProb: 0.50, reactProb: 0, silentProb: 0.06 };
    nextProbsOverride = { speak: 0.50, silent: 0.06 };
    const partialReactAllowed = await engine.previewDecisionNow();
    nextProbsOverride = null;
    expect(partialReactAllowed.action).toBe('speak');
    expect(partialReactAllowed.reason).toBe('speak_passed');

    // When directSpeak is rejected by threshold, omitting react_only must NOT fabricate reactProb into downgraded_to_react_moderate
    await engine.saveConfig({ decision: { speakThreshold: 0.90 } });
    nextAns = { momentValue: 2.5, rawMode: 'speak', speakProb: 0.40, reactProb: 0, silentProb: 0.05 };
    nextProbsOverride = { speak: 0.40, silent: 0.05 };
    const noFabricatedReact = await engine.previewDecisionNow();
    nextProbsOverride = null;
    await engine.saveConfig({ decision: { speakThreshold: 0.36 } });
    expect(noFabricatedReact.action).toBe('silent');

    // Split speak/react_only zone with low normalized 3-way confidence (max(p) - 1/3) / (2/3) must still speak
    const norm3Conf = (p: Record<string, number>) => (Math.max(...Object.values(p)) - 1 / 3) / (2 / 3);
    nextAns = {
      momentValue: 2.83,
      rawMode: 'speak',
      speakProb: 0.50,
      reactProb: 0.44,
      silentProb: 0.06,
      confidence: norm3Conf({ speak: 0.50, react_only: 0.44, silent: 0.06 }),
    };
    const splitDirect = await engine.previewDecisionNow();
    expect(splitDirect.confidence).toBeLessThan(0.35);
    expect(splitDirect.action).toBe('speak');
    expect(splitDirect.reason).toBe('speak_passed');

    nextAns = {
      momentValue: 3.37,
      rawMode: 'react_only',
      speakProb: 0.48,
      reactProb: 0.49,
      silentProb: 0.03,
      confidence: norm3Conf({ speak: 0.48, react_only: 0.49, silent: 0.03 }),
    };
    const splitProb = await engine.previewDecisionNow();
    expect(splitProb.confidence).toBeLessThan(0.35);
    expect(splitProb.action).toBe('speak');
    expect(splitProb.reason).toBe('speak_prob_passed');

    // Monotonicity sweep across fixed silent=0.06 through the normalized confidence dip (including sp === re === 0.47)
    for (const sp of [0.30, 0.42, 0.47, 0.48, 0.50, 0.72]) {
      const re = Math.round((0.94 - sp) * 100) / 100;
      const mode: 'speak' | 'react_only' = sp > re ? 'speak' : 'react_only';
      nextAns = {
        momentValue: 3.2,
        rawMode: mode,
        speakProb: sp,
        reactProb: re,
        silentProb: 0.06,
        confidence: norm3Conf({ speak: sp, react_only: re, silent: 0.06 }),
      };
      const res = await engine.previewDecisionNow();
      expect(res.action).toBe('speak');
    }

    // Partial probability map omitting silent must infer remaining mass (1 - 0.25 - 0.35 = 0.40 > 0.25)
    nextAns = { momentValue: 3.0, rawMode: 'react_only', speakProb: 0.25, reactProb: 0.35, silentProb: 0 };
    nextProbsOverride = { speak: 0.25, react_only: 0.35 };
    const partialSilentBlocked = await engine.previewDecisionNow();
    nextProbsOverride = null;
    expect(partialSilentBlocked.action).not.toBe('speak');

    // probSpeak must not fire when momentValue < 2.0 even if speakThreshold is at the 0.10 floor
    await engine.saveConfig({ decision: { speakThreshold: 0.10, silenceDecayEnabled: true, silenceDecayMax: 0.35 } });
    nextAns = { momentValue: 1.5, rawMode: 'react_only', speakProb: 0.30, reactProb: 0.50, silentProb: 0.20 };
    const lowValueBlocked = await engine.previewDecisionNow();
    expect(lowValueBlocked.threshold).toBeCloseTo(0.10, 2);
    expect(lowValueBlocked.action).not.toBe('speak');

    // Clearing personaHint restores default neutral prompt; disabling silenceDecay keeps threshold at speakThreshold
    await engine.saveConfig({
      decision: {
        speakThreshold: 0.40,
        silenceDecayEnabled: false,
        personaHint: '',
      },
    });
    nextAns = { momentValue: 2.6, rawMode: 'react_only', speakProb: 0.30, reactProb: 0.60, silentProb: 0.10 };
    const noDecay = await engine.previewDecisionNow();
    expect(noDecay.threshold).toBeCloseTo(0.40, 2);
    expect(noDecay.action).not.toBe('speak');
    const lastBody = seenBodies.at(-1)!;
    expect(lastBody.input?.[0]?.text).not.toContain('Companion persona & speaking preference');
    expect(lastBody.questions?.action_mode?.instructions).toContain('As a warm, observant desktop friend');

    // Hot-chat window suppresses silenceBonus even when sinceLastSec > silenceDecayStartMinutes * 60
    await engine.saveConfig({
      decision: { speakThreshold: 0.50, silenceDecayEnabled: true, silenceDecayStartMinutes: 1, silenceDecayMax: 0.12 },
    });
    engine.notifyUserActivity(now);
    now += 120_000; // 120s: > 60s decay start AND <= 180s HOT_CHAT_WINDOW_MS
    await engine.triggerDecisionNow();
    expect(engine.getStatus().lastDecisionEval?.threshold).toBeCloseTo(0.40, 2);

    // silenceDecayMax = 0 leaves threshold unchanged after long silence
    await engine.saveConfig({ decision: { speakThreshold: 0.40, silenceDecayEnabled: true, silenceDecayMax: 0 } });
    now += 600_000;
    const zeroMax = await engine.previewDecisionNow();
    expect(zeroMax.threshold).toBeCloseTo(0.40, 2);

    await engine.flush();
    await pool.flush();
  });
});
