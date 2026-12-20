import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuxiliaryModelClient,
  CompanionEnvStore,
  DEFAULT_DECISION_BASE_URL,
  DecisionLogStore,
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

describe('ModelPoolStore (Single Decision Model v4) & AuxiliaryModelClient', () => {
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

    await store.setPrimaryThinking(true);
    await client.chat({
      slot: 'expression.analysis',
      messages: [{ role: 'user', content: 'hi' }],
      maxCompletionTokens: 64,
      timeoutMs: 5_000,
    });
    expect(seenThinking).toBe(true);
    await store.flush();
  });

  it('isolates stale in-flight failures across breakerEpoch and logs failures without swallowing', async () => {
    const dir = makeDir();
    const envStore = new CompanionEnvStore(dir);
    const store = new ModelPoolStore(dir, undefined, envStore);
    await store.upsertProfile({
      id: 'dec-race',
      capability: 'decision',
      baseUrl: DEFAULT_DECISION_BASE_URL,
      model: 'gemini-decision-2',
      apiKey: 'sk-old-1111',
      activate: true,
    });

    const decisionLog = new DecisionLogStore();
    let now = 1_000_000;
    let rejectPending!: (err: Error) => void;
    let mode: 'pending' | 'ok' | '422' = 'pending';
    const client = new AuxiliaryModelClient({
      store,
      decisionLog,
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
      source: 'proactive',
      triggerReason: 'heartbeat_normal',
      input: [{ type: 'text', text: 'hi' }],
      questions: { ping: { type: 'noul', instructions: '?' } },
      timeoutMs: 5_000,
    });
    await store.upsertProfile({ id: 'dec-race', capability: 'decision', apiKey: 'sk-new-2222' });
    rejectPending(new Error('old endpoint timeout'));
    expect(await stale).toBeNull();
    expect(client.isCircuitOpen('dec-race')).toBe(false);

    mode = '422';
    expect(await client.decide({
      source: 'context-router',
      triggerReason: 'user_message',
      input: [{ type: 'text', text: 'hi' }],
      questions: { ping: { type: 'noul', instructions: '?' } },
      timeoutMs: Number.NaN,
    })).toBeNull();
    expect(client.isCircuitOpen('dec-race')).toBe(true);
    expect(decisionLog.list({ outcome: 'error' })[0]?.error).toContain('HTTP 422');
    expect(await client.testProfile(PRIMARY_CHAT_PROFILE_ID)).toMatchObject({ ok: false });

    // 0-indexed Gemini score (0..4 with probability key '0') normalizes to 1..5
    let scorePayload: Record<string, unknown> = {
      answers: {
        mv: { type: 'score', score: 1.5, probabilities: { 0: 0.1, 1: 0.5, 2: 0.4, 3: 0, 4: 0 }, confidence: 0.7 },
      },
    };
    const scoreClient = new AuxiliaryModelClient({
      store,
      decisionLog,
      fetchImpl: (async () => new Response(JSON.stringify(scorePayload), { status: 200 })) as typeof fetch,
    });
    const normRes = await scoreClient.decide({
      source: 'proactive',
      triggerReason: 'heartbeat_normal',
      input: [{ type: 'text', text: 'check' }],
      questions: { mv: { type: 'score', instructions: 'rate', criteria: ['1', '2', '3', '4', '5'] } },
      timeoutMs: 5_000,
    });
    expect(normRes?.answers.mv).toMatchObject({ type: 'score', score: 2.5 });

    // 1-indexed score (no '0' key) stays untouched
    scorePayload = {
      answers: {
        mv: { type: 'score', score: 3.5, probabilities: { 1: 0.1, 3: 0.4, 4: 0.5 }, confidence: 0.8 },
      },
    };
    const oneRes = await scoreClient.decide({
      source: 'proactive',
      triggerReason: 'heartbeat_normal',
      input: [{ type: 'text', text: 'check' }],
      questions: { mv: { type: 'score', instructions: 'rate', criteria: ['1', '2', '3', '4', '5'] } },
      timeoutMs: 5_000,
    });
    expect(oneRes?.answers.mv).toMatchObject({ type: 'score', score: 3.5 });

    await store.flush();
    await envStore.flush();
  });
});

