import { afterEach, describe, expect, it } from 'vitest';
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
  l2Normalize,
  stripThinkingBlocks,
  TierSettingsStore,
  truncateHeadTailTokens,
  truncateToTokens,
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

  it('never sends temperature, falls back to max_tokens on 400, and trips circuit breaker after consecutive failures', async () => {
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
        return new Response(JSON.stringify({ error: { message: 'unknown field max_completion_tokens' } }), { status: 400 });
      }
      if (call === 2) {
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
    expect(bodies[0]).not.toHaveProperty('temperature');
    expect(bodies[0]).toHaveProperty('max_completion_tokens', 128);
    expect(bodies[1]).toHaveProperty('max_tokens', 128);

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
});
