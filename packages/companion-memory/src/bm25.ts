/**
 * Zero-dependency CJK + Latin BM25 retrieval, Reciprocal Rank Fusion (RRF),
 * rare-term detection, and Chinese/ISO natural time-window parsing.
 */

const CJK_SEQ_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const LATIN_WORD_RE = /[a-z0-9_]{2,}/gi;

const STOP_WORDS = new Set([
  '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '这', '那', '就', '都', '也', '很', '啊', '呀', '吧', '呢', '吗', '嘛',
  '一个', '一些', '什么', '怎么', '为什么', '可以', '已经', '觉得', '感觉', '今天', '昨天', '明天', '现在', '时候', '东西', '事情',
  'the', 'and', 'for', 'that', 'this', 'with', 'have', 'from', 'are', 'was', 'were', 'you', 'your', 'not', 'but', 'can', 'will',
]);

/**
 * Tokenizes mixed Chinese + English text into searchable terms:
 * - CJK runs produce overlapping bigrams (and single chars for 1-char runs) so Chinese phrases
 *   match accurately without an external morphological dictionary.
 * - Latin words are lowercased.
 */
export function tokenize(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];
  const lower = text.toLowerCase();

  for (const m of lower.matchAll(LATIN_WORD_RE)) {
    const w = m[0];
    if (!STOP_WORDS.has(w)) tokens.push(w);
  }
  for (const m of text.matchAll(CJK_SEQ_RE)) {
    const seg = m[0];
    if (seg.length === 1) {
      if (!STOP_WORDS.has(seg)) tokens.push(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i++) {
        const bg = seg.slice(i, i + 2);
        if (!STOP_WORDS.has(bg)) tokens.push(bg);
      }
    }
  }
  return tokens;
}

/** Extracts distinctive rare-term candidates (≥3 contiguous CJK chars or ≥4 ASCII letters/digits). */
export function extractRareTermCandidates(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/[a-z0-9_]{4,}/gi)) {
    const w = m[0].toLowerCase();
    if (!STOP_WORDS.has(w)) out.add(w);
  }
  for (const m of text.matchAll(CJK_SEQ_RE)) {
    const seg = m[0];
    if (seg.length >= 3) {
      // Include full contiguous run and 3-char sliding windows for compound nouns
      if (seg.length <= 8) out.add(seg);
      for (let i = 0; i <= seg.length - 3 && i < 12; i++) {
        out.add(seg.slice(i, i + 3));
      }
    }
  }
  return [...out];
}

export interface Bm25Document {
  id: string;
  text: string;
}

export interface RankedItem {
  id: string;
  score: number;
  coverage?: number;
  matchedCount?: number;
}

/**
 * Scores `docs` against `query` using Okapi BM25 (`k1 = 1.5, b = 0.75`).
 * Also returns query-term coverage ratio (0..1) for high-bar passive recall gating.
 */
export function scoreBm25(query: string, docs: readonly Bm25Document[], k1 = 1.5, b = 0.75): RankedItem[] {
  const qTokens = [...new Set(tokenize(query))];
  if (qTokens.length === 0 || docs.length === 0) return [];

  const tokenized = docs.map((d) => {
    const toks = tokenize(d.text);
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { id: d.id, len: toks.length, tf };
  });

  const avgLen = tokenized.reduce((acc, d) => acc + d.len, 0) / Math.max(1, tokenized.length);
  const df = new Map<string, number>();
  for (const qt of qTokens) {
    let count = 0;
    for (const d of tokenized) if (d.tf.has(qt)) count++;
    df.set(qt, count);
  }

  const N = tokenized.length;
  const results: RankedItem[] = [];
  for (const doc of tokenized) {
    if (doc.len === 0) continue;
    let score = 0;
    let matched = 0;
    for (const qt of qTokens) {
      const f = doc.tf.get(qt) ?? 0;
      if (f === 0) continue;
      matched += 1;
      const n = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (doc.len / Math.max(1, avgLen)))));
    }
    if (score > 0) {
      results.push({ id: doc.id, score, coverage: matched / qTokens.length, matchedCount: matched });
    }
  }
  results.sort((a, b) => b.score - a.score);
  return results;
}

