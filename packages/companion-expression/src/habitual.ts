/**
 * Local N-gram Habitual Phrase Radar (Chinese + English + Mixed) + LLM verdict cache + User Overrides.
 *
 * Detects assistant phrases repeated across >= 3 distinct conversation sessions (split by 30 min gap).
 * Uses `memory` tier only for uncached candidates to distinguish intentional persona catchphrases
 * (`keep`) from unintentional AI verbal tics (`avoid`), and respects user allow/ban overrides.
 */
import { join } from 'node:path';
import { SerializedJsonStore, type AuxiliaryModelClient } from 'companion-runtime';

export const SESSION_GAP_MS = 30 * 60_000;
const MIN_SESSIONS = 3;
const MAX_AVOID_LIST = 10;
const MAX_VERDICT_CACHE = 300;

export interface HabitualTurn {
  ts: string;
  text: string;
}

export interface HabitualPhraseRecord {
  phrase: string;
  sessionCount: number;
  totalCount: number;
  verdict: 'avoid' | 'keep' | 'pending';
  lastSeenAt: string;
}

export interface HabitualOverride {
  phrase: string;
  action: 'allow' | 'ban';
}

interface StoredHabitual {
  updatedAt: string | null;
  phrases: HabitualPhraseRecord[];
  verdictCache: Record<string, 'avoid' | 'keep'>;
}

const EN_STOP_PHRASES = new Set([
  'in the', 'of the', 'to the', 'on the', 'for the', 'at the', 'with the', 'from the',
  'it is', 'this is', 'that is', 'i am', 'you are', 'we are', 'if you', 'to be',
]);

/** Splits turns into conversation sessions using a 30-minute inactivity gap. */
export function splitIntoSessions(turns: readonly HabitualTurn[]): HabitualTurn[][] {
  if (turns.length === 0) return [];
  const sorted = [...turns].sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));
  const sessions: HabitualTurn[][] = [[sorted[0]!]];
  for (let i = 1; i < sorted.length; i++) {
    const prevMs = Date.parse(sorted[i - 1]!.ts) || 0;
    const curMs = Date.parse(sorted[i]!.ts) || 0;
    if (curMs - prevMs >= SESSION_GAP_MS) sessions.push([sorted[i]!]);
    else sessions.at(-1)!.push(sorted[i]!);
  }
  return sessions;
}

/**
 * Extracts candidate recurring phrases (CJK 3–8 chars, English 2–4 word n-grams, and mixed CJK+ASCII
 * collocations), excluding inline action markers `【...】` / `<...>`.
 */
function extractCandidateNgrams(text: string): Set<string> {
  const cleaned = text.replace(/【[^】]*】|<[^>]*>|＜[^＞]*＞/g, ' ');
  const out = new Set<string>();

  // 1. CJK segments (emit 3–6 char sliding n-grams even inside 4–8 char unpunctuated clauses like "说实话我觉得不错")
  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]{3,}/g)) {
    const seg = m[0].slice(0, 48);
    if (seg.length >= 3 && seg.length <= 8) out.add(seg);
    for (const len of [3, 4, 5, 6]) {
      if (seg.length < len) continue;
      for (let i = 0; i <= seg.length - len && i < 24; i++) {
        out.add(seg.slice(i, i + len));
      }
    }
  }

  // 2. English word n-grams (2–4 words, case-normalized)
  const wordRuns = cleaned.match(/[a-zA-Z][a-zA-Z']*(?:\s+[a-zA-Z][a-zA-Z']*){1,16}/g) ?? [];
  for (const run of wordRuns) {
    const words = run.toLowerCase().split(/\s+/).filter(Boolean);
    for (const n of [2, 3, 4]) {
      for (let i = 0; i <= words.length - n && i < 10; i++) {
        const gram = words.slice(i, i + n).join(' ');
        if (gram.length >= 7 && !EN_STOP_PHRASES.has(gram)) out.add(gram);
      }
    }
  }

  // 3. Mixed CJK + ASCII catchphrases (e.g. "小提示OK", "继续debug吧")
  for (const m of cleaned.matchAll(/(?:[\u4e00-\u9fff]+[a-zA-Z]{2,}[\u4e00-\u9fff]*|[a-zA-Z]{2,}[\u4e00-\u9fff]{2,})/g)) {
    const seg = m[0].trim();
    if (seg.length >= 4 && seg.length <= 14) out.add(seg);
  }

  return out;
}

