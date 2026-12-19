/**
 * Dual-track hybrid memory recall:
 * 1. Explicit `recallMemory(query?, time?)`: BM25 + optional remote embedding RRF fusion +
 *    natural time-window filtering + prior wording lines (`versionHistory` / `supersedes`).
 * 2. Passive per-turn recall (`passiveTurnRecall`): high-precision silent injection of at most
 *    2 memories NOT already in the system prefix, guarded by 3 high-bar gates (rare term /
 *    BM25+semantic / semantic lead) and an 8-turn cooldown per memory ID.
 */
import { dotProduct, estimateTokens, truncateToTokens, type AuxiliaryModelClient } from 'companion-runtime';
import { matchRareTerms, parseTimeWindow, reciprocalRankFusion, scoreBm25, type RankedItem } from './bm25.ts';
import { evaluateEvidence, hasUserBacking } from './evidence.ts';
import type { MemoryStore } from './store.ts';
import type { MemoryEntity, RecallHit } from './types.ts';

interface PoolDoc {
  id: string;
  tier: RecallHit['tier'];
  entity?: MemoryEntity;
  text: string;
  date?: string;
  tsMs: number;
  embedding?: Float32Array;
  priorLines: string[];
}

function buildPriorLinesFromHistory(history: ReadonlyArray<{ text: string; replacedAt: string }>, maxLines: number): string[] {
  return history
    .slice(-maxLines)
    .reverse()
    .map((h) => `旧说法（${h.replacedAt.slice(0, 10)} 已更新）：${truncateToTokens(h.text, 60)}`);
}

/** Parses `YYYY-MM-DD` in local timezone noon (matching `parseTimeWindow` local day bounds) or full ISO timestamp. */
function parseLocalOrIsoMs(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (ymd) return new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]), 12, 0, 0, 0).getTime();
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function buildCandidatePool(
  store: MemoryStore,
  renderedIds: ReadonlySet<string>,
  nowMs: number,
  maxPriorLines: number,
): PoolDoc[] {
  const docs: PoolDoc[] = [];

  // Overflowed live pinned facts not rendered in system prefix
  for (const pin of store.getLivePinned(nowMs)) {
    if (renderedIds.has(pin.id)) continue;
    docs.push({
      id: pin.id,
      tier: 'pinned',
      text: pin.text,
      date: pin.createdAt.slice(0, 10),
      tsMs: parseLocalOrIsoMs(pin.createdAt, nowMs),
      priorLines: buildPriorLinesFromHistory(pin.history, maxPriorLines),
    });
  }

  // Active facts
  for (const f of store.getFacts()) {
    if (f.archived) continue;
    const date = f.eventTime ?? f.createdAt.slice(0, 10);
    docs.push({
      id: f.id,
      tier: 'fact',
      text: f.text,
      date,
      tsMs: parseLocalOrIsoMs(f.eventTime ?? f.createdAt, nowMs),
      ...(f.embedding?.length ? { embedding: new Float32Array(f.embedding) } : {}),
      priorLines: [],
    });
  }

  // Archived facts (keyword-searchable; no vector cost)
  for (const f of store.getFactsArchive()) {
    const date = f.eventTime ?? f.createdAt.slice(0, 10);
    docs.push({
      id: f.id,
      tier: 'fact_archive',
      text: f.text,
      date,
      tsMs: parseLocalOrIsoMs(f.eventTime ?? f.createdAt, nowMs),
      priorLines: [],
    });
  }

  // Reflections not already rendered, not promoted/denied/suppressed/archived, and backed if pending
  const refById = new Map(store.getReflections().map((r) => [r.id, r]));
  for (const r of store.getReflections()) {
    if (renderedIds.has(r.id)) continue;
    if (r.permanentlySuppressed || r.status === 'promoted' || r.status === 'denied' || r.status === 'archived') continue;
    if (r.status === 'pending' && !hasUserBacking(r)) continue;
    if (evaluateEvidence(r, nowMs).netScore < 0) continue;
    const priorLines: string[] = [];
    if (r.supersedes?.length) {
      for (const oldId of r.supersedes.slice(-maxPriorLines)) {
        const old = refById.get(oldId);
        if (old && !old.permanentlySuppressed) {
          priorLines.push(`旧印象（${old.updatedAt.slice(0, 10)} 已替换）：${truncateToTokens(old.text, 60)}`);
        }
      }
    }
    docs.push({
      id: r.id,
      tier: 'reflection',
      entity: r.entity,
      text: r.text,
      date: r.updatedAt.slice(0, 10),
      tsMs: parseLocalOrIsoMs(r.updatedAt, nowMs),
      ...(r.embedding?.length ? { embedding: new Float32Array(r.embedding) } : {}),
      priorLines,
    });
  }

  // Persona entries left out of rendered prefix budget
  for (const p of store.getPersona()) {
    if (renderedIds.has(p.id)) continue;
    if (p.archived || p.permanentlySuppressed) continue;
    if (evaluateEvidence(p, nowMs).netScore < 0) continue;
    docs.push({
      id: p.id,
      tier: 'persona',
      entity: p.entity,
      text: p.text,
      date: p.updatedAt.slice(0, 10),
      tsMs: parseLocalOrIsoMs(p.updatedAt, nowMs),
      ...(p.embedding?.length ? { embedding: new Float32Array(p.embedding) } : {}),
      priorLines: buildPriorLinesFromHistory(p.versionHistory, maxPriorLines),
    });
  }

  return docs;
}

