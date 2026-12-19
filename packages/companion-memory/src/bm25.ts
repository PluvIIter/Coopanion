/**
 * Zero-dependency CJK + Latin BM25 retrieval, Reciprocal Rank Fusion (RRF),
 * rare-term detection, and Chinese/ISO natural time-window parsing.
 */

const CJK_SEQ_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g;
const CJK_CHAR_RE = /^[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]$/;
const LATIN_WORD_RE = /[a-z0-9_]{2,}/gi;

const CJK_STOP_CHARS = new Set([
  '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '这', '那', '就', '都', '也', '很', '啊', '呀', '吧', '呢', '吗', '嘛',
]);

const STOP_WORDS = new Set([
  ...CJK_STOP_CHARS,
  '一个', '一些', '什么', '怎么', '为什', '可以', '已经', '觉得', '感觉', '今天', '昨天', '明天', '现在', '时候', '东西', '事情',
  'the', 'and', 'for', 'that', 'this', 'with', 'have', 'from', 'are', 'was', 'were', 'you', 'your', 'not', 'but', 'can', 'will',
]);

function splitCjkNonStopRuns(seg: string): string[] {
  const runs: string[] = [];
  let start = 0;
  for (let i = 0; i < seg.length; i++) {
    if (CJK_STOP_CHARS.has(seg[i]!)) {
      if (i > start) runs.push(seg.slice(start, i));
      start = i + 1;
    }
  }
  if (start < seg.length) runs.push(seg.slice(start));
  return runs;
}

/**
 * Tokenizes mixed CJK (Han/Kana/Hangul) + Latin text into searchable terms:
 * - CJK runs split on single-char stop words, emitting bigrams (and unigrams for 1-char runs).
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
    for (const seg of splitCjkNonStopRuns(m[0])) {
      if (seg.length === 1) {
        tokens.push(seg);
      } else {
        for (let i = 0; i < seg.length - 1; i++) {
          const bg = seg.slice(i, i + 2);
          if (!STOP_WORDS.has(bg)) tokens.push(bg);
        }
      }
    }
  }
  return tokens;
}

/** Extracts distinctive rare-term candidates (≥3 contiguous non-stop CJK chars chunked non-overlappingly, or ≥4 ASCII letters/digits). */
export function extractRareTermCandidates(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/[a-z0-9_]{4,}/gi)) {
    const w = m[0].toLowerCase();
    if (!STOP_WORDS.has(w)) out.add(w);
  }
  for (const m of text.matchAll(CJK_SEQ_RE)) {
    for (const seg of splitCjkNonStopRuns(m[0])) {
      if (seg.length < 3) continue;
      // Yield distinct non-overlapping chunks (size 3..5) so one 4-char phrase emits at most 1 candidate
      let pos = 0;
      let count = 0;
      while (pos < seg.length && count < 8) {
        const rem = seg.length - pos;
        if (rem < 3) break;
        const step = rem <= 5 ? rem : 3;
        out.add(seg.slice(pos, pos + step));
        pos += step;
        count += 1;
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

  const singleCjkQueries = qTokens.filter((t) => t.length === 1 && CJK_CHAR_RE.test(t));

  const tokenized = docs.map((d) => {
    const toks = tokenize(d.text);
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    let extraLen = 0;
    // Allow 1-char CJK queries (e.g. "猫") to match inside multi-char CJK words without inflating multi-char query counts
    for (const ch of singleCjkQueries) {
      if (tf.has(ch)) continue;
      let count = 0;
      for (let idx = d.text.indexOf(ch); idx !== -1; idx = d.text.indexOf(ch, idx + 1)) {
        count += 1;
      }
      if (count > 0) {
        tf.set(ch, count);
        extraLen += count;
      }
    }
    return { id: d.id, len: toks.length + extraLen, tf };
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
  const hits = new Map<string, number>();
  if (!query || docs.length === 0) return hits;

  const lowerDocs = docs.map((d) => ({ id: d.id, lower: d.text.toLowerCase() }));

  // 1. Rare Latin/ASCII terms (≥4 chars, non-stop)
  const latinTerms = new Set<string>();
  for (const m of query.matchAll(/[a-z0-9_]{4,}/gi)) {
    const w = m[0].toLowerCase();
    if (!STOP_WORDS.has(w)) latinTerms.add(w);
  }
  for (const term of latinTerms) {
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

  // 2. Rare CJK 3-char spans: credit each doc at most once per non-overlapping span in a CJK run
  //    so a single 4-char phrase (e.g. "明天早上") never inflates rareCount > 1 while sub-phrases ("一杯冰美式" -> "冰美式") still match.
  for (const m of query.matchAll(CJK_SEQ_RE)) {
    for (const seg of splitCjkNonStopRuns(m[0])) {
      if (seg.length < 3) continue;
      const lastEndByDoc = new Map<string, number>();
      const maxStart = Math.min(seg.length - 3, 24);
      for (let i = 0; i <= maxStart; i++) {
        const term = seg.slice(i, i + 3);
        const matchedIds: string[] = [];
        for (const d of lowerDocs) {
          if (d.lower.includes(term)) {
            matchedIds.push(d.id);
            if (matchedIds.length > maxDocs) break;
          }
        }
        if (matchedIds.length >= 1 && matchedIds.length <= maxDocs) {
          for (const id of matchedIds) {
            if (i < (lastEndByDoc.get(id) ?? 0)) continue;
            lastEndByDoc.set(id, i + 3);
            hits.set(id, (hits.get(id) ?? 0) + 1);
          }
        }
      }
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
  const addDays = (d: Date, deltaDays: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + deltaDays);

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
    const d = addDays(now, -1);
    return { fromMs: startOfDay(d), toMs: endOfDay(d) };
  }
  if (/前天/.test(s)) {
    const d = addDays(now, -2);
    return { fromMs: startOfDay(d), toMs: endOfDay(d) };
  }
  if (/前几天|这几天|a few days ago/i.test(s)) {
    return { fromMs: startOfDay(addDays(now, -5)), toMs: endOfDay(now) };
  }
  if (/上周末|last weekend/i.test(s)) {
    const day = (now.getDay() + 6) % 7; // Mon=0..Sun=6
    const lastSat = addDays(now, -(day + 2));
    const lastSun = addDays(now, -(day + 1));
    return { fromMs: startOfDay(lastSat), toMs: endOfDay(lastSun) };
  }
  if (/本周|这周|this week/i.test(s)) {
    const day = (now.getDay() + 6) % 7; // Mon=0
    const mon = addDays(now, -day);
    return { fromMs: startOfDay(mon), toMs: endOfDay(now) };
  }
  if (/上周|last week/i.test(s)) {
    const day = (now.getDay() + 6) % 7;
    const lastMon = addDays(now, -(day + 7));
    const lastSun = addDays(now, -(day + 1));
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
    return { fromMs: startOfDay(addDays(now, -n)), toMs: endOfDay(now) };
  }
  return null;
}
