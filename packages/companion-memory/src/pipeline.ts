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
import { dotProduct, estimateTokens, truncateToTokens, type AuxiliaryModelClient } from 'companion-runtime';
import { scoreBm25 } from './bm25.ts';
import {
  applyDisputation,
  applyReinforcement,
  CONFIRM_SCORE_THRESHOLD,
  DENY_SCORE_THRESHOLD,
  evaluateEvidence,
  evaluateReflectionLifecycle,
  hasUserBacking,
  shouldArchivePersona,
} from './evidence.ts';
import { retirementBlocksRestatement } from './introspection.ts';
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

/** Extracts atomic facts and optional pinned facts from the oldest unextracted window containing at least one user turn. */
export async function runStage1Extraction(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  constitutionText: string,
  signal?: AbortSignal,
  nowIso = new Date().toISOString(),
): Promise<{ addedFacts: FactRecord[]; pinnedChanged: boolean; stage2EvaluatedUserSeqs: number[] }> {
  const cfg = store.getConfig();
  if (!cfg.enabled || signal?.aborted) return { addedFacts: [], pinnedChanged: false, stage2EvaluatedUserSeqs: [] };

  const cursors = store.getCursors();
  const journal = store.getJournal();
  // Monotonic `seq` slicing: completely immune to 2000-row ring-buffer trims & concurrent appends
  const rawSlice = journal.filter((r) => r.seq > cursors.lastExtractedSeq);
  if (rawSlice.length === 0) return { addedFacts: [], pinnedChanged: false, stage2EvaluatedUserSeqs: [] };
  const lastRawSeq = rawSlice[rawSlice.length - 1]!.seq;

  // Participation gate: require at least one engaged user turn in the window; once confirmed,
  // keep ALL engaged rows (both leading assistant replies from the prior turn and trailing replies)
  // so no engaged assistant promise is ever dropped across batch boundaries!
  const firstUser = rawSlice.findIndex((r) => r.role === 'user' && r.engaged);
  if (firstUser < 0) {
    // Only advance past unengaged rows; preserve engaged assistant replies waiting for the next user turn
    if (rawSlice.every((r) => !r.engaged)) {
      const fresh = store.getCursors();
      store.saveCursors({ ...fresh, lastExtractedSeq: Math.max(fresh.lastExtractedSeq, lastRawSeq) });
    }
    return { addedFacts: [], pinnedChanged: false, stage2EvaluatedUserSeqs: [] };
  }
  const engagedRows = rawSlice.filter((r) => r.engaged);
  let batch = buildTranscriptBatch(engagedRows);
  if (!batch.includedRows.some((r) => r.role === 'user')) {
    const firstEngagedUser = engagedRows.findIndex((r) => r.role === 'user');
    batch = buildTranscriptBatch(engagedRows.slice(Math.max(0, firstEngagedUser)));
  }
  const includedRows = batch.includedRows;
  if (includedRows.length === 0) return { addedFacts: [], pinnedChanged: false, stage2EvaluatedUserSeqs: [] };

  const lastIncludedSeq = includedRows[includedRows.length - 1]!.seq;
  const allEngagedIncluded = lastIncludedSeq === engagedRows[engagedRows.length - 1]!.seq;
  const advanceSeq = allEngagedIncluded ? lastRawSeq : lastIncludedSeq;
  const includedUserRows = includedRows.filter((r) => r.role === 'user' && !r.source?.startsWith('desktop-context.habit:'));
  const processedUserTurns = includedUserRows.length;

  const transcript = batch.transcript;
  const systemPrompt = [
    '你是一个冷静克制的长期记忆提取器。请从下面这段对话中提取值得长期记住的原子事实（facts），严格返回 JSON：',
    '{"facts":[{"text":"简明具体的单条事实","source":"user|ai_disclosure","importance":1-5,"eventTime":"YYYY-MM-DD或null","pin":null或{"category":"explicit|plan|health_safety|identity|promise","lifetimeDays":3|14|90|365}}]}',
    '规则：',
    '1. 对方亲口说出的偏好、经历、计划、边界，以及 [YYYY-MM-DD 桌面行为摘要] 中的客观日常作息与常用软件规律标 source="user"；AI 自己随口说的话标 source="ai_disclosure"。',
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
    slot: 'memory.synthesis',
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
    return { addedFacts: [], pinnedChanged: false, stage2EvaluatedUserSeqs: [] };
  }

  const existingFacts = store.getFacts();
  const addedFacts: FactRecord[] = [];
  let pinnedChanged = false;

  // Optionally batch-embed new candidate fact texts when remote embedding API is enabled
  const rawTexts = parsed.facts
    .map((f) => (typeof f?.text === 'string' ? f.text.trim() : ''))
    .filter((t) => t.length >= 2);
  const vecs = rawTexts.length > 0 && client.hasSlot('memory.embedding')
    ? await client.embed({ texts: rawTexts, timeoutMs: 8_000, signal })
    : null;
  if (signal?.aborted) return { addedFacts: [], pinnedChanged: false, stage2EvaluatedUserSeqs: [] };
  let vecIdx = 0;

  const stagedFacts: FactRecord[] = [];
  const reconfirmedUserFacts: FactRecord[] = [];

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

    // Deduplication against both persisted active facts and newly staged facts in this batch
    const poolForDup = [...existingFacts, ...stagedFacts];
    const norm = normalizeText(text);
    const isExactDup = poolForDup.some((f) => !f.archived && normalizeText(f.text) === norm);
    const isVecDup = !!vec && poolForDup.some((f) => !f.archived && f.embedding?.length === vec.length && dotProduct(vec, new Float32Array(f.embedding)) >= 0.92);
    const isBm25Dup = !isExactDup && !isVecDup && poolForDup.length > 0 && (() => {
      const top = scoreBm25(text, poolForDup.filter((f) => !f.archived))[0];
      return !!top && (top.coverage ?? 0) >= 0.92 && Math.abs(text.length - (poolForDup.find((f) => f.id === top.id)?.text.length ?? 0)) <= 4;
    })();

    const rec: FactRecord = {
      id: `f_${randomUUID().slice(0, 8)}`,
      text,
      source,
      importance,
      ...(eventTime ? { eventTime } : {}),
      createdAt: nowIso,
      ...(vec ? { embedding: Array.from(vec) } : {}),
    };
    if (!isExactDup && !isVecDup && !isBm25Dup) {
      stagedFacts.push(rec);
    } else if (source === 'user') {
      // Preserve reconfirmed user utterances so Stage 2 can still reinforce existing reflections/persona!
      reconfirmedUserFacts.push(rec);
    }

    // Pinned fact arbitration (forbid AI self-disclosures from pinning non-promise categories)
    if (item.pin && typeof item.pin === 'object') {
      const cat = item.pin.category as PinnedCategory;
      const days = Number(item.pin.lifetimeDays) as PinnedLifetimeDays;
      const allowedSource = source === 'user' || cat === 'promise';
      if (allowedSource && VALID_PIN_CATEGORIES.has(cat) && VALID_PIN_LIFETIMES.has(days)) {
        const changed = await arbitratePinnedFact(store, client, text, cat, days, constitutionText, nowIso, signal);
        if (changed) pinnedChanged = true;
      }
    }
  }

  if (signal?.aborted) return { addedFacts: [], pinnedChanged, stage2EvaluatedUserSeqs: [] };
  if (stagedFacts.length > 0) {
    existingFacts.push(...stagedFacts);
    addedFacts.push(...stagedFacts);
    store.saveFacts(`Extract ${addedFacts.length} memory facts`);
  }
  // Advance cursor strictly to the last row actually included in this batch so backlogs drain incrementally without skipping rows
  const freshCursors = store.getCursors();
  store.saveCursors({
    ...freshCursors,
    lastExtractedSeq: Math.max(freshCursors.lastExtractedSeq, advanceSeq),
    pendingUserTurns: Math.max(0, freshCursors.pendingUserTurns - processedUserTurns),
  });

  // Stage 2: map both newly added AND reconfirmed user facts to evidence signals on existing reflections/persona
  const stage2UserFacts = [...addedFacts.filter((f) => f.source === 'user'), ...reconfirmedUserFacts];
  let stage2EvaluatedUserSeqs: number[] = [];
  if (!signal?.aborted && cfg.powerfulMemory && stage2UserFacts.length > 0) {
    await runStage2EvidenceSignals(store, client, stage2UserFacts, nowIso, signal);
    stage2EvaluatedUserSeqs = includedUserRows.map((r) => r.seq);
  }

  return { addedFacts, pinnedChanged, stage2EvaluatedUserSeqs };
}

