import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AuxiliaryModelClient,
  BackgroundQueue,
  CompanionEnvStore,
  dotProduct,
  estimateTokens,
  extractJson,
  FileWriteQueue,
  FlushRegistry,
  l2Normalize,
  stripThinkingBlocks,
  TierSettingsStore,
  truncateHeadTailTokens,
  truncateToTokens,
  type AuxiliaryUsageEntry,
} from '../src/index.ts';

describe('companion-runtime budget & json helpers', () => {
  it('estimates CJK and Latin tokens and truncates within budget', () => {
    const long = '今天天气真不错，我们去公园散步吧。'.repeat(20);
    const trimmed = truncateToTokens(long, 30);
    expect(estimateTokens(trimmed)).toBeLessThanOrEqual(31);
    expect(trimmed.endsWith('…')).toBe(true);

    const ht = truncateHeadTailTokens('HEAD_START ' + '中间内容很长'.repeat(50) + ' TAIL_END', 40);
    expect(ht).toContain('HEAD_START');
    expect(ht).toContain('TAIL_END');
    expect(ht).toContain('[已截断]');
  });

  it('strips thinking blocks and extracts JSON from fenced or noisy replies', () => {
    expect(stripThinkingBlocks('<think>internal reasoning</think>{"ok":true}')).toBe('{"ok":true}');
    expect(extractJson<{ a: number }>('```json\n{"a": 42}\n```')).toEqual({ a: 42 });
    expect(extractJson<{ items: string[] }>('Here is the result:\n{"items":["x","y"]}\nThanks!')).toEqual({ items: ['x', 'y'] });
    expect(extractJson<{ ok: boolean }>('Note: [draft] {"ok":true}')).toEqual({ ok: true });
    expect(extractJson('not json at all')).toBeNull();
  });
});

