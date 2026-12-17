import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderWorldEnvPrompt } from 'cortico/core/prefix.ts';
import { record, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { AuxiliaryModelClient, TierSettingsStore } from 'companion-runtime';
import { CompanionBrainWorld, installCompanionMiddleware } from '../core/companion-world.ts';

describe('companion-brain World & Cortico protocol integration', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('renders envPrompt via Cortico promptDocs, rewrites options.context & request.input, scans external_event_frame, injects role:user passive hint, and deduplicates bus cursors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-brain-int-'));
    dirs.push(dir);
    const tierStore = new TierSettingsStore(dir);
    const client = new AuxiliaryModelClient({ store: tierStore });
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
    });
    brain.memory.store.saveFacts();

    // 1. Cortico's real renderWorldEnvPrompt() MUST render the system prefix section via promptDocs[role=envPrompt]
    const envRendered = await renderWorldEnvPrompt(brain);
    expect(envRendered.text).toContain('情感记忆与表达守则');
    expect(envRendered.text).toContain('明天上午九点评审会');

    // 2. Minimal Core stub matching Cortico's real `llm.respond(request, { context })` & `bus.push`
    let seenRequest: { input?: unknown[] } | null = null;
    let seenOptions: { context?: readonly ContextRecord[] } | null = null;
    const fakeCore = {
      bus: { push: () => {} },
      toolLog: { write: () => {} },
      llm: {
        respond: async (req: { input?: unknown[] }, opts?: { context?: readonly ContextRecord[] }) => {
          seenRequest = req;
          seenOptions = opts ?? null;
          return { response: { id: 'r1', output: [] }, origin: {}, attempts: [] };
        },
      },
    } as never;

    installCompanionMiddleware(fakeCore, () => brain);

    // 3. Deduplicate bus.push by cursor
    const push = (fakeCore as { bus: { push(i: unknown): void } }).bus.push;
    push({ event: { cursor: 42, type: 'desktop-pet.message', text: '[14:00] [typed] 伙伴:你好呀' } });
    push({ event: { cursor: 42, type: 'desktop-pet.message', text: '[14:00] [typed] 伙伴:你好呀' } });
    expect(brain.memory.store.getJournal()).toHaveLength(1);

    // 4. Real Cortico shape: `options.context` holds `function_call` + `external_event_frame` (`function_call_output`)
    const originalContext: ContextRecord[] = [
      record({ type: 'function_call', id: 'fc1', call_id: 'c1', name: 'pet_say', arguments: JSON.stringify({ script: '嘴角微微勾起一抹弧度，欢迎回来！' }), status: 'completed' }),
      record({ type: 'function_call', id: 'fc2', call_id: 'c2', name: 'pet_say', arguments: JSON.stringify({ script: '嘴角轻轻勾起一丝笑意，喝杯水吧！' }), status: 'completed' }),
      record({ type: 'function_call_output', id: 'fco1', call_id: 'ev1', output: '[14:00] [typed] 伙伴:中午买了一杯冰美式，差点被放香菜', status: 'completed' }),
    ];
    const originalInput = originalContext.map((r) => r.item);
    const contextBefore = JSON.stringify(originalContext);

    await (fakeCore as { llm: { respond(req: unknown, opts: unknown): Promise<unknown> } }).llm.respond(
      { input: originalInput },
      { context: originalContext },
    );

    // Original context MUST NOT be mutated
    expect(JSON.stringify(originalContext)).toBe(contextBefore);

    // Rewritten options.context has 2nd pet_say cliché rewritten + protocol-safe `role: 'user'` passive memory hint!
    const capturedOpts = seenOptions as { context?: readonly ContextRecord[] } | null;
    expect(capturedOpts?.context).toBeDefined();
    const outCtx = capturedOpts!.context!;
    const call2Item = outCtx[1]!.item as { arguments: string };
    expect(JSON.parse(call2Item.arguments).script).not.toContain('嘴角轻轻勾起一丝笑意');
    const lastRec = outCtx.at(-1)!;
    expect(lastRec.item.type).toBe('message');
    expect((lastRec.item as { role: string }).role).toBe('user');
    expect(JSON.stringify(lastRec.item)).toContain('冰美式');
    expect(seenRequest).not.toBeNull();

    // 5. Explicit recall_memory tool & declared WebUI panels
    const recallTool = brain.tools().find((t) => t.name === 'recall_memory')!;
    expect(String(await recallTool.handler({ query: '冰美式' }, {} as never))).toContain('冰美式');

    const webUi = brain.webUi('zh');
    expect(webUi.panels?.map((p) => p.id)).toEqual(['memory', 'expression', 'proactive']);
    expect(await webUi.invoke?.('memory', 'snapshot', [])).toHaveProperty('stats');
    expect(await webUi.invoke?.('expression', 'snapshot', [])).toHaveProperty('config');
    expect(await webUi.invoke?.('proactive', 'status', [])).toHaveProperty('config');

    await brain.stop();
  });
});
