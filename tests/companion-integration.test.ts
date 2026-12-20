import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorldHost } from 'cortico/core/types.ts';
import {
  AuxiliaryModelClient,
  DecisionLogStore,
  ModelPoolStore,
  type HostPetDirector,
} from 'companion-runtime';
import {
  CompanionWorld,
  createInternalCompanionBus,
  ProactiveWorld,
} from 'cortico-world-companion';
import { CompanionEnvStore } from 'companion-runtime';
import { VALID_MOVES, VALID_VIBES } from 'companion-proactive';
import { PET_VIBE_ACTIONS, VALID_MOVE_INTENTS } from '../packages/cortico-world-desktop-pet/src/world.ts';

describe('Companion end-to-end integration (v4 Decision Brain + AntiRepeatLedger + PetDirector)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('commits spoken proactive speech to AntiRepeatLedger via validateSpeech / onAfterSpeak / onBatchOrTurnEnded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-int-ar-'));
    dirs.push(dir);
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const modelPool = new ModelPoolStore(dir);
    const decisionLog = new DecisionLogStore();
    const auxClient = new AuxiliaryModelClient({ store: modelPool, decisionLog });
    bus.modelPool = modelPool;
    bus.decisionLog = decisionLog;
    bus.auxClient = auxClient;

    const pro = new ProactiveWorld({ deployDir: dir, bus, canDeliver: () => true });
    const queued: Array<{ render: () => string | null }> = [];
    await pro.start({
      pushDeferred: (ev: { render: () => string | null }) => queued.push(ev),
      modelFacts: { accepts: () => true },
    } as unknown as WorldHost);

    // Rule mode delivers startup_greeting and records pending topic on render()
    await pro.saveConfig({ driverMode: 'rule', startupGreeting: true });
    const out = await pro.engine.tick(Date.now() + 20_000);
    expect(out?.ok).toBe(true);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.render()).toBeTruthy();

    // Speak once -> commits to AntiRepeatLedger
    expect(pro.validateSpeech('今天也要加油呀！')).toBeNull();
    pro.onAssistantSpeechDelivered('今天也要加油呀！');
    expect(pro.engine.antiRepeat.getRecent(5)[0]?.text).toBe('今天也要加油呀！');

    // Repeating same line on next proactive turn is rejected
    pro.engine.recordPendingProactiveTopic('test-topic', 60_000);
    expect(pro.validateSpeech('今天也要加油呀！')).toContain('repeats a recent proactive remark verbatim');
    pro.onBatchOrTurnEnded();
    // After batch/turn ends, normal replies are never blocked
    expect(pro.validateSpeech('今天也要加油呀！')).toBeNull();

    await pro.stop();
    await modelPool.flush();
  });

  it('wires HostPetDirector from CompanionWorld into ProactiveWorld micro-reactions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-int-pet-'));
    dirs.push(dir);
    const reactions: Array<{ move?: string; vibe?: string }> = [];
    const petDirector: HostPetDirector = {
      getState: () => ({ connected: true, onDesktop: true, quietActive: false }),
      performReaction: async (req) => { reactions.push(req); return { ok: true }; },
    };
    const world = new CompanionWorld({
      deployDir: dir,
      envStore: new CompanionEnvStore(dir),
      petDirector,
      readPrimaryProvider: () => null,
      canDeliverProactive: () => true,
    });
    await world.models.modelPool.upsertProfile({
      id: 'd1',
      capability: 'decision',
      baseUrl: 'https://example.com/v1beta',
      model: 'm',
      apiKey: 'k',
      activate: true,
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    expect(world.proactive.engine.getActiveDriver()).toBe('decision');
    expect(world.webUi('zh').panels?.map((p) => p.id)).toEqual(['companion', 'perception', 'brain']);
    await world.stop();
  });

  it('keeps PetMoveIntent and PetReactionVibe contracts aligned between companion-proactive and desktop-pet', () => {
    expect([...VALID_MOVES].sort()).toEqual([...VALID_MOVE_INTENTS].sort());
    expect([...VALID_VIBES].sort()).toEqual(Object.keys(PET_VIBE_ACTIONS).sort());
  });
});
