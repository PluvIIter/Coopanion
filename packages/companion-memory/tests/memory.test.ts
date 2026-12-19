import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuxiliaryModelClient, ModelPoolStore } from 'companion-runtime';
import {
  applyDisputation,
  applyReinforcement,
  backfillEmbeddings,
  EVIDENCE_REINFORCEMENT_CAP,
  evaluateEvidence,
  evaluateReflectionLifecycle,
  extractRareTermCandidates,
  matchRareTerms,
  MemoryEngine,
  MemoryStore,
  MEMORY_SNAPSHOT_FILE,
  parseTimeWindow,
  PassiveRecallTracker,
  renderMemoryPrefix,
  runPeriodicRebuttalScan,
  runReflectionRefine,
  runStage1Extraction,
  runWeeklyMemoryIntrospection,
  scoreBm25,
  tokenize,
  type ReflectionRecord,
} from '../src/index.ts';

describe('companion-memory evidence & time math', () => {
  it('enforces dual-clock decay, reinforcement cap, and anti-self-reinforcement', () => {
    const t0 = '2026-01-01T00:00:00.000Z';
    const ref: ReflectionRecord = {
      id: 'r_ai_only',
      text: 'AI 自己猜对方喜欢香菜',
      entity: 'partner',
      status: 'pending',
      batchId: 'b1',
      sourceFactIds: ['f1'],
      userFactCount: 0,
      aiFactCount: 1,
      userBackedSignals: 0,
      reinforcement: 3.0,
      disputation: 0,
      lastReinforcedAt: t0,
      lastDisputedAt: t0,
      createdAt: t0,
      updatedAt: t0,
      surfacedCount: 0,
    };

    // Pure AI disclosure without user backing MUST NEVER confirm or promote
    expect(evaluateReflectionLifecycle(ref, Date.parse(t0))).toEqual({ changed: false, readyToPromote: false });
    expect(ref.status).toBe('pending');

    // Once backed by a user signal, it confirms and is ready to promote
    ref.userBackedSignals = 1;
    expect(evaluateReflectionLifecycle(ref, Date.parse(t0))).toEqual({ changed: true, readyToPromote: true });
    expect(ref.status).toBe('confirmed');

    // Cap enforcement & independent disputation overturning
    applyReinforcement(ref, 10, t0);
    expect(ref.reinforcement).toBe(EVIDENCE_REINFORCEMENT_CAP);

    const later = '2026-03-02T00:00:00.000Z'; // +60 days -> reinforcement halves to 2.5
    expect(evaluateEvidence(ref, Date.parse(later)).effectiveReinforcement).toBeCloseTo(2.5, 1);
    applyDisputation(ref, 3.5, later);
    expect(evaluateReflectionLifecycle(ref, Date.parse(later)).changed).toBe(true);
    expect(ref.status).toBe('denied');
  });

  it('parses Chinese and ISO time windows', () => {
    const now = Date.parse('2026-12-17T12:00:00+08:00');
    const ymd = parseTimeWindow('2026-12-10', now);
    expect(ymd).not.toBeNull();
    expect(new Date(ymd!.fromMs).getDate()).toBe(10);

    const yesterday = parseTimeWindow('昨天', now);
    expect(yesterday).not.toBeNull();
    expect(yesterday!.toMs).toBeLessThan(now);

    const recent = parseTimeWindow('最近7天', now);
    expect(recent).not.toBeNull();
    expect(recent!.toMs - recent!.fromMs).toBeGreaterThanOrEqual(7 * 86_400_000);
  });
});

