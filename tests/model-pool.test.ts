import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuxiliaryModelClient,
  CompanionEnvStore,
  DEFAULT_DECISION_BASE_URL,
  ModelPoolStore,
  PRIMARY_CHAT_PROFILE_ID,
} from 'companion-runtime';

describe('ModelPoolStore & AuxiliaryModelClient Decisions', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('migrates legacy v1 companion-tiers.json and secrets to v2 without losing custom profiles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pool-mig-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'companion-tiers.json'), JSON.stringify({
      memory: { mode: 'custom', baseUrl: 'https://chat.example.com/v1', model: 'small-chat', thinking: true },
      recognition: { mode: 'custom', baseUrl: 'https://chat.example.com/v1', model: 'small-chat', thinking: true },
      embedding: { enabled: true, baseUrl: 'https://emb.example.com/v1', model: 'emb-1', dimensions: 512 },
    }), 'utf8');
    writeFileSync(join(dir, '.env.companion'), [
      'COMPANION_MEMORY_API_KEY=sk-mem-1',
      'COMPANION_RECOGNITION_API_KEY=sk-mem-1',
      'COMPANION_EMBEDDING_API_KEY=sk-emb-1',
    ].join('\n'), 'utf8');

    const store = new ModelPoolStore(dir);
    const view = store.getPublicView();
    expect(view.primaryThinking).toBe(true);
    // Identical memory & recognition endpoints collapse into a single shared profile
    expect(view.profiles.filter((p) => p.capability === 'chat')).toHaveLength(1);
    const chatP = view.profiles.find((p) => p.capability === 'chat')!;
    expect(chatP.hasApiKey).toBe(true);
    expect(chatP.usedBy.sort()).toEqual([
      'expression.analysis',
      'memory.check',
      'memory.synthesis',
      'proactive.scene',
    ]);
    const embP = view.profiles.find((p) => p.capability === 'embedding')!;
    expect(embP.dimensions).toBe(512);
    expect(embP.hasApiKey).toBe(true);
    expect(embP.usedBy).toEqual(['memory.embedding']);
    await store.flush();

    // Reload reads persisted v2 identically
    const reloaded = new ModelPoolStore(dir);
    expect(reloaded.getPublicView().bindings).toEqual(view.bindings);
    expect(reloaded.getPublicView().profiles).toHaveLength(2);
  });

  it('resets slot bindings cleanly on profile disable/delete and enforces capability matching', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pool-bind-'));
    dirs.push(dir);
    const envStore = new CompanionEnvStore(dir);
    let geminiKey = 'gm-live-key';
    const store = new ModelPoolStore(
      dir,
      () => ({ available: true, model: 'primary-m', kind: 'google-genai', providerName: 'gemini' }),
      envStore,
      () => (geminiKey ? { baseUrl: DEFAULT_DECISION_BASE_URL, apiKey: geminiKey } : null),
    );

    const { profile: dec } = store.upsertProfile({
      id: 'dec-main',
      name: 'Gemini Decision',
      capability: 'decision',
      baseUrl: DEFAULT_DECISION_BASE_URL,
      model: 'gemini-decision-2',
      imageResolution: 'low',
      reusePrimaryGeminiKey: true,
    });
    expect(store.getPublicView().profiles[0]!.hasApiKey).toBe(true);

    store.bindSlot('proactive.watch', dec.id);
    store.bindSlot('environment.visualAttach', dec.id);
    expect(() => store.bindSlot('memory.synthesis', dec.id)).toThrow(/不匹配/);
    expect(() => store.bindSlot('proactive.watch', PRIMARY_CHAT_PROFILE_ID)).toThrow(/仅对话槽位/);
    expect(() => store.bindSlot('memory.synthesis', null)).toThrow(/不能清空/);

    // Removing primary Gemini key makes reuse profile unresolvable
    geminiKey = '';
    expect(store.resolveDecision('proactive.watch')).toBeNull();
    geminiKey = 'gm-live-key';
    expect(store.resolveDecision('proactive.watch')?.apiKey).toBe('gm-live-key');

    // Disabling profile resets bound slots to null
    store.upsertProfile({ id: dec.id, capability: 'decision', enabled: false });
    expect(store.getBoundProfileId('proactive.watch')).toBeNull();
    expect(store.getBoundProfileId('environment.visualAttach')).toBeNull();

    // Re-enable, bind, and delete
    store.upsertProfile({ id: dec.id, capability: 'decision', enabled: true });
    store.bindSlot('proactive.watch', dec.id);
    store.deleteProfile(dec.id);
    expect(store.getProfile(dec.id)).toBeNull();
    expect(store.getBoundProfileId('proactive.watch')).toBeNull();
    await store.flush();
  });

  it('calls Decisions API with proper headers, parses noul/noid/choice/score, and isolates breakers per profile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pool-dec-'));
    dirs.push(dir);
    const store = new ModelPoolStore(dir);
    const { profile: pOfficial } = store.upsertProfile({
      id: 'dec-official',
      capability: 'decision',
      baseUrl: DEFAULT_DECISION_BASE_URL,
      model: 'gemini-decision-2',
      apiKey: 'gm-key-1',
    });
    const { profile: pProxy } = store.upsertProfile({
      id: 'dec-proxy',
      capability: 'decision',
      baseUrl: 'https://proxy.example.com/v1',
      model: 'gemini-decision-2',
      apiKey: 'px-key-2',
    });
    store.bindSlot('proactive.watch', pOfficial.id);
    store.bindSlot('environment.visualAttach', pProxy.id);

    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let failOfficial = false;
    const usage: Array<{ slot: string; profileId: string; capability: string; promptTokens: number }> = [];
    const client = new AuxiliaryModelClient({
      store,
      failureThreshold: 2,
      onUsage: (u) => { usage.push({ slot: u.slot, profileId: u.profileId, capability: u.capability, promptTokens: u.promptTokens }); },
      fetchImpl: async (url, init) => {
        const u = String(url);
        const h = (init?.headers ?? {}) as Record<string, string>;
        const b = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        calls.push({ url: u, headers: h, body: b });
        if (failOfficial && u.includes('generativelanguage.googleapis.com')) {
          return new Response('boom', { status: 500 });
        }
        return new Response(JSON.stringify({
          answers: {
            speak_now: { type: 'noul', noul: 0.82, confidence: 0.91 },
            moment_value: { type: 'score', score: 4.1, probabilities: { '4': 0.8 }, confidence: 0.85 },
            visual_need: { type: 'choice', choice: 'recent_video', probabilities: { recent_video: 0.88 }, confidence: 0.9 },
          },
          usage: { inputTokens: 320, outputTokens: 0 },
        }), { status: 200 });
      },
    });

    const r1 = await client.decide({
      slot: 'proactive.watch',
      input: [
        { type: 'text', text: 'context' },
        { type: 'image', dataBase64: 'data:image/jpeg;base64,AAAA' },
      ],
      questions: {
        speak_now: { type: 'noul', instructions: 'speak?' },
        moment_value: { type: 'score', instructions: 'value?', criteria: ['1', '2', '3', '4', '5'] },
      },
      timeoutMs: 3_000,
    });
    expect(r1?.answers.speak_now).toEqual({ type: 'noul', probability: 0.82, confidence: 0.91 });
    expect(r1?.answers.moment_value).toEqual({ type: 'score', score: 4.1, probabilities: { '4': 0.8 }, confidence: 0.85 });
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(calls[0]!.headers['x-goog-api-key']).toBe('gm-key-1');
    expect(calls[0]!.headers.Authorization).toBeUndefined();
    expect((calls[0]!.body.input as Array<Record<string, unknown>>)[1]!.data).toBe('AAAA');
    expect(usage[0]).toEqual({ slot: 'proactive.watch', profileId: 'dec-official', capability: 'decision', promptTokens: 320 });

    const r2 = await client.decide({
      slot: 'environment.visualAttach',
      input: [{ type: 'text', text: 'what happened just now?' }],
      questions: {
        visual_need: { type: 'choice', instructions: 'need?', criteria: { none: 'n', screenshot: 's', recent_video: 'v' } },
      },
      timeoutMs: 3_000,
    });
    expect(r2?.answers.visual_need).toEqual({
      type: 'choice',
      choice: 'recent_video',
      probabilities: { recent_video: 0.88 },
      confidence: 0.9,
    });
    expect(calls[1]!.url).toBe('https://proxy.example.com/v1/decisions');
    expect(calls[1]!.headers['x-goog-api-key']).toBe('px-key-2');
    expect(calls[1]!.headers.Authorization).toBe('Bearer px-key-2');

    // Tripping breaker on official profile does NOT trip proxy profile
    failOfficial = true;
    expect(await client.decide({ slot: 'proactive.watch', input: [{ type: 'text', text: 'x' }], questions: { speak_now: { type: 'noul', instructions: '?' } }, timeoutMs: 2_000 })).toBeNull();
    expect(await client.decide({ slot: 'proactive.watch', input: [{ type: 'text', text: 'x' }], questions: { speak_now: { type: 'noul', instructions: '?' } }, timeoutMs: 2_000 })).toBeNull();
    expect(client.hasSlot('proactive.watch')).toBe(false);
    expect(client.hasSlot('environment.visualAttach')).toBe(true);

    // Draft probe is isolated from live breaker
    const probe = await client.testProfile({
      capability: 'decision',
      baseUrl: DEFAULT_DECISION_BASE_URL,
      model: 'gemini-decision-2',
      apiKey: 'gm-key-1',
    });
    expect(probe.ok).toBe(false);
    expect(client.hasSlot('environment.visualAttach')).toBe(true);

    // Profile IDs normalize '_' to '-' so env keys cannot collide
    const { profile: normA } = store.upsertProfile({ id: 'Foo_Bar', capability: 'chat', baseUrl: 'https://a.test/v1', model: 'm1', apiKey: 'ka' });
    expect(normA.id).toBe('foo-bar');
    // Unrelated profile save does NOT reset tripped breaker on dec-official
    expect(client.isCircuitOpen('dec-official')).toBe(true);
    // Draft probe with newline API key returns ok:false instead of throwing
    const badKeyProbe = await client.testProfile({
      capability: 'chat',
      baseUrl: 'https://a.test/v1',
      model: 'm1',
      apiKey: 'sk-bad\nkey',
    });
    expect(badKeyProbe.ok).toBe(false);
    expect(badKeyProbe.error).toContain('换行符');
    // Unnormalized id still catches capability mismatch in resolveProfileForTest
    const capMismatch = store.resolveProfileForTest({
      id: 'Foo_Bar',
      capability: 'decision',
      baseUrl: 'https://a.test/v1',
      model: 'gemini-decision-2',
    });
    expect('error' in capMismatch).toBe(true);
    // Reserved/invalid draft ids return { ok: false, error } instead of throwing
    const reservedProbe = await client.testProfile({
      id: 'primary',
      capability: 'chat',
      baseUrl: 'https://a.test/v1',
      model: 'm1',
    });
    expect(reservedProbe.ok).toBe(false);
    const invalidProbe = await client.testProfile({
      id: '!!!',
      capability: 'chat',
      baseUrl: 'https://a.test/v1',
      model: 'm1',
    });
    expect(invalidProbe.ok).toBe(false);
    // Repeated hyphens collapse so a-b and a--b share one normalized ID
    const { profile: collapsed } = store.upsertProfile({ id: 'a--b', capability: 'chat', baseUrl: 'https://a.test/v1', model: 'm1' });
    expect(collapsed.id).toBe('a-b');
    // Confidence, probability, and score clamp to valid ranges
    const clampClient = new AuxiliaryModelClient({
      store,
      fetchImpl: async () => new Response(JSON.stringify({
        answers: {
          speak_now: { type: 'noul', noul: 1.8, confidence: 1.5 },
          moment_value: { type: 'score', score: 99, probabilities: { '5': 1.4, '1': -0.2 }, confidence: -0.5 },
        },
        usage: { inputTokens: 10, outputTokens: 0 },
      }), { status: 200 }),
    });
    const decClamp = store.upsertProfile({ id: 'dec-clamp', capability: 'decision', baseUrl: DEFAULT_DECISION_BASE_URL, model: 'gemini-decision-2', apiKey: 'k' }).profile;
    store.bindSlot('proactive.watch', decClamp.id);
    const clamped = await clampClient.decide({
      slot: 'proactive.watch',
      input: [{ type: 'text', text: 'x' }],
      questions: {
        speak_now: { type: 'noul', instructions: '?' },
        moment_value: { type: 'score', instructions: '?', criteria: ['1', '2', '3', '4', '5'] },
      },
      timeoutMs: 2_000,
    });
    expect(clamped?.answers.speak_now).toEqual({ type: 'noul', probability: 1, confidence: 1 });
    expect(clamped?.answers.moment_value).toEqual({ type: 'score', score: 5, probabilities: { '5': 1, '1': 0 }, confidence: 0 });

    // Auto-generated profile IDs (UI flow without id) are fixed points of sanitizeProfileId
    const { profile: autoProf } = store.upsertProfile({
      capability: 'chat',
      baseUrl: 'https://auto.test/v1',
      model: 'auto-m',
      apiKey: 'auto-secret',
    });
    expect(autoProf.id).toMatch(/^p-[a-f0-9]{8}$/);
    store.upsertProfile({ id: autoProf.id, capability: 'chat', enabled: false });
    expect(store.getProfile(autoProf.id)?.enabled).toBe(false);
    store.upsertProfile({ id: autoProf.id, capability: 'chat', enabled: true, model: 'auto-m2' });
    expect(store.getSettings().profiles.filter((p) => p.model.startsWith('auto-m'))).toHaveLength(1);
    const resolvedAuto = store.resolveProfileForTest({ id: autoProf.id, capability: 'chat', baseUrl: 'https://auto.test/v1', model: 'auto-m2' });
    expect('error' in resolvedAuto).toBe(false);
    if (!('error' in resolvedAuto) && resolvedAuto.capability === 'chat') {
      expect(resolvedAuto.endpoint.apiKey).toBe('auto-secret');
    }
    store.bindSlot('memory.synthesis', autoProf.id);
    await store.flush();
    const reloaded = new ModelPoolStore(dir);
    expect(reloaded.getProfile(autoProf.id)?.model).toBe('auto-m2');
    expect(reloaded.getBoundProfileId('memory.synthesis')).toBe(autoProf.id);
    await store.flush();

    // Legacy v2 JSON with underscore profile ID (p_<hex>) normalizes cleanly and preserves binding + secret
    const legacyDir = mkdtempSync(join(tmpdir(), 'coo-pool-legacy-v2-'));
    dirs.push(legacyDir);
    writeFileSync(join(legacyDir, 'companion-tiers.json'), JSON.stringify({
      version: 2,
      primaryThinking: false,
      profiles: [{
        id: 'p_deadbeef',
        name: 'Legacy Auto',
        capability: 'chat',
        enabled: true,
        baseUrl: 'https://legacy-v2.test/v1',
        model: 'legacy-m',
      }],
      bindings: { 'memory.synthesis': 'p_deadbeef' },
    }, null, 2));
    writeFileSync(join(legacyDir, '.env.companion'), 'COMPANION_PROFILE_KEY_P_DEADBEEF=legacy-secret\n');
    const legacyStore = new ModelPoolStore(legacyDir);
    expect(legacyStore.getProfile('p-deadbeef')?.model).toBe('legacy-m');
    expect(legacyStore.getBoundProfileId('memory.synthesis')).toBe('p-deadbeef');
    expect(legacyStore.resolveChat('memory.synthesis')?.apiKey).toBe('legacy-secret');
    await legacyStore.flush();
  });
});