describe('TierSettingsStore & AuxiliaryModelClient', () => {
  const dirs: string[] = [];
  const stores: TierSettingsStore[] = [];
  afterEach(async () => {
    await Promise.all(stores.splice(0).map((s) => s.flush()));
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeDir() {
    const d = mkdtempSync(join(tmpdir(), 'companion-runtime-'));
    dirs.push(d);
    return d;
  }

  function makeStore(dir: string, readPrimary?: ConstructorParameters<typeof TierSettingsStore>[1]) {
    const s = new TierSettingsStore(dir, readPrimary);
    stores.push(s);
    return s;
  }

  it('inherits primary provider by default and keeps API keys out of JSON config', async () => {
    const dir = makeDir();
    const store = makeStore(dir, () => ({
      baseUrl: 'https://primary.test/v1/',
      model: 'primary-model',
      apiKey: 'sk-primary',
    }));

    expect(store.resolveChat('memory')).toEqual({
      baseUrl: 'https://primary.test/v1',
      model: 'primary-model',
      apiKey: 'sk-primary',
      thinking: false,
      source: 'inherit',
    });
    expect(store.resolveEmbedding()).toBeNull();

    store.update({
      memory: { mode: 'custom', baseUrl: 'https://mem.test/v1/', model: 'mem-mini', apiKey: 'sk-secret-mem' },
      embedding: { enabled: true, baseUrl: 'https://emb.test/v1', model: 'text-emb-3', dimensions: 512, apiKey: 'sk-secret-emb' },
    });
    await store.flush();

    const jsonText = readFileSync(join(dir, 'companion-tiers.json'), 'utf8');
    expect(jsonText).not.toContain('sk-secret-mem');
    expect(jsonText).not.toContain('sk-secret-emb');
    expect(store.getPublicView().memory.hasApiKey).toBe(true);
    expect(store.resolveChat('memory')).toMatchObject({ baseUrl: 'https://mem.test/v1', model: 'mem-mini', apiKey: 'sk-secret-mem', source: 'custom' });
    expect(store.resolveEmbedding()).toMatchObject({ baseUrl: 'https://emb.test/v1', model: 'text-emb-3', apiKey: 'sk-secret-emb', dimensions: 512 });
  });

  it('never sends temperature, strips thinking blocks in chatJson, and trips circuit breaker after consecutive failures', async () => {
    const dir = makeDir();
    const store = makeStore(dir);
    store.update({ memory: { mode: 'custom', baseUrl: 'https://llm.test/v1', model: 'test-m', apiKey: 'k' } });

    const bodies: Array<Record<string, unknown>> = [];
    let call = 0;
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      call += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      bodies.push(body);
      if (call === 1) {
        return new Response(JSON.stringify({
          model: 'test-m',
          choices: [{ message: { content: '<think>hmm</think>{"hello":"world"}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }), { status: 200 });
      }
      return new Response('upstream down', { status: 503 });
    }) as typeof fetch;

    let now = 1000;
    const client = new AuxiliaryModelClient({ store, fetchImpl: fakeFetch, now: () => now, failureThreshold: 2, cooldownMs: 5000 });
    const parsed = await client.chatJson<{ hello: string }>({
      tier: 'memory',
      messages: [{ role: 'user', content: 'hi' }],
      maxCompletionTokens: 128,
      timeoutMs: 5000,
    });
    expect(parsed).toEqual({ hello: 'world' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty('temperature');
    expect(bodies[0]).toHaveProperty('max_completion_tokens', 128);

    // 2 consecutive failures trip breaker
    await expect(client.chat({ tier: 'memory', messages: [{ role: 'user', content: 'x' }], maxCompletionTokens: 32, timeoutMs: 5000 })).rejects.toThrow(/503/);
    await expect(client.chat({ tier: 'memory', messages: [{ role: 'user', content: 'x' }], maxCompletionTokens: 32, timeoutMs: 5000 })).rejects.toThrow(/503/);
    expect(client.isCircuitOpen('memory')).toBe(true);
    expect(await client.chat({ tier: 'memory', messages: [{ role: 'user', content: 'x' }], maxCompletionTokens: 32, timeoutMs: 5000 })).toBeNull();

    // After cooldown expires, circuit closes again
    now += 6000;
    expect(client.isCircuitOpen('memory')).toBe(false);
  });

  it('normalizes remote embeddings and detects dimension mismatch in connectivity test', async () => {
    const dir = makeDir();
    const store = makeStore(dir);
    store.update({ embedding: { enabled: true, baseUrl: 'https://emb.test/v1', model: 'emb-1', dimensions: 4, apiKey: 'k' } });

    const fakeFetch = (async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [3, 4] }],
    }), { status: 200 })) as typeof fetch;

    const client = new AuxiliaryModelClient({ store, fetchImpl: fakeFetch });
    const vecs = await client.embed({ texts: ['hello'], timeoutMs: 5000 });
    expect(vecs).toHaveLength(1);
    expect(dotProduct(vecs![0]!, l2Normalize([3, 4]))).toBeCloseTo(1, 5);

    const conn = await client.testConnectivity('embedding', 5000);
    expect(conn.ok).toBe(true);
    expect(conn.dimensions).toBe(2);
    expect(conn.dimensionsMismatch).toBe(true);
  });
});

describe('BackgroundQueue', () => {
  it('runs jobs serially, coalesces duplicate keys, and stops without deadlocking while a job is in flight', async () => {
    const order: string[] = [];
    const q = new BackgroundQueue();
    q.enqueue('a', async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push('a');
    });
    expect(q.enqueue('b', async () => { order.push('b-stale'); })).toBe(true);
    expect(q.enqueue('b', async () => { order.push('b-fresh'); })).toBe(false);
    await q.drain();
    expect(order).toEqual(['a', 'b-fresh']);

    // Stopping while an in-flight job is running must abort & resolve promptly (no deadlock)
    let sawAbort = false;
    let startedResolve!: () => void;
    const started = new Promise<void>((r) => { startedResolve = r; });
    q.enqueue('slow', async (signal) => {
      startedResolve();
      if (signal.aborted) { sawAbort = true; return; }
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { sawAbort = true; resolve(); }, { once: true });
      });
    });
    await started;
    await q.stop();
    expect(sawAbort).toBe(true);
  });

  it('rejects newline injection in secrets and invalid baseUrl, and degrades embed/chatJson to null on failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-runtime-sec-'));
    try {
      const store = new TierSettingsStore(dir);
      expect(() => store.update({ memory: { mode: 'custom', baseUrl: 'ftp://bad.test', model: 'm' } })).toThrow(/无效的接口地址/);
      expect(() => store.setSecret('memory', 'sk-good\nEVIL=1')).toThrow(/换行符/);

      store.update({
        memory: { mode: 'custom', baseUrl: 'https://fail.test/v1', model: 'm', apiKey: 'k' },
        embedding: { enabled: true, baseUrl: 'https://fail.test/v1', model: 'e', apiKey: 'k' },
      });
      const failFetch = (async () => new Response('boom', { status: 500 })) as typeof fetch;
      const client = new AuxiliaryModelClient({ store, fetchImpl: failFetch });
      expect(await client.chatJson({ tier: 'memory', messages: [{ role: 'user', content: 'hi' }], maxCompletionTokens: 32, timeoutMs: 2000 })).toBeNull();
      expect(await client.embed({ texts: ['hello'], timeoutMs: 2000 })).toBeNull();
      await store.flush();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shares a single CompanionEnvStore across TierSettingsStore and sibling subsystems without wiping keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-env-shared-'));
    try {
      const envStore = new CompanionEnvStore(dir);
      const tierStore = new TierSettingsStore(dir, undefined, envStore);
      // Simulate TTS / Search saving keys first, then TierSettingsStore saving memory key
      envStore.set('COMPANION_TTS_API_KEY', 'sk-tts-1');
      envStore.set('COMPANION_SEARCH_TAVILY_API_KEY', 'tvly-1');
      tierStore.update({ memory: { mode: 'custom', baseUrl: 'https://m.test/v1', model: 'm', apiKey: 'sk-mem-1' } });
      expect(envStore.has('COMPANION_TTS_API_KEY')).toBe(true);
      expect(envStore.has('COMPANION_SEARCH_TAVILY_API_KEY')).toBe(true);
      expect(tierStore.getPublicView().memory.hasApiKey).toBe(true);
      await tierStore.flush();
      const raw = readFileSync(join(dir, '.env.companion'), 'utf8');
      expect(raw).toContain('COMPANION_TTS_API_KEY=sk-tts-1');
      expect(raw).toContain('COMPANION_SEARCH_TAVILY_API_KEY=tvly-1');
      expect(raw).toContain('COMPANION_MEMORY_API_KEY=sk-mem-1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('catches already-completed write failures in FileWriteQueue.flushStrict without poisoning subsequent saves', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-fwq-'));
    try {
      const writer = new FileWriteQueue();
      // Wait for the failed write to fully settle BEFORE calling flushStrict()
      await writer.writeAtomic(dir, '{}'); // directory path -> fails
      await expect(writer.flushStrict()).rejects.toThrow();

      // Subsequent unrelated valid write succeeds and flushStrict resolves
      const okFile = join(dir, 'ok.json');
      void writer.writeAtomic(okFile, '{"ok":true}');
      await expect(writer.flushStrict()).resolves.toBeUndefined();
      expect(readFileSync(okFile, 'utf8')).toBe('{"ok":true}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards NaN maxTokens, rejects query/hash URLs, redacts credentials, and notifies listeners on setSecret', async () => {
    expect(truncateToTokens('hello world', Number.NaN)).toBe('');
    expect(truncateToTokens('hello world', Number.POSITIVE_INFINITY)).toBe('');
    expect(truncateHeadTailTokens('hello world', Number.NaN)).toBe('');

    const dir = mkdtempSync(join(tmpdir(), 'companion-tier-sec-'));
    try {
      const store = new TierSettingsStore(dir);
      expect(() => store.update({ memory: { mode: 'custom', baseUrl: 'https://api.test/v1?foo=1', model: 'm' } })).toThrow(/无效的接口地址/);
      expect(() => store.update({ memory: { mode: 'custom', baseUrl: 'https://api.test/v1#frag', model: 'm' } })).toThrow(/无效的接口地址/);
      let thrownMsg = '';
      try {
        store.update({ memory: { mode: 'custom', baseUrl: 'https://alice:top-secret-pw@api.test/v1', model: 'm' } });
      } catch (err) {
        thrownMsg = err instanceof Error ? err.message : String(err);
      }
      expect(thrownMsg).toContain('无效的接口地址');
      expect(thrownMsg).not.toContain('alice');
      expect(thrownMsg).not.toContain('top-secret-pw');

      let changes = 0;
      store.onChange(() => { changes += 1; });
      store.setSecret('memory', 'sk-new-key-123');
      expect(changes).toBe(1);
      await store.flush();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates stale in-flight failures across breakerEpoch, hashes API keys, surfaces 400/422 directly without silent downgrade, and emits onUsage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-client-reg-'));
    try {
      let primaryKey = 'sk-bad-1111';
      const store = new TierSettingsStore(dir, () => ({
        baseUrl: 'https://primary.test/v1',
        model: 'm1',
        apiKey: primaryKey,
      }));
      store.update({
        memory: { mode: 'custom', baseUrl: 'https://gw.test/v1', model: 'legacy-m', apiKey: 'sk-old-1111', thinking: true },
        embedding: { enabled: true, baseUrl: 'https://emb.test/v1', model: 'emb-m', apiKey: 'sk-emb-1111' },
      });

      const usages: AuxiliaryUsageEntry[] = [];
      const seenBodies: Array<Record<string, unknown>> = [];
      let rejectPending!: (err: Error) => void;
      let mode: 'hang-then-fail' | '422-reject' | '400-reject' | 'ok' = 'hang-then-fail';
      const now = 10_000;

      const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenBodies.push(body);
        if (u.endsWith('/embeddings')) {
          return new Response(JSON.stringify({
            data: [{ index: 0, embedding: [1, 0] }],
            usage: { prompt_tokens: 7, total_tokens: 7 },
          }), { status: 200 });
        }
        if (mode === 'hang-then-fail') {
          return new Promise<Response>((_res, rej) => { rejectPending = rej; });
        }
        if (mode === '422-reject') {
          return new Response(JSON.stringify({ error: { message: 'unsupported reasoning_effort' } }), { status: 422 });
        }
        if (mode === '400-reject') {
          return new Response('unsupported response_format', { status: 400 });
        }
        return new Response(JSON.stringify({
          model: 'legacy-m',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 12, completion_tokens: 4 },
        }), { status: 200 });
      }) as typeof fetch;

      const client = new AuxiliaryModelClient({
        store,
        fetchImpl: fakeFetch,
        now: () => now,
        failureThreshold: 1,
        cooldownMs: 60_000,
        onUsage: (e) => usages.push(e),
      });

      // 1. Stale in-flight failure from before config/secret change MUST NOT trip breaker on new endpoint
      const staleCall = client.chat({
        tier: 'memory',
        messages: [{ role: 'user', content: 'hi' }],
        maxCompletionTokens: 64,
        timeoutMs: 5000,
      });
      store.setSecret('memory', 'sk-new-2222'); // bumps breakerEpoch via onChange
      rejectPending(new Error('old endpoint timeout'));
      await expect(staleCall).rejects.toThrow(/old endpoint timeout/);
      expect(client.isCircuitOpen('memory')).toBe(false);

      // 2. HTTP 422 rejects directly in 1 call without stripping reasoning_effort / max_completion_tokens
      mode = '422-reject';
      seenBodies.length = 0;
      await expect(client.chat({
        tier: 'memory',
        messages: [{ role: 'user', content: 'first' }],
        maxCompletionTokens: 64,
        timeoutMs: Number.NaN, // NaN guarded safely
        jsonMode: true,
      })).rejects.toThrow(/HTTP 422.*reasoning_effort/);
      expect(seenBodies).toHaveLength(1);
      expect(seenBodies[0]).toMatchObject({
        max_completion_tokens: 64,
        reasoning_effort: 'medium',
        response_format: { type: 'json_object' },
      });
      expect(client.isCircuitOpen('memory')).toBe(true);

      // 3. HTTP 400 rejects directly in 1 call without stripping response_format
      client.resetBreaker('memory');
      mode = '400-reject';
      seenBodies.length = 0;
      await expect(client.chat({
        tier: 'memory',
        messages: [{ role: 'user', content: 'x' }],
        maxCompletionTokens: 64,
        timeoutMs: 5000,
        jsonMode: true,
      })).rejects.toThrow(/HTTP 400.*response_format/);
      expect(seenBodies).toHaveLength(1);
      expect(client.isCircuitOpen('memory')).toBe(true);

      // 4. Successful call emits usage
      client.resetBreaker('memory');
      mode = 'ok';
      const okRes = await client.chat({
        tier: 'memory',
        messages: [{ role: 'user', content: 'ok' }],
        maxCompletionTokens: 64,
        timeoutMs: 5000,
      });
      expect(okRes?.text).toBe('{"ok":true}');

      // 5. Same-length API key change on inherited tier resets breaker via SHA-256 hash
      store.update({ recognition: { mode: 'inherit' } });
      mode = '400-reject';
      await expect(client.chat({
        tier: 'recognition',
        messages: [{ role: 'user', content: 'x' }],
        maxCompletionTokens: 64,
        timeoutMs: 5000,
      })).rejects.toThrow(/HTTP 400/);
      expect(client.isCircuitOpen('recognition')).toBe(true);
      primaryKey = 'sk-ok!-2222'; // exact same length as 'sk-bad-1111'
      mode = 'ok';
      const r3 = await client.chat({
        tier: 'recognition',
        messages: [{ role: 'user', content: 'ok' }],
        maxCompletionTokens: 64,
        timeoutMs: 5000,
      });
      expect(r3?.text).toBe('{"ok":true}');

      // 6. Embedding emits onUsage too
      const vecs = await client.embed({ texts: ['hello'], timeoutMs: 5000 });
      expect(vecs).toHaveLength(1);
      expect(usages.some((u) => u.tier === 'memory' && u.promptTokens === 12 && u.completionTokens === 4)).toBe(true);
      expect(usages.some((u) => u.tier === 'embedding' && u.promptTokens === 7 && u.completionTokens === 0)).toBe(true);

      await store.flush();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates concurrent callers on a shared FileWriteQueue via markSeq and flushStrictSince', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-fwq-iso-'));
    try {
      const okFile = join(dir, 'ok.txt');
      const badDir = join(dir, 'bad.txt');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(badDir);
      const q = new FileWriteQueue();

      const markA = q.markSeq();
      void q.writeAtomic(okFile, 'ok-value');

      const markB = q.markSeq();
      void q.writeAtomic(badDir, 'will-fail');

      // Caller A sees only its own write window? No, markA..current includes B if A calls flushStrictSince(markA) after B enqueues.
      // Caller B MUST still observe its own failure even AFTER Caller A has already observed it.
      const resA = q.flushStrictSince(markA);
      const resB = q.flushStrictSince(markB);
      await expect(resA).rejects.toThrow();
      await expect(resB).rejects.toThrow();

      // A subsequent unrelated write after markC succeeds cleanly.
      const markC = q.markSeq();
      void q.writeAtomic(okFile, 'ok-value-2');
      await expect(q.flushStrictSince(markC)).resolves.toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('FlushRegistry runs flushers concurrently, isolates errors, respects unregister, and bounds timeouts', async () => {
    const registry = new FlushRegistry();
    const called: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const offA = registry.register('a', () => { called.push('a'); });
      registry.register('b', async () => { called.push('b'); throw new Error('boom'); });
      expect(registry.size()).toBe(2);
      offA();
      offA();
      expect(registry.size()).toBe(1);

      await registry.flushAll(2_000);
      expect(called).toEqual(['b']);
      expect(warnSpy).toHaveBeenCalled();

      registry.register('stuck', () => new Promise<void>(() => {}));
      const start = Date.now();
      await registry.flushAll(60);
      expect(Date.now() - start).toBeLessThan(1_000);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