async function computeVectorScores(
  query: string,
  docs: readonly PoolDoc[],
  client: AuxiliaryModelClient | null,
  timeoutMs = 4_000,
  signal?: AbortSignal,
  store?: MemoryStore,
): Promise<Map<string, number>> {
  const scores = new Map<string, number>();
  if (!client || !client.hasSlot('memory.embedding')) return scores;
  const withVecs = docs.filter((d) => d.embedding && d.embedding.length > 0);
  if (withVecs.length === 0) return scores;
  const qVecs = await client.embed({ texts: [query], timeoutMs, signal });
  const qVec = qVecs?.[0];
  if (!qVec) return scores;
  let sawDimMismatch = false;
  for (const d of withVecs) {
    // Skip stale embeddings from a different model/dimension so they fall back cleanly to BM25 instead of storing 0!
    if (d.embedding!.length !== qVec.length) {
      sawDimMismatch = true;
      continue;
    }
    // Store every compatible embedded item's similarity (even <= 0) so `vecMap.has(id)` distinguishes embedded vs un-embedded
    scores.set(d.id, dotProduct(qVec, d.embedding!));
  }
  if (sawDimMismatch && store) {
    store.clearEmbeddingsForDimensionMismatch(qVec.length);
  }
  return scores;
}

export interface ExplicitRecallOptions {
  query?: string;
  time?: string;
  limit?: number;
  nowMs?: number;
}

/** Explicit user/model-invoked hybrid memory recall (`recall_memory` tool). */
export async function recallMemory(
  store: MemoryStore,
  _renderedIds: ReadonlySet<string>,
  client: AuxiliaryModelClient | null,
  opts: ExplicitRecallOptions,
): Promise<{ hits: RecallHit[]; outsideTimeWindow: boolean }> {
  const nowMs = opts.nowMs ?? Date.now();
  const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 8;
  const limit = Math.min(12, Math.max(1, rawLimit));
  // Explicit recall_memory includes active prefix entries too so users/LLM can inspect `priorLines` and time-window queries!
  let pool = buildCandidatePool(store, new Set(), nowMs, 2);
  let outsideTimeWindow = false;

  const win = opts.time ? parseTimeWindow(opts.time, nowMs) : null;
  if (win) {
    const inWindow = pool.filter((d) => d.tsMs >= win.fromMs && d.tsMs <= win.toMs);
    if (inWindow.length > 0) {
      pool = inWindow;
    } else if (!opts.query) {
      // Time-only fallback: nearest entries to the target window midpoint
      const mid = (win.fromMs + win.toMs) / 2;
      outsideTimeWindow = true;
      pool = [...pool]
        .sort((a, b) => Math.abs(a.tsMs - mid) - Math.abs(b.tsMs - mid))
        .slice(0, limit);
    } else {
      return { hits: [], outsideTimeWindow: false };
    }
  }

  const query = opts.query?.trim() ?? '';
  if (!query) {
    const sorted = [...pool].sort((a, b) => b.tsMs - a.tsMs).slice(0, limit);
    return {
      outsideTimeWindow,
      hits: sorted.map((d) => ({ id: d.id, tier: d.tier, entity: d.entity, text: d.text, date: d.date, score: 1, priorLines: d.priorLines })),
    };
  }

  const bm25 = scoreBm25(query, pool).slice(0, limit);
  const vecMap = await computeVectorScores(query, pool, client, 4_000, undefined, store);
  const vecRanked: RankedItem[] = [...vecMap.entries()]
    .filter(([, s]) => s >= 0.32)
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  const fused = vecRanked.length > 0
    ? reciprocalRankFusion([bm25, vecRanked])
    : bm25;

  const byId = new Map(pool.map((d) => [d.id, d]));
  const hits: RecallHit[] = [];
  for (const item of fused.slice(0, limit)) {
    const d = byId.get(item.id);
    if (!d) continue;
    hits.push({ id: d.id, tier: d.tier, entity: d.entity, text: d.text, date: d.date, score: item.score, priorLines: d.priorLines });
  }
  return { hits, outsideTimeWindow };
}

