/**
 * Local N-gram Habitual Phrase Radar + LLM verdict cache + User Overrides.
 *
 * Detects assistant phrases repeated across >= 3 distinct conversation sessions (split by 30 min gap).
 * Uses `memory` tier only for uncached candidates to distinguish intentional persona catchphrases
 * (`keep`) from unintentional AI verbal tics (`avoid`), and respects user allow/ban overrides.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFile, type AuxiliaryModelClient } from 'companion-runtime';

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

/** Extracts candidate 4–8 char CJK chunks (excluding inline action brackets `【...】` / `<...>`) from text. */
function extractCandidateNgrams(text: string): Set<string> {
  const cleaned = text.replace(/【[^】]*】|<[^>]*>/g, ' ');
  const out = new Set<string>();
  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]{4,16}/g)) {
    const seg = m[0];
    if (seg.length <= 8) {
      out.add(seg);
    } else {
      for (const len of [4, 5, 6]) {
        for (let i = 0; i <= seg.length - len && i < 10; i++) out.add(seg.slice(i, i + len));
      }
    }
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
        if (turn.ts > cur.lastSeenAt) cur.lastSeenAt = turn.ts;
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
    .slice(0, 40);

  // Deduplicate substrings subsumed by a longer phrase with similar frequency
  const pruned: HabitualPhraseRecord[] = [];
  for (const [phrase, s] of raw) {
    const subsumed = pruned.some((p) => p.phrase.includes(phrase) && p.sessionCount >= s.sessions - 1);
    if (subsumed) continue;
    pruned.push({ phrase, sessionCount: s.sessions, totalCount: s.total, verdict: 'pending', lastSeenAt: s.lastSeenAt });
    if (pruned.length >= 16) break;
  }
  return pruned;
}

export class HabitualPhraseStore {
  private readonly dataFile: string;
  private readonly overrideFile: string;
  private state: StoredHabitual;
  private overrides: HabitualOverride[];

  constructor(dir: string) {
    this.dataFile = join(dir, 'habitual_phrases.json');
    this.overrideFile = join(dir, 'habitual_overrides.json');
    this.state = this.loadState();
    this.overrides = this.loadOverrides();
  }

  private loadState(): StoredHabitual {
    if (!existsSync(this.dataFile)) return { updatedAt: null, phrases: [], verdictCache: {} };
    try { return JSON.parse(readFileSync(this.dataFile, 'utf8')) as StoredHabitual; } catch {
      return { updatedAt: null, phrases: [], verdictCache: {} };
    }
  }

  private loadOverrides(): HabitualOverride[] {
    if (!existsSync(this.overrideFile)) return [];
    try { return JSON.parse(readFileSync(this.overrideFile, 'utf8')) as HabitualOverride[]; } catch { return []; }
  }

  private saveState(): void {
    const keys = Object.keys(this.state.verdictCache);
    if (keys.length > MAX_VERDICT_CACHE) {
      for (const k of keys.slice(0, keys.length - MAX_VERDICT_CACHE)) delete this.state.verdictCache[k];
    }
    atomicWriteFile(this.dataFile, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  private saveOverrides(): void {
    atomicWriteFile(this.overrideFile, `${JSON.stringify(this.overrides, null, 2)}\n`);
  }

  setOverride(phrase: string, action: 'allow' | 'ban' | 'clear'): void {
    const clean = phrase.trim();
    if (!clean) return;
    this.overrides = this.overrides.filter((o) => o.phrase !== clean);
    if (action !== 'clear') this.overrides.push({ phrase: clean, action });
    this.saveOverrides();
  }

  getOverrides(): readonly HabitualOverride[] {
    return this.overrides;
  }

  getRecords(): readonly HabitualPhraseRecord[] {
    return this.state.phrases;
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

    if (uncached.length > 0 && client) {
      const parsed = await client.chatJson<{ verdicts?: Record<string, 'avoid' | 'keep'> }>({
        tier: 'memory',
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
            content: `角色设定：\n${constitutionText.slice(0, 600)}\n\n高频短语：\n${uncached.map((u) => `- ${u.phrase}（${u.sessionCount}次会话）`).join('\n')}`,
          },
        ],
        maxCompletionTokens: 280,
        timeoutMs: 15_000,
        signal,
      });
      if (parsed?.verdicts && typeof parsed.verdicts === 'object') {
        for (const [k, v] of Object.entries(parsed.verdicts)) {
          if (v === 'avoid' || v === 'keep') this.state.verdictCache[k] = v;
        }
      }
    }

    // Only default unjudged phrases to 'avoid' when NO client was provided (offline heuristic mode);
    // when an LLM client failed, leave unjudged phrases as 'pending' so intentional catchphrases are not falsely banned.
    const fallbackVerdict: HabitualPhraseRecord['verdict'] = client ? 'pending' : 'avoid';
    for (const item of mined) {
      item.verdict = this.state.verdictCache[item.phrase] ?? fallbackVerdict;
    }
    this.state.phrases = mined;
    this.state.updatedAt = new Date().toISOString();
    this.saveState();
    return this.getAvoidList();
  }
}
