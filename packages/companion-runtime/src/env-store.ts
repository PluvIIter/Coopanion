/**
 * Unified single-owner secret store for `<deployDir>/.env.companion`.
 *
 * All subsystems that persist companion secrets (auxiliary model tiers, web search engines, TTS)
 * MUST share one `CompanionEnvStore` instance so concurrent updates never clobber sibling keys
 * and in-memory reads (`has`, `get`) are immediately consistent before disk flush completes.
 */
import { join } from 'node:path';
import { FileWriteQueue, readFileSafe } from './fs-utils.ts';

function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function serializeDotEnv(map: Record<string, string>): string {
  const lines = Object.entries(map)
    .filter(([, v]) => v.length > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function sanitizeEnvValue(raw: string): string {
  const cleaned = raw.trim();
  if (/[\r\n]/.test(cleaned)) {
    throw new Error('密钥不能包含换行符');
  }
  return cleaned;
}

export class CompanionEnvStore {
  readonly filePath: string;
  private cache: Record<string, string> | null = null;
  private persistedDirty = false;
  private writeGen = 0;
  private readonly writer = new FileWriteQueue();

  constructor(dir: string) {
    this.filePath = join(dir, '.env.companion');
  }

  private ensureLoaded(strict = false): Record<string, string> {
    if (this.cache) return this.cache;
    const res = readFileSafe(this.filePath);
    if (!res.exists) {
      this.cache = {};
      return this.cache;
    }
    if (res.readError || res.content === null) {
      const msg = res.readError instanceof Error ? res.readError.message : String(res.readError ?? 'unknown error');
      console.warn(`[companion-runtime] failed to read ${this.filePath}:`, msg);
      if (strict) {
        throw new Error(`读取本地密钥文件失败（${msg}），为防止覆盖已有密钥已取消保存`);
      }
      // Do NOT cache `{}` on transient read failure so a later read/write can still recover
      return {};
    }
    this.cache = parseDotEnv(res.content);
    return this.cache;
  }

  /** Reads a secret from `.env.companion` (falling back to `process.env[key]` when unset). */
  get(key: string): string {
    const fileVal = this.ensureLoaded()[key];
    if (fileVal) return fileVal;
    const fromEnv = process.env[key];
    return fromEnv ? fromEnv.trim() : '';
  }

  /** Reads a secret stored in `.env.companion` only (ignores `process.env` fallback). */
  getStored(key: string): string {
    return this.ensureLoaded()[key] ?? '';
  }

  /** Restores a single key in the in-memory cache without queueing a disk write (used for failed-write rollback). */
  restoreMemory(key: string, value: string | null | undefined): void {
    if (!this.cache) return;
    const cleaned = value?.trim() ?? '';
    if (cleaned) this.cache[key] = cleaned;
    else delete this.cache[key];
  }

  /** True when `key` has a non-empty value in `.env.companion` or `process.env`. */
  has(key: string): boolean {
    return this.get(key).length > 0;
  }

  /** Updates or deletes a single key and queues an atomic mode-0600 write. */
  set(key: string, value: string | null | undefined): void {
    this.setMany({ [key]: value ?? null });
  }

  /**
   * Atomically updates multiple keys in memory and queues one serialized disk write.
   * Passing `null` or `''` deletes the key.
   */
  setMany(patch: Record<string, string | null | undefined>): boolean {
    // Validate all incoming keys and values up-front before mutating state
    const cleanedEntries: Array<[string, string]> = [];
    for (const [rawKey, rawVal] of Object.entries(patch)) {
      const key = rawKey.trim();
      if (!key) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`无效的环境变量名：${key}`);
      }
      if (rawVal === null || rawVal === undefined || rawVal === '') {
        cleanedEntries.push([key, '']);
      } else {
        cleanedEntries.push([key, sanitizeEnvValue(rawVal)]);
      }
    }
    const next = { ...this.ensureLoaded(true) };
    let dirty = false;
    for (const [key, cleaned] of cleanedEntries) {
      if (cleaned) {
        if (next[key] !== cleaned) {
          next[key] = cleaned;
          dirty = true;
        }
      } else if (key in next) {
        delete next[key];
        dirty = true;
      }
    }
    if (!dirty && !this.persistedDirty) return false;
    this.cache = next;
    this.persistedDirty = true;
    const gen = ++this.writeGen;
    const beforeSeq = this.writer.markSeq();
    void this.writer.writeAtomic(this.filePath, serializeDotEnv(next), { secret: true });
    void this.writer.flushStrictSince(beforeSeq).then(() => {
      if (this.writeGen === gen) this.persistedDirty = false;
    }, () => {
      // Keep persistedDirty = true so a subsequent retry with the same secret re-enqueues a disk write
    });
    return true;
  }

  /** Returns the current write sequence watermark for pairing with `flushStrictSince()`. */
  markSeq(): number {
    return this.writer.markSeq();
  }

  /** Awaits all queued writes and throws if any write after `sinceSeq` failed. */
  flushStrictSince(sinceSeq: number): Promise<void> {
    return this.writer.flushStrictSince(sinceSeq);
  }

  /** Awaits all queued writes to `.env.companion` (non-throwing, for shutdown). */
  flush(): Promise<void> {
    return this.writer.flush();
  }

  /** Awaits all queued writes and throws if persistence failed (for RPC saves). */
  flushStrict(): Promise<void> {
    return this.writer.flushStrict();
  }
}
