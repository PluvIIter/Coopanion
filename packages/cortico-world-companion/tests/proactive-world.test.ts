import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorldHost } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuxiliaryModelClient, DecisionLogStore, ModelPoolStore } from 'companion-runtime';
import { createInternalCompanionBus } from '../src/internal-bus.ts';
import { ProactiveWorld } from '../src/proactive/proactive-module.ts';

describe('cortico-world-companion ProactiveWorld', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('delivers decision-routed dual-scale blobs & multi-select noul blocks and drops them under privacy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pro-world-'));
    dirs.push(dir);
    let privacy = false;
    const modelPool = new ModelPoolStore(dir);
    await modelPool.upsertProfile({
      id: 'dec-1',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const decisionLog = new DecisionLogStore();
    const auxClient = new AuxiliaryModelClient({
      store: modelPool,
      decisionLog,
      fetchImpl: (async () => new Response(JSON.stringify({
        answers: {
          moment_value: { type: 'score', score: 4.6, confidence: 0.9 },
          interrupt_cost: { type: 'score', score: 1.5, confidence: 0.9 },
          action_mode: { type: 'choice', choice: 'speak', probabilities: { speak: 0.88 }, confidence: 0.88 },
          pet_move: { type: 'choice', choice: 'jump_active_window', confidence: 0.8 },
          pet_vibe: { type: 'choice', choice: 'amused', confidence: 0.8 },
          visual_for_main: { type: 'choice', choice: 'timeline_and_burst', confidence: 0.85 },
          need_timeline: { type: 'noul', noul: 0.85, confidence: 0.9 },
          need_notifications: { type: 'noul', noul: 0.12, confidence: 0.9 },
        },
        usage: { inputTokens: 120 },
      }), { status: 200 })) as typeof fetch,
    });

    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.modelPool = modelPool;
    bus.decisionLog = decisionLog;
    bus.auxClient = auxClient;
    bus.readAuthorizedContextSnapshot = async (nowMs = Date.now()) => ({
      foreground: '[当前前台] Game.exe',
      timeline: { text: '[近期轨迹] IDE -> Game.exe', updatedAt: nowMs, fresh: true },
      media: { text: '[当前媒体] Boss Theme', updatedAt: nowMs, fresh: true },
      hardware: null,
      notifications: { text: '[系统通知] Old ping', updatedAt: nowMs - 200_000, fresh: false },
      clipboard: null,
    });
    bus.visualPulse = {
      isScreenshotAvailable: () => true,
      isAnyVisualAvailable: () => true,
      isRollingVideoEnabled: () => false,
      isSnapshotArchiveEnabled: () => false,
      sampleVisualPulse: async () => null,
      readDualScaleFrames: async (opts) => ({
        longFrames: [{ at: opts.nowMs - 120_000, ageSec: 120, jpegBase64: Buffer.from('L1').toString('base64') }],
        shortFrames: [{ at: opts.nowMs - 2_000, ageSec: 2, jpegBase64: Buffer.from('S1').toString('base64') }],
        visualDelta: 0.18,
        sources: { long: 'memory', short: 'pulse' },
      }),
      clearVisualPulse: () => {},
      captureScreenshot: async () => null,
      captureRecentReplay: async () => null,
      getTurnAnchor: () => null,
      recordUserTurnAnchor: () => null,
    };

    const delivered: Array<{ text: string; blobs?: unknown[]; outerHasBlobs: boolean }> = [];
    const world = new ProactiveWorld({ deployDir: dir, bus, canDeliver: () => true });
    await world.start({
      pushDeferred: (ev: { render: () => string | { text: string; blobs?: unknown[] } | null; blobs?: unknown[] }) => {
        const outerHasBlobs = 'blobs' in ev && ev.blobs !== undefined;
        const rendered = ev.render();
        if (rendered !== null) {
          if (typeof rendered === 'string') {
            delivered.push({ text: rendered, outerHasBlobs });
          } else {
            delivered.push({ text: rendered.text, blobs: rendered.blobs, outerHasBlobs });
          }
        }
      },
      modelFacts: { accepts: (m: string) => m.startsWith('image/') },
    } as unknown as WorldHost);

    await world.saveConfig({ decision: { minSilenceSeconds: 5 } });
    const out = await world.engine.tick(Date.now() + 60_000);
    expect(out?.ok).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.outerHasBlobs).toBe(false);
    expect(delivered[0]!.blobs).toHaveLength(2);
    expect(delivered[0]!.text).toContain('IDE -> Game.exe');
    expect(delivered[0]!.text).not.toContain('Old ping');

    const latestLog = decisionLog.list({ source: 'proactive' })[0]!;
    expect(latestLog.outcome).toBe('speak');
    expect(latestLog.routeSelected?.visual).toBe('timeline_and_burst');
    expect(latestLog.routeSelected?.blocks).toEqual(['desktop.timeline']);

    privacy = true;
    expect(await world.engine.tick(Date.now() + 200_000)).toBeNull();
    await world.stop();
    await modelPool.flush();
  });

  it('emits visual_spike when rollingVideoEnabled returns 0 frames with delta above threshold', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pro-spike-'));
    dirs.push(dir);
    const modelPool = new ModelPoolStore(dir);
    await modelPool.upsertProfile({
      id: 'dec-s',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-test',
      apiKey: 'k',
      activate: true,
    });
    const decisionLog = new DecisionLogStore();
    const auxClient = new AuxiliaryModelClient({ store: modelPool, decisionLog });
    const seenHours: Array<number | undefined> = [];
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: (hour) => { seenHours.push(hour); return false; },
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.modelPool = modelPool;
    bus.decisionLog = decisionLog;
    bus.auxClient = auxClient;
    let sampleRes = { frames: [] as Array<{ at: number; jpegBase64: string; width: number; height: number }>, visualDelta: 1, hasBaseline: false };
    bus.visualPulse = {
      isScreenshotAvailable: () => true,
      isAnyVisualAvailable: () => true,
      isRollingVideoEnabled: () => true,
      isSnapshotArchiveEnabled: () => false,
      sampleVisualPulse: async () => sampleRes,
      readDualScaleFrames: async () => null,
      clearVisualPulse: () => {},
      captureScreenshot: async () => null,
      captureRecentReplay: async () => null,
      getTurnAnchor: () => null,
      recordUserTurnAnchor: () => null,
    };
    const seen: string[] = [];
    bus.onCompanionEvent((ev) => seen.push(ev.kind));
    const world = new ProactiveWorld({ deployDir: dir, bus, canDeliver: () => true });
    await world.start({
      pushDeferred: () => {},
      modelFacts: { accepts: () => true },
    } as unknown as WorldHost);
    await world.saveConfig({ decision: { visualDeltaThreshold: 0.06 } });

    // Baseline frame (hasBaseline=false) with visualDelta=1 must NOT emit a false visual_spike
    await (world as unknown as { maybeProbeVisualSpike: () => Promise<void> }).maybeProbeVisualSpike();
    expect(seen).toHaveLength(0);

    // Subsequent frame with real baseline (hasBaseline=true) and delta>=threshold emits visual_spike
    sampleRes = { frames: [], visualDelta: 0.25, hasBaseline: true };
    (world as unknown as { lastVisualProbeAt: number }).lastVisualProbeAt = 0;
    await (world as unknown as { maybeProbeVisualSpike: () => Promise<void> }).maybeProbeVisualSpike();
    expect(seen).toContain('visual_spike');
    expect(seenHours.length).toBeGreaterThan(0);
    expect(seenHours.every((h) => h === new Date().getHours())).toBe(true);
    await world.stop();
    await modelPool.flush();
  });

  it('degrades recent_video to screenshot in rule mode and does not commit streak if render drops', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pro-defer-'));
    dirs.push(dir);
    const modelPool = new ModelPoolStore(dir);
    const decisionLog = new DecisionLogStore();
    const auxClient = new AuxiliaryModelClient({ store: modelPool, decisionLog });
    let privacy = false;
    let shotCalls = 0;
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.modelPool = modelPool;
    bus.decisionLog = decisionLog;
    bus.auxClient = auxClient;
    bus.visualPulse = {
      isScreenshotAvailable: () => true,
      isAnyVisualAvailable: () => true,
      isRollingVideoEnabled: () => false,
      isSnapshotArchiveEnabled: () => false,
      sampleVisualPulse: async () => null,
      readDualScaleFrames: async () => null,
      clearVisualPulse: () => {},
      captureScreenshot: async () => {
        shotCalls += 1;
        return { text: '[shot]', blobs: [{ bytes: Buffer.from([1, 2]), mime: 'image/jpeg', name: 's.jpg', fallbackText: 's' }] };
      },
      captureRecentReplay: async () => null,
      getTurnAnchor: () => null,
      recordUserTurnAnchor: () => null,
    };

    const pendingRenders: Array<() => string | { text: string; blobs?: unknown[] } | null> = [];
    let sawOuterBlobs = false;
    const world = new ProactiveWorld({ deployDir: dir, bus, canDeliver: () => true });
    await world.start({
      pushDeferred: (ev: { blobs?: unknown[]; render?: () => string | { text: string; blobs?: unknown[] } | null }) => {
        if ('blobs' in ev && ev.blobs !== undefined) sawOuterBlobs = true;
        if (ev.render) pendingRenders.push(ev.render);
      },
      modelFacts: { accepts: (m: string) => m.startsWith('image/') },
    } as unknown as WorldHost);

    await world.saveConfig({ enabled: true, driverMode: 'rule', startupGreeting: true, rule: { visualMode: 'recent_video' } });
    const out = await world.engine.tick(Date.now() + 20_000);
    expect(out?.reasonCode).toBe('queued');
    expect(shotCalls).toBe(1);
    expect(sawOuterBlobs).toBe(false);
    expect(world.engine.antiRepeat.getRecent(5)).toHaveLength(0);

    // Flip privacy before render() runs -> drops cleanly without recording outreach
    privacy = true;
    expect(pendingRenders[0]!()).toBeNull();
    expect(world.engine.antiRepeat.getRecent(5)).toHaveLength(0);

    // When privacy is off and render() runs, blobs are returned inside the rendered object (Cortico contract).
    privacy = false;
    const rendered = pendingRenders[0]!();
    expect(rendered).toBeTruthy();
    expect(typeof rendered).toBe('object');
    expect((rendered as { text: string; blobs?: unknown[] }).blobs).toHaveLength(1);

    await world.stop();
    await modelPool.flush();
  });

  it('supports companion_pause, companion_wait (chain cap + user/privacy/pause cancel), and companion_promise with privacy redaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pro-tools-'));
    dirs.push(dir);
    let privacy = false;
    const modelPool = new ModelPoolStore(dir);
    const auxClient = new AuxiliaryModelClient({ store: modelPool, decisionLog: new DecisionLogStore() });
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.auxClient = auxClient;
    const world = new ProactiveWorld({ deployDir: dir, bus });
    await world.start({
      pushDeferred: () => {},
      modelFacts: { accepts: () => true },
    } as unknown as WorldHost);

    // Static envPromptVars never includes dynamic promise/pause state
    const envBefore = world.envPromptVars()?.['proactive.section'] ?? '';
    expect(envBefore).toContain('companion_pause');
    expect(envBefore).toContain('companion_wait');
    expect(envBefore).toContain('companion_promise_add');

    const byName = new Map(world.tools().map((t) => [t.name, t]));
    const pauseTool = byName.get('companion_pause')!;
    const waitTool = byName.get('companion_wait')!;
    const addPromise = byName.get('companion_promise_add')!;
    const listPromise = byName.get('companion_promise_list')!;
    const donePromise = byName.get('companion_promise_done')!;

    // Promise CRUD + persistence + privacy redaction
    const addRes = await addPromise.handler({ condition: 'match ends', note: 'drink water', expireHours: 2 }, {} as never);
    expect(String(addRes)).toContain('match ends');
    expect(world.envPromptVars()?.['proactive.section']).toBe(envBefore);
    expect(world.listPromises()).toHaveLength(1);
    const prId = world.listPromises()[0]!.id;
    expect(String(await listPromise.handler({}, {} as never))).toContain(prId);
    privacy = true;
    expect(world.listPromises()).toEqual([]);
    privacy = false;
    expect(await donePromise.handler({ id: prId }, {} as never)).toContain('Removed');
    expect(world.listPromises()).toHaveLength(0);

    // Wait rejects non-finite / out-of-range seconds before mutating chain count
    const nanWait = await waitTool.handler({ seconds: 'bad', reason: 'invalid' }, {} as never);
    expect(typeof nanWait === 'object' && nanWait && 'failed' in nanWait && nanWait.failed).toBe(true);
    expect(world.getWaitState().active).toBe(false);
    expect(world.getWaitState().chainCount).toBe(0);
    const lowWait = await waitTool.handler({ seconds: 5, reason: 'too short' }, {} as never);
    expect(typeof lowWait === 'object' && lowWait && 'failed' in lowWait && lowWait.failed).toBe(true);
    expect(world.getWaitState().chainCount).toBe(0);

    // Wait chain cap = 2; user activity resets chain and cancels active wait
    expect(await waitTool.handler({ seconds: 30, reason: 'first check' }, {} as never)).toContain('1/2');
    expect(world.getWaitState().active).toBe(true);
    expect(await waitTool.handler({ seconds: 45, reason: 'second check' }, {} as never)).toContain('2/2');
    const capped = await waitTool.handler({ seconds: 30, reason: 'third check' }, {} as never);
    expect(typeof capped === 'object' && capped && 'failed' in capped && capped.failed).toBe(true);
    world.onUserActivity(Date.now(), true);
    expect(world.getWaitState().active).toBe(false);
    expect(world.getWaitState().chainCount).toBe(0);

    // Pause blocks tick + visual wait scheduling and redacts reason under privacy
    expect(await waitTool.handler({ seconds: 60, reason: 'before pause' }, {} as never)).toContain('1/2');
    expect(await pauseTool.handler({ minutes: 30, reason: 'meeting' }, {} as never)).toContain('30');
    expect(world.getWaitState().active).toBe(false);
    expect(world.engine.isPausedByUser()).toBe(true);
    expect(world.engine.getStatus().countdown.kind).toBe('paused');
    privacy = true;
    expect(world.engine.getPauseState().reason).toBeNull();
    privacy = false;
    expect(world.engine.getPauseState().reason).toBe('meeting');
    const blockedWait = await waitTool.handler({ seconds: 30, reason: 'during pause' }, {} as never);
    expect(typeof blockedWait === 'object' && blockedWait && 'failed' in blockedWait && blockedWait.failed).toBe(true);
    expect(await pauseTool.handler({ minutes: 0 }, {} as never)).toContain('resumed');
    expect(world.engine.isPausedByUser()).toBe(false);

    await world.stop();
    await modelPool.flush();
  });

  it('blocks companion_promise_done under privacy mode without removing the promise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pro-priv-done-'));
    dirs.push(dir);
    let privacy = false;
    const modelPool = new ModelPoolStore(dir);
    const auxClient = new AuxiliaryModelClient({ store: modelPool, decisionLog: new DecisionLogStore() });
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.auxClient = auxClient;
    const world = new ProactiveWorld({ deployDir: dir, bus });
    await world.start({
      pushDeferred: () => {},
      modelFacts: { accepts: () => true },
    } as unknown as WorldHost);

    const byName = new Map(world.tools().map((t) => [t.name, t]));
    await byName.get('companion_promise_add')!.handler({ condition: 'boss cleared', note: 'stretch', expireHours: 2 }, {} as never);
    const prId = world.listPromises()[0]!.id;

    privacy = true;
    const res = await byName.get('companion_promise_done')!.handler({ id: prId }, {} as never);
    expect(typeof res === 'object' && res && 'failed' in res && res.failed).toBe(true);

    privacy = false;
    expect(world.listPromises().map((p) => p.id)).toEqual([prId]);

    await world.stop();
    await modelPool.flush();
  });

  it('skips companion_wait delivery and preserves active turn when engine.isTurnActive() is true', async () => {
    vi.useFakeTimers();
    try {
      const dir = mkdtempSync(join(tmpdir(), 'coo-pro-wait-active-'));
      dirs.push(dir);
      const modelPool = new ModelPoolStore(dir);
      const auxClient = new AuxiliaryModelClient({ store: modelPool, decisionLog: new DecisionLogStore() });
      const bus = createInternalCompanionBus({
        guardrails: {
          isPrivacyMode: () => false,
          isQuietHours: () => false,
          getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
        },
      });
      bus.auxClient = auxClient;
      const pushDeferred = vi.fn();
      const world = new ProactiveWorld({ deployDir: dir, bus });
      await world.start({
        pushDeferred,
        modelFacts: { accepts: () => true },
      } as unknown as WorldHost);

      const waitTool = world.tools().find((t) => t.name === 'companion_wait')!;
      expect(await waitTool.handler({ seconds: 15, reason: 'check outcome' }, {} as never)).toContain('1/2');

      const activeCandidate = {
        kind: 'decision_companion' as const,
        topicKey: 'active:1',
        topicCooldownMs: 60_000,
        contextHint: 'already active',
        visualChoice: 'none' as const,
      };
      world.engine.registerDirectProactiveTurn(activeCandidate, Date.now());
      expect(world.engine.isTurnActive()).toBe(true);

      await vi.advanceTimersByTimeAsync(15_500);
      expect(pushDeferred).not.toHaveBeenCalled();
      expect(world.engine.getDebugSnapshot().flags.pendingProactiveTurn?.topicKey).toBe('active:1');

      await world.stop();
      await modelPool.flush();
    } finally {
      vi.useRealTimers();
    }
  });
});
