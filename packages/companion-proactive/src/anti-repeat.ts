/**
 * 3-Layer Anti-Repeat Ledger for Proactive Companion Outreach:
 * 1. Exact normalized text deduplication
 * 2. BM25 lexical similarity guard (rejects paraphrased repeats)
 * 3. Long-window topic cooldown (`topicKey` cannot repeat within `topicCooldownMs`)
 *
 * Invariant: entries are recorded ONLY after `finishDelivery` confirms the outreach actually reached the user.
 */
import { join } from 'node:path';
import { FileWriteQueue, readFileSafe } from 'companion-runtime';
import { scoreBm25 } from 'companion-memory';

export interface OutreachRecord {
  text: string;
  topicKey: string;
  angle?: string;
  deliveredAt: string;
}

const MAX_HISTORY = 80;
const DEFAULT_TOPIC_COOLDOWN_MS = 12 * 3600_000;
const DEFAULT_EXACT_WINDOW_MS = 72 * 3600_000;

function normalizeText(s: string): string {
  return s.trim().replace(/[\s，。！？、,.!?~～…]+/g, '').toLowerCase();
}

export class AntiRepeatLedger {
  private readonly file: string;
  private readonly writer = new FileWriteQueue();
  private loadBlocked = false;
  private records: OutreachRecord[];

  constructor(dir: string) {
    this.file = join(dir, 'proactive_history.json');
    this.records = this.load();
  }

  isLoadBlocked(): boolean {
    return this.loadBlocked;
  }

  private load(): OutreachRecord[] {
    try {
      const res = readFileSafe(this.file);
      if (res.readError) {
        this.loadBlocked = true;
        console.error('[companion-proactive] startup read error for proactive_history.json; blocking overwrite:', res.readError instanceof Error ? res.readError.message : String(res.readError));
        return [];
      }
      if (!res.exists || res.content === null) return [];
      const parsed = JSON.parse(res.content) as unknown;
      return Array.isArray(parsed) ? (parsed as OutreachRecord[]) : [];
    } catch (err) {
      console.warn('[companion-proactive] failed to load proactive_history.json:', err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  private save(): void {
    if (this.loadBlocked) {
      console.error('[companion-proactive] refused to overwrite proactive_history.json because startup read failed');
      return;
    }
    void this.writer.writeAtomic(this.file, `${JSON.stringify(this.records.slice(-MAX_HISTORY), null, 2)}\n`);
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  flushStrict(): Promise<void> {
    return this.writer.flushStrict();
  }

  /** Lightweight topic-cooldown check (zero BM25 overhead; only enforces when `topicCooldownMs > 0`). */
  isTopicOnCooldown(
    topicKey: string,
    topicCooldownMs = DEFAULT_TOPIC_COOLDOWN_MS,
    nowMs = Date.now(),
  ): boolean {
    if (!topicKey || topicCooldownMs <= 0) return false;
    return this.records.some(
      (r) => r.topicKey === topicKey && nowMs - (Date.parse(r.deliveredAt) || 0) < topicCooldownMs,
    );
  }

  /** Checks whether `draftText` / `topicKey` violates any of the 3 anti-repeat layers. Does NOT write to disk. */
  check(
    draftText: string,
    topicKey: string,
    nowMs = Date.now(),
    topicCooldownMs = DEFAULT_TOPIC_COOLDOWN_MS,
  ): { allowed: boolean; reason?: 'exact_repeat' | 'bm25_similar' | 'topic_cooldown' } {
    const norm = normalizeText(draftText);
    const recentWindow = this.records.filter((r) => nowMs - (Date.parse(r.deliveredAt) || 0) <= DEFAULT_EXACT_WINDOW_MS);

    // Layer 1: Exact normalized match
    if (recentWindow.some((r) => normalizeText(r.text) === norm)) {
      return { allowed: false, reason: 'exact_repeat' };
    }

    // Layer 3: Topic cooldown (only enforced when topicCooldownMs > 0 to avoid backward clock-skew false triggers)
    if (this.isTopicOnCooldown(topicKey, topicCooldownMs, nowMs)) {
      return { allowed: false, reason: 'topic_cooldown' };
    }

    // Layer 2: Corpus-size-invariant BM25 similarity over recent outreach corpus
    if (recentWindow.length > 0) {
      const docs = recentWindow.map((r, i) => ({ id: String(i), text: r.text }));
      const top = scoreBm25(draftText, docs)[0];
      if (top && (top.coverage ?? 0) >= 0.72 && (top.matchedCount ?? 0) >= 3) {
        return { allowed: false, reason: 'bm25_similar' };
      }
    }

    return { allowed: true };
  }

  /** Commits a successfully delivered outreach record to the ledger. */
  recordDelivered(rec: OutreachRecord): void {
    this.records.push(rec);
    if (this.records.length > MAX_HISTORY) {
      this.records = this.records.slice(-MAX_HISTORY);
    }
    this.save();
  }

  getRecent(limit = 20): readonly OutreachRecord[] {
    return this.records.slice(-limit);
  }

  /** Picks the startup greeting angle used least recently so greetings rotate naturally. */
  pickNextGreetingAngle(angles: readonly string[]): string {
    const lastSeen = new Map<string, number>();
    for (let i = 0; i < this.records.length; i++) {
      const a = this.records[i]!.angle;
      if (a) lastSeen.set(a, i);
    }
    return [...angles].sort((a, b) => (lastSeen.get(a) ?? -1) - (lastSeen.get(b) ?? -1))[0] ?? angles[0]!;
  }
}