function buildTranscriptBatch(rows: readonly JournalRow[]): { transcript: string; includedRows: JournalRow[] } {
  const cap = Math.min(rows.length, 40);
  const lines: string[] = [];
  const includedRows: JournalRow[] = [];
  let usedTokens = 0;
  for (let i = 0; i < cap; i++) {
    const r = rows[i]!;
    const who = r.role === 'user' ? '对方' : '我';
    const line = `[${r.ts.slice(0, 16)}] ${who}: ${truncateToTokens(r.text, 160)}`;
    const cost = estimateTokens(line) + 1;
    if (includedRows.length > 0 && usedTokens + cost > 2600) break;
    lines.push(line);
    includedRows.push(r);
    usedTokens += cost;
  }
  return { transcript: truncateToTokens(lines.join('\n'), 2600), includedRows };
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
  const nowMs = Date.parse(nowIso) || Date.now();
  const pinned = store.getPinned();
  const live = store.getLivePinned(nowMs);

  if (live.length === 0 && !constitutionText.trim()) {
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
    store.savePinned(`Pin memory fact (${category})`, nowMs);
    return true;
  }

  // Snapshot revisions before async LLM call (optimistic concurrency guard)
  const revSnapshot = new Map(live.map((p) => [p.id, p.rev]));
  const existingLines = live.length > 0
    ? live.map((p) => `- ${p.id} [${p.category}]: ${p.text}`).join('\n')
    : '（当前为空）';
  const decision = await client.chatJson<{
    action?: 'add' | 'replace' | 'renew' | 'remove' | 'reject';
    targetId?: string;
    newText?: string;
  }>({
    slot: 'memory.synthesis',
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
    store.savePinned(`Arbitrate pinned fact (${action})`, nowMs);
    return true;
  }

  // Only explicit `add` inserts a new pinned item — unknown actions never fall through into duplicates
  if (action !== 'add') return false;

  // Re-read fresh live pinned list after async LLM call before enforcing the 20-item cap
  const freshLive = store.getLivePinned(nowMs);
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
  store.savePinned(`Pin memory fact (${category})`, nowMs);
  return true;
}

/** Ranks active reflections & non-protected persona entries against query facts using BM25 + optional cosine similarity. */
function rankEvidenceCandidates(
  queryText: string,
  queryVecs: readonly Float32Array[],
  allCandidates: ReadonlyArray<{ id: string; kind: 'reflection' | 'persona'; text: string; embedding?: number[] }>,
  limit = 30,
): Array<{ id: string; kind: 'reflection' | 'persona'; text: string }> {
  if (allCandidates.length <= limit) return allCandidates.map(({ id, kind, text }) => ({ id, kind, text }));
  const bm = new Map(scoreBm25(queryText, allCandidates).map((x) => [x.id, x.score]));
  const scored = allCandidates.map((c) => {
    let score = bm.get(c.id) ?? 0;
    if (queryVecs.length > 0 && c.embedding?.length) {
      const cVec = new Float32Array(c.embedding);
      let bestSim = 0;
      for (const qv of queryVecs) {
        if (qv.length === cVec.length) {
          const sim = dotProduct(qv, cVec);
          if (sim > bestSim) bestSim = sim;
        }
      }
      if (bestSim >= 0.35) score += bestSim * 6;
    }
    return { item: c, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => ({ id: s.item.id, kind: s.item.kind, text: s.item.text }));
}

/** Stage 2: checks newly extracted user facts against BM25+vector coarse-ranked active reflections & non-protected persona. */
async function runStage2EvidenceSignals(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  userFacts: readonly FactRecord[],
  nowIso: string,
  signal?: AbortSignal,
): Promise<void> {
  const activeRefs = store.getReflections().filter((r) => !r.permanentlySuppressed && (r.status === 'pending' || r.status === 'confirmed'));
  const activePersona = store.getPersona().filter((p) => !p.archived && !p.permanentlySuppressed && !p.protected);
  const allCandidates = [
    ...activeRefs.map((r) => ({ id: r.id, kind: 'reflection' as const, text: r.text, embedding: r.embedding })),
    ...activePersona.map((p) => ({ id: p.id, kind: 'persona' as const, text: p.text, embedding: p.embedding })),
  ];
  if (allCandidates.length === 0) return;

  const queryText = userFacts.map((f) => f.text).join(' ');
  const queryVecs = userFacts
    .filter((f) => f.embedding && f.embedding.length > 0)
    .map((f) => new Float32Array(f.embedding!));
  const candidates = rankEvidenceCandidates(queryText, queryVecs, allCandidates, 30);

  const parsed = await client.chatJson<{
    signals?: Array<{ id?: string; relation?: 'reinforce' | 'dispute' }>;
  }>({
    slot: 'memory.check',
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

  const nowMs = Date.parse(nowIso) || Date.now();
  const seenIds = new Set<string>();
  for (const sig of parsed.signals) {
    if (!sig?.id || (sig.relation !== 'reinforce' && sig.relation !== 'dispute')) continue;
    if (seenIds.has(sig.id)) continue;
    seenIds.add(sig.id);
    const ref = activeRefs.find((r) => r.id === sig.id);
    if (ref && !ref.permanentlySuppressed && ref.status !== 'archived' && ref.status !== 'promoted') {
      if (sig.relation === 'reinforce') {
        applyReinforcement(ref, 0.7, nowIso);
        ref.userBackedSignals += 1;
      } else {
        applyDisputation(ref, 1.0, nowIso);
      }
      ref.updatedAt = nowIso;
      evaluateReflectionLifecycle(ref, nowMs);
      refChanged = true;
      continue;
    }
    const per = activePersona.find((p) => p.id === sig.id);
    if (per && !per.permanentlySuppressed && !per.protected && !per.archived) {
      if (sig.relation === 'reinforce') applyReinforcement(per, 0.5, nowIso);
      else applyDisputation(per, 1.0, nowIso);
      per.updatedAt = nowIso;
      if (shouldArchivePersona(per, nowMs)) per.archived = true;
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
  // Crash-recovery idempotency: if reflections already recorded `batchId` before facts were marked absorbed, finish marking them to break deadlock
  if (store.getReflections().some((r) => r.batchId === batchId)) {
    for (const f of batch) f.absorbedBy = batchId;
    store.saveFacts();
    return [];
  }

  const factLines = batch.map((f) => `- ${f.id} [${f.source === 'user' ? '对方说' : 'AI自述'}]: ${f.text}`).join('\n');
  const parsed = await client.chatJson<{
    reflections?: Array<{
      text?: unknown;
      entity?: unknown;
      based_on?: unknown;
    }>;
  }>({
    slot: 'memory.synthesis',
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
  const nowMs = Date.parse(nowIso) || Date.now();

  const candidateTexts = parsed.reflections
    .slice(0, 3)
    .map((r) => (typeof r?.text === 'string' ? truncateToTokens(r.text.trim(), 120) : ''))
    .filter((t) => t.length >= 4);
  const vecs = candidateTexts.length > 0 && client.hasSlot('memory.embedding')
    ? await client.embed({ texts: candidateTexts, timeoutMs: 8_000, signal })
    : null;
  if (signal?.aborted) return [];
  const reflections = store.getReflections();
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
    // Restatement guard: if this reflection restates a permanently retired wording-defect entry, store pre-suppressed
    const retiredBlockers = [
      ...store.getReflections().filter((r) => r.permanentlySuppressed && retirementBlocksRestatement(r.suppressionMeta)),
      ...store.getPersona().filter((p) => p.permanentlySuppressed && retirementBlocksRestatement(p.suppressionMeta)),
    ];
    const normCand = normalizeText(text);
    const restatedBlocker = retiredBlockers.find((b) => {
      if (normalizeText(b.text) === normCand) return true;
      const top = scoreBm25(text, [{ id: b.id, text: b.text }])[0];
      return !!top && (top.coverage ?? 0) >= 0.85 && (top.matchedCount ?? 0) >= 3;
    });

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
      ...(restatedBlocker ? {
        permanentlySuppressed: true,
        suppressionMeta: { at: nowIso, reason: '复述了先前已永久压制的空泛/冗余表述', restates: restatedBlocker.id },
      } : {}),
      ...(vec ? { embedding: Array.from(vec) } : {}),
    };
    evaluateReflectionLifecycle(rec, nowMs);
    reflections.push(rec);
    if (!restatedBlocker) created.push(rec);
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

  // Persist reflections BEFORE facts so crash-recovery idempotency (batchId check) holds across partial crashes
  store.saveReflections(`Synthesize ${created.length} memory reflections`);
  store.saveFacts(undefined, { archiveChanged: toArchive.length > 0 });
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

  const nowMs = Date.parse(nowIso) || Date.now();
  // When `powerfulMemory` (Stage 2) is off, allow age-based fallback promotion so confirmed user-backed reflections don't deadlock!
  const allowAgeFallback = !cfg.powerfulMemory;
  const eligible = store.getReflections().filter((r) => {
    const { readyToPromote } = evaluateReflectionLifecycle(r, nowMs, allowAgeFallback);
    return readyToPromote && hasUserBacking(r);
  });
  if (eligible.length === 0) return 0;

  const cursors0 = store.getCursors();
  const skippedPromoSet = new Set(cursors0.skippedPromotionIds ?? []);
  const persona = store.getPersona();
  const contradictions = store.getContradictions();
  let promotedCount = 0;
  let reflectionsMutated = false;
  let skippedMutated = false;

  for (const ref of eligible.filter((r) => !skippedPromoSet.has(r.id)).slice(0, 3)) {
    if (signal?.aborted) break;
    if (ref.permanentlySuppressed || ref.status !== 'confirmed') continue;
    const existingSameEntity = persona.filter((p) => !p.archived && !p.permanentlySuppressed && p.entity === ref.entity);

    if (!cfg.powerfulMemory || existingSameEntity.length === 0) {
      const decayed = evaluateEvidence(ref, nowMs);
      persona.push({
        id: `p_${randomUUID().slice(0, 8)}`,
        entity: ref.entity,
        text: ref.text,
        reinforcement: decayed.effectiveReinforcement,
        disputation: decayed.effectiveDisputation,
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
      slot: 'memory.synthesis',
      messages: [
        {
          role: 'system',
          content: [
            '你是长期人格记忆升格决策器。决定是否将已确认反思写入长期 Persona，返回 JSON：',
            '{"action":"create|merge|contradiction|reject","targetId":"旧条目id或空","mergedText":"合并后的精炼文本","reason":"简短原因"}',
            '规则：与已有可编辑条目同主题可细化则 merge；标有 [只读不可合并] 的条目禁止 merge（若冲突请选 contradiction，若补充新维度请选 create，若重复请选 reject）；与已有条目明显矛盾则 contradiction；信息量不足则 reject；全新维度则 create。禁止绝对化措辞。',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `待升格反思（${ref.entity}）：${ref.text}\n\n现有同类别长期记忆：\n${existingSameEntity.map((p) => `- ${p.id}${p.protected ? ' [只读不可合并]' : ''}: ${p.text}`).join('\n')}`,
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
      const decayed = evaluateEvidence(ref, nowMs);
      persona.push({
        id: `p_${randomUUID().slice(0, 8)}`,
        entity: ref.entity,
        text: ref.text,
        reinforcement: decayed.effectiveReinforcement,
        disputation: decayed.effectiveDisputation,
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
    // Unresolvable LLM decision (e.g. merged into protected or hallucinated targetId): skip future retries so it doesn't starve the 3-slot queue
    skippedPromoSet.add(ref.id);
    skippedMutated = true;
  }

  if (skippedMutated) {
    const cur = store.getCursors();
    store.saveCursors({ ...cur, skippedPromotionIds: [...skippedPromoSet].slice(-100) });
  }
  if (reflectionsMutated && promotedCount > 0) {
    store.saveReflections(undefined, { project: false });
    store.savePersona(`Promote ${promotedCount} reflections into persona`);
  } else if (reflectionsMutated) {
    store.saveReflections();
  } else if (promotedCount > 0) {
    store.savePersona(`Promote ${promotedCount} reflections into persona`);
  }
  return promotedCount;
}

const NEGATIVE_REBUTTAL_CUE_RE = /(?:不是|不对|搞错了|记错了|不喜欢|讨厌|不爱|早就没|早就不|不再|改了|其实我|我从不|不喝|不吃|别再|don'?t\s+like|hate|stopped|no\s+longer|actually\s+i|not\s+anymore)/i;
export const REBUTTAL_SCAN_INTERVAL_MS = 6 * 3600_000;

/**
 * Periodic rebuttal & negative-keyword scan:
 * Scans recent engaged user utterances containing negation/correction cues against BM25+vector
 * top-15 reflections & non-protected persona entries, applying `dispute` signals on direct contradictions.
 */
export async function runPeriodicRebuttalScan(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  signal?: AbortSignal,
  nowIso = new Date().toISOString(),
  opts?: { excludeSeqs?: ReadonlySet<number> },
): Promise<number> {
  const cfg = store.getConfig();
  if (!cfg.enabled || !cfg.powerfulMemory || signal?.aborted) return 0;

  const nowMs = Date.parse(nowIso) || Date.now();
  const lastScanMs = store.getCursors().lastRebuttalScanAt ? (Date.parse(store.getCursors().lastRebuttalScanAt!) || 0) : 0;
  const sinceMs = Math.max(lastScanMs, nowMs - 48 * 3600_000);
  const excludeSeqs = opts?.excludeSeqs;

  const cueTurns = store.getJournal().filter((r) => {
    if (r.role !== 'user' || !r.engaged) return false;
    if (excludeSeqs?.has(r.seq)) return false;
    const t = Date.parse(r.ts) || 0;
    return t > sinceMs && NEGATIVE_REBUTTAL_CUE_RE.test(r.text);
  }).slice(-12);

  if (cueTurns.length === 0) {
    store.saveCursors({ ...store.getCursors(), lastRebuttalScanAt: nowIso });
    return 0;
  }

  const activeRefs = store.getReflections().filter((r) => !r.permanentlySuppressed && (r.status === 'pending' || r.status === 'confirmed'));
  const activePersona = store.getPersona().filter((p) => !p.archived && !p.permanentlySuppressed && !p.protected);
  const allCandidates = [
    ...activeRefs.map((r) => ({ id: r.id, kind: 'reflection' as const, text: r.text, embedding: r.embedding })),
    ...activePersona.map((p) => ({ id: p.id, kind: 'persona' as const, text: p.text, embedding: p.embedding })),
  ];
  if (allCandidates.length === 0) {
    store.saveCursors({ ...store.getCursors(), lastRebuttalScanAt: nowIso });
    return 0;
  }

  const cueText = cueTurns.map((t) => t.text).join(' ');
  const cueVecs = client.hasSlot('memory.embedding')
    ? await client.embed({ texts: [truncateToTokens(cueText, 400)], timeoutMs: 6_000, signal }).catch(() => null)
    : null;
  if (signal?.aborted) return 0;
  const queryVecs: Float32Array[] = cueVecs?.[0] ? [cueVecs[0]] : [];
  const candidates = rankEvidenceCandidates(cueText, queryVecs, allCandidates, 15);

  const parsed = await client.chatJson<{ disputedIds?: string[] }>({
    slot: 'memory.check',
    messages: [
      {
        role: 'system',
        content: [
          '你是记忆反驳校验器。检查用户近期带有纠正/否定意味的发言，是否直接推翻或反驳了下方某条旧记忆。',
          '只输出确定被反驳的条目 ID；没有明确反驳返回 {"disputedIds":[]}。',
          '返回 JSON：{"disputedIds":["id1"]}',
        ].join('\n'),
      },
      {
        role: 'user',
        content: `用户近期纠正/否定发言：\n${cueTurns.map((t) => `- ${truncateToTokens(t.text, 120)}`).join('\n')}\n\n待核验旧记忆：\n${candidates.map((c) => `- ${c.id}: ${c.text}`).join('\n')}`,
      },
    ],
    maxCompletionTokens: 200,
    timeoutMs: 15_000,
    signal,
  });

  // Do NOT advance `lastRebuttalScanAt` when the LLM call fails or returns invalid JSON, so user rebuttals are never permanently lost!
  if (signal?.aborted || !parsed || !Array.isArray(parsed.disputedIds)) return 0;
  let disputedCount = 0;
  let refChanged = false;
  let personaChanged = false;

  if (Array.isArray(parsed?.disputedIds)) {
    const validIds = new Set(candidates.map((c) => c.id));
    for (const id of new Set(parsed.disputedIds)) {
      if (typeof id !== 'string' || !validIds.has(id)) continue;
      const ref = activeRefs.find((r) => r.id === id);
      if (ref && !ref.permanentlySuppressed && ref.status !== 'archived' && ref.status !== 'promoted') {
        applyDisputation(ref, 1.2, nowIso);
        ref.updatedAt = nowIso;
        evaluateReflectionLifecycle(ref, nowMs);
        refChanged = true;
        disputedCount += 1;
        continue;
      }
      const per = activePersona.find((p) => p.id === id);
      if (per && !per.permanentlySuppressed && !per.protected && !per.archived) {
        applyDisputation(per, 1.2, nowIso);
        per.updatedAt = nowIso;
        if (shouldArchivePersona(per, nowMs)) per.archived = true;
        personaChanged = true;
        disputedCount += 1;
      }
    }
  }

  if (refChanged) store.saveReflections('Periodic rebuttal scan updated reflections');
  if (personaChanged) store.savePersona('Periodic rebuttal scan updated persona');
  store.saveCursors({ ...store.getCursors(), lastRebuttalScanAt: nowIso });
  return disputedCount;
}

/**
 * Consolidates overlapping active reflections within the same entity (`supersedes` / `supersededBy`),
 * keeping the reflection list crisp and populating reflection `priorLines` for recall.
 */
export async function runReflectionRefine(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  signal?: AbortSignal,
  nowIso = new Date().toISOString(),
): Promise<number> {
  const cfg = store.getConfig();
  if (!cfg.enabled || !cfg.powerfulMemory || signal?.aborted) return 0;

  const rejectedPairs = new Set(store.getCursors().rejectedRefinePairs ?? []);
  let rejectedMutated = false;
  let mergedCount = 0;
  for (const entity of ['partner', 'relationship', 'self'] as const) {
    if (signal?.aborted) break;
    const active = store.getReflections().filter(
      (r) => !r.permanentlySuppressed && r.entity === entity && (r.status === 'pending' || r.status === 'confirmed'),
    );
    if (active.length < 4) continue;

    // Find first non-rejected pair with strong BM25 overlap before calling LLM
    let overlapPair: [ReflectionRecord, ReflectionRecord] | null = null;
    for (let i = 0; i < active.length && !overlapPair; i++) {
      const a = active[i]!;
      const rest = active.slice(i + 1).filter((r) => {
        const pairKey = [a.id, r.id].sort().join('|');
        return !rejectedPairs.has(pairKey);
      });
      if (rest.length === 0) continue;
      const top = scoreBm25(a.text, rest)[0];
      if (top && (top.coverage ?? 0) >= 0.5 && (top.matchedCount ?? 0) >= 2) {
        const b = rest.find((r) => r.id === top.id);
        if (b) overlapPair = [a, b];
      }
    }
    if (!overlapPair) continue;

    const [older, newer] = Date.parse(overlapPair[0].createdAt) <= Date.parse(overlapPair[1].createdAt)
      ? overlapPair
      : [overlapPair[1], overlapPair[0]];
    const pairKey = [older.id, newer.id].sort().join('|');

    const parsed = await client.chatJson<{ shouldMerge?: boolean; refinedText?: string }>({
      slot: 'memory.synthesis',
      messages: [
        {
          role: 'system',
          content: [
            '判断两条同类别反思是否在说同一主题、可以精炼合并为更准确的一条。',
            '返回 JSON：{"shouldMerge":true|false,"refinedText":"合并后的精炼观察"}',
          ].join('\n'),
        },
        { role: 'user', content: `旧观察：${older.text}\n新观察：${newer.text}` },
      ],
      maxCompletionTokens: 200,
      timeoutMs: 15_000,
      signal,
    });

    if (signal?.aborted || !parsed) continue;
    if (parsed.shouldMerge === false) {
      rejectedPairs.add(pairKey);
      rejectedMutated = true;
      continue;
    }
    if (!parsed.shouldMerge) continue;
    const refinedText = typeof parsed.refinedText === 'string' ? truncateToTokens(parsed.refinedText.trim(), 120) : '';
    if (refinedText.length < 4) continue;

    // Preserve older as superseded lineage (`supersedes` / `supersededBy`), carry over confirmation & disputation
    const wasConfirmed = older.status === 'confirmed' || newer.status === 'confirmed';
    older.status = 'archived';
    older.supersededBy = newer.id;
    older.updatedAt = nowIso;

    const nowMs = Date.parse(nowIso) || Date.now();
    const olderEv = evaluateEvidence(older, nowMs);
    const newerEv = evaluateEvidence(newer, nowMs);
    newer.text = refinedText;
    newer.supersedes = [...new Set([...(newer.supersedes ?? []), older.id])];
    newer.sourceFactIds = [...new Set([...newer.sourceFactIds, ...older.sourceFactIds])];
    newer.userFactCount = Math.max(newer.userFactCount, older.userFactCount);
    newer.userBackedSignals += older.userBackedSignals;
    const reinforceDelta = Math.max(
      Math.min(0.6, olderEv.effectiveReinforcement * 0.4),
      olderEv.effectiveReinforcement - newerEv.effectiveReinforcement,
    );
    if (reinforceDelta > 0) {
      applyReinforcement(newer, reinforceDelta, nowIso);
    }
    if (olderEv.effectiveDisputation > 0.05) {
      applyDisputation(newer, olderEv.effectiveDisputation, nowIso);
    }
    delete newer.embedding;
    newer.updatedAt = nowIso;
    evaluateReflectionLifecycle(newer, nowMs);
    if (wasConfirmed && newer.status === 'pending' && hasUserBacking(newer)) {
      const mergedEv = evaluateEvidence(newer, nowMs);
      if (mergedEv.netScore > DENY_SCORE_THRESHOLD) {
        const needed = Math.max(0, CONFIRM_SCORE_THRESHOLD - mergedEv.netScore);
        if (needed > 0) applyReinforcement(newer, needed + 0.01, nowIso);
        evaluateReflectionLifecycle(newer, nowMs);
      }
    }
    mergedCount += 1;
  }

  if (rejectedMutated) {
    const cur = store.getCursors();
    store.saveCursors({ ...cur, rejectedRefinePairs: [...rejectedPairs].slice(-120) });
  }
  if (mergedCount > 0) {
    store.saveReflections(`Refine & merge ${mergedCount} overlapping reflections`);
  }
  return mergedCount;
}

/**
 * Backfills missing embeddings for existing active facts, reflections, and persona entries
 * in small bounded batches (<= 16 per pass) once the user enables a remote Embedding API.
 */
export async function backfillEmbeddings(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  signal?: AbortSignal,
  maxBatch = 16,
): Promise<number> {
  if (!client.hasSlot('memory.embedding') || signal?.aborted) return 0;

  type Target = { kind: 'fact' | 'reflection' | 'persona'; text: string; setVec: (v: number[]) => void };
  const missing: Target[] = [];

  for (const p of store.getPersona()) {
    if (missing.length >= maxBatch) break;
    if (!p.archived && !p.permanentlySuppressed && !p.embedding?.length) {
      missing.push({ kind: 'persona', text: p.text, setVec: (v) => { p.embedding = v; } });
    }
  }
  for (const r of store.getReflections()) {
    if (missing.length >= maxBatch) break;
    if (!r.permanentlySuppressed && r.status !== 'archived' && r.status !== 'denied' && r.status !== 'promoted' && !r.embedding?.length) {
      missing.push({ kind: 'reflection', text: r.text, setVec: (v) => { r.embedding = v; } });
    }
  }
  for (const f of store.getFacts()) {
    if (missing.length >= maxBatch) break;
    if (!f.archived && !f.embedding?.length) {
      missing.push({ kind: 'fact', text: f.text, setVec: (v) => { f.embedding = v; } });
    }
  }

  if (missing.length === 0) return 0;
  const vecs = await client.embed({ texts: missing.map((m) => m.text), timeoutMs: 10_000, signal });
  if (signal?.aborted || !vecs || vecs.length !== missing.length) return 0;

  let factsDirty = false;
  let refsDirty = false;
  let personaDirty = false;
  for (let i = 0; i < missing.length; i++) {
    missing[i]!.setVec(Array.from(vecs[i]!));
    if (missing[i]!.kind === 'fact') factsDirty = true;
    else if (missing[i]!.kind === 'reflection') refsDirty = true;
    else personaDirty = true;
  }

  // Embeddings are not represented in `MEMORY_SNAPSHOT.md`; persist JSON only without triggering Git churn!
  if (factsDirty) store.saveFacts();
  if (refsDirty) store.saveReflections(undefined, { project: false });
  if (personaDirty) store.savePersona(undefined, { project: false });
  return missing.length;
}