/** Reciprocal Rank Fusion (`1 / (k + rank)`) over one or more ranked lists. */
export function reciprocalRankFusion(lists: ReadonlyArray<readonly RankedItem[]>, k = 60): RankedItem[] {
  const fused = new Map<string, number>();
  for (const list of lists) {
    for (let i = 0; i < list.length; i++) {
      const id = list[i]!.id;
      fused.set(id, (fused.get(id) ?? 0) + 1 / (k + i + 1));
    }
  }
  return [...fused.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}

/**
 * Finds documents sharing rare terms (appearing in at most `maxDocs` memories) with `query`.
 * Returns map of `docId -> matched rare terms count`.
 */
export function matchRareTerms(query: string, docs: readonly Bm25Document[], maxDocs = 2): Map<string, number> {
  const candidates = extractRareTermCandidates(query);
  const hits = new Map<string, number>();
  if (candidates.length === 0 || docs.length === 0) return hits;

  const lowerDocs = docs.map((d) => ({ id: d.id, lower: d.text.toLowerCase() }));
  for (const term of candidates) {
    const matchedIds: string[] = [];
    for (const d of lowerDocs) {
      if (d.lower.includes(term)) {
        matchedIds.push(d.id);
        if (matchedIds.length > maxDocs) break;
      }
    }
    if (matchedIds.length >= 1 && matchedIds.length <= maxDocs) {
      for (const id of matchedIds) hits.set(id, (hits.get(id) ?? 0) + 1);
    }
  }
  return hits;
}

export interface TimeWindow {
  fromMs: number;
  toMs: number;
}

/** Parses natural Chinese/English/ISO time expressions into a `[fromMs, toMs]` epoch window. */
export function parseTimeWindow(expr: string, nowMs = Date.now()): TimeWindow | null {
  const s = expr.trim();
  if (!s) return null;
  const now = new Date(nowMs);
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  const endOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();

  const validDate = (year: number, month1: number, day: number): Date | null => {
    if (month1 < 1 || month1 > 12 || day < 1 || day > 31) return null;
    const d = new Date(year, month1 - 1, day);
    if (d.getFullYear() !== year || d.getMonth() !== month1 - 1 || d.getDate() !== day) return null;
    return d;
  };

  // Exact or embedded YYYY-MM-DD / YYYY年M月D日
  const ymd = /(?<!\d)(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?!\d)/.exec(s);
  if (ymd) {
    const d = validDate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
    if (!d) return null;
    return { fromMs: startOfDay(d), toMs: endOfDay(d) };
  }
  // Exact or embedded YYYY-MM / YYYY年M月
  const ym = /(?<!\d)(\d{4})(?:年(\d{1,2})月|[-/.](\d{1,2})(?![-/.月\d]))/.exec(s);
  if (ym) {
    const y = Number(ym[1]);
    const m = Number(ym[2] ?? ym[3]);
    if (m < 1 || m > 12) return null;
    const from = new Date(y, m - 1, 1);
    const to = new Date(y, m, 0);
    return { fromMs: startOfDay(from), toMs: endOfDay(to) };
  }
  if (/今天|today/i.test(s)) return { fromMs: startOfDay(now), toMs: endOfDay(now) };
  if (/昨天|yesterday/i.test(s)) {
    const d = new Date(nowMs - 86_400_000);
    return { fromMs: startOfDay(d), toMs: endOfDay(d) };
  }
  if (/前天/.test(s)) {
    const d = new Date(nowMs - 2 * 86_400_000);
    return { fromMs: startOfDay(d), toMs: endOfDay(d) };
  }
  if (/前几天|这几天|a few days ago/i.test(s)) {
    return { fromMs: startOfDay(new Date(nowMs - 5 * 86_400_000)), toMs: endOfDay(now) };
  }
  if (/上周末|last weekend/i.test(s)) {
    const day = (now.getDay() + 6) % 7; // Mon=0..Sun=6
    const lastSat = new Date(nowMs - (day + 2) * 86_400_000);
    const lastSun = new Date(nowMs - (day + 1) * 86_400_000);
    return { fromMs: startOfDay(lastSat), toMs: endOfDay(lastSun) };
  }
  if (/本周|这周|this week/i.test(s)) {
    const day = (now.getDay() + 6) % 7; // Mon=0
    const mon = new Date(nowMs - day * 86_400_000);
    return { fromMs: startOfDay(mon), toMs: endOfDay(now) };
  }
  if (/上周|last week/i.test(s)) {
    const day = (now.getDay() + 6) % 7;
    const lastMon = new Date(nowMs - (day + 7) * 86_400_000);
    const lastSun = new Date(nowMs - (day + 1) * 86_400_000);
    return { fromMs: startOfDay(lastMon), toMs: endOfDay(lastSun) };
  }
  if (/本月|这个月|this month/i.test(s)) {
    const first = new Date(now.getFullYear(), now.getMonth(), 1);
    return { fromMs: startOfDay(first), toMs: endOfDay(now) };
  }
  if (/上个月|上月|last month/i.test(s)) {
    const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const last = new Date(now.getFullYear(), now.getMonth(), 0);
    return { fromMs: startOfDay(first), toMs: endOfDay(last) };
  }
  if (/去年|last year/i.test(s)) {
    const first = new Date(now.getFullYear() - 1, 0, 1);
    const last = new Date(now.getFullYear() - 1, 11, 31);
    return { fromMs: startOfDay(first), toMs: endOfDay(last) };
  }
  const recentDays = /(?:最近|过去|last)\s*(\d{1,3})\s*(?:天|日|days?)/i.exec(s);
  if (recentDays) {
    const n = Math.max(1, Number(recentDays[1]));
    return { fromMs: nowMs - n * 86_400_000, toMs: endOfDay(now) };
  }
  return null;
}
