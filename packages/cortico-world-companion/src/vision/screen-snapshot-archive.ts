/**
 * Disk-backed rolling screen snapshot archive (`<deployDir>/context/snapshots/`).
 *
 * Stores periodic low-frequency JPEG captures next to `index.json` (excluded from WebDAV sync
 * and Git snapshots). Enforces `maxCount` eviction, startup orphan/missing-file reconciliation,
 * and retroactive filtering against current `sensitivePatterns` & `trackBrowserTitles`.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isSensitiveWindow, parseBrowserTitle, type ActivityScene } from 'companion-context';
import { SerializedJsonStore } from 'companion-runtime';

export interface ScreenSnapshotEntry {
  id: string;
  ts: number;
  file: string;
  width: number;
  height: number;
  bytes: number;
  processName: string | null;
  title: string | null;
  browserPageTitle: string | null;
  appLabel: string;
  scene: ActivityScene;
}

export interface SnapshotArchiveStats {
  count: number;
  totalBytes: number;
  oldestAt: number | null;
  newestAt: number | null;
}

export interface SnapshotQueryOptions {
  minutesAgo?: number;
  startTimeMs?: number;
  endTimeMs?: number;
  processPattern?: string;
  titlePattern?: string;
  scene?: ActivityScene;
  sensitivePatterns?: readonly string[];
  trackBrowserTitles?: boolean;
  nowMs?: number;
}

export interface LoadedSnapshotFrame {
  entry: ScreenSnapshotEntry;
  bytes: Buffer;
}

interface SnapshotIndexFile {
  version: 1;
  entries: ScreenSnapshotEntry[];
}

const SNAP_FILE_RE = /^snap-\d+-[a-z0-9-]+\.jpg$/i;

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch { /* ignore missing or locked file during best-effort cleanup */ }
}

function isSafeSnapFilename(name: string): boolean {
  return Boolean(name) && basename(name) === name && SNAP_FILE_RE.test(name);
}

function sanitizeEntryForRead(
  entry: ScreenSnapshotEntry,
  sensitivePatterns: readonly string[],
  trackBrowserTitles: boolean,
): ScreenSnapshotEntry | null {
  const combinedTitle = [entry.title, entry.browserPageTitle].filter(Boolean).join(' ');
  if (isSensitiveWindow({ processName: entry.processName, title: combinedTitle || null }, sensitivePatterns) !== null) {
    return null;
  }
  if (!trackBrowserTitles && parseBrowserTitle(entry.processName, entry.title).isBrowser) {
    return {
      ...entry,
      title: null,
      browserPageTitle: null,
    };
  }
  return { ...entry };
}

function pickEvenly<T>(items: readonly T[], maxCount: number): T[] {
  const limit = Math.max(1, Math.min(6, Math.round(maxCount)));
  if (items.length <= limit) return [...items];
  if (limit === 1) return [items.at(-1)!];
  const out: T[] = [];
  const step = (items.length - 1) / (limit - 1);
  const used = new Set<number>();
  for (let i = 0; i < limit; i++) {
    const idx = i === limit - 1 ? items.length - 1 : Math.round(i * step);
    if (!used.has(idx)) {
      used.add(idx);
      out.push(items[idx]!);
    }
  }
  return out;
}

