/**
 * Shared crash-safe atomic file writer with random temp suffix (`.tmp-*`) and automatic cleanup.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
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