describe('FileWriteQueue', () => {
  it('catches already-completed write failures without poisoning subsequent saves', async () => {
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

  it('isolates concurrent callers via markSeq and flushStrictSince', async () => {
    const dir = makeDir();
    const badFile = join(dir, 'bad.txt');
    mkdirSync(badFile, { recursive: true });
    const goodFile = join(dir, 'good.txt');
    const q = new FileWriteQueue();

    const seqA = q.markSeq();
    void q.writeAtomic(badFile, 'fail');
    const seqB = q.markSeq();
    void q.writeAtomic(goodFile, 'ok');

    await expect(q.flushStrictSince(seqA)).rejects.toThrow();
    await q.flushStrictSince(seqB);
    expect(readFileSync(goodFile, 'utf8')).toBe('ok');
  });
});

describe('Gemini Decisions API usage, legend normalization, empty key guard & breaker separation', () => {
  it('parses total_input_tokens, legend-based 0-index scores, blocks keyless Gemini host, and resets breaker on testProfile', async () => {
    const dir = makeDir();
    const envStore = new CompanionEnvStore(dir);
    const store = new ModelPoolStore(dir, undefined, envStore);

    // Keyless official Gemini Decisions host must NOT resolve as activeDecisionReady
    await store.upsertProfile({
      id: 'keyless-gem',
      capability: 'decision',
      baseUrl: DEFAULT_DECISION_BASE_URL,
      model: 'gemini-decision-2',
      activate: true,
    });
    expect(store.resolveActiveDecision()).toBeNull();
    expect(store.getPublicView().activeDecisionReady).toBe(false);

    // Provide API key -> ready
    await store.upsertProfile({ id: 'keyless-gem', capability: 'decision', apiKey: 'sk-valid-key', activate: true });
    expect(store.getPublicView().activeDecisionReady).toBe(true);

    let failMode = true;
    const client = new AuxiliaryModelClient({
      store,
      failureThreshold: 1,
      fetchImpl: (async (_url, init) => {
        if (failMode) throw new Error('network hiccup');
        const body = typeof init?.body === 'string' ? init.body : '';
        if (body.includes('"ping"')) {
          return new Response(JSON.stringify({
            answers: { ping: { type: 'noul', probability: 0.99, confidence: 0.99 } },
            usage: { total_input_tokens: 12 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          answers: {
            mv: { type: 'score', score: 2, legend: { 0: 'low', 1: 'mid', 2: 'ok', 3: 'good', 4: 'great' }, confidence: 0.8 },
          },
          usage: { total_input_tokens: 432 },
        }), { status: 200 });
      }) as typeof fetch,
    });

    // Trigger circuit breaker open
    expect(await client.decide({
      source: 'proactive',
      triggerReason: 'test',
      timeoutMs: 3_000,
      input: [{ type: 'text', text: 'hi' }],
      questions: { mv: { type: 'score', instructions: 'rate', criteria: ['1', '2', '3', '4', '5'] } },
    })).toBeNull();
    expect(client.isDecisionConfigured()).toBe(true);
    expect(client.isDecisionCircuitOpen()).toBe(true);

    // Successful testProfile resets live breaker automatically
    failMode = false;
    const probe = await client.testProfile('keyless-gem');
    expect(probe.ok).toBe(true);
    expect(client.isDecisionCircuitOpen()).toBe(false);

    // Live call parses total_input_tokens and normalizes legend 0-indexed score 2 -> 3
    const res = await client.decide({
      source: 'proactive',
      triggerReason: 'test',
      timeoutMs: 3_000,
      input: [{ type: 'text', text: 'hi' }],
      questions: { mv: { type: 'score', instructions: 'rate', criteria: ['1', '2', '3', '4', '5'] } },
    });
    expect(res?.inputTokens).toBe(432);
    expect(res?.answers.mv?.type === 'score' ? res.answers.mv.score : null).toBe(3);

    // Omitted confidence on choice falls back to probabilities[choice] instead of 0
    const choiceClient = new AuxiliaryModelClient({
      store,
      fetchImpl: (async () => new Response(JSON.stringify({
        answers: {
          mode: { type: 'choice', choice: 'speak', probabilities: { speak: 0.72, silent: 0.28 } },
        },
      }), { status: 200 })) as typeof fetch,
    });
    const choiceRes = await choiceClient.decide({
      source: 'proactive',
      triggerReason: 'test',
      timeoutMs: 3_000,
      input: [{ type: 'text', text: 'hi' }],
      questions: { mode: { type: 'choice', instructions: 'pick', criteria: { speak: 's', silent: 'q' } } },
    });
    expect(choiceRes?.answers.mode?.type === 'choice' ? choiceRes.answers.mode.confidence : -1).toBeCloseTo(0.72, 4);

    await store.flush();
    await envStore.flush();
  });

  it('sends only x-goog-api-key and omits Authorization header on custom reverse-proxy hosts', async () => {
    const dir = makeDir();
    const envStore = new CompanionEnvStore(dir);
    const store = new ModelPoolStore(dir, undefined, envStore);
    await store.upsertProfile({
      id: 'proxy-dec',
      capability: 'decision',
      baseUrl: 'https://proxy.example.test/v1beta',
      model: 'gemini-decision-2',
      apiKey: 'test-api-key-value',
      activate: true,
    });

    let capturedHeaders: Record<string, string> = {};
    const client = new AuxiliaryModelClient({
      store,
      fetchImpl: (async (_url, init) => {
        capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        return new Response(JSON.stringify({
          answers: { ping: { type: 'noul', probability: 0.9, confidence: 0.9 } },
        }), { status: 200 });
      }) as typeof fetch,
    });

    const res = await client.decide({
      source: 'probe',
      triggerReason: 'header_check',
      timeoutMs: 3_000,
      input: [{ type: 'text', text: 'ping' }],
      questions: { ping: { type: 'noul', instructions: 'ping?' } },
    });
    expect(res?.answers.ping).toMatchObject({ type: 'noul', probability: 0.9 });
    expect(capturedHeaders['x-goog-api-key']).toBe('test-api-key-value');
    expect(capturedHeaders.authorization).toBeUndefined();

    await store.flush();
    await envStore.flush();
  });
});
