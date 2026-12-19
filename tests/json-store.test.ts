import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SerializedJsonStore } from '../packages/companion-runtime/src/json-store.ts';

const dirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'coo-json-store-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe('SerializedJsonStore', () => {
  it('loads defaults when file is missing and persists strictly', async () => {
    const file = join(makeTmpDir(), 'state.json');
    const store = new SerializedJsonStore<{ items: string[]; count: number }>({
      file,
      label: 'test',
      createDefault: () => ({ items: [], count: 0 }),
      parse: (raw) => {
        const obj = raw as { items?: unknown; count?: unknown };
        if (!Array.isArray(obj.items) || typeof obj.count !== 'number') {
          return { ok: false, error: 'bad shape' };
        }
        return { ok: true, value: { items: obj.items.map(String), count: obj.count } };
      },
    });
    expect(store.isLoadBlocked()).toBe(false);
    await store.transact((s) => {
      s.items.push('a');
      s.count += 1;
      return {
        result: 'ok',
        rollback: (cur) => {
          const idx = cur.items.indexOf('a');
          if (idx >= 0) cur.items.splice(idx, 1);
          cur.count -= 1;
        },
      };
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ items: ['a'], count: 1 });
  });

  it('sets loadBlocked on invalid JSON or non-object top-level JSON and refuses to overwrite', async () => {
    const dir = makeTmpDir();
    const badJsonFile = join(dir, 'bad.json');
    writeFileSync(badJsonFile, '{not valid json', 'utf8');
    const badStore = new SerializedJsonStore<{ ok: boolean }>({
      file: badJsonFile,
      label: 'test',
      createDefault: () => ({ ok: true }),
      parse: (raw) => ({ ok: Boolean((raw as { ok?: unknown }).ok) }),
    });
    expect(badStore.isLoadBlocked()).toBe(true);
    await expect(badStore.saveStrict()).rejects.toThrow();
    expect(readFileSync(badJsonFile, 'utf8')).toBe('{not valid json');

    const arrayFile = join(dir, 'array.json');
    writeFileSync(arrayFile, '[1,2,3]', 'utf8');
    const arrStore = new SerializedJsonStore<{ ok: boolean }>({
      file: arrayFile,
      label: 'test',
      createDefault: () => ({ ok: true }),
      parse: () => ({ ok: true }),
    });
    expect(arrStore.isLoadBlocked()).toBe(true);
    await expect(arrStore.transact(() => ({ result: 1, rollback: () => {} }))).rejects.toThrow();
    expect(readFileSync(arrayFile, 'utf8')).toBe('[1,2,3]');
  });

  it('applies targeted rollback on write failure without clobbering concurrent in-memory mutations', async () => {
    // Use a directory path where a file is expected so atomic rename fails reliably on Windows & POSIX.
    const dir = makeTmpDir();
    const store = new SerializedJsonStore<{ items: string[] }>({
      file: join(dir, 'items.json'),
      label: 'test',
      createDefault: () => ({ items: ['base'] }),
      parse: (raw) => ({ items: Array.isArray((raw as { items?: unknown }).items) ? ((raw as { items: string[] }).items) : [] }),
    });

    // Trigger failure by sabotaging rename via a target directory collision.
    const blockingDir = join(dir, 'items.json');
    writeFileSync(join(dir, 'tmp-marker'), '1');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(blockingDir, { recursive: true });

    const tx = store.transact((s) => {
      s.items.push('failed-add');
      return {
        result: 'added',
        rollback: (cur) => {
          const i = cur.items.indexOf('failed-add');
          if (i >= 0) cur.items.splice(i, 1);
        },
      };
    });
    // Simulate a concurrent in-memory mutation arriving while disk write is in flight.
    store.get().items.push('concurrent-keep');

    await expect(tx).rejects.toThrow();
    expect(store.get().items).toEqual(['base', 'concurrent-keep']);
  });

  it('serializes concurrent transactions in FIFO order', async () => {
    const file = join(makeTmpDir(), 'seq.json');
    const store = new SerializedJsonStore<{ log: string[] }>({
      file,
      label: 'test',
      createDefault: () => ({ log: [] }),
      parse: (raw) => ({ log: (raw as { log: string[] }).log }),
    });

    await Promise.all([
      store.transact((s) => {
        s.log.push('one');
        return { result: 1, rollback: () => {} };
      }),
      store.transact((s) => {
        s.log.push('two');
        return { result: 2, rollback: () => {} };
      }),
      store.transact((s) => {
        s.log.push('three');
        return { result: 3, rollback: () => {} };
      }),
    ]);

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ log: ['one', 'two', 'three'] });
  });

  it('rolls back when serialize throws and skips disk write on skipWrite (P1-5)', async () => {
    const dir = makeTmpDir();
    const file = join(dir, 'ser.json');
    let failSer = true;
    const store = new SerializedJsonStore<{ items: string[] }>({
      file,
      label: 'test',
      createDefault: () => ({ items: ['ok'] }),
      parse: (raw) => ({ items: (raw as { items: string[] }).items }),
      serialize: (v) => {
        if (failSer) throw new Error('serialize boom');
        return JSON.stringify(v);
      },
    });

    await expect(store.transact((s) => {
      s.items.push('bad');
      return {
        result: 'added',
        rollback: (cur) => {
          const i = cur.items.indexOf('bad');
          if (i >= 0) cur.items.splice(i, 1);
        },
      };
    })).rejects.toThrow('serialize boom');
    expect(store.get().items).toEqual(['ok']);

    // skipWrite returns immediately without calling serialize or writing a file
    const res = await store.transact(() => ({ result: 'noop', skipWrite: true, rollback: () => {} }));
    expect(res).toBe('noop');

    // Unrelated failing write on the same store does not break a valid transact()
    failSer = false;
    await store.transact((s) => {
      s.items.push('persisted');
      return { result: 'ok', rollback: () => {} };
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ items: ['ok', 'persisted'] });
  });
});