/** Renders explicit recall hits as concise Markdown bullets for the LLM tool receipt. */
export function formatRecallToolOutput(hits: readonly RecallHit[], outsideTimeWindow: boolean): string {
  if (hits.length === 0) return '没有查到相关的历史记忆。';
  const tierLabel: Record<RecallHit['tier'], string> = {
    fact: '事实',
    fact_archive: '归档事实',
    reflection: '反思',
    persona: '长期印象',
    pinned: '常驻事项',
  };
  const lines: string[] = [];
  if (outsideTimeWindow) lines.push('（指定时间段内没有直接记录，以下是最接近该时间的记忆）');
  let budget = 900;
  for (const h of hits) {
    const head = `- [${h.id} | ${tierLabel[h.tier]}${h.date ? ` · ${h.date}` : ''}] ${truncateToTokens(h.text, 100)}`;
    const cost = estimateTokens(head) + 2;
    if (budget - cost < 0) break;
    budget -= cost;
    lines.push(head);
    for (const prior of h.priorLines) {
      const pLine = `  - ${prior}`;
      const pCost = estimateTokens(pLine) + 2;
      if (budget - pCost >= 0) {
        budget -= pCost;
        lines.push(pLine);
      }
    }
  }
  return lines.join('\n');
}

const PASSIVE_EMBED_TIMEOUT_THRESHOLD = 2;
const PASSIVE_EMBED_COOLDOWN_MS = 5 * 60_000;

/**
 * Passive per-turn recall tracker with 8-turn cooldown per memory ID and adaptive embedding timeout backoff.
 * Runs silently before main LLM replies; injects at most 2 high-confidence memories.
 */
export class PassiveRecallTracker {
  private turnCounter = 0;
  private readonly cooldownUntilTurn = new Map<string, number>();
  private consecutiveEmbedTimeouts = 0;
  private embedPausedUntilMs = 0;

  constructor(private cooldownTurns = 8) {}

  setCooldownTurns(turns: number): void {
    if (Number.isFinite(turns) && turns >= 1) this.cooldownTurns = Math.round(turns);
  }

  /** Records a settled user turn and clears expired cooldown entries. */
  noteUserTurn(): void {
    this.turnCounter += 1;
    for (const [id, until] of this.cooldownUntilTurn) {
      if (until <= this.turnCounter) this.cooldownUntilTurn.delete(id);
    }
  }

  /** Marks IDs explicitly returned by `recall_memory` so passive recall doesn't echo them immediately. */
  markExplicitlyRecalled(ids: readonly string[]): void {
    for (const id of ids) {
      this.cooldownUntilTurn.set(id, this.turnCounter + this.cooldownTurns);
    }
  }

