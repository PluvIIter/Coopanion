/**
 * 3-Layer Anti-Repeat Ledger for Proactive Companion Outreach:
 * 1. Exact normalized text deduplication
 * 2. BM25 lexical similarity guard (rejects paraphrased repeats)
 * 3. Long-window topic cooldown (`topicKey` cannot repeat within `topicCooldownMs`)
 *
 * Invariant: entries are recorded ONLY after `finishDelivery` confirms the outreach actually reached the user.
 */
import { join } from 'node:path';
import { scoreBm25, SerializedJsonStore } from 'companion-runtime';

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
  private readonly store: SerializedJsonStore<OutreachRecord[]>;
  private get records(): OutreachRecord[] {
    return this.store.get();
  }
  private set records(next: OutreachRecord[]) {
    this.store.set(next);
  }

  constructor(dir: string) {
    this.store = new SerializedJsonStore<OutreachRecord[]>({
      file: join(dir, 'proactive_history.json'),
      label: 'companion-proactive',
      allowNonObject: true,
      createDefault: () => [],
      parse: (raw) => (Array.isArray(raw) ? { ok: true, value: raw as OutreachRecord[] } : { ok: false, error: 'expected array in proactive_history.json' }),
      serialize: (items) => `${JSON.stringify(items.slice(-MAX_HISTORY), null, 2)}\n`,
    });
  }

  isLoadBlocked(): boolean {
    return this.store.isLoadBlocked();
  }

  private save(): void {
    if (this.store.isLoadBlocked()) {
      console.error('[companion-proactive] refused to overwrite proactive_history.json because startup read failed');
      return;
    }
    void this.store.enqueueSave().catch(() => {});
  }

  flush(): Promise<void> {
    return this.store.flush();
  }

  flushStrict(): Promise<void> {
    return this.store.flushStrict();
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
