/**
 * Background 4-layer memory pipeline:
 * - Stage 1: Atomic fact + Pinned fact extraction from user-participated conversation windows.
 * - Dedup: Exact + BM25 + optional remote vector cosine deduplication.
 * - Stage 2: Evidence signal updates (reinforcement / disputation) against confirmed reflections & persona.
 * - Synthesis: Topic-grouped reflection synthesis with explicit `based_on` source-fact accounting
 *   (enforcing anti-self-reinforcement: AI self-disclosure never backs user traits).
 * - Promotion: Evidence-driven promotion & merge into Persona (with contradiction queue).
 *
 * All LLM calls go through `AuxiliaryModelClient` (mandatory maxCompletionTokens + timeoutMs, zero temperature).
 */
import { createHash, randomUUID } from 'node:crypto';
import { dotProduct, truncateToTokens, type AuxiliaryModelClient } from 'companion-runtime';
import { scoreBm25 } from './bm25.ts';
import {
  applyDisputation,
  applyReinforcement,
  evaluateReflectionLifecycle,
  hasUserBacking,
  shouldArchivePersona,
} from './evidence.ts';
import type { MemoryStore } from './store.ts';
import type {
  FactRecord,
  FactSource,
  JournalRow,
  MemoryEntity,
  PinnedCategory,
  PinnedLifetimeDays,
  ReflectionRecord,
} from './types.ts';

const VALID_PIN_CATEGORIES = new Set<PinnedCategory>(['explicit', 'plan', 'health_safety', 'identity', 'promise']);
const VALID_PIN_LIFETIMES = new Set<PinnedLifetimeDays>([3, 14, 90, 365]);
const VALID_ENTITIES = new Set<MemoryEntity>(['partner', 'self', 'relationship']);

function normalizeText(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase();
}

function addDaysIso(nowIso: string, days: number): string {
  const ms = (Date.parse(nowIso) || Date.now()) + days * 86_400_000;
  return new Date(ms).toISOString();
}

