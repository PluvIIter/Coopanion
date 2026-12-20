/**
 * Lightweight natural-condition commitment store (`promises.json`).
 *
 * Keeps up to `MAX_ACTIVE_PROMISES` (10) active verbal promises made by the user
 * (e.g., "remind me to drink water when I finish this game round"). Automatically
 * prunes expired entries on read/write. Never injected into the static system prefix.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SerializedJsonStore } from 'companion-runtime';

export const MAX_ACTIVE_PROMISES = 10;
export const DEFAULT_PROMISE_EXPIRE_HOURS = 12;
export const MIN_PROMISE_EXPIRE_HOURS = 1;
export const MAX_PROMISE_EXPIRE_HOURS = 72;

export interface CompanionPromise {
  id: string;
  condition: string;
  note: string;
  createdAt: number;
  expiresAt: number;
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function sanitizePromiseList(raw: unknown): CompanionPromise[] {
  if (!Array.isArray(raw)) return [];
  const out: CompanionPromise[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = cleanText(rec.id, 64);
    const condition = cleanText(rec.condition, 160);
    const note = cleanText(rec.note, 200);
    const createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
    const expiresAt = typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt) ? rec.expiresAt : 0;
    if (!id || seen.has(id) || !condition || !note || createdAt <= 0 || expiresAt <= createdAt) continue;
    seen.add(id);
    out.push({ id, condition, note, createdAt, expiresAt });
    if (out.length >= MAX_ACTIVE_PROMISES) break;
  }
  return out;
}

export class PromiseStore {
  private readonly store: SerializedJsonStore<CompanionPromise[]>;
  private readonly now: () => number;

  constructor(dir: string, now?: () => number) {
    this.now = now ?? Date.now;
    mkdirSync(dir, { recursive: true });
    this.store = new SerializedJsonStore<CompanionPromise[]>({
      file: join(dir, 'promises.json'),
      label: 'companion-promises',
      createDefault: () => [],
      parse: (raw) => {
        if (!Array.isArray(raw)) return { ok: false, error: 'non-array JSON in proactive/promises.json' };
        return { ok: true, value: sanitizePromiseList(raw) };
      },
      serialize: (list) => `${JSON.stringify(list, null, 2)}\n`,
    });
  }

  listActive(nowMs = this.now()): CompanionPromise[] {
    return this.store.get()
      .filter((p) => p.expiresAt > nowMs)
      .map((p) => ({ ...p }));
  }

  async add(input: {
    condition: string;
    note: string;
    expireHours?: number;
    nowMs?: number;
  }): Promise<CompanionPromise | { error: string }> {
    const condition = cleanText(input.condition, 160);
    const note = cleanText(input.note, 200);
    if (!condition || !note) {
      return { error: 'Both condition and note are required.' };
    }
    const rawHours = typeof input.expireHours === 'number' && Number.isFinite(input.expireHours)
      ? Math.round(input.expireHours)
      : DEFAULT_PROMISE_EXPIRE_HOURS;
    const expireHours = Math.max(MIN_PROMISE_EXPIRE_HOURS, Math.min(MAX_PROMISE_EXPIRE_HOURS, rawHours));
    const nowMs = input.nowMs ?? this.now();
    const item: CompanionPromise = {
      id: `pr-${randomUUID().slice(0, 8)}`,
      condition,
      note,
      createdAt: nowMs,
      expiresAt: nowMs + expireHours * 3_600_000,
    };
    const outcome = await this.store.transact<CompanionPromise | { error: string }>((cur) => {
      const prev = cur.map((p) => ({ ...p }));
      const pruned = cur.filter((p) => p.expiresAt > nowMs);
      if (pruned.length >= MAX_ACTIVE_PROMISES) {
        return {
          result: { error: `Maximum of ${MAX_ACTIVE_PROMISES} active promises reached; finish or remove one first.` } as const,
          rollback: () => {},
        };
      }
      cur.splice(0, cur.length, ...pruned, item);
      return {
        result: { ...item } as const,
        rollback: (live) => {
          live.splice(0, live.length, ...prev);
        },
      };
    });
    return outcome;
  }

  async remove(id: string, nowMs = this.now()): Promise<boolean> {
    const target = id.trim();
    if (!target) return false;
    return this.store.transact((cur) => {
      const prev = cur.map((p) => ({ ...p }));
      const next = cur.filter((p) => p.expiresAt > nowMs && p.id !== target);
      const removed = prev.some((p) => p.id === target);
      cur.splice(0, cur.length, ...next);
      return {
        result: removed,
        rollback: (live) => {
          live.splice(0, live.length, ...prev);
        },
      };
    });
  }

  flush(): Promise<void> {
    return this.store.flush();
  }
}
