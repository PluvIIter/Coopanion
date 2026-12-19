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

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ModelPoolStore (Decision-only v3) & Decisions client', () => {
  it('migrates v2 companion-tiers.json preserving decision profiles and mapping environment.visualAttach -> context-attach.visual', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pool-mig-'));
    dirs.push(dir);
    writeFileSync(join(dir, '.env.companion'), [
      'COMPANION_PROFILE_KEY_DEC_ONE=dec-secret-1',
      'COMPANION_PROFILE_KEY_OLD_CHAT=chat-secret',
      '',
    ].join('\n'));
    writeFileSync(join(dir, 'companion-tiers.json'), JSON.stringify({
      version: 2,
      primaryThinking: true,
      profiles: [
        { id: 'old-chat', name: 'Old Chat', capability: 'chat', enabled: true, baseUrl: 'https://chat.test/v1', model: 'm-chat' },
        { id: 'old-emb', name: 'Old Emb', capability: 'embedding', enabled: true, baseUrl: 'https://emb.test/v1', model: 'm-emb' },
        { id: 'dec-one', name: 'Gemini Dec', capability: 'decision', enabled: true, baseUrl: DEFAULT_DECISION_BASE_URL, model: 'gemini-decision-2', imageResolution: 'medium' },
      ],
      bindings: {
        'memory.synthesis': 'old-chat',
        'memory.embedding': 'old-emb',
        'proactive.watch': 'dec-one',
        'environment.visualAttach': 'dec-one',
      },
    }, null, 2));

    const store = new ModelPoolStore(dir);
    expect(store.getPrimaryThinking()).toBe(true);
    const view = store.getPublicView();
    expect(view.profiles).toHaveLength(1);
    expect(view.profiles[0]!.id).toBe('dec-one');
    expect(view.profiles[0]!.imageResolution).toBe('medium');
    expect(view.profiles[0]!.hasApiKey).toBe(true);
    expect(view.bindings['proactive.watch']).toBe('dec-one');
    expect(view.bindings['context-attach.visual']).toBe('dec-one');
    expect(view.bindings['proactive.scene']).toBeNull();
    await store.flush();

    const reloaded = new ModelPoolStore(dir);
    expect(reloaded.getBoundProfileId('context-attach.visual')).toBe('dec-one');
    await reloaded.flush();
  });

  it('reuses primary Gemini key for decision profiles, rejects non-decision capabilities, and unbinds on disable/delete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-pool-crud-'));
    dirs.push(dir);
    let geminiKey = 'gem-primary-123';
    const envStore = new CompanionEnvStore(dir);
    const store = new ModelPoolStore(
      dir,
      () => ({ available: true, model: 'primary-m', providerName: 'main', kind: 'gemini' }),
      envStore,
      () => (geminiKey ? { baseUrl: DEFAULT_DECISION_BASE_URL, apiKey: geminiKey } : null),
    );

    expect(() => store.upsertProfile({ id: 'bad', capability: 'chat' as unknown as 'decision', baseUrl: 'https://x.test/v1', model: 'm' })).toThrow();

    const { profile: dec } = store.upsertProfile({
      id: 'gem-dec',
      capability: 'decision',
      reusePrimaryGeminiKey: true,
    });
    expect(dec.baseUrl).toBe(DEFAULT_DECISION_BASE_URL);
    expect(dec.hasApiKey).toBe(true);
    expect(store.resolveDecision('proactive.watch')).toBeNull();
    store.bindSlot('proactive.watch', dec.id);
    expect(store.resolveDecision('proactive.watch')?.apiKey).toBe('gem-primary-123');

    // Disabling Gemini key hides availability until key returns
    geminiKey = '';
    expect(store.resolveDecision('proactive.watch')).toBeNull();
    geminiKey = 'gem-primary-456';
    expect(store.resolveDecision('proactive.watch')?.apiKey).toBe('gem-primary-456');

    // Disabling profile unbinds slot
    store.upsertProfile({ id: dec.id, capability: 'decision', enabled: false });
    expect(store.getBoundProfileId('proactive.watch')).toBeNull();

    // Deleting profile removes it cleanly
    store.upsertProfile({ id: dec.id, capability: 'decision', enabled: true });
    store.bindSlot('context-attach.visual', dec.id);
    store.deleteProfile(dec.id);
    expect(store.getProfile(dec.id)).toBeNull();
    expect(store.getBoundProfileId('context-attach.visual')).toBeNull();

    // Primary test resolves properly
    const primaryRes = store.resolveProfileForTest(PRIMARY_CHAT_PROFILE_ID);
    expect('capability' in primaryRes && primaryRes.capability).toBe('primary');
    await store.flush();
  });

  it('calls Decisions API with proper headers, clamps answers, isolates breakers, and preserves auto-generated p-<hex> IDs', async () => {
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
    store.bindSlot('context-attach.visual', pProxy.id);

    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let failOfficial = false;
    const client = new AuxiliaryModelClient({
      store,
      failureThreshold: 2,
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
            speak_now: { type: 'noul', noul: 1.8, confidence: 1.5 },
            moment_value: { type: 'score', score: 99, probabilities: { '5': 1.4, '1': -0.2 }, confidence: -0.5 },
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
    expect(r1?.answers.speak_now).toEqual({ type: 'noul', probability: 1, confidence: 1 });
    expect(r1?.answers.moment_value).toEqual({ type: 'score', score: 5, probabilities: { '5': 1, '1': 0 }, confidence: 0 });
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(calls[0]!.headers['x-goog-api-key']).toBe('gm-key-1');
    expect(calls[0]!.headers.Authorization).toBeUndefined();

    const r2 = await client.decide({
      slot: 'context-attach.visual',
      input: [{ type: 'text', text: 'what happened just now?' }],
      questions: {
        visual_need: { type: 'choice', instructions: 'need?', criteria: { none: 'n', screenshot: 's', recent_video: 'v' } },
      },
      timeoutMs: 3_000,
    });
    expect(r2?.answers.visual_need).toEqual({ type: 'choice', choice: 'recent_video', probabilities: { recent_video: 0.88 }, confidence: 0.9 });
    expect(calls[1]!.headers['x-goog-api-key']).toBe('px-key-2');
    expect(calls[1]!.headers.Authorization).toBe('Bearer px-key-2');

    // Tripping official breaker does not affect proxy breaker
    failOfficial = true;
    expect(await client.decide({ slot: 'proactive.watch', input: [{ type: 'text', text: 'x' }], questions: { speak_now: { type: 'noul', instructions: '?' } }, timeoutMs: 2_000 })).toBeNull();
    expect(await client.decide({ slot: 'proactive.watch', input: [{ type: 'text', text: 'x' }], questions: { speak_now: { type: 'noul', instructions: '?' } }, timeoutMs: 2_000 })).toBeNull();
    expect(client.hasSlot('proactive.watch')).toBe(false);
    expect(client.hasSlot('context-attach.visual')).toBe(true);

    // Reserved / invalid draft IDs return { ok: false, error }
    expect((await client.testProfile({ id: 'primary', capability: 'decision', baseUrl: DEFAULT_DECISION_BASE_URL, model: 'gemini-decision-2' })).ok).toBe(false);
    expect((await client.testProfile({ id: '!!!', capability: 'decision', baseUrl: DEFAULT_DECISION_BASE_URL, model: 'gemini-decision-2' })).ok).toBe(false);

    // Auto-generated profile IDs (UI flow) are fixed points of sanitizeProfileId
    const { profile: autoProf } = store.upsertProfile({
      capability: 'decision',
      baseUrl: 'https://auto.test/v1beta',
      model: 'auto-dec',
      apiKey: 'auto-secret',
    });
    expect(autoProf.id).toMatch(/^p-[a-f0-9]{8}$/);
    store.upsertProfile({ id: autoProf.id, capability: 'decision', enabled: false });
    expect(store.getProfile(autoProf.id)?.enabled).toBe(false);
    store.upsertProfile({ id: autoProf.id, capability: 'decision', enabled: true, model: 'auto-dec2' });
    expect(store.getSettings().profiles.filter((p) => p.model.startsWith('auto-dec'))).toHaveLength(1);
    const resolvedAuto = store.resolveProfileForTest({ id: autoProf.id, capability: 'decision', baseUrl: 'https://auto.test/v1beta', model: 'auto-dec2' });
    expect('error' in resolvedAuto).toBe(false);
    if (!('error' in resolvedAuto) && resolvedAuto.capability === 'decision') {
      expect(resolvedAuto.endpoint.apiKey).toBe('auto-secret');
    }
    store.bindSlot('proactive.scene', autoProf.id);
    await store.flush();
    const reloaded = new ModelPoolStore(dir);
    expect(reloaded.getProfile(autoProf.id)?.model).toBe('auto-dec2');
    expect(reloaded.getBoundProfileId('proactive.scene')).toBe(autoProf.id);

    // Legacy v2 JSON with underscore profile ID (p_<hex>) normalizes cleanly and preserves binding + secret
    const legacyDir = mkdtempSync(join(tmpdir(), 'coo-pool-legacy-v2-'));
    dirs.push(legacyDir);
    writeFileSync(join(legacyDir, 'companion-tiers.json'), JSON.stringify({
      version: 2,
      primaryThinking: false,
      profiles: [{
        id: 'p_deadbeef',
        name: 'Legacy Auto',
        capability: 'decision',
        enabled: true,
        baseUrl: 'https://legacy-v2.test/v1beta',
        model: 'legacy-dec',
      }],
      bindings: { 'proactive.scene': 'p_deadbeef' },
    }, null, 2));
    writeFileSync(join(legacyDir, '.env.companion'), 'COMPANION_PROFILE_KEY_P_DEADBEEF=legacy-secret\n');
    const legacyStore = new ModelPoolStore(legacyDir);
    expect(legacyStore.getProfile('p-deadbeef')?.model).toBe('legacy-dec');
    expect(legacyStore.getBoundProfileId('proactive.scene')).toBe('p-deadbeef');
    expect(legacyStore.resolveDecision('proactive.scene')?.apiKey).toBe('legacy-secret');
    await legacyStore.flush();
  });
});