/** Extracts atomic facts and optional pinned facts from a window containing at least one user turn. */
export async function runStage1Extraction(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  constitutionText: string,
  signal?: AbortSignal,
  nowIso = new Date().toISOString(),
): Promise<{ addedFacts: FactRecord[]; pinnedChanged: boolean }> {
  const cfg = store.getConfig();
  if (!cfg.enabled || signal?.aborted) return { addedFacts: [], pinnedChanged: false };

  const cursors = store.getCursors();
  const journal = store.getJournal();
  // Monotonic `seq` slicing: completely immune to 2000-row ring-buffer trims & concurrent appends
  const rawSlice = journal.filter((r) => r.seq > cursors.lastExtractedSeq);
  if (rawSlice.length === 0) return { addedFacts: [], pinnedChanged: false };
  const lastSnapSeq = rawSlice[rawSlice.length - 1]!.seq;

  // Participation gate: require at least one engaged user turn in the window; once confirmed,
  // keep ALL engaged rows (both leading assistant replies from the prior turn and trailing replies)
  // so no engaged assistant promise is ever dropped across batch boundaries!
  const firstUser = rawSlice.findIndex((r) => r.role === 'user' && r.engaged);
  if (firstUser < 0) {
    // Only advance past unengaged rows; preserve engaged assistant replies waiting for the next user turn
    if (rawSlice.every((r) => !r.engaged)) {
      const fresh = store.getCursors();
      store.saveCursors({ ...fresh, lastExtractedSeq: Math.max(fresh.lastExtractedSeq, lastSnapSeq) });
    }
    return { addedFacts: [], pinnedChanged: false };
  }
  const slice = rawSlice.filter((r) => r.engaged);
  const processedUserTurns = slice.filter((r) => r.role === 'user').length;

  const transcript = formatTranscriptWindow(slice);
  const systemPrompt = [
    '你是一个冷静克制的长期记忆提取器。请从下面这段对话中提取值得长期记住的原子事实（facts），严格返回 JSON：',
    '{"facts":[{"text":"简明具体的单条事实","source":"user|ai_disclosure","importance":1-5,"eventTime":"YYYY-MM-DD或null","pin":null或{"category":"explicit|plan|health_safety|identity|promise","lifetimeDays":3|14|90|365}}]}',
    '规则：',
    '1. 只有对方亲口说出的偏好、经历、计划、边界才标 source="user"；AI 自己随口说的话标 source="ai_disclosure"。',
    '2. 寒暄、无信息量闲聊不要提取；没有值得记住的内容返回 {"facts":[]}。',
    '3. 仅对「对方明确要求记住 / 带日期安排 / 健康安全 / 重要身份变化 / AI 许下的承诺」设置 pin。',
    '4. 不要使用“总是”“永远”“从不”等绝对化措辞。',
  ].join('\n');

  const parsed = await client.chatJson<{
    facts?: Array<{
      text?: unknown;
      source?: unknown;
      importance?: unknown;
      eventTime?: unknown;
      pin?: { category?: unknown; lifetimeDays?: unknown } | null;
    }>;
  }>({
    tier: 'memory',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `当前日期：${nowIso.slice(0, 10)}\n\n对话记录：\n${transcript}` },
    ],
    maxCompletionTokens: 800,
    timeoutMs: 25_000,
    maxMessageInputTokens: 3200,
    signal,
  });

  if (signal?.aborted || !parsed || !Array.isArray(parsed.facts)) {
    return { addedFacts: [], pinnedChanged: false };
  }

  const existingFacts = store.getFacts();
  const addedFacts: FactRecord[] = [];
  let pinnedChanged = false;

  // Optionally batch-embed new candidate fact texts when remote embedding API is enabled
  const rawTexts = parsed.facts
    .map((f) => (typeof f?.text === 'string' ? f.text.trim() : ''))
    .filter((t) => t.length >= 2);
  const vecs = rawTexts.length > 0 && client.hasEmbedding()
    ? await client.embed({ texts: rawTexts, timeoutMs: 8_000, signal })
    : null;
  if (signal?.aborted) return { addedFacts: [], pinnedChanged: false };
  let vecIdx = 0;

  for (const item of parsed.facts) {
    if (signal?.aborted) break;
    const text = typeof item?.text === 'string' ? truncateToTokens(item.text.trim(), 120) : '';
    if (text.length < 2) continue;
    const vec = vecs?.[vecIdx++];
    const source: FactSource = item.source === 'ai_disclosure' ? 'ai_disclosure' : 'user';
    const rawImp = Number(item.importance);
    const importance = (Number.isInteger(rawImp) && rawImp >= 1 && rawImp <= 5 ? rawImp : 3) as FactRecord['importance'];
    const eventTime = typeof item.eventTime === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.eventTime)
      ? item.eventTime
      : undefined;

    // Deduplication: exact normalized text OR very high vector cosine (> 0.92) OR near-identical BM25
    const norm = normalizeText(text);
    const isExactDup = existingFacts.some((f) => !f.archived && normalizeText(f.text) === norm);
    const isVecDup = !!vec && existingFacts.some((f) => !f.archived && f.embedding?.length === vec.length && dotProduct(vec, new Float32Array(f.embedding)) >= 0.92);
    const isBm25Dup = !isExactDup && !isVecDup && existingFacts.length > 0 && (() => {
      const top = scoreBm25(text, existingFacts.filter((f) => !f.archived))[0];
      return !!top && (top.coverage ?? 0) >= 0.92 && Math.abs(text.length - (existingFacts.find((f) => f.id === top.id)?.text.length ?? 0)) <= 4;
    })();

    if (!isExactDup && !isVecDup && !isBm25Dup) {
      const rec: FactRecord = {
        id: `f_${randomUUID().slice(0, 8)}`,
        text,
        source,
        importance,
        ...(eventTime ? { eventTime } : {}),
        createdAt: nowIso,
        ...(vec ? { embedding: Array.from(vec) } : {}),
      };
      existingFacts.push(rec);
      addedFacts.push(rec);
    }

    // Pinned fact arbitration (if flagged)
    if (item.pin && typeof item.pin === 'object') {
      const cat = item.pin.category as PinnedCategory;
      const days = Number(item.pin.lifetimeDays) as PinnedLifetimeDays;
      if (VALID_PIN_CATEGORIES.has(cat) && VALID_PIN_LIFETIMES.has(days)) {
        const changed = await arbitratePinnedFact(store, client, text, cat, days, constitutionText, nowIso, signal);
        if (changed) pinnedChanged = true;
      }
    }
  }

  if (signal?.aborted) return { addedFacts, pinnedChanged };
  if (addedFacts.length > 0) {
    store.saveFacts(`Extract ${addedFacts.length} memory facts`);
  }
  // Advance cursor strictly by monotonic `seq` and preserve any concurrent user turns!
  const freshCursors = store.getCursors();
  store.saveCursors({
    ...freshCursors,
    lastExtractedSeq: Math.max(freshCursors.lastExtractedSeq, lastSnapSeq),
    pendingUserTurns: Math.max(0, freshCursors.pendingUserTurns - processedUserTurns),
  });

  // Stage 2: map newly extracted user facts to evidence signals on existing reflections/persona
  if (!signal?.aborted && cfg.powerfulMemory && addedFacts.some((f) => f.source === 'user')) {
    await runStage2EvidenceSignals(store, client, addedFacts.filter((f) => f.source === 'user'), nowIso, signal);
  }

  return { addedFacts, pinnedChanged };
}

