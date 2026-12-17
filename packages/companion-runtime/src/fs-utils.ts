/**
 * Crash-safe atomic file writers (sync for startup/config + async non-blocking for runtime)
 * with Windows transient lock (`EPERM`/`EACCES`/`EBUSY`) retry, plus a serialized `FileWriteQueue`
 * so concurrent writes never clobber each other or stall the Electron Core event loop.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface AtomicWriteOptions {
  /** Sets POSIX file mode 0o600 for secret files (e.g. `.env.companion`). */
  secret?: boolean;
}

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function isRetryableFsError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && RETRYABLE_FS_CODES.has(code);
}

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

function renameSyncWithRetry(src: string, dest: string, maxAttempts = 5): void {
  for (let i = 0; ; i++) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      if (i + 1 >= maxAttempts || !isRetryableFsError(err)) throw err;
      // Brief spin-wait only for rare Windows AV/Indexer transient file locks
      const until = Date.now() + 15 * (i + 1);
      while (Date.now() < until) { /* spin */ }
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

export async function appendFileAsync(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, content, 'utf8');
}

/**
 * Serializes asynchronous disk writes in FIFO order while keeping the main event loop responsive.
 * Call `flush()` on graceful shutdown or in tests to await all pending writes.
 */
export class FileWriteQueue {
  private chain: Promise<void> = Promise.resolve();
  private lastError: unknown = null;

  enqueue(fn: () => Promise<void>): Promise<void> {
    const task = this.chain.then(fn, fn);
    this.chain = task.catch((err) => {
      this.lastError = err;
      console.warn('[companion-runtime] async file write failed:', err instanceof Error ? err.message : String(err));
    });
    return task;
  }

  writeAtomic(file: string, content: string, opts?: AtomicWriteOptions): Promise<void> {
    return this.enqueue(() => atomicWriteFileAsync(file, content, opts));
  }

  append(file: string, content: string): Promise<void> {
    return this.enqueue(() => appendFileAsync(file, content));
  }

  async flush(): Promise<void> {
    await this.chain;
  }

  getLastError(): unknown {
    return this.lastError;
  }
}
