import { describe, expect, it } from 'vitest';
import { LANGUAGES } from 'cortico/core/language.ts';
import {
  DESKTOP_PET_DEFAULTS,
  IDLE_ACTIONS_DEFAULTS,
  IDLE_ACTION_COOLDOWN_MAX,
  IDLE_ACTION_COOLDOWN_MIN,
  IDLE_ACTION_FREQ_MAX,
  IDLE_ACTION_FREQ_MIN,
  IDLE_ACTION_MIN_SEC_MAX,
  desktopPetConfigGroups,
  idleActionsFor,
} from '../src/config.ts';
import { FEATURES, createPet } from '../web/kit/body.js';

function fakeEl() {
  const attrs = new Map<string, string>();
  return {
    textContent: '',
    innerHTML: '',
    children: [] as unknown[],
    setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
    getAttribute(k: string) { return attrs.get(k) ?? null; },
    removeAttribute(k: string) { attrs.delete(k); },
    replaceChildren() {},
    appendChild(c: unknown) { return c; },
  };
}

describe('pack custom idle actions (words.idle)', () => {
  it('exposes words.idle in kit FEATURES and clamps idleActions settings cleanly', () => {
    expect(FEATURES.has('words.idle')).toBe(true);
    expect(DESKTOP_PET_DEFAULTS.idleActions).toEqual(IDLE_ACTIONS_DEFAULTS);
    expect(idleActionsFor(undefined)).toEqual(IDLE_ACTIONS_DEFAULTS);
    expect(idleActionsFor({ enabled: false, frequency: 99, cooldownScale: 0.01, minIntervalSec: 999 })).toEqual({
      enabled: false,
      frequency: IDLE_ACTION_FREQ_MAX,
      cooldownScale: IDLE_ACTION_COOLDOWN_MIN,
      minIntervalSec: IDLE_ACTION_MIN_SEC_MAX,
    });
    expect(idleActionsFor({ frequency: 0.01, cooldownScale: 99, minIntervalSec: -10 })).toEqual({
      enabled: true,
      frequency: IDLE_ACTION_FREQ_MIN,
      cooldownScale: IDLE_ACTION_COOLDOWN_MAX,
      minIntervalSec: 0,
    });
  });

  it('registers all four idleActions config keys across all 11 languages', () => {
    const expectedKeys = [
      'worlds.desktop-pet.idleActions.enabled',
      'worlds.desktop-pet.idleActions.frequency',
      'worlds.desktop-pet.idleActions.cooldownScale',
      'worlds.desktop-pet.idleActions.minIntervalSec',
    ];
    for (const lang of LANGUAGES) {
      const petGroup = desktopPetConfigGroups(lang).find((g) => g.id === 'world:desktop-pet')!;
      for (const k of expectedKeys) {
        const prop = petGroup.schema.properties[k];
        expect(prop, `${lang} missing ${k}`).toBeDefined();
        expect(prop?.title?.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('triggers pack idle motions in decide(), protects full motion duration, honors when/cooldown/user params, and interrupts on walk', () => {
    let allowSpecial = true;
    let specialDuration = 6;
    const seenGestures: Array<{ kind: string; k: number }> = [];

    const ctl = createPet(
      { petG: fakeEl(), shadowEl: fakeEl(), fxG: fakeEl() },
      {
        figure: {
          draw(_g: unknown, _face: unknown, frame: { gesture: { kind: string; k: number } | null }) {
            if (frame.gesture) seenGestures.push({ ...frame.gesture });
          },
          gestures: ['special'],
        },
        bounds: () => ({ W: 1000, H: 600, floorY: 560, S: 0.42 }),
        sfx: { play() {} },
        roam: 'free',
        words: {
          special: {
            motion: { seconds: () => specialDuration },
            idle: {
              weight: 100_000,
              cooldown: [30, 30],
              when: () => allowSpecial,
            },
          },
        },
      },
    );
    ctl.resize();
    const pulseOf = () => ctl.pet.pulse;

    // Advance past initial nextAt (1.2s) -> decide() picks `special`
    for (let i = 0; i < 30; i++) { ctl.step(0.1); ctl.render(true); }
    expect(pulseOf()?.kind).toBe('special');
    expect(pulseOf()?.dur).toBe(6);
    expect(seenGestures.some((g) => g.kind === 'special')).toBe(true);

    // Mid-animation (3s into 6s motion): decide() MUST NOT interrupt `special`
    for (let i = 0; i < 30; i++) { ctl.step(0.1); ctl.render(true); }
    expect(pulseOf()?.kind).toBe('special');
    expect(ctl.pet.mode).toBe('idle');

    // Finish the 6s motion
    for (let i = 0; i < 40; i++) { ctl.step(0.1); ctl.render(true); }
    expect(pulseOf()).toBeNull();

    // During 30s cooldown, `special` does NOT re-trigger
    seenGestures.length = 0;
    for (let i = 0; i < 100; i++) { ctl.step(0.1); ctl.render(true); }
    expect(seenGestures.some((g) => g.kind === 'special')).toBe(false);

    // Lowering cooldownScale clears pending cooldown immediately so next idle decision can trigger again
    ctl.setIdleActions({ cooldownScale: 0.25, minIntervalSec: 0 });
    ctl.pet.mode = 'idle';
    ctl.pet.expr = null;
    ctl.pet.lastAct = 'wait';
    ctl.pet.nextAt = ctl.time + 0.05;
    for (let i = 0; i < 15; i++) { ctl.step(0.1); ctl.render(true); }
    expect(pulseOf()?.kind).toBe('special');

    // Walking immediately interrupts a standing custom idle motion
    expect(ctl.walkTo(200, false, 1)).toBe(true);
    expect(ctl.pet.mode).toBe('walk');
    expect(pulseOf()).toBeNull();

    // Turning idleActions.enabled off blocks automatic triggers, while explicit doWord() (AI/touch) STILL works
    ctl.setIdleActions({ enabled: false });
    ctl.resetIdleActions();
    ctl.pet.mode = 'idle';
    ctl.pet.expr = null;
    ctl.pet.lastAct = 'wait';
    ctl.pet.nextAt = ctl.time + 0.05;
    seenGestures.length = 0;
    for (let i = 0; i < 60; i++) { ctl.step(0.1); ctl.render(true); }
    expect(seenGestures.some((g) => g.kind === 'special')).toBe(false);
    expect(ctl.doWord('special')).toBe(true);
    expect(pulseOf()?.kind).toBe('special');

    // Re-enabling with `when() === false` prevents automatic trigger even after cooldown reset
    ctl.pet.pulse = null;
    allowSpecial = false;
    ctl.setIdleActions({ enabled: true, minIntervalSec: 0 });
    ctl.pet.mode = 'idle';
    ctl.pet.expr = null;
    ctl.pet.lastAct = 'wait';
    ctl.pet.nextAt = ctl.time + 0.05;
    seenGestures.length = 0;
    for (let i = 0; i < 40; i++) { ctl.step(0.1); ctl.render(true); }
    expect(seenGestures.some((g) => g.kind === 'special')).toBe(false);

    // `minIntervalSec` enforces a user floor even after a trigger
    allowSpecial = true;
    specialDuration = 2;
    ctl.setSkin({ figure: 'custom', scheme: 'outfit-1' });
    ctl.setIdleActions({ enabled: true, cooldownScale: 0.25, minIntervalSec: 60 });
    ctl.resetIdleActions();
    ctl.pet.mode = 'idle';
    ctl.pet.expr = null;
    ctl.pet.lastAct = 'wait';
    ctl.pet.nextAt = ctl.time + 0.05;
    for (let i = 0; i < 15; i++) { ctl.step(0.1); ctl.render(true); }
    expect(pulseOf()?.kind).toBe('special');
    // Finish 2s motion and re-send identical skin (simulating unrelated pref sync): cooldown MUST NOT be wiped!
    for (let i = 0; i < 40; i++) { ctl.step(0.1); ctl.render(true); }
    expect(pulseOf()).toBeNull();
    ctl.setSkin({ figure: 'custom', scheme: 'outfit-1' });
    for (let i = 0; i < 180; i++) { ctl.step(0.1); ctl.render(true); }
    expect(pulseOf()).toBeNull();
    // Switching to a genuinely different outfit DOES clear stale cooldown so new outfit can play
    ctl.setSkin({ figure: 'custom', scheme: 'outfit-2' });
    ctl.pet.mode = 'idle';
    ctl.pet.expr = null;
    ctl.pet.lastAct = 'wait';
    ctl.pet.nextAt = ctl.time + 0.05;
    for (let i = 0; i < 15; i++) { ctl.step(0.1); ctl.render(true); }
    expect(pulseOf()?.kind).toBe('special');

    // Malformed/partial setIdleActions patch preserves existing valid values
    ctl.setIdleActions({ enabled: false, frequency: 2.5, cooldownScale: 2, minIntervalSec: 45 });
    ctl.setIdleActions({ enabled: undefined, frequency: Number.NaN, cooldownScale: Number.POSITIVE_INFINITY });
    expect(ctl.idleActions).toEqual({ enabled: false, frequency: 2.5, cooldownScale: 2, minIntervalSec: 45 });
  });
});