function formatTranscriptWindow(rows: readonly JournalRow[]): string {
  const lines = rows.slice(-40).map((r) => {
    const who = r.role === 'user' ? '对方' : '我';
    return `[${r.ts.slice(0, 16)}] ${who}: ${truncateToTokens(r.text, 160)}`;
  });
  return truncateToTokens(lines.join('\n'), 2600);
}

/** Arbitrates adding/replacing/renewing/rejecting a pinned fact against existing pins & CONSTITUTION. */
async function arbitratePinnedFact(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  candidateText: string,
  category: PinnedCategory,
  lifetimeDays: PinnedLifetimeDays,
  constitutionText: string,
  nowIso: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const pinned = store.getPinned();
  const live = store.getLivePinned(Date.parse(nowIso));

  if (live.length === 0) {
    pinned.push({
      id: `pin_${randomUUID().slice(0, 8)}`,
      text: candidateText,
      category,
      createdAt: nowIso,
      expiresAt: addDaysIso(nowIso, lifetimeDays),
      lifetimeDays,
      rev: 1,
      history: [],
    });
    store.savePinned(`Pin memory fact (${category})`);
    return true;
  }

  // Snapshot revisions before async LLM call (optimistic concurrency guard)
  const revSnapshot = new Map(live.map((p) => [p.id, p.rev]));
  const existingLines = live.map((p) => `- ${p.id} [${p.category}]: ${p.text}`).join('\n');
  const decision = await client.chatJson<{
    action?: 'add' | 'replace' | 'renew' | 'remove' | 'reject';
    targetId?: string;
    newText?: string;
  }>({
    tier: 'memory',
    messages: [
      {
        role: 'system',
        content: [
          '你是常驻记忆区仲裁器。决定候选常驻事项该如何处理，返回 JSON：',
          '{"action":"add|replace|renew|remove|reject","targetId":"受影响的旧条目id或空","newText":"合并/替换后的文本"}',
          '规则：若与核心人设冲突则 reject；若与已有条目同主题但内容更新则 replace；若完全相同则 renew；否则 add。',
        ].join('\n'),
      },
      {
        role: 'user',
        content: `核心人设摘要：\n${truncateToTokens(constitutionText, 300)}\n\n现有常驻区：\n${existingLines}\n\n候选条目：[${category}] ${candidateText}`,
      },
    ],
    maxCompletionTokens: 240,
    timeoutMs: 15_000,
    signal,
  });

  if (signal?.aborted || !decision || !decision.action) return false;
  const action = decision.action;
  if (action === 'reject') return false;

  if (action === 'replace' || action === 'renew' || action === 'remove') {
    if (!decision.targetId) return false;
    const target = pinned.find((p) => p.id === decision.targetId);
    if (!target || revSnapshot.get(target.id) !== target.rev) return false;
    if (action === 'remove') {
      target.expiresAt = nowIso;
      target.rev += 1;
    } else if (action === 'renew') {
      target.expiresAt = addDaysIso(nowIso, lifetimeDays);
      target.rev += 1;
    } else {
      const replacement = typeof decision.newText === 'string' && decision.newText.trim()
        ? truncateToTokens(decision.newText.trim(), 120)
        : candidateText;
      target.history.push({ text: target.text, replacedAt: nowIso });
      if (target.history.length > 5) target.history.splice(0, target.history.length - 5);
      target.text = replacement;
      target.expiresAt = addDaysIso(nowIso, lifetimeDays);
      target.rev += 1;
    }
    store.savePinned(`Arbitrate pinned fact (${action})`);
    return true;
  }

  // Only explicit `add` inserts a new pinned item — unknown actions never fall through into duplicates
  if (action !== 'add') return false;

  // Re-read fresh live pinned list after async LLM call before enforcing the 20-item cap
  const freshLive = store.getLivePinned(Date.parse(nowIso));
  if (freshLive.length >= 20) {
    const oldest = [...freshLive].sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))[0];
    if (oldest) { oldest.expiresAt = nowIso; oldest.rev += 1; }
  }
  pinned.push({
    id: `pin_${randomUUID().slice(0, 8)}`,
    text: candidateText,
    category,
    createdAt: nowIso,
    expiresAt: addDaysIso(nowIso, lifetimeDays),
    lifetimeDays,
    rev: 1,
    history: [],
  });
  store.savePinned(`Pin memory fact (${category})`);
  return true;
}

