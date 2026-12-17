/**
 * Crash-safe atomic file writers (sync for startup/config + async non-blocking for runtime)
 * and a serialized per-directory `FileWriteQueue` so concurrent writes never clobber each other
 * or stall the Electron Core event loop.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface AtomicWriteOptions {
  /** Sets POSIX file mode 0o600 for secret files (e.g. `.env.companion`). */
  secret?: boolean;
}

export function atomicWriteFile(file: string, content: string, opts?: AtomicWriteOptions): void {
  mkdirSync(dirname(file), { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const tmp = `${file}.tmp-${suffix}`;
  try {
    writeFileSync(tmp, content, opts?.secret ? { encoding: 'utf8', mode: 0o600 } : 'utf8');
    renameSync(tmp, file);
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
    await rename(tmp, file);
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
