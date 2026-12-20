import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuxiliaryModelClient,
  CompanionEnvStore,
  DEFAULT_DECISION_BASE_URL,
  DEFAULT_PERPLEXITY_DECISION_BASE_URL,
  DEFAULT_PERPLEXITY_DECISION_MODEL,
  DecisionLogStore,
  ModelPoolStore,
  profileSecretEnvKey,
} from '../packages/companion-runtime/src/index.ts';

const tempDirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'coo-model-pool-v4-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('ModelPoolStore v4 (single active Decision Model) & DecisionLogStore', () => {
  it('migrates v3 companion-tiers.json preserving decision profiles and picking single active profile', async () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, 'companion-tiers.json'),
      JSON.stringify({
        version: 3,
        primaryThinking: true,
        profiles: [
          {
            id: 'p-watch',
            name: 'Watch',
            capability: 'decision',
            enabled: true,
            baseUrl: DEFAULT_DECISION_BASE_URL,
            model: 'decision-m',
            imageResolution: 'low',
            reusePrimaryGeminiKey: false,
          },
        ],
        bindings: {
          'proactive.watch': 'p-watch',
          'proactive.scene': null,
          'context-attach.visual': null,
        },
      }),
      'utf8',
    );
    const store = new ModelPoolStore(dir);
    expect(store.getPrimaryThinking()).toBe(true);
    expect(store.getActiveDecisionProfileId()).toBe('p-watch');
    expect(store.getPublicView().profiles[0]?.active).toBe(true);
    await store.flush();
    const persisted = JSON.parse(readFileSync(join(dir, 'companion-tiers.json'), 'utf8')) as { version: number; activeDecisionProfileId: string };
    expect(persisted.version).toBe(4);
    expect(persisted.activeDecisionProfileId).toBe('p-watch');
  });

  it('activates, deactivates, deletes cleanly and keeps secrets in .env.companion', async () => {
    const dir = makeDir();
    const envStore = new CompanionEnvStore(dir);
    const store = new ModelPoolStore(dir, undefined, envStore);
    const { profile } = await store.upsertProfile({
      name: 'Main Decision',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'decision-1',
      apiKey: 'secret-123',
      activate: true,
    });
    expect(store.getActiveDecisionProfileId()).toBe(profile.id);
    expect(store.resolveActiveDecision()?.apiKey).toBe('secret-123');
    expect(envStore.get(profileSecretEnvKey(profile.id))).toBe('secret-123');

    await store.setActiveDecisionProfile(null);
    expect(store.resolveActiveDecision()).toBeNull();

    await store.setActiveDecisionProfile(profile.id);
    expect(store.resolveActiveDecision()?.profileId).toBe(profile.id);

    await store.deleteProfile(profile.id);
    expect(store.getActiveDecisionProfileId()).toBeNull();
    expect(envStore.get(profileSecretEnvKey(profile.id))).toBe('');
    await store.flush();
  });

  it('blocks overwrite when companion-tiers.json is corrupted or unknown shape (loadBlocked)', async () => {
    const dir = makeDir();
    writeFileSync(join(dir, 'companion-tiers.json'), 'BROKEN{', 'utf8');
    const store = new ModelPoolStore(dir);
    expect(store.isLoadBlocked()).toBe(true);
    await expect(store.setPrimaryThinking(true)).rejects.toThrow();
    expect(readFileSync(join(dir, 'companion-tiers.json'), 'utf8')).toBe('BROKEN{');

    const dir2 = makeDir();
    const unknown = '{"version":99,"profiles":[{"id":"x"}]}';
    writeFileSync(join(dir2, 'companion-tiers.json'), unknown, 'utf8');
    const store2 = new ModelPoolStore(dir2);
    expect(store2.isLoadBlocked()).toBe(true);
    expect(readFileSync(join(dir2, 'companion-tiers.json'), 'utf8')).toBe(unknown);

    const dir3 = makeDir();
    const garbage = '{"corrupted":true}';
    writeFileSync(join(dir3, 'companion-tiers.json'), garbage, 'utf8');
    const store3 = new ModelPoolStore(dir3);
    expect(store3.isLoadBlocked()).toBe(true);
    expect(readFileSync(join(dir3, 'companion-tiers.json'), 'utf8')).toBe(garbage);
  });

  it('logs local_gate blocks and remote API answers/errors unconditionally in DecisionLogStore', async () => {
    const dir = makeDir();
    const store = new ModelPoolStore(dir);
    const log = new DecisionLogStore({ maxEntries: 10 });
    const client = new AuxiliaryModelClient({ store, decisionLog: log });

    // No active model -> logs blocked
    expect(await client.decide({
      source: 'context-router',
      triggerReason: 'user_message',
      input: [{ type: 'text', text: 'hello' }],
      questions: { q: { type: 'noul', instructions: '?' } },
      timeoutMs: 2_000,
    })).toBeNull();
    expect(log.list({ outcome: 'blocked' })[0]?.reason).toBe('no_decision_model');

    // Ring buffer caps at maxEntries and returns deep clones
    for (let i = 0; i < 15; i += 1) {
      log.record({ source: 'proactive', triggerReason: `t-${i}`, stage: 'local_gate', outcome: 'silent', reason: 'ok' });
    }
    expect(log.size).toBe(10);
    const first = log.list()[0]!;
    first.reason = 'mutated';
    expect(log.list()[0]!.reason).toBe('ok');
  });

  it('defaults legacy v4 profiles to gemini protocol and supports perplexity hosted vs local profiles', async () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, 'companion-tiers.json'),
      JSON.stringify({
        version: 4,
        primaryThinking: false,
        activeDecisionProfileId: 'legacy-g',
        profiles: [
          {
            id: 'legacy-g',
            name: 'Legacy Gemini',
            capability: 'decision',
            enabled: true,
            baseUrl: DEFAULT_DECISION_BASE_URL,
            model: 'gemini-decision-2',
            imageResolution: 'medium',
            reusePrimaryGeminiKey: false,
          },
        ],
      }),
      'utf8',
    );
    const store = new ModelPoolStore(dir);
    expect(store.getProfile('legacy-g')?.protocol).toBe('gemini');

    // Perplexity defaults + force reusePrimaryGeminiKey: false
    const { profile: pplx } = await store.upsertProfile({
      name: 'PPLX',
      capability: 'decision',
      protocol: 'perplexity',
      reusePrimaryGeminiKey: true,
      activate: true,
    });
    expect(pplx.protocol).toBe('perplexity');
    expect(pplx.baseUrl).toBe(DEFAULT_PERPLEXITY_DECISION_BASE_URL);
    expect(pplx.model).toBe(DEFAULT_PERPLEXITY_DECISION_MODEL);
    expect(pplx.reusePrimaryGeminiKey).toBe(false);
    // Hosted Perplexity endpoint requires an API key
    expect(store.resolveActiveDecision()).toBeNull();
    expect('error' in store.resolveProfileForTest(pplx.id)).toBe(true);

    // OpenRouter hosted endpoint also requires an API key
    const openRouterProbe = store.resolveProfileForTest({
      protocol: 'perplexity',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'perplexity/pplx-decider-v1.3',
    });
    expect('error' in openRouterProbe).toBe(true);

    // Local self-hosted Perplexity endpoint works without an API key
    const { profile: localPplx } = await store.upsertProfile({
      name: 'Local Decider',
      capability: 'decision',
      protocol: 'perplexity',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'pplx-decider-flash-v1.2',
      activate: true,
    });
    const resolvedLocal = store.resolveActiveDecision();
    expect(resolvedLocal?.profileId).toBe(localPplx.id);
    expect(resolvedLocal?.protocol).toBe('perplexity');
    expect(resolvedLocal?.apiKey).toBe('');
    await store.flush();
  });

  it('sends Perplexity Decisions wire format, caps images at 8 keeping latest, and normalizes 0-indexed scores', async () => {
    const dir = makeDir();
    const store = new ModelPoolStore(dir);
    await store.upsertProfile({
      name: 'PPLX Hosted',
      capability: 'decision',
      protocol: 'perplexity',
      baseUrl: 'https://api.perplexity.ai/v1',
      model: 'pplx-decider-v1.3',
      apiKey: 'pplx-secret',
      activate: true,
    });

    const captured: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const responses: Array<Record<string, unknown>> = [
      // 1st call: text-only, 0-indexed score WITHOUT probabilities
      {
        model: 'pplx-decider-v1.3',
        answers: {
          q_bool: { type: 'noul', noul: 0.8 },
          q_score: { type: 'score', score: 2 },
        },
        usage: { input_tokens: 42 },
      },
      // 2nd call: 10 images -> keeps latest 8, 0-indexed score WITH probabilities
      {
        model: 'pplx-decider-v1.3',
        answers: {
          q_score: { type: 'score', score: 1.5, probabilities: { '0': 0, '1': 0.5, '2': 0.5 } },
        },
        usage: { input_tokens: 100 },
      },
    ];
    let idx = 0;
    const log = new DecisionLogStore();
    const client = new AuxiliaryModelClient({
      store,
      decisionLog: log,
      fetchImpl: (async (url, init) => {
        captured.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(JSON.stringify(responses[idx++]!), { status: 200 });
      }) as typeof fetch,
    });

    // 1) Text-only request
    const r1 = await client.decide({
      source: 'proactive',
      triggerReason: 'heartbeat',
      input: [
        { type: 'text', text: 'line A' },
        { type: 'text', text: 'line B' },
      ],
      questions: {
        q_bool: { type: 'noul', instructions: 'yes?' },
        q_score: { type: 'score', instructions: 'rate', criteria: ['low', 'mid', 'high'] },
      },
      timeoutMs: 3_000,
    });
    expect(r1?.answers.q_bool).toMatchObject({ type: 'noul', probability: 0.8 });
    expect(r1?.answers.q_score).toMatchObject({ type: 'score', score: 3 });
    expect(captured[0]?.url).toBe('https://api.perplexity.ai/v1/decisions');
    expect(captured[0]?.headers.Authorization).toBe('Bearer pplx-secret');
    expect(captured[0]?.headers['x-goog-api-key']).toBeUndefined();
    expect(captured[0]?.body.state).toBe('line A\n\nline B');
    expect(captured[0]?.body.input).toBeUndefined();

    // 2) Multimodal request with 10 images (keeps latest 8)
    const images = Array.from({ length: 10 }, (_, i) => ({
      type: 'image' as const,
      mimeType: 'image/png',
      dataBase64: `img-${i}`,
    }));
    const r2 = await client.decide({
      source: 'proactive',
      triggerReason: 'visual_spike',
      input: [{ type: 'text', text: 'frames:' }, ...images],
      questions: {
        q_score: { type: 'score', instructions: 'rate', criteria: ['low', 'mid', 'high'] },
      },
      timeoutMs: 3_000,
    });
    expect(r2?.answers.q_score).toMatchObject({
      type: 'score',
      score: 2.5,
      probabilities: { '1': 0, '2': 0.5, '3': 0.5 },
    });
    const stateArr = captured[1]?.body.state as Array<unknown>;
    expect(Array.isArray(stateArr)).toBe(true);
    expect(stateArr[0]).toBe('frames:');
    const keptImgParts = stateArr.slice(1) as Array<{ type: string; image_url: { url: string } }>;
    expect(keptImgParts).toHaveLength(8);
    expect(keptImgParts[0]?.image_url.url).toBe('data:image/png;base64,img-2');
    expect(keptImgParts[7]?.image_url.url).toBe('data:image/png;base64,img-9');
    expect(log.list()[0]?.imageCount).toBe(8);

    await store.flush();
  });
});