/** Stage 2: checks newly extracted user facts against active reflections & non-protected persona for reinforce/dispute signals. */
async function runStage2EvidenceSignals(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  userFacts: readonly FactRecord[],
  nowIso: string,
  signal?: AbortSignal,
): Promise<void> {
  const activeRefs = store.getReflections().filter((r) => !r.permanentlySuppressed && (r.status === 'pending' || r.status === 'confirmed'));
  const activePersona = store.getPersona().filter((p) => !p.archived && !p.permanentlySuppressed && !p.protected);
  const candidates = [
    ...activeRefs.map((r) => ({ id: r.id, kind: 'reflection' as const, text: r.text })),
    ...activePersona.map((p) => ({ id: p.id, kind: 'persona' as const, text: p.text })),
  ].slice(0, 30);
  if (candidates.length === 0) return;

  const parsed = await client.chatJson<{
    signals?: Array<{ id?: string; relation?: 'reinforce' | 'dispute' }>;
  }>({
    tier: 'recognition',
    messages: [
      {
        role: 'system',
        content: [
          '判断新事实是否印证(reinforce)或反驳(dispute)了已有长期记忆条目。无关的不要输出。',
          '返回 JSON：{"signals":[{"id":"条目id","relation":"reinforce|dispute"}]}',
        ].join('\n'),
      },
      {
        role: 'user',
        content: `新事实：\n${userFacts.map((f) => `- ${f.text}`).join('\n')}\n\n已有记忆：\n${candidates.map((c) => `- ${c.id}: ${c.text}`).join('\n')}`,
      },
    ],
    maxCompletionTokens: 320,
    timeoutMs: 15_000,
    signal,
  });

  if (signal?.aborted || !parsed?.signals?.length) return;
  let refChanged = false;
  let personaChanged = false;

  for (const sig of parsed.signals) {
    if (!sig?.id || (sig.relation !== 'reinforce' && sig.relation !== 'dispute')) continue;
    const ref = activeRefs.find((r) => r.id === sig.id);
    if (ref && !ref.permanentlySuppressed && ref.status !== 'archived' && ref.status !== 'promoted') {
      if (sig.relation === 'reinforce') {
        applyReinforcement(ref, 0.7, nowIso);
        ref.userBackedSignals += 1;
      } else {
        applyDisputation(ref, 1.0, nowIso);
      }
      ref.updatedAt = nowIso;
      evaluateReflectionLifecycle(ref, Date.parse(nowIso));
      refChanged = true;
      continue;
    }
    const per = activePersona.find((p) => p.id === sig.id);
    if (per && !per.permanentlySuppressed && !per.protected && !per.archived) {
      if (sig.relation === 'reinforce') applyReinforcement(per, 0.5, nowIso);
      else applyDisputation(per, 1.0, nowIso);
      per.updatedAt = nowIso;
      if (shouldArchivePersona(per, Date.parse(nowIso))) per.archived = true;
      personaChanged = true;
    }
  }

  if (refChanged) store.saveReflections('Update reflection evidence signals');
  if (personaChanged) store.savePersona('Update persona evidence signals');
}

