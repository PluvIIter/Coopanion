/**
 * Crash-safe atomic file writers (sync for startup/config + async non-blocking for runtime)
 * with Windows transient lock (`EPERM`/`EACCES`/`EBUSY`) retry, plus a serialized `FileWriteQueue`
 * so concurrent writes never clobber each other or stall the Electron Core event loop.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface AtomicWriteOptions {
  /** Sets POSIX file mode 0o600 for secret files (e.g. `.env.companion`). */
  secret?: boolean;
}

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function isRetryableFsError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && RETRYABLE_FS_CODES.has(code);
}

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pauseSyncMs(ms: number): void {
  try {
    Atomics.wait(WAIT_BUF, 0, 0, ms);
  } catch {
    /* Atomics.wait unavailable on main browser thread; fall through */
  }
}

/**
 * Reads a UTF-8 file with transient Windows lock retry.
 * Distinguishes ENOENT (`exists: false`) from genuine read/permission errors (`readError` set)
 * so callers never silently overwrite existing data with empty defaults after a transient read lock.
 */
export function readFileSafe(file: string, maxAttempts = 4): { exists: boolean; content: string | null; readError?: unknown } {
  if (!existsSync(file)) return { exists: false, content: null };
  for (let i = 0; ; i++) {
    try {
      return { exists: true, content: readFileSync(file, 'utf8') };
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'ENOENT') return { exists: false, content: null };
      if (i + 1 >= maxAttempts || !isRetryableFsError(err)) {
        return { exists: true, content: null, readError: err };
      }
      pauseSyncMs(15 * (i + 1));
    }
  }
}

function renameSyncWithRetry(src: string, dest: string, maxAttempts = 5): void {
  for (let i = 0; ; i++) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      if (i + 1 >= maxAttempts || !isRetryableFsError(err)) throw err;
      pauseSyncMs(15 * (i + 1));
    }
  }
}

async function renameAsyncWithRetry(src: string, dest: string, maxAttempts = 5): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      if (i + 1 >= maxAttempts || !isRetryableFsError(err)) throw err;
      await sleepMs(20 * (i + 1));
    }
  }
}

