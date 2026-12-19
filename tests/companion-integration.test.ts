import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderWorldEnvPrompt } from 'cortico/core/prefix.ts';
import type { EventEnvelope } from 'cortico/core/types.ts';
import { record, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { AuxiliaryModelClient, TierSettingsStore } from 'companion-runtime';
import { CompanionBrainWorld, wrapResponseClientForSlop } from '../core/companion-world.ts';
import { ProactiveWorld, PROACTIVE_EVENT_TYPE } from '../core/plugins/proactive-world.ts';
import { createDesktopSensors } from '../core/desktop-sensors.ts';

describe('companion-brain World & Native Cortico integration (R1)', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('uses native Persona hooks (onDelivery passive hint, anti-bypass pet_say, deferred proactive commit, read-only envPromptVars, assistant-only slop decorator)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-brain-int-'));
    dirs.push(dir);

    let invokedPrimary = 0;
    const seenThinkingFlags: boolean[] = [];
    const tierStore = new TierSettingsStore(dir, () => ({
      available: true,
      model: 'claude-3-7-sonnet',
      kind: 'anthropic',
      providerName: 'anthropic',
    }));
    const client = new AuxiliaryModelClient({
      store: tierStore,
      primaryInvoker: async (req) => {
        invokedPrimary += 1;
        seenThinkingFlags.push(req.thinking);
        return { text: '记得喝口水歇会儿呀。', model: 'claude-3-7-sonnet', promptTokens: 20, completionTokens: 10 };
      },
    });
    tierStore.update({ recognition: { thinking: true } });

    // 1. Both diagnostic probe and normal chat honor the configured `ep.thinking` flag (prevents breaking thinking-only models)
    const probe = await client.testConnectivity('recognition');
    expect(probe.ok).toBe(true);
    expect(probe.model).toBe('claude-3-7-sonnet');
    expect(seenThinkingFlags[0]).toBe(true);
    tierStore.update({ recognition: { thinking: false } });
    await client.testConnectivity('recognition');
    expect(seenThinkingFlags[1]).toBe(false);
    tierStore.update({ recognition: { thinking: true } });
    await client.chat({ tier: 'recognition', messages: [{ role: 'user', content: 'hi' }], maxCompletionTokens: 64, timeoutMs: 5_000 });
    expect(seenThinkingFlags[2]).toBe(true);
    expect(invokedPrimary).toBe(3);

    const workspaceDir = join(dir, 'custom-memory-dir');
    const brain = new CompanionBrainWorld({
      deployDir: join(dir, 'deploy'),
      getWorkspaceDir: () => workspaceDir,
      client,
      reloadPrefix: async () => {},
    });
    await brain.start({
      pushDeferred: () => {},
    } as never);

    // Seed a pinned fact and an active fact
    await brain.memory.applyWorkshopAction({ type: 'addPinned', text: '明天上午九点评审会', category: 'plan', lifetimeDays: 3 });
    brain.memory.store.getFacts().push({
      id: 'f_seed_1',
      text: '对方特别喜欢喝冰美式，但不喜欢香菜',
      source: 'user',
      importance: 4,
      eventTime: '2026-12-10',
      createdAt: '2026-12-10T10:00:00.000Z',
      embedding: [1, 0, 0],
    });
    brain.memory.store.saveFacts();

    // 2. Read-only `envPromptVars()` renders section via promptDocs WITHOUT mutating `lastRenderedIds`,
    //    explains workspace vs structured memory division, and surfaces entry IDs for `manage_memory`
    const envRendered = await renderWorldEnvPrompt(brain);
    expect(envRendered.text).toContain('情感记忆与表达守则');
    expect(envRendered.text).toContain('manage_memory');
    expect(envRendered.text).toContain('明天上午九点评审会');
    const pinId = brain.memory.store.getPinned()[0]!.id;
    expect(envRendered.text).toContain(`[${pinId} |`);

    // Main-model `manage_memory` tool can edit/delete/pin structured memories and rejects missing IDs
    const manageTool = brain.tools().find((t) => t.name === 'manage_memory')!;
    expect(manageTool).toBeTruthy();
    const editRes = await manageTool.handler({ action: 'edit', target: 'pinned', id: pinId, text: '明天上午十点评审会' }, {} as never);
    expect(typeof editRes === 'string' && editRes.includes(pinId)).toBe(true);
    expect(brain.memory.store.getPinned()[0]!.text).toBe('明天上午十点评审会');
    const missRes = await manageTool.handler({ action: 'delete', target: 'fact', id: 'f_nonexistent' }, {} as never);
    expect(typeof missRes === 'object' && missRes !== null && 'failed' in missRes && missRes.failed).toBe(true);
    const delFactRes = await manageTool.handler({ action: 'delete', target: 'fact', id: 'f_seed_1' }, {} as never);
    expect(typeof delFactRes === 'string').toBe(true);
    expect(brain.memory.store.getFacts().some((f) => f.id === 'f_seed_1')).toBe(false);
    // Re-seed `f_seed_1` for downstream recall check
    brain.memory.store.getFacts().push({
      id: 'f_seed_1',
      text: '对方特别喜欢喝冰美式，但不喜欢香菜',
      source: 'user',
      importance: 4,
      eventTime: '2026-12-10',
      createdAt: '2026-12-10T10:00:00.000Z',
      embedding: [1, 0, 0],
    });
    brain.memory.store.saveFacts();

    // Editing a fact clears stale embedding vector
    await brain.memory.applyWorkshopAction({ type: 'editFact', id: 'f_seed_1', text: '对方特别喜欢喝冰美式，坚决不放香菜' });
    expect(brain.memory.store.getFacts().find((f) => f.id === 'f_seed_1')?.embedding).toBeUndefined();

    // 3. Native `onDelivery`: ignores dismissed `pet_ask`, records real user turn, injects passive hint ONCE via `injectInternal`
    const injected: Array<{ text: string; kind?: string }> = [];
    const batchEvents: EventEnvelope[] = [
      {
        cursor: 10,
        type: 'desktop-pet.answer',
        ts: '2026-12-17T10:00:00+08:00',
        source: 'desktop-pet',
        origin: 'external',
        text: '[10:00] [answer] 伙伴关掉了问题',
        meta: { askId: 'a1', dismissed: true },
      },
      {
        cursor: 11,
        type: 'desktop-pet.message',
        ts: '2026-12-17T10:00:01+08:00',
        source: 'desktop-pet',
        origin: 'external',
        text: '[10:00] [typed] 伙伴:中午买了一杯冰美式，差点被放香菜',
        meta: { text: '中午买了一杯冰美式，差点被放香菜' },
      },
    ];
    await brain.handleDelivery(batchEvents, (text, kind) => injected.push({ text, kind }));
    // Dismissed answer MUST NOT be recorded in journal
    expect(brain.memory.store.getJournal()).toHaveLength(1);
    expect(brain.memory.store.getJournal()[0]!.text).toBe('中午买了一杯冰美式，差点被放香菜');
    expect(injected).toHaveLength(1);
    expect(injected[0]!.kind).toBe('memory_hint');
    expect(injected[0]!.text).toContain('冰美式');

    // 4. `SlopFilter` defaults to OFF (opt-in fallback) and when enabled ONLY rewrites assistant clichés — NEVER appends `role: 'user'` items!
    expect(brain.expression.getConfig().slopFilterEnabled).toBe(false);
    brain.expression.updateConfig({ slopFilterEnabled: true });
    let seenOptions: { context?: readonly ContextRecord[] } | null = null;
    const decorated = wrapResponseClientForSlop(
      {
        respond: async (_req, opts) => {
          seenOptions = opts ?? null;
          return { response: { id: 'r1', output: [] } as never, origin: {} as never, attempts: [] };
        },
      },
      () => brain,
    );
    const originalContext: ContextRecord[] = [
      record({ type: 'function_call', id: 'fc1', call_id: 'c1', name: 'pet_say', arguments: JSON.stringify({ script: '嘴角微微勾起一抹弧度，欢迎回来！' }), status: 'completed' }),
      record({ type: 'function_call', id: 'fc2', call_id: 'c2', name: 'pet_ask', arguments: JSON.stringify({ question: '嘴角轻轻勾起一丝笑意，喝杯水吧？' }), status: 'completed' }),
      record({ type: 'function_call_output', id: 'fco1', call_id: 'ev1', output: '[14:00] [typed] 伙伴:测试工具轮', status: 'completed' }),
    ];
    const before = JSON.stringify(originalContext);
    await decorated.respond({ model: 'm', input: originalContext.map((r) => r.item) } as never, { context: originalContext });
    expect(JSON.stringify(originalContext)).toBe(before);
    const outCtx = (seenOptions as { context?: readonly ContextRecord[] } | null)?.context ?? [];
    // Exact same length (no trailing `role: 'user'` injected!) AND `pet_ask` is rewritten too!
    expect(outCtx).toHaveLength(3);
    expect(JSON.parse((outCtx[1]!.item as { arguments: string }).arguments).question).not.toContain('嘴角轻轻勾起一丝笑意');

    // Desktop sensors load cleanly in dev/test (on Windows, koffi resolves without MODULE_NOT_FOUND)
    const sensors = createDesktopSensors();
    if (process.platform === 'win32') {
      expect(typeof sensors.getSystemIdleMs()).toBe('number');
    }

    // 5. Independent ProactiveWorld main-model authoring, anti-bypass & deferred commit:
    // Queue proactive outreach with ZERO small-model drafting calls -> NOT committed yet; main-LLM directive bypass gets blocked; silence aborts without burning cooldown!
    const proactiveWorld = new ProactiveWorld({
      deployDir: join(dir, 'deploy'),
      client,
      getMemory: () => brain.memory,
      getExpression: () => brain.expression,
      isPrivacyMode: () => false,
    });
    await proactiveWorld.start({ pushDeferred: () => {} } as never);
    brain.expression.directives.addManual('不要提加班', ['加班']);
    const invokedBeforeProactive = invokedPrimary;
    const trig = await proactiveWorld.proactive.maybeTrigger({ force: true });
    expect(trig.ok).toBe(true);
    expect(trig.reasonCode).toBe('queued');
    expect(invokedPrimary).toBe(invokedBeforeProactive);
    expect(proactiveWorld.proactive.getStatus().unansweredStreak).toBe(0);
    expect(proactiveWorld.proactive.getStatus().recentOutreach).toHaveLength(0);

    // Simulate proactive-only batch entering `onDelivery`
    const proBatch = [{ cursor: 20, type: PROACTIVE_EVENT_TYPE, ts: '2026-12-17T10:10:00+08:00', source: 'proactive', origin: 'internal' as const, text: '[主动陪伴提示]' }];
    await proactiveWorld.handleDelivery(proBatch, () => {});
    await brain.handleDelivery(proBatch, () => {});
    // Main LLM tries to bypass directive -> BLOCKED before display!
    expect(proactiveWorld.validateProactiveSpeech('今天加班累不累呀')).toContain('blocked');
    // Turn ends silently -> aborts pending delivery without burning cooldown!
    proactiveWorld.onBatchOrTurnEnded();
    brain.onBatchOrTurnEnded();
    expect(proactiveWorld.proactive.getStatus().unansweredStreak).toBe(0);
    expect(proactiveWorld.proactive.getStatus().recentOutreach).toHaveLength(0);

    // Now queue again and deliver cleanly -> commits cooldown & ledger!
    const trig2 = await proactiveWorld.proactive.maybeTrigger({ force: true });
    expect(trig2.reasonCode).toBe('queued');
    const proBatch2 = [{ cursor: 21, type: PROACTIVE_EVENT_TYPE, ts: '2026-12-17T10:12:00+08:00', source: 'proactive', origin: 'internal' as const, text: '[主动陪伴提示]' }];
    await proactiveWorld.handleDelivery(proBatch2, () => {});
    await brain.handleDelivery(proBatch2, () => {});
    expect(proactiveWorld.validateProactiveSpeech('记得喝口水歇会儿呀。')).toBeNull();
    proactiveWorld.onAssistantSpeechDelivered('记得喝口水歇会儿呀。');
    brain.onAssistantSpeechDelivered('记得喝口水歇会儿呀。', 'pet_say', { engaged: !proactiveWorld.isPureProactiveBatch() });
    proactiveWorld.onBatchOrTurnEnded();
    brain.onBatchOrTurnEnded();
    expect(proactiveWorld.proactive.getStatus().unansweredStreak).toBe(1);
    expect(proactiveWorld.proactive.getStatus().recentOutreach).toHaveLength(1);
    // Proactive speech recorded with `engaged: false`
    expect(brain.memory.store.getJournal().at(-1)?.engaged).toBe(false);

    await proactiveWorld.stop();
    await brain.stop();
  });

  it('declares envPrompt template vars matching envPromptVars()', () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-brain-vars-'));
    dirs.push(dir);
    const tierStore = new TierSettingsStore(dir, () => ({ available: false, model: '', kind: 'openai', providerName: '' }));
    const client = new AuxiliaryModelClient({ store: tierStore, primaryInvoker: async () => ({ text: '', model: '', promptTokens: 0, completionTokens: 0 }) });
    const brain = new CompanionBrainWorld({ deployDir: dir, getWorkspaceDir: () => null, client, reloadPrefix: async () => {} });

    const doc = brain.webUi().promptDocs?.find((d) => d.role === 'envPrompt');
    const declared = (doc?.vars ?? []).map((v) => v.name);
    expect(declared).toEqual(Object.keys(brain.envPromptVars()));
  });

  it('handles touch+proactive collision as mixed user turn, respects SlopFilter visibility, reloads prefix on partial gitRollback, and reports worldRunning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-brain-reg-'));
    dirs.push(dir);
    const tierStore = new TierSettingsStore(dir, () => ({ available: true, model: 'm', kind: 'openai', providerName: 'openai' }));
    const client = new AuxiliaryModelClient({
      store: tierStore,
      primaryInvoker: async () => ({ text: '你好呀，摸摸头！', model: 'm', promptTokens: 10, completionTokens: 5 }),
    });
    let reloadCount = 0;
    const brain = new CompanionBrainWorld({
      deployDir: join(dir, 'deploy'),
      getWorkspaceDir: () => join(dir, 'workspace'),
      client,
      reloadPrefix: async () => { reloadCount += 1; },
      rollbackGitSnapshot: async () => ({ ok: true, hash: 'abc1234' }),
    });

    // Before start(), worldRunning is false
    const preSnap = await brain.webUi('en').invoke!('memory', 'snapshot', []) as { worldRunning?: boolean };
    expect(preSnap.worldRunning).toBe(false);
    expect(brain.webUi('en').label).toBe('Memory & Mood');

    await brain.start({ pushDeferred: () => {} } as never);
    const liveSnap = await brain.webUi('zh').invoke!('memory', 'snapshot', []) as { worldRunning?: boolean };
    expect(liveSnap.worldRunning).toBe(true);

    // Partial gitRollback (Git succeeded, structured memory snapshot corrupt -> ok: false) still reloads system prefix
    mkdirSync(join(dir, 'workspace', '.companion-state'), { recursive: true });
    writeFileSync(join(dir, 'workspace', '.companion-state', 'memory-state.json'), '{broken-json', 'utf8');
    const rb = await brain.webUi('zh').invoke!('memory', 'gitRollback', ['HEAD~1']) as { ok: boolean };
    expect(rb.ok).toBe(false);
    expect(reloadCount).toBeGreaterThanOrEqual(1);

    // Touch + proactive collision: user touch reply must NOT be blocked by proactive anti-repeat and records engaged: true
    const proactiveWorld = new ProactiveWorld({
      deployDir: join(dir, 'deploy'),
      client,
      getMemory: () => brain.memory,
      getExpression: () => brain.expression,
      isPrivacyMode: () => false,
    });
    const preProStatus = await proactiveWorld.webUi('zh').invoke!('proactive', 'status', []) as {
      worldRunning?: boolean;
      nextTickInMs?: number | null;
      lastTick?: unknown;
      countdown?: { kind: string; effectiveCooldownMinutes: number };
    };
    expect(preProStatus.worldRunning).toBe(false);
    expect(preProStatus.nextTickInMs).toBeNull();
    expect(preProStatus.lastTick).toBeNull();
    expect(preProStatus.countdown?.kind).toBeTruthy();

    await proactiveWorld.start({ pushDeferred: () => {} } as never);
    const liveProStatus = await proactiveWorld.webUi('zh').invoke!('proactive', 'status', []) as {
      worldRunning?: boolean;
      nextTickInMs?: number | null;
      countdown?: { kind: string };
    };
    expect(liveProStatus.worldRunning).toBe(true);
    expect(typeof liveProStatus.nextTickInMs).toBe('number');
    expect(liveProStatus.nextTickInMs!).toBeGreaterThan(0);
    expect(liveProStatus.nextTickInMs!).toBeLessThanOrEqual(60_000);
    expect(liveProStatus.countdown?.kind).toBeTruthy();
    proactiveWorld.proactive.ledger.recordDelivered({
      topicKey: 'hello-topic',
      text: '你好呀，摸摸头！',
      deliveredAt: new Date().toISOString(),
    });
    await proactiveWorld.proactive.maybeTrigger({ force: true });
    const mixedBatch = [
      { cursor: 1, type: PROACTIVE_EVENT_TYPE, ts: '2026-12-17T10:00:00+08:00', source: 'proactive', origin: 'internal' as const, text: '[主动陪伴提示]' },
      { cursor: 2, type: 'desktop-pet.touch', ts: '2026-12-17T10:00:01+08:00', source: 'desktop-pet', origin: 'external' as const, text: '[10:00] [touch] poked' },
    ];
    await proactiveWorld.handleDelivery(mixedBatch, () => {});
    await brain.handleDelivery(mixedBatch, () => {});
    expect(proactiveWorld.validateProactiveSpeech('你好呀，摸摸头！')).toBeNull();
    proactiveWorld.onAssistantSpeechDelivered('你好呀，摸摸头！');
    brain.onAssistantSpeechDelivered('你好呀，摸摸头！', 'pet_say', { engaged: !proactiveWorld.isPureProactiveBatch() });
    expect(brain.memory.store.getJournal().at(-1)?.engaged).toBe(true);
    proactiveWorld.onBatchOrTurnEnded();
    brain.onBatchOrTurnEnded(false);
    await proactiveWorld.stop();
    const postStopProStatus = await proactiveWorld.webUi('zh').invoke!('proactive', 'status', []) as {
      worldRunning?: boolean;
      nextTickInMs?: number | null;
      lastTick?: unknown;
    };
    expect(postStopProStatus.worldRunning).toBe(false);
    expect(postStopProStatus.nextTickInMs).toBeNull();
    expect(postStopProStatus.lastTick).toBeNull();

    // wrapResponseClientForSlop respects visibility predicate (when opted in)
    brain.expression.updateConfig({ slopFilterEnabled: true });
    let visible = false;
    let seenCtx: readonly ContextRecord[] | undefined;
    const decorated = wrapResponseClientForSlop(
      {
        respond: async (_req, opts) => {
          seenCtx = opts?.context;
          return { response: { id: 'r1', output: [] } as never, origin: {} as never, attempts: [] };
        },
      },
      () => brain,
      () => visible,
    );
    const ctx: ContextRecord[] = [
      record({ type: 'function_call', id: 'fc1', call_id: 'c1', name: 'pet_say', arguments: JSON.stringify({ script: '嘴角微微勾起一抹弧度，一' }), status: 'completed' }),
      record({ type: 'function_call', id: 'fc2', call_id: 'c2', name: 'pet_say', arguments: JSON.stringify({ script: '嘴角轻轻勾起一丝笑意，二' }), status: 'completed' }),
    ];
    await decorated.respond({ model: 'm', input: ctx.map((r) => r.item) } as never, { context: ctx });
    expect(JSON.parse((seenCtx![1]!.item as { arguments: string }).arguments).script).toContain('嘴角轻轻勾起一丝笑意');

    visible = true;
    await decorated.respond({ model: 'm', input: ctx.map((r) => r.item) } as never, { context: ctx });
    expect(JSON.parse((seenCtx![1]!.item as { arguments: string }).arguments).script).not.toContain('嘴角轻轻勾起一丝笑意');

    await brain.stop();
  });

  it('updates ProactiveWorld lastTick and nextTickInMs on 60s ticks and ignores stale ticks across stop/start', async () => {
    vi.useFakeTimers();
    try {
      const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-tick-'));
      dirs.push(dir);
      const tierStore = new TierSettingsStore(dir, () => ({ available: true, model: 'm', kind: 'openai', providerName: 'openai' }));
      const client = new AuxiliaryModelClient({
        store: tierStore,
        primaryInvoker: async () => ({ text: 'ok', model: 'm', promptTokens: 5, completionTokens: 5 }),
      });

      const proactiveWorld = new ProactiveWorld({
        deployDir: join(dir, 'deploy'),
        client,
        isPrivacyMode: () => false,
      });
      proactiveWorld.proactive.updateConfig({ enabled: false });

      await proactiveWorld.start({ pushDeferred: () => {} } as never);
      await vi.advanceTimersByTimeAsync(60_000);
      const afterTick = await proactiveWorld.webUi('zh').invoke!('proactive', 'status', []) as {
        nextTickInMs: number | null;
        lastTick: { at: string; ok: boolean; reasonCode: string } | null;
      };
      expect(afterTick.lastTick).not.toBeNull();
      expect(afterTick.lastTick?.ok).toBe(false);
      expect(afterTick.lastTick?.reasonCode).toBe('disabled');
      expect(typeof afterTick.nextTickInMs).toBe('number');
      expect(afterTick.nextTickInMs!).toBeGreaterThan(0);

      // In-flight tick from run #1 resolving after stop() + start() (run #2) must NOT overwrite run #2's lastTick
      let resolveStaleTick!: (out: { ok: boolean; reasonCode: 'cooldown_active' }) => void;
      const origMaybeTrigger = proactiveWorld.proactive.maybeTrigger.bind(proactiveWorld.proactive);
      vi.spyOn(proactiveWorld.proactive, 'maybeTrigger').mockImplementationOnce(
        () => new Promise((resolve) => { resolveStaleTick = resolve; }),
      );
      await vi.advanceTimersByTimeAsync(60_000); // fires stale tick #1 (still pending)
      await proactiveWorld.stop();
      await proactiveWorld.start({ pushDeferred: () => {} } as never);
      resolveStaleTick({ ok: false, reasonCode: 'cooldown_active' });
      await vi.advanceTimersByTimeAsync(0);
      const afterRestart = await proactiveWorld.webUi('zh').invoke!('proactive', 'status', []) as {
        lastTick: { at: string; ok: boolean; reasonCode: string } | null;
      };
      expect(afterRestart.lastTick).toBeNull();

      vi.spyOn(proactiveWorld.proactive, 'maybeTrigger').mockImplementation(origMaybeTrigger);
      await proactiveWorld.stop();
      await tierStore.flush();
    } finally {
      vi.useRealTimers();
    }
  });
});
