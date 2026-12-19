import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderWorldEnvPrompt } from 'cortico/core/prefix.ts';
import type { EventEnvelope } from 'cortico/core/types.ts';
import { record, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { ExpressionGuard } from 'companion-expression';
import { AuxiliaryModelClient, ModelPoolStore } from 'companion-runtime';
import { CompanionGuardrails } from '../core/guardrails.ts';
import { ExpressionWorld, wrapResponseClientForSlop } from '../core/plugins/expression-world.ts';
import { MemoryWorld } from '../core/plugins/memory-world.ts';
import { ProactiveWorld, PROACTIVE_EVENT_TYPE } from '../core/plugins/proactive-world.ts';
import { createDesktopSensors } from '../core/desktop-sensors.ts';
import type { PersonaSpeechContext } from '../core/persona.ts';

function makeSpeechCtx(turnOrigin: 'user' | 'autonomous'): PersonaSpeechContext {
  return {
    tool: 'pet_say',
    displayText: '',
    optionText: '',
    speechText: '',
    hasDisplayText: true,
    crossLanguageActive: false,
    turnOrigin,
    tokens: new Map(),
  };
}

describe('Atomic Worlds (Memory, Expression, Proactive) & Native Cortico integration', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('keeps MemoryWorld, ExpressionWorld, and ProactiveWorld decoupled with native Persona hooks and autonomous directive gating', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-atomic-int-'));
    dirs.push(dir);

    let invokedPrimary = 0;
    const seenThinkingFlags: boolean[] = [];
    const modelPool = new ModelPoolStore(dir, () => ({
      available: true,
      model: 'claude-3-7-sonnet',
      kind: 'anthropic',
      providerName: 'anthropic',
    }));
    const client = new AuxiliaryModelClient({
      store: modelPool,
      primaryInvoker: async (req) => {
        invokedPrimary += 1;
        seenThinkingFlags.push(req.thinking);
        return { text: '记得喝口水歇会儿呀。', model: 'claude-3-7-sonnet', promptTokens: 20, completionTokens: 10 };
      },
    });
    modelPool.setPrimaryThinking(true);

    const probe = await client.testProfile('primary');
    expect(probe.ok).toBe(true);
    expect(probe.model).toBe('claude-3-7-sonnet');
    expect(seenThinkingFlags[0]).toBe(true);
    modelPool.setPrimaryThinking(false);
    await client.testProfile('primary');
    expect(seenThinkingFlags[1]).toBe(false);
    modelPool.setPrimaryThinking(true);
    await client.chat({ slot: 'expression.analysis', messages: [{ role: 'user', content: 'hi' }], maxCompletionTokens: 64, timeoutMs: 5_000 });
    expect(seenThinkingFlags[2]).toBe(true);
    expect(invokedPrimary).toBe(3);

    const workspaceDir = join(dir, 'custom-memory-dir');
    const memoryWorld = new MemoryWorld({
      deployDir: join(dir, 'deploy'),
      getWorkspaceDir: () => workspaceDir,
      client,
      reloadPrefix: async () => {},
    });
    const expressionWorld = new ExpressionWorld({
      deployDir: join(dir, 'deploy'),
      getWorkspaceDir: () => workspaceDir,
      client,
      reloadPrefix: async () => {},
    });
    const guardrails = new CompanionGuardrails({ privacyMode: false, quietStartHour: 23, quietEndHour: 8 });

    await memoryWorld.start({ pushDeferred: () => {} } as never);
    await expressionWorld.start({ pushDeferred: () => {} } as never);

    // Seed pinned + active fact in MemoryWorld
    await memoryWorld.memory.applyWorkshopAction({ type: 'addPinned', text: '明天上午九点评审会', category: 'plan', lifetimeDays: 3 });
    memoryWorld.memory.store.getFacts().push({
      id: 'f_seed_1',
      text: '对方特别喜欢喝冰美式，但不喜欢香菜',
      source: 'user',
      importance: 4,
      eventTime: '2026-12-10',
      createdAt: '2026-12-10T10:00:00.000Z',
      embedding: [1, 0, 0],
    });
    memoryWorld.memory.store.saveFacts();

    const envRendered = await renderWorldEnvPrompt(memoryWorld);
    expect(envRendered.text).toContain('长期记忆');
    expect(envRendered.text).toContain('manage_memory');
    expect(envRendered.text).toContain('明天上午九点评审会');
    const pinId = memoryWorld.memory.store.getPinned()[0]!.id;
    expect(envRendered.text).toContain(`[${pinId} |`);

    // Main-model `manage_memory` edits/deletes/pins
    const manageTool = memoryWorld.tools().find((t) => t.name === 'manage_memory')!;
    expect(manageTool).toBeTruthy();
    const editRes = await manageTool.handler({ action: 'edit', target: 'pinned', id: pinId, text: '明天上午十点评审会' }, {} as never);
    expect(typeof editRes === 'string' && editRes.includes(pinId)).toBe(true);
    expect(memoryWorld.memory.store.getPinned()[0]!.text).toBe('明天上午十点评审会');
    const missRes = await manageTool.handler({ action: 'delete', target: 'fact', id: 'f_nonexistent' }, {} as never);
    expect(typeof missRes === 'object' && missRes !== null && 'failed' in missRes && missRes.failed).toBe(true);
    const delFactRes = await manageTool.handler({ action: 'delete', target: 'fact', id: 'f_seed_1' }, {} as never);
    expect(typeof delFactRes === 'string').toBe(true);
    expect(memoryWorld.memory.store.getFacts().some((f) => f.id === 'f_seed_1')).toBe(false);
    memoryWorld.memory.store.getFacts().push({
      id: 'f_seed_1',
      text: '对方特别喜欢喝冰美式，但不喜欢香菜',
      source: 'user',
      importance: 4,
      eventTime: '2026-12-10',
      createdAt: '2026-12-10T10:00:00.000Z',
      embedding: [1, 0, 0],
    });
    memoryWorld.memory.store.saveFacts();
    await memoryWorld.memory.applyWorkshopAction({ type: 'editFact', id: 'f_seed_1', text: '对方特别喜欢喝冰美式，坚决不放香菜' });
    expect(memoryWorld.memory.store.getFacts().find((f) => f.id === 'f_seed_1')?.embedding).toBeUndefined();

    // Native `onDelivery`: ignores dismissed `pet_ask`, records real user turn, injects passive hint ONCE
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
    await memoryWorld.handleDelivery(batchEvents, (text, kind) => injected.push({ text, kind }));
    expect(memoryWorld.memory.store.getJournal()).toHaveLength(1);
    expect(memoryWorld.memory.store.getJournal()[0]!.text).toBe('中午买了一杯冰美式，差点被放香菜');
    expect(injected).toHaveLength(1);
    expect(injected[0]!.kind).toBe('memory_hint');
    expect(injected[0]!.text).toContain('冰美式');

    // SlopFilter defaults OFF; when enabled only rewrites assistant items
    expect(expressionWorld.expression.getConfig().slopFilterEnabled).toBe(false);
    expressionWorld.expression.updateConfig({ slopFilterEnabled: true });
    let seenOptions: { context?: readonly ContextRecord[] } | null = null;
    const decorated = wrapResponseClientForSlop(
      {
        respond: async (_req, opts) => {
          seenOptions = opts ?? null;
          return { response: { id: 'r1', output: [] } as never, origin: {} as never, attempts: [] };
        },
      },
      () => expressionWorld,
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
    expect(outCtx).toHaveLength(3);
    expect(JSON.parse((outCtx[1]!.item as { arguments: string }).arguments).question).not.toContain('嘴角轻轻勾起一丝笑意');

    const sensors = createDesktopSensors();
    if (process.platform === 'win32') {
      expect(typeof sensors.getSystemIdleMs()).toBe('number');
    }

    // Standalone ProactiveWorld + independent ExpressionWorld autonomous speech directive gate
    const proactiveWorld = new ProactiveWorld({
      deployDir: join(dir, 'deploy'),
      client,
      guardrails,
    });
    await proactiveWorld.start({ pushDeferred: () => {} } as never);
    expressionWorld.expression.directives.addManual('不要提加班', ['加班']);

    const invokedBeforeProactive = invokedPrimary;
    const trig = await proactiveWorld.proactive.maybeTrigger({ force: true });
    expect(trig.ok).toBe(true);
    expect(trig.reasonCode).toBe('queued');
    expect(invokedPrimary).toBe(invokedBeforeProactive);
    expect(proactiveWorld.proactive.getStatus().unansweredStreak).toBe(0);

    const proBatch = [{ cursor: 20, type: PROACTIVE_EVENT_TYPE, ts: '2026-12-17T10:10:00+08:00', source: 'proactive', origin: 'internal' as const, text: '[主动陪伴提示]' }];
    await proactiveWorld.handleDelivery(proBatch, () => {});
    // ExpressionWorld blocks directive violations on autonomous turns (proactive AND environment watches)
    expect(expressionWorld.validateSpeech('今天加班累不累呀', makeSpeechCtx('autonomous'))).toContain('拦截');
    // User-initiated turns are never blocked by the autonomous gate
    expect(expressionWorld.validateSpeech('今天加班累不累呀', makeSpeechCtx('user'))).toBeNull();

    // Silence aborts without burning cooldown
    proactiveWorld.onBatchOrTurnEnded();
    expect(proactiveWorld.proactive.getStatus().unansweredStreak).toBe(0);
    expect(proactiveWorld.proactive.getStatus().recentOutreach).toHaveLength(0);

    // Queue again and deliver cleanly
    const trig2 = await proactiveWorld.proactive.maybeTrigger({ force: true });
    expect(trig2.reasonCode).toBe('queued');
    const proBatch2 = [{ cursor: 21, type: PROACTIVE_EVENT_TYPE, ts: '2026-12-17T10:12:00+08:00', source: 'proactive', origin: 'internal' as const, text: '[主动陪伴提示]' }];
    await proactiveWorld.handleDelivery(proBatch2, () => {});
    expect(proactiveWorld.validateProactiveSpeech('记得喝口水歇会儿呀。')).toBeNull();
    expect(expressionWorld.validateSpeech('记得喝口水歇会儿呀。', makeSpeechCtx('autonomous'))).toBeNull();
    proactiveWorld.onAssistantSpeechDelivered('记得喝口水歇会儿呀。');
    expressionWorld.onAssistantSpeechDelivered('记得喝口水歇会儿呀。');
    memoryWorld.onAssistantSpeechDelivered('记得喝口水歇会儿呀。', 'pet_say', 'autonomous');
    proactiveWorld.onBatchOrTurnEnded();
    memoryWorld.onBatchOrTurnEnded();
    expect(proactiveWorld.proactive.getStatus().unansweredStreak).toBe(1);
    expect(proactiveWorld.proactive.getStatus().recentOutreach).toHaveLength(1);
    expect(memoryWorld.memory.store.getJournal().at(-1)?.engaged).toBe(false);
    // ExpressionWorld persisted assistant turn independently of MemoryWorld
    expect(expressionWorld.expression.getRecentAssistantTurns()).toHaveLength(1);
    expect(expressionWorld.expression.getRecentAssistantTurns()[0]!.text).toBe('记得喝口水歇会儿呀。');

    await proactiveWorld.stop();
    await expressionWorld.stop();
    await memoryWorld.stop();
  });

  it('declares envPrompt template vars matching envPromptVars() for MemoryWorld, ExpressionWorld, and ProactiveWorld', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-atomic-vars-'));
    dirs.push(dir);
    const tierStore = new ModelPoolStore(dir, () => ({ available: false, model: '', kind: 'openai', providerName: '' }));
    const client = new AuxiliaryModelClient({ store: tierStore, primaryInvoker: async () => ({ text: '', model: '', promptTokens: 0, completionTokens: 0 }) });
    const memoryWorld = new MemoryWorld({ deployDir: dir, getWorkspaceDir: () => null, client, reloadPrefix: async () => {} });
    const expressionWorld = new ExpressionWorld({ deployDir: dir, getWorkspaceDir: () => null, client, reloadPrefix: async () => {} });
    const rawGuardrails: Record<string, unknown> = { privacyMode: false, quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 8 };
    const guardrails = new CompanionGuardrails();
    guardrails.attachConfig(rawGuardrails);
    let proactiveReloads = 0;
    const proactiveWorld = new ProactiveWorld({
      deployDir: dir,
      client,
      guardrails,
      reloadPrefix: async () => { proactiveReloads += 1; },
    });

    const memDoc = memoryWorld.webUi().promptDocs?.find((d) => d.role === 'envPrompt');
    expect((memDoc?.vars ?? []).map((v) => v.name)).toEqual(['memory.entries']);
    expect(memoryWorld.envPromptVars()).toBeNull();
    const expDoc = expressionWorld.webUi().promptDocs?.find((d) => d.role === 'envPrompt');
    expect((expDoc?.vars ?? []).map((v) => v.name)).toEqual([
      'expression.directives',
      'expression.habitual',
      'expression.behavior',
    ]);
    expect(expressionWorld.envPromptVars()).toBeNull();

    // Single-part & 3-part expression-env.md rendering keep exact \n\n separation with no \n\n\n
    mkdirSync(join(dir, 'expression-guard'), { recursive: true });
    await expressionWorld.expression.habitual.saveOverride('嗯呐', 'ban');
    const expHabitualOnly = (await renderWorldEnvPrompt(expressionWorld)).text;
    expect(expHabitualOnly).not.toContain('\n\n\n');
    expect(expHabitualOnly).toMatch(/^## 表达守则\n\n### 近期高频口头禅规避/);
    expect(expHabitualOnly.endsWith('\n')).toBe(false);

    const behaviorDir = join(dir, 'expression-3part');
    mkdirSync(join(behaviorDir, 'expression-guard'), { recursive: true });
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();
    writeFileSync(join(behaviorDir, 'expression-guard', 'behavior_notes.json'), JSON.stringify({
      lastReviewedAt: new Date().toISOString(),
      notes: [{ id: 'bn_1', text: '少用连续感叹号', evidenceCount: 3, createdAt: new Date().toISOString(), expiresAt: futureIso }],
    }), 'utf8');
    const expWorld3 = new ExpressionWorld({ deployDir: behaviorDir, getWorkspaceDir: () => null, client, reloadPrefix: async () => {} });
    expWorld3.expression.directives.addManual('不要提加班', ['加班']);
    await expWorld3.expression.habitual.saveOverride('嗯呐', 'ban');
    const exp3 = (await renderWorldEnvPrompt(expWorld3)).text;
    expect(exp3).not.toContain('\n\n\n');
    expect(exp3).toMatch(/^## 表达守则\n\n### [^\n]+\n[^\n]+\n\n### 近期高频口头禅规避[^\n]*\n[^\n]+\n\n### 近期说话习惯提醒[^\n]*\n- 少用连续感叹号$/);

    const proDocs = proactiveWorld.webUi().promptDocs ?? [];
    const proDoc = proDocs.find((d) => d.role === 'envPrompt');
    expect(proDoc?.key).toBe('proactive.envPrompt');
    expect(proDoc?.vars ?? []).toEqual([]);
    const scenarioDocs = proDocs.filter((d) => d.role !== 'envPrompt');
    expect(scenarioDocs.map((d) => d.key)).toEqual([
      'proactive.prompt.startup',
      'proactive.prompt.break',
      'proactive.prompt.game',
      'proactive.prompt.transition',
      'proactive.prompt.visualWatch',
      'proactive.prompt.checkin',
    ]);
    for (const d of scenarioDocs) {
      expect(d.deploymentPath).toBeTruthy();
    }

    expect(proactiveWorld.envPromptVars()).toEqual({});
    const proRendered = await renderWorldEnvPrompt(proactiveWorld);
    expect(proRendered.text).toContain('Proactive Companion');
    expect(proRendered.text).not.toContain('startup greetings');
    expect(proRendered.text).not.toContain('break reminders');

    rawGuardrails.privacyMode = true;
    proactiveWorld.onGuardrailsChanged();
    expect(proactiveReloads).toBe(1);
    expect(proactiveWorld.envPromptVars()).toBeNull();

    rawGuardrails.privacyMode = false;
    proactiveWorld.onGuardrailsChanged();
    expect(proactiveReloads).toBe(2);
    expect(proactiveWorld.envPromptVars()).toEqual({});

    await proactiveWorld.webUi().invoke!('proactive', 'save', [{ enabled: false }]);
    expect(proactiveReloads).toBe(3);
    expect(proactiveWorld.envPromptVars()).toBeNull();
  });

  it('supports pull-based HabitDigestSource on MemoryWorld and leaves digest unconsumed when memory is disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-habit-pull-'));
    dirs.push(dir);
    const tierStore = new ModelPoolStore(dir, () => ({ available: false, model: '', kind: 'openai', providerName: '' }));
    const client = new AuxiliaryModelClient({ store: tierStore, primaryInvoker: async () => ({ text: '', model: '', promptTokens: 0, completionTokens: 0 }) });

    let consumed = 0;
    const memoryWorld = new MemoryWorld({
      deployDir: dir,
      getWorkspaceDir: () => join(dir, 'ws'),
      client,
      getHabitDigest: () => ({
        dateKey: '2026-12-18',
        summary: '[2026-12-18 桌面行为摘要] 专注 60 分钟',
        markConsumed: () => { consumed += 1; },
      }),
      reloadPrefix: async () => {},
    });
    await memoryWorld.start({ pushDeferred: () => {} } as never);

    // Disabled memory must NOT consume the pending digest
    memoryWorld.memory.store.setConfig({ enabled: false });
    expect(memoryWorld.maybePullHabitDigest()).toBe(false);
    expect(consumed).toBe(0);

    // Re-enabled memory ingests and consumes cleanly
    memoryWorld.memory.store.setConfig({ enabled: true });
    expect(memoryWorld.maybePullHabitDigest()).toBe(true);
    expect(consumed).toBe(1);
    expect(memoryWorld.memory.store.getJournal().some((r) => r.source === 'desktop-context.habit:2026-12-18')).toBe(true);
    await memoryWorld.stop();
  });

  it('handles touch+proactive collision as mixed user turn, reloads prefix on partial gitRollback, and respects SlopFilter visibility', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-atomic-reg-'));
    dirs.push(dir);
    const tierStore = new ModelPoolStore(dir, () => ({ available: true, model: 'm', kind: 'openai', providerName: 'openai' }));
    const client = new AuxiliaryModelClient({
      store: tierStore,
      primaryInvoker: async () => ({ text: '你好呀，摸摸头！', model: 'm', promptTokens: 10, completionTokens: 5 }),
    });
    let reloadCount = 0;
    const memoryWorld = new MemoryWorld({
      deployDir: join(dir, 'deploy'),
      getWorkspaceDir: () => join(dir, 'workspace'),
      client,
      reloadPrefix: async () => { reloadCount += 1; },
      rollbackGitSnapshot: async () => ({ ok: true, hash: 'abc1234' }),
    });
    const expressionWorld = new ExpressionWorld({
      deployDir: join(dir, 'deploy'),
      getWorkspaceDir: () => join(dir, 'workspace'),
      client,
      reloadPrefix: async () => { reloadCount += 1; },
    });
    const guardrails = new CompanionGuardrails();

    const preSnap = await memoryWorld.webUi('en').invoke!('memory', 'snapshot', []) as { worldRunning?: boolean };
    expect(preSnap.worldRunning).toBe(false);
    expect(memoryWorld.webUi('en').label).toBe('Long-Term Memory');
    expect(expressionWorld.webUi('en').label).toBe('Expression Guard');

    await memoryWorld.start({ pushDeferred: () => {} } as never);
    await expressionWorld.start({ pushDeferred: () => {} } as never);

    const liveSnap = await memoryWorld.webUi('zh').invoke!('memory', 'snapshot', []) as { worldRunning?: boolean };
    expect(liveSnap.worldRunning).toBe(true);

    mkdirSync(join(dir, 'workspace', '.companion-state'), { recursive: true });
    writeFileSync(join(dir, 'workspace', '.companion-state', 'memory-state.json'), '{broken-json', 'utf8');
    const rb = await memoryWorld.webUi('zh').invoke!('memory', 'gitRollback', ['HEAD~1']) as { ok: boolean };
    expect(rb.ok).toBe(false);
    expect(reloadCount).toBeGreaterThanOrEqual(1);

    const proactiveWorld = new ProactiveWorld({
      deployDir: join(dir, 'deploy'),
      client,
      guardrails,
    });
    await proactiveWorld.start({ pushDeferred: () => {} } as never);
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
    await memoryWorld.handleDelivery(mixedBatch, () => {});
    expect(proactiveWorld.validateProactiveSpeech('你好呀，摸摸头！')).toBeNull();
    proactiveWorld.onAssistantSpeechDelivered('你好呀，摸摸头！');
    memoryWorld.onAssistantSpeechDelivered('你好呀，摸摸头！', 'pet_say', 'user');
    expect(memoryWorld.memory.store.getJournal().at(-1)?.engaged).toBe(true);
    proactiveWorld.onBatchOrTurnEnded();
    memoryWorld.onBatchOrTurnEnded(false);
    await proactiveWorld.stop();

    expressionWorld.expression.updateConfig({ slopFilterEnabled: true });
    let visible = false;
    let seenCtx: readonly ContextRecord[] | undefined;
    const decorated = wrapResponseClientForSlop(
      {
        respond: async (_req, opts) => {
          seenCtx = opts?.context;
          return { response: { id: 'r1', output: [] } as never, origin: {} as never, attempts: [] };
        },
      },
      () => expressionWorld,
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

    await expressionWorld.stop();
    await memoryWorld.stop();
  });

  it('updates ProactiveWorld lastTick and nextTickInMs on 60s ticks and ignores stale ticks across stop/start', async () => {
    vi.useFakeTimers();
    try {
      const dir = mkdtempSync(join(tmpdir(), 'companion-proactive-tick-'));
      dirs.push(dir);
      const tierStore = new ModelPoolStore(dir, () => ({ available: true, model: 'm', kind: 'openai', providerName: 'openai' }));
      const client = new AuxiliaryModelClient({
        store: tierStore,
        primaryInvoker: async () => ({ text: 'ok', model: 'm', promptTokens: 5, completionTokens: 5 }),
      });

      const proactiveWorld = new ProactiveWorld({
        deployDir: join(dir, 'deploy'),
        client,
        guardrails: new CompanionGuardrails(),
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

      let resolveStaleTick!: (out: { ok: boolean; reasonCode: 'cooldown_active' }) => void;
      const origMaybeTrigger = proactiveWorld.proactive.maybeTrigger.bind(proactiveWorld.proactive);
      vi.spyOn(proactiveWorld.proactive, 'maybeTrigger').mockImplementationOnce(
        () => new Promise((resolve) => { resolveStaleTick = resolve; }),
      );
      await vi.advanceTimersByTimeAsync(60_000);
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

  it('guards maybePullHabitDigest against empty/loadBlocked writes and marks duplicate dateKey consumed (P1-2)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-habit-p1-'));
    dirs.push(dir);
    const tierStore = new ModelPoolStore(dir);
    const client = new AuxiliaryModelClient({ store: tierStore });

    // Empty summary must NOT consume
    let consumed = 0;
    let summary = '   ';
    const w1 = new MemoryWorld({
      deployDir: join(dir, 'd1'),
      getWorkspaceDir: () => null,
      client,
      getHabitDigest: () => ({ dateKey: '2026-12-18', summary, markConsumed: () => { consumed += 1; } }),
      reloadPrefix: async () => {},
    });
    await w1.start({ pushDeferred: () => {} } as never);
    expect(w1.maybePullHabitDigest()).toBe(false);
    expect(consumed).toBe(0);

    // Valid summary ingests once and consumes
    summary = '[2026-12-18 桌面行为摘要] 专注 30 分钟';
    expect(w1.maybePullHabitDigest()).toBe(true);
    expect(consumed).toBe(1);

    // Duplicate dateKey already present in journal marks consumed cleanly without re-inserting
    expect(w1.maybePullHabitDigest()).toBe(false);
    expect(consumed).toBe(2);
    await w1.stop();

    // journal.ndjson readError (loadBlocked) must NOT consume
    const d2 = join(dir, 'd2');
    const memDir2 = join(d2, 'memory-engine');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(memDir2, 'journal.ndjson'), { recursive: true });
    let consumed2 = 0;
    const w2 = new MemoryWorld({
      deployDir: d2,
      getWorkspaceDir: () => null,
      client,
      getHabitDigest: () => ({ dateKey: '2026-12-18', summary, markConsumed: () => { consumed2 += 1; } }),
      reloadPrefix: async () => {},
    });
    await w2.start({ pushDeferred: () => {} } as never);
    expect(w2.maybePullHabitDigest()).toBe(false);
    expect(consumed2).toBe(0);
    await w2.stop();
  });

  it('re-checks ProactiveWorld guardrails in deferred render() and post-await capture (P1-3)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-pro-p13-'));
    dirs.push(dir);
    const tierStore = new ModelPoolStore(dir);
    const client = new AuxiliaryModelClient({ store: tierStore });
    const guardCfg = { privacyMode: false, quietStartHour: 0, quietEndHour: 0 };
    const guardrails = new CompanionGuardrails(guardCfg);
    guardrails.attachConfig(guardCfg);

    const pushed: Array<{ render: () => string | null }> = [];
    let captureResolve!: (v: { text: string; blobs: Array<{ bytes: Uint8Array; mime: string; name: string; fallbackText: string }> } | null) => void;
    const proWorld = new ProactiveWorld({
      deployDir: dir,
      client,
      guardrails,
      canDeliverProactive: () => true,
      readForegroundWindow: () => ({ title: 'Elden Ring', processName: 'eldenring.exe', processPath: null, fullscreen: true, fullscreenKind: 'd3d_game' }),
      readInputActivity: () => ({ idleMs: 100, keyboardMouseIdleMs: 100, gamepadIdleMs: 100, gamepadActive: true, intensity: 'intense', activeTicksInWindow: 25, windowSec: 30 }),
      captureProactiveVisual: () => new Promise((res) => { captureResolve = res; }),
    });
    await proWorld.start({
      pushDeferred: (ev: { render: () => string | null }) => { pushed.push(ev); },
    } as never);
    proWorld.proactive.updateConfig({ enabled: true, startupGreeting: false, gameCompanionEnabled: true, attachVisual: true });

    const trig = await proWorld.proactive.maybeTrigger({ force: true });
    expect(trig.ok).toBe(true);
    expect(pushed).toHaveLength(1);

    // Toggling privacyMode after pushDeferred suppresses deferred render() AND immediately releases pendingDelivery (P1-A)
    guardCfg.privacyMode = true;
    expect(pushed[0]!.render()).toBeNull();
    expect(proWorld.proactive.hasPendingDelivery()).toBe(false);
    guardCfg.privacyMode = false;
    // Override game-companion.md via deployment directory and assert unconditionally (non-vacuous)
    const overrideDir = join(dir, 'worlds', 'proactive');
    mkdirSync(overrideDir, { recursive: true });
    writeFileSync(join(overrideDir, 'game-companion.md'), 'CUSTOM_GAME_GUIDANCE', 'utf8');

    // Immediately re-triggering works without 5-min in_flight stall
    const trig2 = await proWorld.proactive.maybeTrigger({ force: true });
    expect(trig2.ok).toBe(true);
    expect(pushed).toHaveLength(2);
    const rendered2 = pushed[1]!.render();
    expect(rendered2).toMatch(/^\[游戏陪玩\]/);
    expect(rendered2).toContain('CUSTOM_GAME_GUIDANCE');

    // Clearing scenario prompt file omits guidance cleanly without trailing newline
    writeFileSync(join(overrideDir, 'game-companion.md'), '   \n', 'utf8');
    proWorld.proactive.abortPendingDelivery(0);
    proWorld.proactive.updateConfig({ enabled: false });
    guardCfg.quietStartHour = 0;
    guardCfg.quietEndHour = 23;
    const trigForced = await proWorld.proactive.maybeTrigger({ force: true });
    expect(trigForced.ok).toBe(true);
    expect(pushed).toHaveLength(3);
    const rendered3 = pushed[2]!.render();
    expect(rendered3).toMatch(/^\[游戏陪玩\]/);
    expect(rendered3).not.toContain('CUSTOM_GAME_GUIDANCE');
    expect(rendered3?.endsWith('\n')).toBe(false);
    proWorld.proactive.abortPendingDelivery(0);
    proWorld.proactive.updateConfig({ enabled: true });
    guardCfg.quietStartHour = 0;
    guardCfg.quietEndHour = 0;

    // Turning off attachVisual while captureProactiveVisual() is awaiting drops injected visual
    const injected: Array<{ kind?: string }> = [];
    const deliveryPromise = proWorld.handleDelivery(
      [{ type: PROACTIVE_EVENT_TYPE, origin: 'internal', ts: new Date().toISOString(), meta: { kind: 'game_companion' } } as never],
      (_t, kind) => { injected.push({ kind }); },
    );
    proWorld.proactive.updateConfig({ attachVisual: false });
    captureResolve({ text: '[shot]', blobs: [{ bytes: new Uint8Array([1, 2]), mime: 'image/jpeg', name: 's.jpg', fallbackText: 's' }] });
    await deliveryPromise;
    expect(injected).toHaveLength(0);
    await proWorld.stop();
  });

  it('rolls back ExpressionGuard and UserDirectivesStore mutations on write failure without clobbering concurrent writes (P1-6 / P1-C)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-expr-p16-'));
    dirs.push(dir);
    const { mkdirSync } = await import('node:fs');
    const exprDir = join(dir, 'expression-guard');
    const expr = new ExpressionGuard(exprDir);
    // Block atomic rename onto expression_config.json, user_directives.json, and habitual_overrides.json using directories
    mkdirSync(join(exprDir, 'expression_config.json'), { recursive: true });
    mkdirSync(join(exprDir, 'user_directives.json'), { recursive: true });
    mkdirSync(join(exprDir, 'habitual_overrides.json'), { recursive: true });

    const beforeEnabled = expr.getConfig().slopFilterEnabled;
    await expect(expr.saveConfigPatch({ slopFilterEnabled: !beforeEnabled })).rejects.toThrow();
    expect(expr.getConfig().slopFilterEnabled).toBe(beforeEnabled);

    // Targeted rollback on saveToggleSlopRule preserves concurrent updateConfig mutation
    const toggleTx = expr.saveToggleSlopRule('CN_TEST_RULE', false);
    expr.updateConfig({ directivesEnabled: false });
    await expect(toggleTx).rejects.toThrow();
    expect(expr.getConfig().disabledSlopRuleIds).not.toContain('CN_TEST_RULE');
    expect(expr.getConfig().directivesEnabled).toBe(false);

    // Targeted rollback on directives.saveAddManual preserves concurrent auto directive
    const dirTx = expr.directives.saveAddManual('不要再提加班', ['加班']);
    expr.directives.addManual('并发禁令', ['并发']);
    await expect(dirTx).rejects.toThrow();
    const rules = expr.directives.listActive().map((d) => d.rule);
    expect(rules).not.toContain('不要再提加班');
    expect(rules).toContain('并发禁令');

    // Targeted rollback on habitual.saveOverride preserves concurrent override
    const ovTx = expr.habitual.saveOverride('词A', 'allow');
    expr.habitual.setOverride('词B', 'ban');
    await expect(ovTx).rejects.toThrow();
    const phrases = expr.habitual.getOverrides().map((o) => o.phrase);
    expect(phrases).not.toContain('词A');
    expect(phrases).toContain('词B');
  });

  it('forwards visual_watch preCapturedVisual blobs verbatim with [实时注视] prompt and zero re-capture', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-vw-handoff-'));
    dirs.push(dir);
    const pool = new ModelPoolStore(dir);
    pool.upsertProfile({ id: 'dec', capability: 'decision', baseUrl: 'https://dec.test/v1', model: 'gemini-decision-2', apiKey: 'k' });
    pool.bindSlot('proactive.watch', 'dec');

    const client = new AuxiliaryModelClient({
      store: pool,
      fetchImpl: async () => new Response(JSON.stringify({
        answers: {
          moment_value: { type: 'score', score: 5, probabilities: {}, confidence: 0.95 },
          interrupt_cost: { type: 'score', score: 1, probabilities: {}, confidence: 0.95 },
          speak_now: { type: 'noul', noul: 0.95, confidence: 0.95 },
        },
        usage: { inputTokens: 600, outputTokens: 0 },
      }), { status: 200 }),
    });

    let reCaptureCalls = 0;
    const pushed: Array<{ type: string; meta?: Record<string, unknown>; render: () => string | null }> = [];
    const proWorld = new ProactiveWorld({
      deployDir: dir,
      client,
      guardrails: new CompanionGuardrails({ privacyMode: false, quietStartHour: 0, quietEndHour: 0 }),
      isVisionAvailable: () => true,
      sampleVisualPulse: async () => ({
        visualDelta: 0.3,
        frames: [{ at: Date.now(), jpegBase64: Buffer.from([9, 8, 7]).toString('base64'), width: 640, height: 360 }],
      }),
      captureProactiveVisual: async () => {
        reCaptureCalls += 1;
        return null;
      },
      canDeliverProactive: () => true,
    });
    proWorld.proactive.updateConfig({ enabled: true, decisionWatchEnabled: true, decisionMinSilenceSeconds: 5 });
    await proWorld.start({ pushDeferred: (ev: { type: string; meta?: Record<string, unknown>; render: () => string | null }) => pushed.push(ev) } as never);
    try {
      const snap = await proWorld.proactive.evaluateVisualWatchPulse({ force: true });
      expect(snap.triggered).toBe(true);
      expect(pushed).toHaveLength(1);
      const rendered = pushed[0]!.render();
      expect(rendered).toMatch(/^\[实时注视\]/);

      const injected: Array<{ kind?: string; blobs?: Array<{ bytes: Uint8Array }> }> = [];
      await proWorld.handleDelivery([{
        cursor: 1,
        type: PROACTIVE_EVENT_TYPE,
        ts: new Date().toISOString(),
        source: 'proactive',
        origin: 'internal',
        text: rendered ?? '',
        meta: pushed[0]!.meta,
      }], (_t, k, b) => injected.push({ kind: k, blobs: b as Array<{ bytes: Uint8Array }> }));

      expect(reCaptureCalls).toBe(0);
      expect(injected).toHaveLength(1);
      expect(injected[0]!.kind).toBe('proactive_visual');
      expect(Array.from(injected[0]!.blobs![0]!.bytes)).toEqual([9, 8, 7]);
    } finally {
      await proWorld.stop();
      await pool.flush();
    }
  });
});
