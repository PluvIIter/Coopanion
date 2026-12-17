import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderWorldEnvPrompt } from 'cortico/core/prefix.ts';
import type { EventEnvelope } from 'cortico/core/types.ts';
import { record, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { AuxiliaryModelClient, TierSettingsStore } from 'companion-runtime';
import { CompanionBrainWorld, wrapResponseClientForSlop } from '../core/companion-world.ts';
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

    // 2. Read-only `envPromptVars()` renders section via promptDocs WITHOUT mutating `lastRenderedIds`
    const envRendered = await renderWorldEnvPrompt(brain);
    expect(envRendered.text).toContain('情感记忆与表达守则');
    expect(envRendered.text).toContain('明天上午九点评审会');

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

    // 4. `wrapResponseClientForSlop` ONLY rewrites assistant clichés — NEVER appends `role: 'user'` items!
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

    // 5. Proactive anti-bypass & deferred commit:
    // Queue proactive outreach -> NOT committed yet; main-LLM directive bypass gets blocked; silence aborts without burning cooldown!
    brain.expression.directives.addManual('不要提加班', ['加班']);
    const trig = await brain.proactive.maybeTrigger({ force: true });
    expect(trig.ok).toBe(true);
    expect(trig.reasonCode).toBe('queued');
    expect(brain.proactive.getStatus().unansweredStreak).toBe(0);
    expect(brain.proactive.getStatus().recentOutreach).toHaveLength(0);

    // Simulate proactive-only batch entering `onDelivery`
    await brain.handleDelivery(
      [{ cursor: 20, type: 'companion-brain.proactive', ts: '2026-12-17T10:10:00+08:00', source: 'companion-brain', origin: 'internal', text: '[主动陪伴提示]' }],
      () => {},
    );
    // Main LLM tries to bypass directive -> BLOCKED before display!
    expect(brain.validateProactiveSpeech('今天加班累不累呀')).toContain('blocked');
    // Turn ends silently -> aborts pending delivery without burning cooldown!
    brain.onBatchOrTurnEnded();
    expect(brain.proactive.getStatus().unansweredStreak).toBe(0);
    expect(brain.proactive.getStatus().recentOutreach).toHaveLength(0);

    // Now queue again and deliver cleanly -> commits cooldown & ledger!
    const trig2 = await brain.proactive.maybeTrigger({ force: true });
    expect(trig2.reasonCode).toBe('queued');
    await brain.handleDelivery(
      [{ cursor: 21, type: 'companion-brain.proactive', ts: '2026-12-17T10:12:00+08:00', source: 'companion-brain', origin: 'internal', text: '[主动陪伴提示]' }],
      () => {},
    );
    expect(brain.validateProactiveSpeech('记得喝口水歇会儿呀。')).toBeNull();
    brain.onAssistantSpeechDelivered('记得喝口水歇会儿呀。');
    brain.onBatchOrTurnEnded();
    expect(brain.proactive.getStatus().unansweredStreak).toBe(1);
    expect(brain.proactive.getStatus().recentOutreach).toHaveLength(1);
    // Proactive speech recorded with `engaged: false`
    expect(brain.memory.store.getJournal().at(-1)?.engaged).toBe(false);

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
});
