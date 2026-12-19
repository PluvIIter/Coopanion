/**
 * Zero-dependency CJK + Latin tokenization and Okapi BM25 ranking primitive shared across
 * `companion-memory` (recall) and `companion-proactive` (anti-repeat similarity).
 */

export const CJK_SEQ_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g;
const CJK_CHAR_RE = /^[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]$/;
const LATIN_WORD_RE = /[a-z0-9_]{2,}/gi;

export const CJK_STOP_CHARS = new Set([
  '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '这', '那', '就', '都', '也', '很', '啊', '呀', '吧', '呢', '吗', '嘛',
]);

export const TEXT_STOP_WORDS = new Set([
  ...CJK_STOP_CHARS,
  '一个', '一些', '什么', '怎么', '为什', '可以', '已经', '觉得', '感觉', '今天', '昨天', '明天', '现在', '时候', '东西', '事情',
  'the', 'and', 'for', 'that', 'this', 'with', 'have', 'from', 'are', 'was', 'were', 'you', 'your', 'not', 'but', 'can', 'will',
]);

export function splitCjkNonStopRuns(seg: string): string[] {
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
export function tokenizeText(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];
  const lower = text.toLowerCase();

  for (const m of lower.matchAll(LATIN_WORD_RE)) {
    const w = m[0];
    if (!TEXT_STOP_WORDS.has(w)) tokens.push(w);
  }
  for (const m of text.matchAll(CJK_SEQ_RE)) {
    for (const seg of splitCjkNonStopRuns(m[0])) {
      if (seg.length === 1) {
        tokens.push(seg);
      } else {
        for (let i = 0; i < seg.length - 1; i++) {
          const bg = seg.slice(i, i + 2);
          if (!TEXT_STOP_WORDS.has(bg)) tokens.push(bg);
        }
      }
    }
  }
  return tokens;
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
 * Also returns query-term coverage ratio (0..1) and matched term count.
 */
export function scoreBm25(query: string, docs: readonly Bm25Document[], k1 = 1.5, b = 0.75): RankedItem[] {
  const qTokens = [...new Set(tokenizeText(query))];
  if (qTokens.length === 0 || docs.length === 0) return [];

  const singleCjkQueries = qTokens.filter((t) => t.length === 1 && CJK_CHAR_RE.test(t));

  const tokenized = docs.map((d) => {
    const toks = tokenizeText(d.text);
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    let extraLen = 0;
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