export class ScreenSnapshotArchive {
  readonly dir: string;
  private readonly store: SerializedJsonStore<SnapshotIndexFile>;
  private opChain: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.store = new SerializedJsonStore<SnapshotIndexFile>({
      file: join(dir, 'index.json'),
      label: 'screen-snapshots',
      createDefault: () => ({ version: 1, entries: [] }),
      parse: (raw) => {
        const parsed = raw as { entries?: unknown };
        if (!Array.isArray(parsed?.entries)) {
          return { ok: false, error: 'top-level entries array is missing' };
        }
        const entries = parsed.entries.filter((e): e is ScreenSnapshotEntry => (
          Boolean(e)
          && typeof e === 'object'
          && typeof (e as ScreenSnapshotEntry).id === 'string'
          && typeof (e as ScreenSnapshotEntry).ts === 'number'
          && Number.isFinite((e as ScreenSnapshotEntry).ts)
          && typeof (e as ScreenSnapshotEntry).file === 'string'
          && isSafeSnapFilename((e as ScreenSnapshotEntry).file)
        )).sort((a, b) => a.ts - b.ts);
        return { ok: true, value: { version: 1, entries } };
      },
      serialize: (s) => `${JSON.stringify(s, null, 2)}\n`,
    });
    this.reconcileOnStartup();
  }

  private reconcileOnStartup(): void {
    const cur = this.store.get().entries;
    const kept: ScreenSnapshotEntry[] = [];
    const referenced = new Set<string>();
    for (const e of cur) {
      if (existsSync(join(this.dir, e.file))) {
        kept.push(e);
        referenced.add(e.file);
      }
    }
    let changed = kept.length !== cur.length;
    if (!this.store.isLoadBlocked()) {
      try {
        for (const name of readdirSync(this.dir)) {
          if (SNAP_FILE_RE.test(name) && !referenced.has(name)) {
            safeUnlink(join(this.dir, name));
          }
          if (name.includes('.tmp-') && name.endsWith('.tmp')) {
            safeUnlink(join(this.dir, name));
          }
        }
      } catch { /* ignore unreadable dir during reconciliation */ }
    }
    if (changed && !this.store.isLoadBlocked()) {
      this.store.get().entries = kept;
      void this.store.enqueueSave({ version: 1, entries: kept }).catch(() => {});
    }
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.then(() => undefined, () => undefined);
    return next;
  }

  isLoadBlocked(): boolean {
    return this.store.isLoadBlocked();
  }

  async append(
    meta: Omit<ScreenSnapshotEntry, 'id' | 'file' | 'bytes'>,
    jpegBytes: Buffer,
    maxCount: number,
  ): Promise<ScreenSnapshotEntry | null> {
    if (this.store.isLoadBlocked() || jpegBytes.byteLength === 0) return null;
    const limit = Math.max(10, Math.min(500, Math.round(maxCount)));
    return this.enqueueOp(async () => {
      const id = randomUUID().slice(0, 8);
      const file = `snap-${Math.trunc(meta.ts)}-${id}.jpg`;
      const absPath = join(this.dir, file);
      const tmpPath = join(this.dir, `${file}.tmp-${process.pid}-${Date.now()}.tmp`);
      try {
        mkdirSync(this.dir, { recursive: true });
        writeFileSync(tmpPath, jpegBytes);
        renameSync(tmpPath, absPath);
      } catch (err) {
        safeUnlink(tmpPath);
        console.warn('[screen-snapshots] failed to write snapshot image:', err instanceof Error ? err.message : String(err));
        return null;
      }

      const entry: ScreenSnapshotEntry = {
        ...meta,
        id,
        file,
        bytes: jpegBytes.byteLength,
      };
      const evicted: string[] = [];
      try {
        await this.store.transact((state) => {
          const prev = [...state.entries];
          const nextEntries = [...state.entries, entry].sort((a, b) => a.ts - b.ts);
          while (nextEntries.length > limit) {
            const dropped = nextEntries.shift()!;
            evicted.push(dropped.file);
          }
          state.entries = nextEntries;
          return {
            result: entry,
            rollback: (live) => {
              live.entries = prev;
            },
          };
        });
      } catch (err) {
        safeUnlink(absPath);
        console.warn('[screen-snapshots] failed to update index:', err instanceof Error ? err.message : String(err));
        return null;
      }
      for (const oldFile of evicted) {
        if (isSafeSnapFilename(oldFile)) safeUnlink(join(this.dir, oldFile));
      }
      if (evicted.includes(entry.file)) return null;
      return { ...entry };
    });
  }

  async pruneToCount(maxCount: number): Promise<number> {
    if (this.store.isLoadBlocked()) return 0;
    const limit = Math.max(10, Math.min(500, Math.round(maxCount)));
    return this.enqueueOp(async () => {
      const evicted: string[] = [];
      await this.store.transact((state) => {
        const prev = [...state.entries];
        const nextEntries = [...state.entries];
        while (nextEntries.length > limit) {
          evicted.push(nextEntries.shift()!.file);
        }
        state.entries = nextEntries;
        return {
          result: evicted.length,
          rollback: (live) => {
            live.entries = prev;
          },
        };
      });
      for (const oldFile of evicted) {
        if (isSafeSnapFilename(oldFile)) safeUnlink(join(this.dir, oldFile));
      }
      return evicted.length;
    });
  }

  query(opts: SnapshotQueryOptions = {}): ScreenSnapshotEntry[] {
    const nowMs = opts.nowMs ?? Date.now();
    const minTs = typeof opts.startTimeMs === 'number' && Number.isFinite(opts.startTimeMs)
      ? opts.startTimeMs
      : (typeof opts.minutesAgo === 'number' && Number.isFinite(opts.minutesAgo) && opts.minutesAgo > 0
          ? nowMs - opts.minutesAgo * 60_000
          : -Infinity);
    const maxTs = typeof opts.endTimeMs === 'number' && Number.isFinite(opts.endTimeMs)
      ? opts.endTimeMs
      : Infinity;
    const procNeedle = opts.processPattern?.trim().toLowerCase() ?? '';
    const titleNeedle = opts.titlePattern?.trim().toLowerCase() ?? '';
    const sensitivePatterns = opts.sensitivePatterns ?? [];
    const trackBrowserTitles = opts.trackBrowserTitles !== false;

    const out: ScreenSnapshotEntry[] = [];
    for (const raw of this.store.get().entries) {
      if (raw.ts < minTs || raw.ts > maxTs) continue;
      if (opts.scene && raw.scene !== opts.scene) continue;
      const safe = sanitizeEntryForRead(raw, sensitivePatterns, trackBrowserTitles);
      if (!safe) continue;
      if (procNeedle) {
        const procHay = `${safe.processName ?? ''} ${safe.appLabel ?? ''}`.toLowerCase();
        if (!procHay.includes(procNeedle)) continue;
      }
      if (titleNeedle) {
        const titleHay = `${safe.title ?? ''} ${safe.browserPageTitle ?? ''}`.toLowerCase();
        if (!titleHay.includes(titleNeedle)) continue;
      }
      out.push(safe);
    }
    return out;
  }

  loadFrames(entries: readonly ScreenSnapshotEntry[], maxFrames = 4, frameId?: string): LoadedSnapshotFrame[] {
    const chosen = frameId
      ? entries.filter((e) => e.id === frameId)
      : pickEvenly(entries, maxFrames);
    const loaded: LoadedSnapshotFrame[] = [];
    for (const entry of chosen) {
      if (!isSafeSnapFilename(entry.file)) continue;
      const absPath = join(this.dir, entry.file);
      try {
        if (!existsSync(absPath)) continue;
        const bytes = readFileSync(absPath);
        if (bytes.byteLength > 0) loaded.push({ entry, bytes });
      } catch { /* skip unreadable evicted frame */ }
    }
    return loaded;
  }

  async clearAll(): Promise<number> {
    if (this.store.isLoadBlocked()) {
      throw new Error('截图归档索引文件损坏，已保护性阻止清空操作');
    }
    return this.enqueueOp(async () => {
      const removedFiles = new Set<string>();
      const prevCount = this.store.get().entries.length;
      await this.store.transact((state) => {
        const prev = [...state.entries];
        for (const e of prev) removedFiles.add(e.file);
        state.entries = [];
        return {
          result: prev.length,
          rollback: (live) => {
            live.entries = prev;
          },
        };
      });
      try {
        for (const name of readdirSync(this.dir)) {
          if (SNAP_FILE_RE.test(name)) removedFiles.add(name);
        }
      } catch { /* ignore */ }
      for (const name of removedFiles) {
        if (isSafeSnapFilename(name)) safeUnlink(join(this.dir, name));
      }
      return Math.max(prevCount, removedFiles.size);
    });
  }

  getStats(): SnapshotArchiveStats {
    const entries = this.store.get().entries;
    if (entries.length === 0) {
      return { count: 0, totalBytes: 0, oldestAt: null, newestAt: null };
    }
    let totalBytes = 0;
    for (const e of entries) totalBytes += e.bytes || 0;
    return {
      count: entries.length,
      totalBytes,
      oldestAt: entries[0]!.ts,
      newestAt: entries.at(-1)!.ts,
    };
  }

  async flush(): Promise<void> {
    await this.opChain;
    await this.store.flush();
  }

  async flushStrict(): Promise<void> {
    await this.opChain;
    await this.store.flushStrict();
  }
}