/** Mines recurring phrases appearing across >= `minSessions` distinct sessions, removing redundant substrings. */
export function mineHabitualCandidates(turns: readonly HabitualTurn[], minSessions = MIN_SESSIONS): HabitualPhraseRecord[] {
  const sessions = splitIntoSessions(turns);
  if (sessions.length < minSessions) return [];

  const stats = new Map<string, { sessions: number; total: number; lastSeenAt: string }>();
  for (const session of sessions) {
    const seenInSession = new Set<string>();
    for (const turn of session) {
      const grams = extractCandidateNgrams(turn.text);
      for (const g of grams) {
        const cur = stats.get(g) ?? { sessions: 0, total: 0, lastSeenAt: turn.ts };
        cur.total += 1;
        if ((Date.parse(turn.ts) || 0) > (Date.parse(cur.lastSeenAt) || 0)) cur.lastSeenAt = turn.ts;
        if (!seenInSession.has(g)) {
          seenInSession.add(g);
          cur.sessions += 1;
        }
        stats.set(g, cur);
      }
    }
  }

  const raw = [...stats.entries()]
    .filter(([, s]) => s.sessions >= minSessions)
    .sort((a, b) => b[1].sessions - a[1].sessions || b[0].length - a[0].length)
    .slice(0, 48);

  const pruned: HabitualPhraseRecord[] = [];
  for (const [phrase, s] of raw) {
    const subsumed = pruned.some((p) => p.phrase.includes(phrase) && p.sessionCount >= s.sessions - 1);
    if (subsumed) continue;
    pruned.push({ phrase, sessionCount: s.sessions, totalCount: s.total, verdict: 'pending', lastSeenAt: s.lastSeenAt });
    if (pruned.length >= 20) break;
  }
  return pruned;
}

export class HabitualPhraseStore {
  private readonly dataStore: SerializedJsonStore<StoredHabitual>;
  private readonly overrideStore: SerializedJsonStore<HabitualOverride[]>;
  private get state(): StoredHabitual {
    return this.dataStore.get();
  }
  private get overrides(): HabitualOverride[] {
    return this.overrideStore.get();
  }
  private set overrides(next: HabitualOverride[]) {
    this.overrideStore.set(next);
  }

  constructor(dir: string) {
    this.dataStore = new SerializedJsonStore<StoredHabitual>({
      file: join(dir, 'habitual_phrases.json'),
      label: 'companion-expression',
      createDefault: () => ({ updatedAt: null, phrases: [], verdictCache: {} }),
      parse: (raw) => {
        const parsed = raw as Partial<StoredHabitual>;
        return {
          ok: true,
          value: {
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
            phrases: Array.isArray(parsed.phrases) ? parsed.phrases : [],
            verdictCache: parsed.verdictCache && typeof parsed.verdictCache === 'object' && !Array.isArray(parsed.verdictCache)
              ? parsed.verdictCache
              : {},
          },
        };
      },
      serialize: (s) => `${JSON.stringify(s, null, 2)}\n`,
    });
    this.overrideStore = new SerializedJsonStore<HabitualOverride[]>({
      file: join(dir, 'habitual_overrides.json'),
      label: 'companion-expression',
      allowNonObject: true,
      createDefault: () => [],
      parse: (raw) => (Array.isArray(raw) ? { ok: true, value: raw as HabitualOverride[] } : { ok: false, error: 'expected array in habitual_overrides.json' }),
      serialize: (items) => `${JSON.stringify(items, null, 2)}\n`,
    });
  }

  isLoadBlocked(): boolean {
    return this.dataStore.isLoadBlocked() || this.overrideStore.isLoadBlocked();
  }

  private saveState(): void {
    const keys = Object.keys(this.state.verdictCache);
    if (keys.length > MAX_VERDICT_CACHE) {
      for (const k of keys.slice(0, keys.length - MAX_VERDICT_CACHE)) delete this.state.verdictCache[k];
    }
    if (this.dataStore.isLoadBlocked()) {
      console.error('[companion-expression] refused to overwrite habitual_phrases.json because startup read failed');
      return;
    }
    void this.dataStore.enqueueSave().catch(() => {});
  }

  private saveOverrides(): void {
    if (this.overrideStore.isLoadBlocked()) {
      console.error('[companion-expression] refused to overwrite habitual_overrides.json because startup read failed');
      return;
    }
    void this.overrideStore.enqueueSave().catch(() => {});
  }

  markSeq(): number {
    return this.dataStore.markSeq();
  }

  flush(): Promise<void> {
    return Promise.all([this.dataStore.flush(), this.overrideStore.flush()]).then(() => undefined);
  }

  flushStrict(): Promise<void> {
    return Promise.all([this.dataStore.flushStrict(), this.overrideStore.flushStrict()]).then(() => undefined);
  }

  flushStrictSince(sinceSeq: number): Promise<void> {
    return this.dataStore.flushStrictSince(sinceSeq);
  }

