/**
 * Outreach History & Topic-Cooldown Ledger for Proactive Companion:
 * - Stores recent proactive outreach messages for Decision Model soft context and Debug ledger.
 * - Tracks pre-trigger topic cooldowns (`break_reminder`, `transition`).
 * - Never blocks or rejects outbound `pet_say` tool calls.
 *
 * Invariant: entries are recorded ONLY after `finishDelivery` confirms the outreach actually reached the user.
 */
import { join } from 'node:path';
import { SerializedJsonStore } from 'companion-runtime';

export interface OutreachRecord {
  text: string;
  topicKey: string;
  angle?: string;
  deliveredAt: string;
}

const MAX_HISTORY = 80;
const DEFAULT_TOPIC_COOLDOWN_MS = 12 * 3600_000;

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