/** Synthesizes up to 3 topic-grouped reflections from unabsorbed facts (with anti-self-reinforcement). */
export async function runReflectionSynthesis(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  signal?: AbortSignal,
  nowIso = new Date().toISOString(),
): Promise<ReflectionRecord[]> {
  const cfg = store.getConfig();
  if (!cfg.enabled) return [];

  const facts = store.getFacts();
  const unabsorbed = facts.filter((f) => !f.archived && !f.absorbedBy);
  if (unabsorbed.length < cfg.synthesisMinFacts) return [];

  const batch = unabsorbed.slice(0, 12);
  const batchHash = createHash('sha256').update(batch.map((f) => f.id).sort().join(',')).digest('hex').slice(0, 16);
  const batchId = `batch_${batchHash}`;
  // Idempotency check
  if (store.getReflections().some((r) => r.batchId === batchId)) return [];

  const factLines = batch.map((f) => `- ${f.id} [${f.source === 'user' ? '对方说' : 'AI自述'}]: ${f.text}`).join('\n');
  const parsed = await client.chatJson<{
    reflections?: Array<{
      text?: unknown;
      entity?: unknown;
      based_on?: unknown;
    }>;
  }>({
    tier: 'memory',
    messages: [
      {
        role: 'system',
        content: [
          '你是关系与人格反思合成器。从这批原子事实中提炼最多 3 条有信息量的高阶观察（reflection），严格返回 JSON：',
          '{"reflections":[{"text":"精炼观察","entity":"partner|self|relationship","based_on":["f_xxx"]}]}',
          '规则：',
          '1. 标着 [AI自述] 的事实不能单独作为对方性格或关系的证据。',
          '2. 禁止空洞废话，禁止“总是”“永远”“绝对”等绝对化词。',
          '3. based_on 必须列出支撑该观察的事实 ID。',
        ].join('\n'),
      },
      { role: 'user', content: `待归纳事实：\n${factLines}` },
    ],
    maxCompletionTokens: 600,
    timeoutMs: 25_000,
    signal,
  });

  if (signal?.aborted || !parsed || !Array.isArray(parsed.reflections)) return [];

  const byId = new Map(batch.map((f) => [f.id, f]));
  const created: ReflectionRecord[] = [];
  const reflections = store.getReflections();

  const candidateTexts = parsed.reflections
    .slice(0, 3)
    .map((r) => (typeof r?.text === 'string' ? truncateToTokens(r.text.trim(), 120) : ''))
    .filter((t) => t.length >= 4);
  const vecs = candidateTexts.length > 0 && client.hasEmbedding()
    ? await client.embed({ texts: candidateTexts, timeoutMs: 8_000, signal })
    : null;
  if (signal?.aborted) return [];
  let vIdx = 0;

  for (const item of parsed.reflections.slice(0, 3)) {
    const text = typeof item?.text === 'string' ? truncateToTokens(item.text.trim(), 120) : '';
    if (text.length < 4) continue;
    const vec = vecs?.[vIdx++];
    const entity: MemoryEntity = VALID_ENTITIES.has(item.entity as MemoryEntity) ? item.entity as MemoryEntity : 'relationship';
    const rawBased = Array.isArray(item.based_on) ? item.based_on.filter((id): id is string => typeof id === 'string' && byId.has(id)) : [];
    // Conservative anti-self-reinforcement: if LLM omits valid based_on, only credit user facts when the entire batch is user-sourced
    const batchHasAiOnly = batch.some((f) => f.source === 'ai_disclosure');
    const sourceFacts = rawBased.length > 0 ? rawBased.map((id) => byId.get(id)!) : batch;
    const userFactCount = rawBased.length > 0
      ? sourceFacts.filter((f) => f.source === 'user').length
      : (batchHasAiOnly ? 0 : sourceFacts.length);
    const aiFactCount = sourceFacts.length - userFactCount;

    // Head-start score counts ONLY user-sourced facts (anti-self-reinforcement)
    const headStart = Math.min(1.5, userFactCount * 0.45);
    const rec: ReflectionRecord = {
      id: `r_${randomUUID().slice(0, 8)}`,
      text,
      entity,
      status: 'pending',
      batchId,
      sourceFactIds: sourceFacts.map((f) => f.id),
      userFactCount,
      aiFactCount,
      userBackedSignals: 0,
      reinforcement: Number(headStart.toFixed(4)),
      disputation: 0,
      lastReinforcedAt: nowIso,
      lastDisputedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      surfacedCount: 0,
      ...(vec ? { embedding: Array.from(vec) } : {}),
    };
    evaluateReflectionLifecycle(rec, Date.parse(nowIso));
    reflections.push(rec);
    created.push(rec);
  }

  // Mark batch facts absorbed and archive old absorbed facts in chronological order (stripping unused embeddings)
  for (const f of batch) f.absorbedBy = batchId;
  const archive = store.getFactsArchive();
  const kept: FactRecord[] = [];
  const toArchive: FactRecord[] = [];
  let absorbedSeen = 0;
  for (let i = facts.length - 1; i >= 0; i--) {
    const f = facts[i]!;
    if (f.absorbedBy && absorbedSeen >= 40) {
      const { embedding: _dropVec, ...stripped } = f;
      toArchive.push({ ...stripped, archived: true });
    } else {
      if (f.absorbedBy) absorbedSeen += 1;
      kept.push(f);
    }
  }
  kept.reverse();
  toArchive.reverse();
  if (toArchive.length > 0) archive.push(...toArchive);
  facts.splice(0, facts.length, ...kept);

  store.saveFacts(undefined, { archiveChanged: toArchive.length > 0 });
  store.saveReflections(`Synthesize ${created.length} memory reflections`);
  store.saveCursors({ ...store.getCursors(), lastSynthesisAt: nowIso });
  return created;
}