  setOverride(phrase: string, action: 'allow' | 'ban' | 'clear'): void {
    const clean = phrase.trim();
    if (!clean) return;
    this.overrides = this.overrides.filter((o) => o.phrase !== clean);
    if (action !== 'clear') this.overrides.push({ phrase: clean, action });
    this.saveOverrides();
  }

  /** Serialized, rollback-safe override update for RPC calls (targeted rollback). */
  saveOverride(phrase: string, action: 'allow' | 'ban' | 'clear'): Promise<void> {
    const clean = phrase.trim();
    if (!clean) return Promise.resolve();
    return this.overrideStore.transact((list) => {
      const prevIdx = list.findIndex((o) => o.phrase === clean);
      const prevEntry = prevIdx >= 0 ? { ...list[prevIdx]! } : null;
      const next = list.filter((o) => o.phrase !== clean);
      if (action !== 'clear') next.push({ phrase: clean, action });
      list.splice(0, list.length, ...next);
      return {
        result: undefined,
        snapshot: (live) => live.map((o) => ({ ...o })),
        rollback: (live) => {
          const filtered = live.filter((o) => o.phrase !== clean);
          if (prevEntry) {
            filtered.splice(Math.min(prevIdx, filtered.length), 0, prevEntry);
          }
          live.splice(0, live.length, ...filtered);
        },
      };
    });
  }

  getOverrides(): readonly HabitualOverride[] {
    return this.overrides.map((o) => ({ ...o }));
  }

  getRecords(): readonly HabitualPhraseRecord[] {
    return this.state.phrases.map((p) => ({ ...p }));
  }

  /** Returns the timestamp of the last habitual phrase mining pass, or null. */
  getLastUpdatedAt(): string | null {
    return this.state.updatedAt;
  }

  /** Returns the effective list of phrases the assistant should avoid repeating. */
  getAvoidList(): string[] {
    const allowSet = new Set(this.overrides.filter((o) => o.action === 'allow').map((o) => o.phrase));
    const banList = this.overrides.filter((o) => o.action === 'ban').map((o) => o.phrase);
    const autoAvoid = this.state.phrases
      .filter((p) => p.verdict === 'avoid' && !allowSet.has(p.phrase))
      .map((p) => p.phrase);
    return [...new Set([...banList, ...autoAvoid])].slice(0, MAX_AVOID_LIST);
  }

  /** Recomputes habitual phrase candidates and asks `memory` tier to judge uncached ones against `constitution`. */
  async recompute(
    assistantTurns: readonly HabitualTurn[],
    constitutionText: string,
    client: AuxiliaryModelClient | null,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const mined = mineHabitualCandidates(assistantTurns);
    const uncached = mined.filter((m) => !(m.phrase in this.state.verdictCache));
    let llmSucceeded = true;

    if (uncached.length > 0 && client && !signal?.aborted) {
      const parsed = await client.chatJson<{ verdicts?: Record<string, 'avoid' | 'keep'> }>({
        slot: 'expression.analysis',
        messages: [
          {
            role: 'system',
            content: [
              '你是口头禅审查员。判断下列跨多次会话反复出现的短语，哪些是角色设定明确要求的口癖（keep），哪些是无意识的 AI 复读毛病（avoid）。',
              '返回 JSON：{"verdicts":{"短语":"avoid|keep"}}',
            ].join('\n'),
          },
          {
            role: 'user',
            content: `角色设定：\n${Array.from(constitutionText).slice(0, 600).join('')}\n\n高频短语：\n${uncached.map((u) => `- ${u.phrase}（${u.sessionCount}次会话）`).join('\n')}`,
          },
        ],
        maxCompletionTokens: 800,
        timeoutMs: 18_000,
        signal,
      });
      if (!signal?.aborted && parsed?.verdicts && typeof parsed.verdicts === 'object') {
        let applied = 0;
        for (const [k, v] of Object.entries(parsed.verdicts)) {
          if (v === 'avoid' || v === 'keep') {
            this.state.verdictCache[k] = v;
            applied += 1;
          }
        }
        if (applied === 0) llmSucceeded = false;
      } else {
        llmSucceeded = false;
      }
    }

    if (signal?.aborted) return this.getAvoidList();
    const fallbackVerdict: HabitualPhraseRecord['verdict'] = client ? 'pending' : 'avoid';
    for (const item of mined) {
      item.verdict = this.state.verdictCache[item.phrase] ?? fallbackVerdict;
    }
    this.state.phrases = mined;
    // Only advance `updatedAt` when LLM classification actually succeeded (or wasn't needed) so transient errors retry after 6h backoff
    if (llmSucceeded) {
      this.state.updatedAt = new Date().toISOString();
    }
    this.saveState();
    return this.getAvoidList();
  }
}
