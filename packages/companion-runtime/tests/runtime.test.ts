import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuxiliaryModelClient,
  BackgroundQueue,
  CompanionEnvStore,
  DEFAULT_DECISION_BASE_URL,
  extractJson,
  FileWriteQueue,
  ModelPoolStore,
  PRIMARY_CHAT_PROFILE_ID,
  sanitizeBaseUrl,
  stripThinkingBlocks,
  truncateHeadTailTokens,
  truncateToTokens,
} from '../src/index.ts';

const dirs: string[] = [];
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'companion-rt-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('budget helpers', () => {
  it('strips thinking tags, extracts fenced JSON, and truncates safely', () => {
    expect(stripThinkingBlocks('<think>hidden</think>{"ok":true}')).toBe('{"ok":true}');
    expect(extractJson<{ ok: boolean }>('```json\n{"ok":true}\n```')).toEqual({ ok: true });
    expect(truncateToTokens('a'.repeat(500), 10).length).toBeLessThan(500);
    expect(truncateHeadTailTokens('HEAD_' + 'x'.repeat(500) + '_TAIL', 20)).toContain('HEAD_');
  });

  it('rejects malformed URLs and credentials in sanitizeBaseUrl', () => {
    expect(sanitizeBaseUrl('https://user:pass@example.com/v1')).toBe('');
    expect(sanitizeBaseUrl('ftp://example.com/v1')).toBe('');
    expect(sanitizeBaseUrl('https://example.com/v1?foo=1')).toBe('');
    expect(sanitizeBaseUrl('https://example.com/v1/')).toBe('https://example.com/v1');
  });
});

describe('ModelPoolStore (Decision-only) & AuxiliaryModelClient', () => {
  it('delegates chat/chatJson directly to primaryInvoker and honors primaryThinking', async () => {
    const dir = makeDir();
    const store = new ModelPoolStore(dir, () => ({ available: true, model: 'primary-m', providerName: 'main', kind: 'coo' }));
    let seenThinking: boolean | undefined;
    const client = new AuxiliaryModelClient({
      store,
      primaryInvoker: async (req) => {
        seenThinking = req.thinking;
        return { text: '{"ok":true}', model: 'primary-m', promptTokens: 12, completionTokens: 4 };
      },
    });
    expect(await client.chatJson<{ ok: boolean }>({
      slot: 'expression.analysis',
      messages: [{ role: 'user', content: 'hi' }],
      maxCompletionTokens: 64,
      timeoutMs: 5_000,
    })).toEqual({ ok: true });
    expect(seenThinking).toBe(false);

    store.setPrimaryThinking(true);
    await client.chat({
      slot: 'expression.analysis',
      messages: [{ role: 'user', content: 'hi' }],
      maxCompletionTokens: 64,
      timeoutMs: 5_000,
    });
    expect(seenThinking).toBe(true);
    await store.flush();
  });

  it('isolates stale in-flight failures across breakerEpoch and hashes API keys', async () => {
    const dir = makeDir();
    const envStore = new CompanionEnvStore(dir);
    const store = new ModelPoolStore(dir, undefined, envStore);
    store.upsertProfile({
      id: 'dec-race',
      capability: 'decision',
      baseUrl: DEFAULT_DECISION_BASE_URL,
      model: 'gemini-decision-2',
      apiKey: 'sk-old-1111',
    });
    store.bindSlot('proactive.watch', 'dec-race');

    let now = 1_000_000;
    let rejectPending!: (err: Error) => void;
    let mode: 'pending' | 'ok' | '422' = 'pending';
    const client = new AuxiliaryModelClient({
      store,
      now: () => now,
      failureThreshold: 1,
      cooldownMs: 60_000,
      fetchImpl: (async () => {
        if (mode === 'pending') {
          return new Promise<Response>((_res, rej) => { rejectPending = rej; });
        }
        if (mode === '422') {
          return new Response('bad request', { status: 422 });
        }
        return new Response(JSON.stringify({
          answers: { ping: { type: 'noul', noul: 0.9, confidence: 0.9 } },
          usage: { inputTokens: 10 },
        }), { status: 200 });
      }) as typeof fetch,
    });

    const stale = client.decide({
      slot: 'proactive.watch',
      input: [{ type: 'text', text: 'hi' }],
      questions: { ping: { type: 'noul', instructions: '?' } },
      timeoutMs: 5_000,
    });
    store.upsertProfile({ id: 'dec-race', capability: 'decision', apiKey: 'sk-new-2222' });
    rejectPending(new Error('old endpoint timeout'));
    expect(await stale).toBeNull();
    expect(client.isCircuitOpen('dec-race')).toBe(false);

    mode = '422';
    expect(await client.decide({
      slot: 'proactive.watch',
      input: [{ type: 'text', text: 'hi' }],
      questions: { ping: { type: 'noul', instructions: '?' } },
      timeoutMs: Number.NaN,
    })).toBeNull();
    expect(client.isCircuitOpen('dec-race')).toBe(true);
    expect(await client.testProfile(PRIMARY_CHAT_PROFILE_ID)).toMatchObject({ ok: false });
    await store.flush();
    await envStore.flush();
  });
});

describe('BackgroundQueue & FileWriteQueue', () => {
  it('catches already-completed write failures in FileWriteQueue.flushStrict without poisoning subsequent saves', async () => {
    const file = join(makeDir(), 'blocked');
    mkdirSync(file, { recursive: true });
    const q = new FileWriteQueue();
    await q.writeAtomic(file, 'bad').catch(() => {});
    await expect(q.flushStrict()).rejects.toThrow();

    const good = join(makeDir(), 'ok.txt');
    void q.writeAtomic(good, 'hello');
    await q.flushStrict();
    expect(readFileSync(good, 'utf8')).toBe('hello');
  });

  it('isolates concurrent callers on a shared FileWriteQueue via markSeq and flushStrictSince', async () => {
    const dir = makeDir();
    const badFile = join(dir, 'bad.txt');
    mkdirSync(badFile, { recursive: true });
    const goodFile = join(dir, 'good.txt');
    const q = new FileWriteQueue();

    const seqA = q.markSeq();
    void q.writeAtomic(badFile, 'fail');
    await new Promise((r) => setTimeout(r, 30));

    const seqB = q.markSeq();
    void q.writeAtomic(goodFile, 'ok');
    await expect(q.flushStrictSince(seqB)).resolves.toBeUndefined();
    await expect(q.flushStrictSince(seqA)).rejects.toThrow();
  });

  it('runs BackgroundQueue tasks sequentially and deduplicates waiting keys', async () => {
    const q = new BackgroundQueue();
    const order: string[] = [];
    q.enqueue('a', async () => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 20));
      order.push('a-end');
    });
    q.enqueue('b', async () => { order.push('b-old'); });
    q.enqueue('b', async () => { order.push('b-new'); });
    await q.drain();
    expect(order).toEqual(['a-start', 'a-end', 'b-new']);
  });

  it('persists companion-tiers.json v3 and ignores retired v1 memory/embedding entries', async () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'companion-tiers.json'), JSON.stringify({
      memory: { mode: 'custom', thinking: true, baseUrl: 'https://old.test/v1', model: 'm' },
      embedding: { enabled: true, baseUrl: 'https://emb.test/v1', model: 'e' },
    }));
    const store = new ModelPoolStore(dir);
    expect(store.getPrimaryThinking()).toBe(true);
    expect(store.getSettings().profiles).toEqual([]);
    await store.flush();
    const persisted = JSON.parse(readFileSync(join(dir, 'companion-tiers.json'), 'utf8')) as { version: number };
    expect(persisted.version).toBe(3);
  });
});