/** Promotes backed confirmed reflections that crossed threshold into durable Persona (or queues contradiction). */
export async function runPersonaPromotion(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  signal?: AbortSignal,
  nowIso = new Date().toISOString(),
): Promise<number> {
  const cfg = store.getConfig();
  if (!cfg.enabled || signal?.aborted) return 0;

  const nowMs = Date.parse(nowIso);
  const eligible = store.getReflections().filter((r) => {
    const { readyToPromote } = evaluateReflectionLifecycle(r, nowMs);
    return readyToPromote && hasUserBacking(r);
  });
  if (eligible.length === 0) return 0;

  const persona = store.getPersona();
  const contradictions = store.getContradictions();
  let promotedCount = 0;
  let reflectionsMutated = false;

  for (const ref of eligible.slice(0, 3)) {
    if (signal?.aborted) break;
    if (ref.permanentlySuppressed || ref.status !== 'confirmed') continue;
    const existingSameEntity = persona.filter((p) => !p.archived && !p.permanentlySuppressed && p.entity === ref.entity);

    if (!cfg.powerfulMemory || existingSameEntity.length === 0) {
      persona.push({
        id: `p_${randomUUID().slice(0, 8)}`,
        entity: ref.entity,
        text: ref.text,
        reinforcement: ref.reinforcement,
        disputation: ref.disputation,
        lastReinforcedAt: nowIso,
        lastDisputedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        versionHistory: [],
        mentionCount: 0,
        ...(ref.embedding ? { embedding: ref.embedding } : {}),
      });
      ref.status = 'promoted';
      ref.updatedAt = nowIso;
      promotedCount += 1;
      reflectionsMutated = true;
      continue;
    }

    const decision = await client.chatJson<{
      action?: 'create' | 'merge' | 'contradiction' | 'reject';
      targetId?: string;
      mergedText?: string;
      reason?: string;
    }>({
      tier: 'memory',
      messages: [
        {
          role: 'system',
          content: [
            '你是长期人格记忆升格决策器。决定是否将已确认反思写入长期 Persona，返回 JSON：',
            '{"action":"create|merge|contradiction|reject","targetId":"旧条目id或空","mergedText":"合并后的精炼文本","reason":"简短原因"}',
            '规则：与已有条目同主题可细化则 merge；与已有条目明显矛盾则 contradiction；信息量不足则 reject；全新维度则 create。禁止绝对化措辞。',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `待升格反思（${ref.entity}）：${ref.text}\n\n现有同类别长期记忆：\n${existingSameEntity.map((p) => `- ${p.id}: ${p.text}`).join('\n')}`,
        },
      ],
      maxCompletionTokens: 280,
      timeoutMs: 20_000,
      signal,
    });

    // Re-check abort & suppression after async LLM call; do NOT default failed LLM calls to destructive create
    if (signal?.aborted || !decision?.action || ref.permanentlySuppressed || ref.status !== 'confirmed') continue;
    const action = decision.action;
    if (action === 'reject') {
      ref.status = 'archived';
      ref.updatedAt = nowIso;
      reflectionsMutated = true;
      continue;
    }
    if (action === 'contradiction' && decision.targetId) {
      const target = existingSameEntity.find((p) => p.id === decision.targetId && !p.permanentlySuppressed && !p.archived);
      if (target) {
        contradictions.push({
          id: `c_${randomUUID().slice(0, 8)}`,
          candidateText: ref.text,
          existingEntryId: target.id,
          existingText: target.text,
          entity: ref.entity,
          reason: typeof decision.reason === 'string' ? decision.reason : '与现有长期记忆存在冲突',
          createdAt: nowIso,
        });
        ref.status = 'archived';
        ref.updatedAt = nowIso;
        reflectionsMutated = true;
        store.saveContradictions('Queue persona memory contradiction');
        continue;
      }
    }
    if (action === 'merge' && decision.targetId) {
      const target = existingSameEntity.find((p) => p.id === decision.targetId && !p.permanentlySuppressed && !p.protected && !p.archived);
      if (target) {
        const nextText = typeof decision.mergedText === 'string' && decision.mergedText.trim()
          ? truncateToTokens(decision.mergedText.trim(), 120)
          : ref.text;
        target.versionHistory.push({ text: target.text, replacedAt: nowIso, reason: decision.reason });
        if (target.versionHistory.length > 8) target.versionHistory.splice(0, target.versionHistory.length - 8);
        target.text = nextText;
        delete target.embedding; // Clear stale pre-merge vector
        applyReinforcement(target, 0.8, nowIso);
        target.updatedAt = nowIso;
        ref.status = 'promoted';
        ref.updatedAt = nowIso;
        promotedCount += 1;
        reflectionsMutated = true;
        continue;
      }
    }
    if (action === 'create') {
      persona.push({
        id: `p_${randomUUID().slice(0, 8)}`,
        entity: ref.entity,
        text: ref.text,
        reinforcement: ref.reinforcement,
        disputation: ref.disputation,
        lastReinforcedAt: nowIso,
        lastDisputedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        versionHistory: [],
        mentionCount: 0,
        ...(ref.embedding ? { embedding: ref.embedding } : {}),
      });
      ref.status = 'promoted';
      ref.updatedAt = nowIso;
      promotedCount += 1;
      reflectionsMutated = true;
    }
  }

  if (reflectionsMutated) store.saveReflections();
  if (promotedCount > 0) store.savePersona(`Promote ${promotedCount} reflections into persona`);
  return promotedCount;
}
