import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuxiliaryModelClient,
  CompanionEnvStore,
  DEFAULT_DECISION_BASE_URL,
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
});