describe('MemoryEngine end-to-end 4-layer pipeline, recall & Markdown projection', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function makeTemp() {
    const d = mkdtempSync(join(tmpdir(), 'companion-memory-'));
    dirs.push(d);
    return d;
  }

  it('enforces participation gate, extracts facts/pins, synthesizes reflections, promotes persona, projects Markdown, and supports hybrid + passive recall', async () => {
    const root = makeTemp();
    const engineDir = join(root, 'engine');
    const workspaceDir = join(root, 'workspace');
    const commits: string[] = [];

    const tierStore = new ModelPoolStore(root);
    tierStore.upsertProfile({ id: 'mem-chat', capability: 'chat', baseUrl: 'https://mock.test/v1', model: 'mock-m', apiKey: 'k' });
    tierStore.bindSlot('memory.synthesis', 'mem-chat');
    tierStore.bindSlot('memory.check', 'mem-chat');

    let llmCalls = 0;
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      llmCalls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
      const sys = body.messages?.[0]?.content ?? '';
      let reply = '{}';

      if (sys.includes('长期记忆提取器')) {
        reply = JSON.stringify({
          facts: [
            { text: '对方非常喜欢冰美式，讨厌香菜', source: 'user', importance: 4, eventTime: '2026-12-17', pin: null },
            { text: '对方正在用 NetBird 组建多台设备局域网', source: 'user', importance: 4, eventTime: '2026-12-17', pin: null },
            { text: '明天早上九点要提醒对方开项目评审会', source: 'user', importance: 5, eventTime: '2026-12-18', pin: { category: 'plan', lifetimeDays: 3 } },
            { text: '我答应帮对方整理 VRChat 形象迁移清单', source: 'user', importance: 4, eventTime: '2026-12-17', pin: { category: 'promise', lifetimeDays: 14 } },
          ],
        });
      } else if (sys.includes('常驻记忆区仲裁器')) {
        reply = JSON.stringify({ action: 'add' });
      } else if (sys.includes('关系与人格反思合成器')) {
        reply = JSON.stringify({
          reflections: [
            { text: '对方偏爱直接清晰的交流方式，且喜欢折腾局域网与桌面效率工具', entity: 'partner', based_on: [] },
          ],
        });
      } else if (sys.includes('长期人格记忆升格决策器')) {
        reply = JSON.stringify({ action: 'create' });
      }
      return new Response(JSON.stringify({
        model: 'mock-m',
        choices: [{ message: { content: reply } }],
        usage: { prompt_tokens: 50, completion_tokens: 40 },
      }), { status: 200 });
    }) as typeof fetch;

    const client = new AuxiliaryModelClient({ store: tierStore, fetchImpl: fakeFetch });
    const engine = new MemoryEngine({
      engineDir,
      workspaceDir,
      client,
      onProjectionChanged: (msg) => { commits.push(msg); },
    });

    // 1. Participation gate: pure unsolicited proactive AI utterance MUST NOT call LLM
    engine.recordAssistantTurn('你还在忙吗？', 'proactive', false);
    const noopRes = await engine.runMaintenancePass();
    expect(noopRes.addedFacts).toBe(0);
    expect(llmCalls).toBe(0);

    // 2. Real user turns trigger extraction, pinned facts, and reflection synthesis
    engine.recordUserTurn('我超爱喝冰美式，但绝对不吃香菜', 'desktop-pet.message');
    engine.recordAssistantTurn('记住啦，绝不提香菜！', 'pet_say', true);
    engine.recordUserTurn('我在用 NetBird 把家里电脑连起来，明早九点记得提醒我开评审会', 'desktop-pet.message');

    const pass = await engine.runMaintenancePass();
    expect(pass.addedFacts).toBe(4);
    expect(pass.synthesized).toBe(1);
    expect(engine.store.getLivePinned().length).toBe(2);
    expect(existsSync(join(workspaceDir, MEMORY_SNAPSHOT_FILE))).toBe(true);
    expect(readFileSync(join(workspaceDir, MEMORY_SNAPSHOT_FILE), 'utf8')).toContain('明天早上九点');
    expect(commits.length).toBeGreaterThan(0);

    // 3. Boost reflection evidence and promote into Persona
    const ref = engine.store.getReflections()[0]!;
    applyReinforcement(ref, 1.5, new Date().toISOString());
    const pass2 = await engine.runMaintenancePass();
    expect(pass2.promoted).toBe(1);
    expect(engine.store.getPersona().length).toBe(1);

    // 4. Render system prefix & verify permanent suppression hides entries everywhere
    const rendered = engine.renderPrefix();
    expect(rendered.text).toContain('常驻重要事项与承诺');
    expect(rendered.text).toContain('长期沉淀记忆');

    // 5. Explicit recall finds facts not in prefix (e.g. NetBird)
    const recalled = await engine.recall({ query: 'NetBird 局域网' });
    expect(recalled).toContain('NetBird');

    // 6. Passive per-turn recall surfaces rare term (`冰美式` / `香菜`) once, then cools down for 8 turns
    const hint1 = await engine.buildPassiveTurnHint('中午买了一杯冰美式，差点被放香菜');
    expect(hint1).toContain('冰美式');
    const hint2 = await engine.buildPassiveTurnHint('又喝了一杯冰美式，还是讨厌香菜');
    expect(hint2).toBeNull(); // In 8-turn cooldown!

    // 7. Workshop edit + version restore + permanent suppression
    const pId = engine.store.getPersona()[0]!.id;
    await engine.applyWorkshopAction({ type: 'editPersona', id: pId, text: '更新后的长期印象' });
    expect(engine.store.getPersona()[0]!.versionHistory).toHaveLength(1);
    await engine.applyWorkshopAction({ type: 'suppressPersona', id: pId });
    expect(engine.renderPrefix().text).not.toContain('更新后的长期印象');

    await engine.stop();
  });

  it('preserves trailing engaged assistant replies & monotonic seq cursors across 2000-row trims, and prevents pinned arbitration fallthrough', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-mem-r1-'));
    dirs.push(dir);
    const seenTranscripts: string[] = [];
    let callCount = 0;

    const fakeFetch = (async (_url: unknown, init?: { body?: string }) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
      const userPrompt = body.messages?.[1]?.content ?? '';
      if (userPrompt.includes('对话记录')) {
        seenTranscripts.push(userPrompt);
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                facts: [{
                  text: '我答应周五提醒对方买咖啡豆',
                  source: 'ai_disclosure',
                  importance: 4,
                  pin: { category: 'promise', lifetimeDays: 14 },
                }],
              }),
            },
          }],
        }), { status: 200 });
      }
      // Return `replace` WITHOUT targetId — MUST NOT fall through to duplicate `add`!
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ action: 'replace', targetId: '', newText: 'bad' }) } }],
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const tiers = new ModelPoolStore(dir, () => ({ baseUrl: 'https://mock.local/v1', model: 'm', apiKey: 'k' }));
    const client = new AuxiliaryModelClient({ store: tiers, fetchImpl: fakeFetch });
    const engine = new MemoryEngine({ engineDir: join(dir, 'engine'), client });
    engine.store.setConfig({ extractEveryUserTurns: 9999 });

    // Seed an existing live pin so arbitration runs
    await engine.applyWorkshopAction({ type: 'addPinned', text: '已有常驻事项', category: 'explicit', lifetimeDays: 14 });
    expect(engine.store.getLivePinned()).toHaveLength(1);

    // Fill > 2000 rows to force ring-buffer trim
    for (let i = 0; i < 2005; i++) {
      engine.store.appendJournal({ id: `old_${i}`, ts: '2026-12-01T00:00:00Z', role: 'user', text: `历史消息 ${i}`, source: 't', engaged: true });
    }
    const afterTrimSeq = engine.store.getJournal().at(-1)!.seq;
    engine.store.saveCursors({ ...engine.store.getCursors(), lastExtractedSeq: afterTrimSeq });

    // Add [user, engaged assistant promise]
    engine.recordUserTurn('周五记得提醒我买咖啡豆', 'desktop-pet.message');
    engine.recordAssistantTurn('好的，我答应你周五上午一定提醒你买咖啡豆！', 'pet_say', true);

    await engine.runMaintenanceSerialized();
    expect(callCount).toBeGreaterThanOrEqual(2);
    // Trailing engaged assistant reply MUST be included in Stage 1 transcript!
    expect(seenTranscripts[0]).toContain('我答应你周五上午一定提醒你买咖啡豆');
    // Arbitration with missing targetId MUST NOT fall through to duplicate pin!
    expect(engine.store.getLivePinned()).toHaveLength(1);

    // Cursor tracks monotonic seq > 2005 even though in-memory journal length is capped at 2000
    expect(engine.store.getCursors().lastExtractedSeq).toBe(afterTrimSeq + 2);
    expect(engine.store.getJournal().length).toBeLessThanOrEqual(2000);

    await engine.stop();
  });

  it('runs weekly memory introspection (enforcing RO guard), periodic rebuttal scan, non-powerful fallback promotion, surfacing counters, and embedding backfill', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-mem-r2-'));
    dirs.push(dir);
    const fakeFetch = (async (url: unknown, init?: { body?: string }) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }>; input?: string[] };
      if (urlStr.endsWith('/embeddings')) {
        const vecs = (body.input ?? []).map((_, idx) => ({ index: idx, embedding: [0.6, 0.8, 0] }));
        return new Response(JSON.stringify({ data: vecs }), { status: 200 });
      }
      const sys = body.messages?.[0]?.content ?? '';
      const userPrompt = body.messages?.[1]?.content ?? '';
      if (sys.includes('每周长期记忆自省审查员')) {
        // Find exact line numbers in the annotated block: [1 RO] is protected, hollow line is the target
        const hollowMatch = /\[(\d+)[^\]]*\]\s*彼此之间已经建立了非常深厚的羁绊/.exec(userPrompt);
        if (!hollowMatch) {
          return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ actions: [] }) } }] }), { status: 200 });
        }
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                actions: [
                  { action: 'suppress', target: 1, issue: 'hollow', reason: '试图压制受保护条目' },
                  { action: 'suppress', target: Number(hollowMatch[1]), issue: 'hollow', reason: '空泛鸡汤表述' },
                ],
              }),
            },
          }],
        }), { status: 200 });
      }
      if (sys.includes('记忆反驳校验器')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ disputedIds: ['p_coffee'] }) } }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
    }) as unknown as typeof fetch;

    const tiers = new ModelPoolStore(dir, () => ({ baseUrl: 'https://mock.local/v1', model: 'm', apiKey: 'k' }));
    tiers.upsertProfile({ id: 'emb-1', capability: 'embedding', baseUrl: 'https://mock.local/v1', model: 'emb', apiKey: 'k' });
    tiers.bindSlot('memory.embedding', 'emb-1');
    const client = new AuxiliaryModelClient({ store: tiers, fetchImpl: fakeFetch });
    const engine = new MemoryEngine({ engineDir: join(dir, 'engine'), client });
    engine.store.setConfig({ extractEveryUserTurns: 9999 });

    // Seed protected persona + hollow persona + coffee persona
    engine.store.getPersona().push(
      {
        id: 'p_protected',
        entity: 'partner',
        text: '对方对花生严重过敏',
        protected: true,
        reinforcement: 3,
        disputation: 0,
        lastReinforcedAt: '2026-12-01T00:00:00Z',
        lastDisputedAt: '2026-12-01T00:00:00Z',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        versionHistory: [],
        mentionCount: 0,
      },
      {
        id: 'p_hollow',
        entity: 'relationship',
        text: '彼此之间已经建立了非常深厚的羁绊',
        reinforcement: 2.5,
        disputation: 0,
        lastReinforcedAt: '2026-12-01T00:00:00Z',
        lastDisputedAt: '2026-12-01T00:00:00Z',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        versionHistory: [],
        mentionCount: 0,
      },
      {
        id: 'p_coffee',
        entity: 'partner',
        text: '对方每天早上都要喝冰拿铁',
        reinforcement: 1.0,
        disputation: 0.4,
        lastReinforcedAt: '2026-12-01T00:00:00Z',
        lastDisputedAt: '2026-12-01T00:00:00Z',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        versionHistory: [],
        mentionCount: 0,
      },
    );

    // 1. Weekly introspection rejects RO target [1] and permanently suppresses hollow target [2]
    const introRes = await runWeeklyMemoryIntrospection(engine.store, client, '', undefined, '2026-12-17T10:00:00Z');
    expect(introRes.rejected).toBeGreaterThanOrEqual(1);
    expect(introRes.suppressed).toBe(1);
    expect(engine.store.getPersona().find((p) => p.id === 'p_protected')?.permanentlySuppressed).toBeFalsy();
    expect(engine.store.getPersona().find((p) => p.id === 'p_hollow')?.permanentlySuppressed).toBe(true);
    expect(engine.store.getCursors().lastIntrospectionAt).toBe('2026-12-17T10:00:00Z');

    // 2. Periodic rebuttal scan detects negative user cue & disputes/archives `p_coffee`
    engine.recordUserTurn('其实我早就不再喝冰拿铁了，现在只喝乌龙茶', 'desktop-pet.message', '2026-12-17T10:05:00Z', { autoSchedule: false });
    const disputed = await runPeriodicRebuttalScan(engine.store, client, undefined, '2026-12-17T10:06:00Z');
    expect(disputed).toBe(1);
    expect(engine.store.getPersona().find((p) => p.id === 'p_coffee')?.archived).toBe(true);

    // 3. Surfaced / mention feedback updates `mentionCount` when assistant mentions protected memory
    engine.recordAssistantTurn('点外卖的时候一定避开花生，知道你对花生严重过敏。', 'pet_say', true, '2026-12-17T10:10:00Z');
    expect(engine.store.getPersona().find((p) => p.id === 'p_protected')?.mentionCount).toBe(1);

    // 4. Non-powerful-memory age fallback promotion (confirmed user-backed reflection >= 3 days promotes cleanly)
    const oldRef: ReflectionRecord = {
      id: 'r_age',
      text: '对方喜欢深夜听安静的爵士乐',
      entity: 'partner',
      status: 'confirmed',
      batchId: 'b_age',
      sourceFactIds: ['f1'],
      userFactCount: 3,
      aiFactCount: 0,
      userBackedSignals: 0,
      reinforcement: 1.35,
      disputation: 0,
      lastReinforcedAt: '2026-12-12T00:00:00Z',
      lastDisputedAt: '2026-12-12T00:00:00Z',
      createdAt: '2026-12-12T00:00:00Z',
      updatedAt: '2026-12-12T00:00:00Z',
      surfacedCount: 0,
    };
    expect(evaluateReflectionLifecycle(oldRef, Date.parse('2026-12-17T00:00:00Z'), false).readyToPromote).toBe(false);
    expect(evaluateReflectionLifecycle(oldRef, Date.parse('2026-12-17T00:00:00Z'), true).readyToPromote).toBe(true);

    // 5. Historical embedding backfill populates vectors on legacy entries
    const backfilled = await backfillEmbeddings(engine.store, client);
    expect(backfilled).toBeGreaterThanOrEqual(1);
    expect(engine.store.getPersona().find((p) => p.id === 'p_protected')?.embedding?.length).toBe(3);

    await engine.stop();
  });

  it('uses per-item BM25 fallback for un-embedded archived facts when embeddings are enabled, supports workspace state restore, and exposes priorLines in explicit recall', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-mem-p0-'));
    dirs.push(dir);
    const workspace = join(dir, 'workspace');

    const fakeFetch = (async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [1, 0, 0] }],
    }), { status: 200 })) as unknown as typeof fetch;

    const tiers = new ModelPoolStore(dir);
    tiers.upsertProfile({ id: 'emb-1', capability: 'embedding', baseUrl: 'https://embed.mock/v1', model: 'emb', apiKey: 'k' });
    tiers.bindSlot('memory.embedding', 'emb-1');
    const client = new AuxiliaryModelClient({ store: tiers, fetchImpl: fakeFetch });
    const engine = new MemoryEngine({
      engineDir: join(dir, 'engine'),
      workspaceDir: () => workspace,
      client,
    });

    // Seed 1 embedded active fact + 1 un-embedded archived fact with distinctive rare keywords
    engine.store.getFacts().push({
      id: 'f_vec',
      text: '今天天气晴朗去公园散步',
      source: 'user',
      importance: 3,
      createdAt: '2026-12-10T00:00:00Z',
      embedding: [0, 1, 0], // orthogonal to query [1, 0, 0]
    });
    engine.store.getFactsArchive().push({
      id: 'f_arch_rare',
      text: '对方在东京秋叶原买了一台二手徕卡胶片相机',
      source: 'user',
      importance: 4,
      createdAt: '2026-11-01T00:00:00Z',
    });
    engine.store.saveFacts(undefined, { archiveChanged: true });

    // P0 #7: Passive recall MUST still retrieve un-embedded `f_arch_rare` via per-item BM25 fallback!
    const hint = await engine.buildPassiveTurnHint('好怀念在秋叶原淘徕卡胶片相机的那一天', Date.now(), 500);
    expect(hint).toContain('秋叶原');
    expect(hint).toContain('徕卡');

    // Explicit recall_memory MUST include rendered active Persona entries so `priorLines` are reachable!
    engine.store.getPersona().push({
      id: 'p_ver',
      entity: 'partner',
      text: '现在改为每天喝手冲乌龙茶',
      reinforcement: 2,
      disputation: 0,
      lastReinforcedAt: '2026-12-16T00:00:00Z',
      lastDisputedAt: '2026-12-16T00:00:00Z',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-16T00:00:00Z',
      versionHistory: [{ text: '以前每天喝冰美式咖啡', replacedAt: '2026-12-15T00:00:00Z' }],
      mentionCount: 0,
    });
    engine.store.savePersona('Seed versioned persona');
    await engine.store.flush();
    engine.commitRenderedPrefix(); // marks `p_ver` as rendered in prefix
    const explicit = await engine.recall({ query: '乌龙茶' });
    expect(explicit).toContain('现在改为每天喝手冲乌龙茶');
    expect(explicit).toContain('以前每天喝冰美式咖啡');

    // P0 #2: Mutate memory, then restore from `<workspace>/.companion-state/memory-state.json`
    const savedStatePath = join(workspace, '.companion-state', 'memory-state.json');
    expect(existsSync(savedStatePath)).toBe(true);
    const snapshotBackup = readFileSync(savedStatePath, 'utf8');
    await engine.applyWorkshopAction({ type: 'addPinned', text: '稍后要被回滚掉的临时事项', category: 'explicit', lifetimeDays: 3 });
    expect(engine.store.getLivePinned()).toHaveLength(1);
    // Simulate Git `read-tree --reset -u` restoring `.companion-state/memory-state.json` to the earlier commit
    const { writeFileSync } = await import('node:fs');
    writeFileSync(savedStatePath, snapshotBackup, 'utf8');
    expect(await engine.restoreFromWorkspaceSnapshot()).toBe(true);
    expect(engine.store.getLivePinned()).toHaveLength(0);
    expect(engine.store.getPersona().some((p) => p.id === 'p_ver')).toBe(true);

    await engine.stop();
    await tiers.flush();
  });

  it('persists refine/promotion skip cursors, recovers from embedding dimension mismatch, protects self/relationship under global Persona budget, and parses extended CJK time windows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-mem-r3-'));
    dirs.push(dir);

    // 1. P1 #3: rejectedRefinePairs and skippedPromotionIds survive MemoryStore reload
    const s1 = new MemoryStore({ engineDir: join(dir, 'store') });
    s1.saveCursors({
      ...s1.getCursors(),
      rejectedRefinePairs: ['r1::r2'],
      skippedPromotionIds: ['r_skip'],
    });
    await s1.flush();
    const s2 = new MemoryStore({ engineDir: join(dir, 'store') });
    expect(s2.getCursors().rejectedRefinePairs).toEqual(['r1::r2']);
    expect(s2.getCursors().skippedPromotionIds).toEqual(['r_skip']);

    // 2. P1 #4: Dimension-mismatched stored embedding falls back to BM25 and gets cleared automatically
    const fakeFetch = (async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [1, 0, 0] }], // 3D query vector
    }), { status: 200 })) as unknown as typeof fetch;
    const tiers = new ModelPoolStore(dir);
    tiers.upsertProfile({ id: 'emb-3d', capability: 'embedding', baseUrl: 'https://embed.mock/v1', model: 'emb-3d', apiKey: 'k' });
    tiers.bindSlot('memory.embedding', 'emb-3d');
    const client = new AuxiliaryModelClient({ store: tiers, fetchImpl: fakeFetch });
    const engine = new MemoryEngine({ engineDir: join(dir, 'engine'), client });
    engine.store.getFacts().push({
      id: 'f_stale_2d',
      text: '对方特别喜欢在京都岚山听风铃声',
      source: 'user',
      importance: 4,
      createdAt: '2026-12-10T00:00:00Z',
      embedding: [0.6, 0.8], // stale 2D vector from an old embedding model!
    });
    engine.store.saveFacts();
    const recallText = await engine.recall({ query: '京都岚山风铃' });
    expect(recallText).toContain('京都岚山');
    expect(engine.store.getFacts().find((f) => f.id === 'f_stale_2d')?.embedding).toBeUndefined();

    // 3. P1 #5: Protected `self` entry is NOT starved when `partner` has many long entries
    const longPartner = Array.from({ length: 18 }, (_, i) => ({
      id: `p_partner_${i}`,
      entity: 'partner' as const,
      text: `关于对方的详细长期偏好记录编号${i}：喜欢在周末午后慢慢整理书架和收藏的老唱片与手冲咖啡器材，每次都要花上两三个小时沉浸其中`,
      reinforcement: 5,
      disputation: 0,
      lastReinforcedAt: '2026-12-16T00:00:00Z',
      lastDisputedAt: '2026-12-16T00:00:00Z',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-16T00:00:00Z',
      versionHistory: [],
      mentionCount: 2,
    }));
    const protectedSelf = {
      id: 'p_self_locked',
      entity: 'self' as const,
      text: '【锁定自设】说话从不使用敷衍客服套话',
      reinforcement: 1,
      disputation: 0,
      lastReinforcedAt: '2026-12-16T00:00:00Z',
      lastDisputedAt: '2026-12-16T00:00:00Z',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-16T00:00:00Z',
      versionHistory: [],
      mentionCount: 0,
      protected: true,
    };
    const sBudget = new MemoryStore({ engineDir: join(dir, 'budget-store') });
    sBudget.getPersona().push(...longPartner, protectedSelf);
    const rendered = renderMemoryPrefix(sBudget, Date.parse('2026-12-17T00:00:00Z'));
    expect(rendered.text).toContain('【锁定自设】说话从不使用敷衍客服套话');

    // 4. P2 parseTimeWindow: CJK YYYY年M月D日 / YYYY年M月 / 上周末 / 去年 + invalid calendar rejection
    const refNow = new Date(2026, 11, 17, 12, 0, 0).getTime(); // Thu 2026-12-17
    expect(parseTimeWindow('2026年5月3日发生了什么', refNow)).not.toBeNull();
    expect(parseTimeWindow('2026年5月聊过什么', refNow)).not.toBeNull();
    expect(parseTimeWindow('上周末我们去了哪', refNow)).not.toBeNull();
    expect(parseTimeWindow('去年冬天聊的事', refNow)).not.toBeNull();
    expect(parseTimeWindow('2026-02-31聊过什么', refNow)).toBeNull();

    await engine.stop();
    await sBudget.flush();
    await s2.flush();
    await tiers.flush();
  });

  it('guards startup readError from wiping persisted data, skips onProjectionChanged on write failure, trims reflections in place, and drains >40-row Stage 1 backlogs incrementally', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-mem-p0p1-'));
    dirs.push(dir);
    const { mkdirSync, statSync, writeFileSync } = await import('node:fs');

    // 1. P0-4: Startup readError on facts.json (directory at path) blocks overwriting
    const blockedEngineDir = join(dir, 'blocked-engine');
    mkdirSync(join(blockedEngineDir, 'facts.json'), { recursive: true });
    const blockedStore = new MemoryStore({ engineDir: blockedEngineDir });
    expect(blockedStore.isFileLoadBlocked('facts.json')).toBe(true);
    blockedStore.getFacts().push({
      id: 'f_blocked',
      text: 'should not overwrite',
      source: 'user',
      importance: 3,
      createdAt: '2026-12-17T00:00:00Z',
    });
    blockedStore.saveFacts();
    await blockedStore.flush();
    expect(statSync(join(blockedEngineDir, 'facts.json')).isDirectory()).toBe(true);

    // 2. P0-1: Failed MEMORY_SNAPSHOT.md write MUST NOT fire onProjectionChanged (no broken Git commit)
    const badWs = join(dir, 'bad-ws');
    mkdirSync(join(badWs, MEMORY_SNAPSHOT_FILE), { recursive: true });
    let projCalls = 0;
    const projStore = new MemoryStore({
      engineDir: join(dir, 'proj-engine'),
      workspaceDir: badWs,
      onProjectionChanged: () => { projCalls += 1; },
    });
    projStore.savePersona('trigger projection');
    await projStore.flush();
    await new Promise((r) => setTimeout(r, 30));
    expect(projCalls).toBe(0);

    // 3. P0-2: saveReflections trims IN PLACE without breaking held references
    const refArr = projStore.getReflections();
    for (let i = 0; i < 205; i++) {
      refArr.push({
        id: `r_arch_${i}`,
        text: `归档反思 ${i}`,
        entity: 'partner',
        status: 'archived',
        batchId: 'b',
        sourceFactIds: [],
        userFactCount: 1,
        aiFactCount: 0,
        userBackedSignals: 0,
        reinforcement: 1,
        disputation: 0,
        lastReinforcedAt: '2026-12-01T00:00:00Z',
        lastDisputedAt: '2026-12-01T00:00:00Z',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        surfacedCount: 0,
      });
    }
    projStore.saveReflections(undefined, { project: false });
    expect(projStore.getReflections()).toBe(refArr);
    expect(refArr).toHaveLength(200);

    // 4. P2-1 & P2-9: clampInt rejects null/empty/bool; invalid cursors.json numbers fallback cleanly
    const cfgBefore = projStore.getConfig();
    const badPatch: Record<string, unknown> = {
      extractEveryUserTurns: null,
      synthesisMinFacts: '',
      passiveCooldownTurns: false,
    };
    projStore.setConfig(badPatch);
    expect(projStore.getConfig().extractEveryUserTurns).toBe(cfgBefore.extractEveryUserTurns);
    expect(projStore.getConfig().synthesisMinFacts).toBe(cfgBefore.synthesisMinFacts);
    expect(projStore.getConfig().passiveCooldownTurns).toBe(cfgBefore.passiveCooldownTurns);

    const nanDir = join(dir, 'nan-cursors');
    mkdirSync(nanDir, { recursive: true });
    writeFileSync(join(nanDir, 'cursors.json'), JSON.stringify({
      lastExtractedSeq: null,
      nextJournalSeq: -5,
      pendingUserTurns: 'bad',
    }), 'utf8');
    const nanStore = new MemoryStore({ engineDir: nanDir });
    expect(nanStore.getCursors().lastExtractedSeq).toBe(0);
    expect(nanStore.getCursors().nextJournalSeq).toBe(1);
    expect(nanStore.getCursors().pendingUserTurns).toBe(0);

    // 5. P1-1: Stage 1 drains >40-row backlog oldest-first incrementally without skipping rows
    const tiers = new ModelPoolStore(dir, () => ({ baseUrl: 'https://mock.local/v1', model: 'm', apiKey: 'k' }));
    const seenBatchTranscripts: string[] = [];
    const batchFetch = (async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
      seenBatchTranscripts.push(body.messages?.[1]?.content ?? '');
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ facts: [] }) } }],
      }), { status: 200 });
    }) as typeof fetch;
    const batchClient = new AuxiliaryModelClient({ store: tiers, fetchImpl: batchFetch });
    const backlogStore = new MemoryStore({ engineDir: join(dir, 'backlog') });
    for (let i = 1; i <= 55; i++) {
      backlogStore.appendJournal({
        id: `j_${i}`,
        ts: '2026-12-17T00:00:00Z',
        role: 'user',
        text: `第${i}条消息`,
        source: 'desktop-pet.message',
        engaged: true,
      });
    }
    backlogStore.saveCursors({ ...backlogStore.getCursors(), pendingUserTurns: 55 });

    await runStage1Extraction(backlogStore, batchClient, '', undefined, '2026-12-17T01:00:00Z');
    expect(seenBatchTranscripts[0]).toContain('第1条消息');
    expect(seenBatchTranscripts[0]).toContain('第40条消息');
    expect(seenBatchTranscripts[0]).not.toContain('第41条消息');
    expect(backlogStore.getCursors().lastExtractedSeq).toBe(40);
    expect(backlogStore.getCursors().pendingUserTurns).toBe(15);

    await runStage1Extraction(backlogStore, batchClient, '', undefined, '2026-12-17T01:01:00Z');
    expect(seenBatchTranscripts[1]).toContain('第41条消息');
    expect(seenBatchTranscripts[1]).toContain('第55条消息');
    expect(backlogStore.getCursors().lastExtractedSeq).toBe(55);
    expect(backlogStore.getCursors().pendingUserTurns).toBe(0);

    await Promise.all([blockedStore.flush(), projStore.flush(), nanStore.flush(), backlogStore.flush(), tiers.flush()]);
  });

  it('matches 1-char CJK and Kana/Hangul in BM25, avoids rare-term inflation, backs off slow passive embeddings, and preserves confirmed reflection evidence on merge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-mem-bm25-'));
    dirs.push(dir);

    // 1. P1-6: 1-char CJK query, Kana/Hangul tokenization, non-inflated rare term count
    const catHits = scoreBm25('猫', [{ id: 'd1', text: '我家养了一只猫叫团子' }, { id: 'd2', text: '我喜欢喝咖啡' }]);
    expect(catHits).toHaveLength(1);
    expect(catHits[0]!.id).toBe('d1');
    expect(tokenize('おはようございます').length).toBeGreaterThan(0);
    expect(tokenize('안녕하세요').length).toBeGreaterThan(0);
    expect(extractRareTermCandidates('明天早上')).toEqual(['明天早上']);
    expect(matchRareTerms('明天早上', [{ id: 'd1', text: '明天早上九点开会' }]).get('d1')).toBe(1);

    // 2. P2-8: PassiveRecallTracker adaptive timeout backoff skips embedding after 2 consecutive timeouts
    let embedCalls = 0;
    const slowFetch = (async (_url: unknown, init?: RequestInit) => {
      embedCalls += 1;
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
      });
    }) as typeof fetch;
    const tiers = new ModelPoolStore(dir);
    tiers.upsertProfile({ id: 'slow-emb', capability: 'embedding', baseUrl: 'https://slow-emb.test/v1', model: 'emb', apiKey: 'k' });
    tiers.bindSlot('memory.embedding', 'slow-emb');
    const slowClient = new AuxiliaryModelClient({ store: tiers, fetchImpl: slowFetch });
    const store = new MemoryStore({ engineDir: join(dir, 'backoff') });
    store.getFacts().push({
      id: 'f1',
      text: '对方在东京买了一台胶片相机',
      source: 'user',
      importance: 4,
      createdAt: '2026-12-10T00:00:00Z',
      embedding: [1, 0, 0],
    });
    const tracker = new PassiveRecallTracker(8);
    const t0 = 1_700_000_000_000;
    await tracker.selectForTurn('聊点完全无关的日常话题吧', store, new Set(), slowClient, t0, 30);
    await tracker.selectForTurn('再聊点完全无关的日常话题吧', store, new Set(), slowClient, t0 + 1000, 30);
    expect(embedCalls).toBe(2);
    // 3rd call within 5-minute cooldown MUST skip remote embedding completely
    await tracker.selectForTurn('第三次聊无关的日常话题吧', store, new Set(), slowClient, t0 + 2000, 30);
    expect(embedCalls).toBe(2);

    // 3. P2-4 & P2-5: Reflection refine preserves confirmed status & introspection merge keeps src readable (not permanentlySuppressed)
    const mergeTiers = new ModelPoolStore(dir, () => ({ baseUrl: 'https://mock.local/v1', model: 'm', apiKey: 'k' }));
    const mergeFetch = (async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
      const sys = body.messages?.[0]?.content ?? '';
      if (sys.includes('精炼合并')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ shouldMerge: true, refinedText: '对方很喜欢喝手冲浅烘咖啡豆' }) } }],
        }), { status: 200 });
      }
      if (sys.includes('每周长期记忆自省审查员')) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                actions: [{ action: 'merge', target: 1, mergeInto: 2, newText: '对方喜欢深夜听爵士乐和安静纯音乐', issue: 'redundant', reason: '同主题合并' }],
              }),
            },
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
    }) as typeof fetch;
    const mergeClient = new AuxiliaryModelClient({ store: mergeTiers, fetchImpl: mergeFetch });
    const refineStore = new MemoryStore({ engineDir: join(dir, 'refine') });
    const makeRef = (id: string, text: string, status: 'confirmed' | 'pending', createdAt: string, reinforcement: number): ReflectionRecord => ({
      id,
      text,
      entity: 'partner',
      status,
      batchId: `b_${id}`,
      sourceFactIds: [`f_${id}`],
      userFactCount: 2,
      aiFactCount: 0,
      userBackedSignals: status === 'confirmed' ? 1 : 0,
      reinforcement,
      disputation: 0,
      lastReinforcedAt: createdAt,
      lastDisputedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
      surfacedCount: 0,
    });
    refineStore.getReflections().push(
      makeRef('r_old_conf', '对方非常喜欢喝手冲浅烘咖啡', 'confirmed', '2026-12-10T00:00:00Z', 1.6),
      makeRef('r_new_pend', '对方最近迷上了手冲浅烘咖啡豆', 'pending', '2026-12-15T00:00:00Z', 0.45),
      makeRef('r_other1', '对方周末喜欢去图书馆看书', 'confirmed', '2026-12-11T00:00:00Z', 1.4),
      makeRef('r_other2', '对方平时骑车上下班', 'confirmed', '2026-12-12T00:00:00Z', 1.4),
    );
    const merged = await runReflectionRefine(refineStore, mergeClient, undefined, '2026-12-16T00:00:00Z');
    expect(merged).toBe(1);
    expect(refineStore.getReflections().find((r) => r.id === 'r_new_pend')?.status).toBe('confirmed');

    // Introspection merge of reflections transfers evidence and archives src cleanly without permanentlySuppressed
    const introStore = new MemoryStore({ engineDir: join(dir, 'intro-merge') });
    introStore.getReflections().push(
      makeRef('r_src', '对方喜欢深夜听爵士乐', 'confirmed', '2026-12-10T00:00:00Z', 1.8),
      makeRef('r_dst', '对方工作时喜欢听安静纯音乐', 'pending', '2026-12-15T00:00:00Z', 0.5),
    );
    const introRes = await runWeeklyMemoryIntrospection(introStore, mergeClient, '', undefined, '2026-12-16T00:00:00Z');
    expect(introRes.merged).toBe(1);
    const srcRef = introStore.getReflections().find((r) => r.id === 'r_src')!;
    const dstRef = introStore.getReflections().find((r) => r.id === 'r_dst')!;
    expect(srcRef.status).toBe('archived');
    expect(srcRef.permanentlySuppressed).toBeFalsy();
    expect(dstRef.status).toBe('confirmed');
    expect(dstRef.supersedes).toContain('r_src');
    expect(dstRef.sourceFactIds).toContain('f_r_src');

    // 4. resolveContradiction unarchives archived persona when adopting candidate
    const engine = new MemoryEngine({ engineDir: join(dir, 'contra'), client: mergeClient });
    engine.store.getPersona().push({
      id: 'p_arch',
      entity: 'partner',
      text: '以前爱喝可乐',
      archived: true,
      reinforcement: 0.2,
      disputation: 2.0,
      lastReinforcedAt: '2026-12-01T00:00:00Z',
      lastDisputedAt: '2026-12-10T00:00:00Z',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
      versionHistory: [],
      mentionCount: 0,
    });
    engine.store.getContradictions().push({
      id: 'c_1',
      candidateText: '现在只喝气泡水',
      existingEntryId: 'p_arch',
      existingText: '以前爱喝可乐',
      entity: 'partner',
      reason: '口味变化',
      createdAt: '2026-12-16T00:00:00Z',
    });
    await engine.applyWorkshopAction({ type: 'resolveContradiction', id: 'c_1', keep: 'candidate' });
    const updatedPersona = engine.store.getPersona().find((p) => p.id === 'p_arch')!;
    expect(updatedPersona.archived).toBe(false);
    expect(updatedPersona.text).toBe('现在只喝气泡水');

    await Promise.all([engine.stop(), store.flush(), refineStore.flush(), introStore.flush(), tiers.flush(), mergeTiers.flush()]);
  });
});