  async selectForTurn(
    userMessage: string,
    store: MemoryStore,
    renderedIds: ReadonlySet<string>,
    client: AuxiliaryModelClient | null,
    nowMs = Date.now(),
    maxEmbeddingWaitMs = 350,
  ): Promise<RecallHit[]> {
    const query = userMessage.trim();
    if (query.length < 4) return [];

    const pool = buildCandidatePool(store, renderedIds, nowMs, 1)
      .filter((d) => (this.cooldownUntilTurn.get(d.id) ?? 0) <= this.turnCounter);
    if (pool.length === 0) return [];

    const byId = new Map(pool.map((d) => [d.id, d]));
    const bm25 = scoreBm25(query, pool);
    const rare = matchRareTerms(query, pool, 2);
    // Tight latency cap with real AbortController + adaptive timeout backoff so slow remote embeddings
    // cancel cleanly without tripping the global breaker or wasting billing on every turn.
    let vecMap = new Map<string, number>();
    const poolHasVecs = pool.some((d) => d.embedding && d.embedding.length > 0);
    if (maxEmbeddingWaitMs > 0 && poolHasVecs && client?.hasSlot('memory.embedding') && nowMs >= this.embedPausedUntilMs) {
      const ac = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, maxEmbeddingWaitMs);
      try {
        vecMap = await computeVectorScores(query, pool, client, Math.max(4_000, maxEmbeddingWaitMs * 4), ac.signal, store);
        if (timedOut || ac.signal.aborted) {
          this.consecutiveEmbedTimeouts += 1;
          if (this.consecutiveEmbedTimeouts >= PASSIVE_EMBED_TIMEOUT_THRESHOLD) {
            this.embedPausedUntilMs = nowMs + PASSIVE_EMBED_COOLDOWN_MS;
          }
        } else {
          this.consecutiveEmbedTimeouts = 0;
          this.embedPausedUntilMs = 0;
        }
      } catch {
        vecMap = new Map();
        if (timedOut || ac.signal.aborted) {
          this.consecutiveEmbedTimeouts += 1;
          if (this.consecutiveEmbedTimeouts >= PASSIVE_EMBED_TIMEOUT_THRESHOLD) {
            this.embedPausedUntilMs = nowMs + PASSIVE_EMBED_COOLDOWN_MS;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    }
    const hasVec = vecMap.size > 0;

    const chosen: Array<{ id: string; score: number }> = [];
    const pick = (id: string, score: number) => {
      if (chosen.length >= 2 || chosen.some((c) => c.id === id)) return;
      chosen.push({ id, score });
    };

    // Gate 1: Rare term hit (per-item vector check when that entry has an embedding; otherwise BM25 fallback so archive/pinned/un-backfilled items are never blinded!)
    const rareSorted = [...rare.entries()].sort((a, b) => b[1] - a[1]);
    for (const [id, rareCount] of rareSorted) {
      const itemHasVec = vecMap.has(id);
      const vec = vecMap.get(id) ?? 0;
      const bm = bm25.find((x) => x.id === id);
      if (itemHasVec ? vec >= 0.42 : (rareCount >= 2 || (rareCount >= 1 && (bm?.matchedCount ?? 0) >= 2))) {
        pick(id, itemHasVec ? vec + 0.5 : rareCount + (bm?.score ?? 0));
      }
    }

    // Gate 2: Keywords + Meaning dual bar (per-item fallback to high BM25 coverage when this specific item lacks an embedding)
    for (const item of bm25.slice(0, 4)) {
      const itemHasVec = vecMap.has(item.id);
      const vec = vecMap.get(item.id) ?? 0;
      if (itemHasVec) {
        if ((item.coverage ?? 0) >= 0.35 && vec >= 0.50) pick(item.id, vec + 0.3);
      } else {
        if ((item.coverage ?? 0) >= 0.65 && item.score >= 2.2) pick(item.id, item.score);
      }
    }

    // Gate 3: Pure semantic lead (when vector is available and top hit clears high bar with clear margin)
    if (hasVec && chosen.length < 2) {
      const vecSorted = [...vecMap.entries()].sort((a, b) => b[1] - a[1]);
      const top = vecSorted[0];
      const next = vecSorted[1];
      if (top && top[1] >= 0.62 && (!next || top[1] - next[1] >= 0.06)) {
        pick(top[0], top[1]);
      }
    }

    const hits: RecallHit[] = [];
    for (const c of chosen) {
      const d = byId.get(c.id);
      if (!d) continue;
      this.cooldownUntilTurn.set(d.id, this.turnCounter + this.cooldownTurns);
      hits.push({ id: d.id, tier: d.tier, entity: d.entity, text: d.text, date: d.date, score: c.score, priorLines: d.priorLines });
    }
    return hits;
  }
}

/** Formats passive recall hits as a brief, non-intrusive per-turn system hint. */
export function formatPassiveTurnHint(hits: readonly RecallHit[]): string | null {
  if (hits.length === 0) return null;
  const lines = hits.map((h) => {
    const base = `- [${h.date ?? '过往'}] ${truncateToTokens(h.text, 90)}`;
    return h.priorLines[0] ? `${base}（${h.priorLines[0]}）` : base;
  });
  return `[memory-hint] 与对方刚才的话可能相关的旧记忆（仅自然参考，未聊到不必硬提）：\n${lines.join('\n')}`;
}