export function atomicWriteFile(file: string, content: string, opts?: AtomicWriteOptions): void {
  mkdirSync(dirname(file), { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const tmp = `${file}.tmp-${suffix}`;
  try {
    writeFileSync(tmp, content, opts?.secret ? { encoding: 'utf8', mode: 0o600 } : 'utf8');
    renameSyncWithRetry(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

export async function atomicWriteFileAsync(file: string, content: string, opts?: AtomicWriteOptions): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const tmp = `${file}.tmp-${suffix}`;
  try {
    await writeFile(tmp, content, opts?.secret ? { encoding: 'utf8', mode: 0o600 } : 'utf8');
    await renameAsyncWithRetry(tmp, file);
  } catch (err) {
    try { await unlink(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

export async function appendFileAsync(file: string, content: string, maxAttempts = 5): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  for (let i = 0; ; i++) {
    try {
      await appendFile(file, content, 'utf8');
      return;
    } catch (err) {
      if (i + 1 >= maxAttempts || !isRetryableFsError(err)) throw err;
      await sleepMs(20 * (i + 1));
    }
  }
}

/**
 * Serializes asynchronous disk writes in FIFO order while keeping the main event loop responsive.
 * Consecutive queued `append()` calls to the same file are coalesced into a single `appendFile()`
 * syscall without ever reordering across different files or atomic writes.
 * Call `flush()` on graceful shutdown or `flushStrict()` on explicit user saves.
 */
export class FileWriteQueue {
  private readonly ops: Array<
    | { kind: 'fn'; seqs: number[]; fn: () => Promise<void> }
    | { kind: 'append'; seqs: number[]; file: string; chunks: string[] }
  > = [];
  private draining = false;
  private writeSeq = 0;
  private completedSeq = 0;
  private lastStrictCheckedSeq = 0;
  private waiters: Array<{ targetSeq: number; resolve: () => void }> = [];
  private readonly failedSeqs = new Map<number, unknown>();
  private lastError: unknown = null;

  private recordFailure(seqs: readonly number[], err: unknown): void {
    this.lastError = err;
    for (const s of seqs) this.failedSeqs.set(s, err);
    while (this.failedSeqs.size > 64) {
      const oldest = this.failedSeqs.keys().next().value;
      if (oldest === undefined) break;
      this.failedSeqs.delete(oldest);
    }
    console.warn('[companion-runtime] async file write failed:', err instanceof Error ? err.message : String(err));
  }

  private resolveReached(): void {
    const remaining: typeof this.waiters = [];
    for (const w of this.waiters) {
      if (this.completedSeq >= w.targetSeq) w.resolve();
      else remaining.push(w);
    }
    this.waiters = remaining;
  }

  private kick(): void {
    if (this.draining) return;
    this.draining = true;
    void (async () => {
      try {
        while (this.ops.length > 0) {
          const op = this.ops.shift()!;
          try {
            if (op.kind === 'append') {
              await appendFileAsync(op.file, op.chunks.join(''));
            } else {
              await op.fn();
            }
          } catch (err) {
            this.recordFailure(op.seqs, err);
          }
          const maxSeq = op.seqs[op.seqs.length - 1] ?? this.completedSeq;
          if (maxSeq > this.completedSeq) this.completedSeq = maxSeq;
          this.resolveReached();
        }
      } finally {
        this.draining = false;
        if (this.ops.length > 0) {
          this.kick();
        } else {
          this.resolveReached();
        }
      }
    })();
  }

  private waitForSeq(targetSeq: number): Promise<void> {
    if (this.completedSeq >= targetSeq) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waiters.push({ targetSeq, resolve });
    });
  }

  enqueue(fn: () => Promise<void>): Promise<void> {
    const seq = ++this.writeSeq;
    this.ops.push({ kind: 'fn', seqs: [seq], fn });
    this.kick();
    return this.waitForSeq(seq);
  }

  writeAtomic(file: string, content: string, opts?: AtomicWriteOptions): Promise<void> {
    return this.enqueue(() => atomicWriteFileAsync(file, content, opts));
  }

  /**
   * Queues an atomic write in FIFO order and rejects strictly if *this* write fails,
   * without being poisoned by unrelated concurrent writes or `failedSeqs` eviction.
   */
  writeAtomicStrict(file: string, content: string, opts?: AtomicWriteOptions): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const seq = ++this.writeSeq;
      this.ops.push({
        kind: 'fn',
        seqs: [seq],
        fn: async () => {
          try {
            await atomicWriteFileAsync(file, content, opts);
            resolve();
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
            throw err;
          }
        },
      });
      this.kick();
    });
  }

  append(file: string, content: string): Promise<void> {
    const seq = ++this.writeSeq;
    const tail = this.ops.at(-1);
    if (tail && tail.kind === 'append' && tail.file === file) {
      tail.chunks.push(content);
      tail.seqs.push(seq);
    } else {
      this.ops.push({ kind: 'append', seqs: [seq], file, chunks: [content] });
    }
    this.kick();
    return this.waitForSeq(seq);
  }

  /** Returns the current write sequence watermark for pairing with `flushStrictSince()`. */
  markSeq(): number {
    return this.writeSeq;
  }

  /** Graceful shutdown flush: awaits all currently queued writes without throwing. */
  async flush(): Promise<void> {
    await this.waitForSeq(this.writeSeq);
  }

  /**
   * Awaits all writes enqueued up to this call and throws if any write in `(sinceSeq, targetSeq]` failed.
   * Use with `markSeq()` around multi-stage async operations so earlier write failures cannot slip past `completedSeq`.
   */
  async flushStrictSince(sinceSeq: number): Promise<void> {
    const targetSeq = this.writeSeq;
    await this.waitForSeq(targetSeq);
    for (let s = targetSeq; s > sinceSeq; s--) {
      if (this.failedSeqs.has(s)) {
        const err = this.failedSeqs.get(s);
        throw err instanceof Error ? err : new Error(String(err));
      }
    }
  }

  /**
   * Strict RPC save flush: awaits up to the write sequence enqueued before this call, and throws if
   * any write in `(lastStrictCheckedSeq, targetSeq]` failed. Advances the strict watermark so
   * already-completed failures before this call are caught, concurrent callers isolate their own
   * windows, and a reported failure never poisons unrelated future saves.
   */
  async flushStrict(): Promise<void> {
    const sinceSeq = this.lastStrictCheckedSeq;
    const targetSeq = this.writeSeq;
    if (targetSeq > this.lastStrictCheckedSeq) {
      this.lastStrictCheckedSeq = targetSeq;
    }
    await this.waitForSeq(targetSeq);
    for (let s = targetSeq; s > sinceSeq; s--) {
      if (this.failedSeqs.has(s)) {
        const err = this.failedSeqs.get(s);
        throw err instanceof Error ? err : new Error(String(err));
      }
    }
  }

  getLastError(): unknown {
    return this.lastError;
  }
}
