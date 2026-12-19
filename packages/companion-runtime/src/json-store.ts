/**
 * Shared transactional JSON persistence primitive (`SerializedJsonStore<T>`).
 *
 * Guarantees across every companion module:
 * - Startup `readError`, invalid JSON, or invalid top-level shape sets `loadBlocked = true`
 *   so subsequent writes fail loudly instead of silently overwriting user data with defaults.
 * - All mutations paired with disk writes run serialized on a FIFO `saveChain` with atomic writes
 *   (`FileWriteQueue` + Windows transient lock retry) and optional `0o600` secret permissions.
 * - Targeted per-operation rollback (`transact`) reverts only that operation's own change on the
 *   live state, never clobbering concurrent mutations that landed while awaiting disk I/O.
 */
import { FileWriteQueue, readFileSafe } from './fs-utils.ts';

export type JsonParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export interface SerializedJsonStoreOptions<T> {
  file: string;
  label: string;
  createDefault: () => T;
  parse: (raw: unknown) => JsonParseResult<T> | T;
  serialize?: (value: T) => string;
  secret?: boolean;
  /** When true, accepts top-level arrays or primitives; defaults to plain object only. */
  allowNonObject?: boolean;
}

export interface JsonStoreTransaction<R, T> {
  result: R;
  rollback: (current: T) => void;
  /** Optional snapshot selector (defaults to live state right after `apply`). */
  snapshot?: (current: T) => T;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export class SerializedJsonStore<T> {
  readonly file: string;
  private readonly label: string;
  private readonly serializeFn: (value: T) => string;
  private readonly secret: boolean;
  private readonly writer = new FileWriteQueue();
  private saveChain: Promise<void> = Promise.resolve();
  private loadBlocked = false;
  private loadError: unknown = null;
  private value: T;

  constructor(private readonly opts: SerializedJsonStoreOptions<T>) {
    this.file = opts.file;
    this.label = opts.label;
    this.secret = opts.secret === true;
    this.serializeFn = opts.serialize ?? ((v: T) => JSON.stringify(v, null, 2));
    this.value = this.loadFromDisk();
  }

  private loadFromDisk(): T {
    const def = this.opts.createDefault();
    const res = readFileSafe(this.file);
    if (res.readError) {
      this.loadBlocked = true;
      this.loadError = res.readError;
      console.error(
        `[${this.label}] startup read failed for ${this.file}; blocking overwrite:`,
        res.readError instanceof Error ? res.readError.message : String(res.readError),
      );
      return def;
    }
    if (!res.exists || res.content === null) {
      return def;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(res.content);
    } catch (err) {
      this.loadBlocked = true;
      this.loadError = err;
      console.error(
        `[${this.label}] invalid JSON in ${this.file}; blocking overwrite:`,
        err instanceof Error ? err.message : String(err),
      );
      return def;
    }
    if (!this.opts.allowNonObject && !isPlainObject(parsedJson)) {
      this.loadBlocked = true;
      this.loadError = new Error('Top-level JSON value must be an object');
      console.error(`[${this.label}] non-object JSON in ${this.file}; blocking overwrite`);
      return def;
    }
    try {
      const parsed = this.opts.parse(parsedJson);
      if (isPlainObject(parsed) && 'ok' in parsed && typeof parsed.ok === 'boolean') {
        const result = parsed as JsonParseResult<T>;
        if (!result.ok) {
          this.loadBlocked = true;
          this.loadError = new Error(result.error);
          console.error(`[${this.label}] invalid schema in ${this.file}; blocking overwrite: ${result.error}`);
          return def;
        }
        return result.value;
      }
      return parsed as T;
    } catch (err) {
      this.loadBlocked = true;
      this.loadError = err;
      console.error(
        `[${this.label}] schema parse error in ${this.file}; blocking overwrite:`,
        err instanceof Error ? err.message : String(err),
      );
      return def;
    }
  }

  private assertWritable(): void {
    if (!this.loadBlocked) return;
    const detail = this.loadError instanceof Error ? this.loadError.message : String(this.loadError ?? 'unknown error');
    throw new Error(`[${this.label}] 无法写入 ${this.file}：启动读取失败（${detail}），请先修复或移除损坏文件`);
  }

  isLoadBlocked(): boolean {
    return this.loadBlocked;
  }

  getLoadError(): unknown {
    return this.loadError;
  }

  get(): T {
    return this.value;
  }

  set(next: T): void {
    this.value = next;
  }

  /** Replaces in-memory state from disk without clearing `loadBlocked` unless reload succeeds cleanly. */
  reload(): T {
    this.loadBlocked = false;
    this.loadError = null;
    this.value = this.loadFromDisk();
    return this.value;
  }

  markSeq(): number {
    return this.writer.markSeq();
  }

  /** Graceful shutdown flush: awaits all queued writes without throwing. */
  flush(): Promise<void> {
    return this.saveChain
      .then(() => undefined, () => undefined)
      .then(() => this.writer.flush());
  }

  flushStrictSince(sinceSeq: number): Promise<void> {
    return this.writer.flushStrictSince(sinceSeq);
  }

  flushStrict(): Promise<void> {
    return this.writer.flushStrict();
  }

  /** Best-effort background persist (no throw on `loadBlocked`, logs error). */
  enqueueSave(snapshot?: T): Promise<void> {
    if (this.loadBlocked) return Promise.resolve();
    const content = this.serializeFn(snapshot ?? this.value);
    return this.writer.writeAtomic(this.file, content, this.secret ? { secret: true } : undefined);
  }

  /** Strict serialized save: rejects on `loadBlocked` or write error. */
  saveStrict(snapshot?: T): Promise<void> {
    const run = async () => {
      this.assertWritable();
      const mark = this.writer.markSeq();
      const content = this.serializeFn(snapshot ?? this.value);
      await this.writer.writeAtomic(this.file, content, this.secret ? { secret: true } : undefined);
      await this.writer.flushStrictSince(mark);
    };
    const next = this.saveChain.then(run, run);
    this.saveChain = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * Serialized atomic state mutation with targeted per-operation rollback.
   * Rejects immediately if `loadBlocked` before touching memory.
   * If disk persistence fails, calls `rollback(this.value)` on the live state rather than
   * overwriting concurrent changes that may have arrived while awaiting I/O.
   */
  transact<R>(apply: (state: T) => JsonStoreTransaction<R, T>): Promise<R> {
    const run = async () => {
      this.assertWritable();
      const tx = apply(this.value);
      const target = tx.snapshot ? tx.snapshot(this.value) : this.value;
      const content = this.serializeFn(target);
      const mark = this.writer.markSeq();
      try {
        await this.writer.writeAtomic(this.file, content, this.secret ? { secret: true } : undefined);
        await this.writer.flushStrictSince(mark);
        return tx.result;
      } catch (err) {
        tx.rollback(this.value);
        throw err;
      }
    };
    const next = this.saveChain.then(run, run);
    this.saveChain = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Serializes an arbitrary async operation against `saveStrict` / `transact`. */
  runSerialized<R>(fn: () => Promise<R> | R): Promise<R> {
    const next = this.saveChain.then(() => fn(), () => fn());
    this.saveChain = next.then(() => undefined, () => undefined);
    return next;
  }
}
