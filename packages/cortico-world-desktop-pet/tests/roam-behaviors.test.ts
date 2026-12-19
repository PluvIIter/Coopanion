import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LANGUAGES } from 'cortico/core/language.ts';
import {
  DESKTOP_PET_DEFAULTS,
  ROAM_ACTION_KEYS,
  ROAM_BEHAVIORS_DEFAULTS,
  ROAM_BEHAVIOR_KEYS,
  ROAM_EXPR_KEYS,
  desktopPetConfigGroups,
  roamBehaviorsFor,
} from '../src/config.ts';
import { DesktopPetWorld } from '../src/world.ts';
import {
  ROAM_ACTION_KEYS as KIT_ROAM_ACTION_KEYS,
  ROAM_BEHAVIOR_KEYS as KIT_ROAM_BEHAVIOR_KEYS,
  ROAM_EXPR_KEYS as KIT_ROAM_EXPR_KEYS,
  createPet,
} from '../web/kit/body.js';
import { buildWindowWorld, pickJumpLedge } from '../web/kit/window-physics.js';
import { FakeHost } from './helpers/fake-host.ts';
import { FakePage } from './helpers/page.ts';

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

function makePet(opts: {
  roam?: 'free' | 'calm' | 'off';
  roamBehaviors?: Partial<Record<typeof ROAM_BEHAVIOR_KEYS[number], boolean>>;
  windowPlay?: boolean;
  startX?: number;
  bounds?: () => { W: number; H: number; floorY: number; S: number; ledges?: unknown[]; windows?: unknown[] };
} = {}) {
  const fxG = fakeEl();
  const ctl = createPet(
    { petG: fakeEl(), shadowEl: fakeEl(), fxG },
    {
      figure: { draw() {} },
      bounds: opts.bounds ?? (() => ({ W: 1000, H: 600, floorY: 560, S: 0.42 })),
      sfx: { play() {} },
      roam: opts.roam ?? 'free',
      roamBehaviors: opts.roamBehaviors,
      windowPlay: opts.windowPlay ?? false,
      ...(opts.startX !== undefined ? { startX: opts.startX } : {}),
    },
  );
  ctl.resize();
  return { ctl, fxG };
}

function mergePatch(to: object, patch: object): void {
  const dst = to as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && dst[k] && typeof dst[k] === 'object' && !Array.isArray(dst[k])) {
      mergePatch(dst[k] as object, v);
    } else {
      dst[k] = v;
    }
  }
}

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

describe('roamBehaviors config & schema', () => {
  it('keeps config keys in exact sync with kit keys and strictly normalizes booleans', () => {
    expect([...ROAM_ACTION_KEYS]).toEqual([...KIT_ROAM_ACTION_KEYS]);
    expect([...ROAM_EXPR_KEYS]).toEqual([...KIT_ROAM_EXPR_KEYS]);
    expect([...ROAM_BEHAVIOR_KEYS]).toEqual([...KIT_ROAM_BEHAVIOR_KEYS]);
    expect(DESKTOP_PET_DEFAULTS.roamBehaviors).toEqual(ROAM_BEHAVIORS_DEFAULTS);
    expect(roamBehaviorsFor(undefined)).toEqual(ROAM_BEHAVIORS_DEFAULTS);
    expect(roamBehaviorsFor(null)).toEqual(ROAM_BEHAVIORS_DEFAULTS);
    const malformed: Record<string, unknown> = {
      sleep: false,
      love: false,
      walk: 'false',
      sit: 0,
      run: null,
    };
    expect(roamBehaviorsFor(malformed)).toEqual({
      ...ROAM_BEHAVIORS_DEFAULTS,
      sleep: false,
      love: false,
    });
  });

  it('registers all 12 hot-reloadable roamBehaviors config keys across all 11 languages', () => {
    for (const lang of LANGUAGES) {
      const petGroup = desktopPetConfigGroups(lang).find((g) => g.id === 'world:desktop-pet')!;
      for (const key of ROAM_BEHAVIOR_KEYS) {
        const prop = petGroup.schema.properties[`worlds.desktop-pet.roamBehaviors.${key}`];
        expect(prop, `${lang} missing ${key}`).toBeDefined();
        expect(prop?.type).toBe('boolean');
        expect(prop?.['x-hot']).toBe(true);
        expect(prop?.title?.trim().length).toBeGreaterThan(0);
        expect(prop?.description?.trim().length).toBeGreaterThan(0);
      }
    }
  });
});

describe('roamBehaviors runtime gating', () => {
  it('blocks autonomous sleep while still allowing sit, wakes autonomous nap on hot-toggle, and never interrupts AI sleep', () => {
    const onlySit = Object.fromEntries(ROAM_BEHAVIOR_KEYS.map((k) => [k, k === 'sit'])) as Record<typeof ROAM_BEHAVIOR_KEYS[number], boolean>;
    const { ctl, fxG } = makePet({ roam: 'free', roamBehaviors: onlySit });

    let sawSit = false;
    let sawSleep = false;
    for (let i = 0; i < 600; i++) {
      ctl.step(0.1);
      ctl.render(true);
      if (ctl.pet.mode === 'sit') sawSit = true;
      if (ctl.pet.mode === 'sleep') sawSleep = true;
      expect(fxG.innerHTML).not.toContain('M-6 -7H6L-6 7H6');
    }
    expect(sawSit).toBe(true);
    expect(sawSleep).toBe(false);

    // Enable sleep -> autonomous sit eventually transitions into autonomous sleep
    ctl.setRoamBehaviors({ sleep: true });
    let enteredAutoSleep = false;
    for (let i = 0; i < 2000; i++) {
      ctl.step(0.1);
      ctl.render(true);
      if (ctl.pet.mode === 'sleep') { enteredAutoSleep = true; break; }
    }
    expect(enteredAutoSleep).toBe(true);

    // Hot-disabling sleep immediately wakes an autonomous nap
    ctl.setRoamBehaviors({ sleep: false });
    expect(ctl.pet.mode).toBe('wake');

    // Finish waking, then AI orders sleep via act('sleep') -> hot-disabling sleep MUST NOT wake AI sleep
    for (let i = 0; i < 30; i++) ctl.step(0.1);
    expect(ctl.act('sleep')).toBe(true);
    expect(ctl.pet.mode).toBe('sleep');
    ctl.setRoamBehaviors({ sleep: false, sit: false });
    expect(ctl.pet.mode).toBe('sleep');
  });

  it('blocks autonomous love and hearts while preserving AI doWord(love) and pointer petting', () => {
    const onlyExprNoLove = Object.fromEntries(
      ROAM_BEHAVIOR_KEYS.map((k) => [k, (ROAM_EXPR_KEYS as readonly string[]).includes(k) && k !== 'love']),
    ) as Record<typeof ROAM_BEHAVIOR_KEYS[number], boolean>;
    const { ctl, fxG } = makePet({ roam: 'free', roamBehaviors: onlyExprNoLove });

    const seenExprs = new Set<string>();
    for (let i = 0; i < 1500; i++) {
      ctl.step(0.1);
      ctl.render(true);
      if (ctl.pet.expr) seenExprs.add(ctl.pet.expr);
      expect(fxG.innerHTML).not.toContain('p-heart');
    }
    expect(seenExprs.size).toBeGreaterThan(0);
    expect(seenExprs.has('love')).toBe(false);

    // Hot-disabling love cancels an active autonomous love immediately
    ctl.setRoamBehaviors(Object.fromEntries(ROAM_BEHAVIOR_KEYS.map((k) => [k, k === 'love'])));
    let enteredAutoLove = false;
    for (let i = 0; i < 400; i++) {
      ctl.step(0.1);
      ctl.render(true);
      if (ctl.pet.expr === 'love') { enteredAutoLove = true; break; }
    }
    expect(enteredAutoLove).toBe(true);
    ctl.setRoamBehaviors({ love: false });
    expect(ctl.pet.expr).toBeNull();

    // Explicit AI doWord('love') still works and emits hearts even when autonomous love is disabled
    expect(ctl.doWord('love')).toBe(true);
    expect(ctl.pet.expr).toBe('love');
    ctl.step(0.1);
    ctl.render(true);
    expect(fxG.innerHTML).toContain('p-heart');
    // Re-applying roamBehaviors does not cancel explicit AI love
    ctl.setRoamBehaviors({ love: false });
    expect(ctl.pet.expr).toBe('love');

    // Pointer petting still triggers love/shy and is unaffected when autonomous love & shy are both disabled
    ctl.setRoamBehaviors({ love: false, shy: false });
    for (let i = 0; i < 40; i++) { ctl.step(0.1); ctl.render(true); }
    expect(ctl.pet.expr && ctl.time < ctl.pet.exprUntil).toBeFalsy();
    const center = { x: ctl.pet.x, y: ctl.pet.fy - 50 };
    let tMs = 1000;
    for (let i = 0; i < 16; i++) {
      tMs += 20;
      ctl.pointerMove({ x: center.x + (i % 2 === 0 ? -25 : 25), y: center.y, t: tMs });
    }
    expect(['love', 'shy']).toContain(ctl.pet.expr);
    ctl.setRoamBehaviors({ love: false, shy: false });
    expect(['love', 'shy']).toContain(ctl.pet.expr);
  });

  it('prevents look in hopWindow fallback when look is disabled, with positive control when enabled', () => {
    // Valid ledge passing buildWindowWorld() (y >= 115, span >= 140) while exceeding MAX_JUMP_RISE (560 - 130 = 430 > 340)
    const desk = {
      W: 1000, H: 600, floorY: 560, S: 0.42,
      ledges: [{ x0: 100, x1: 360, y: 130 }],
      windows: [{ id: 'w1', x0: 100, y0: 130, x1: 360, y1: 230 }],
    };
    const unreachableDesk = () => desk;
    const bodyDims = { halfLeft: 104 * desk.S, halfRight: 104 * desk.S, height: (256 - 12) * desk.S };
    const world = buildWindowWorld(desk, desk, bodyDims, null);
    expect(world.ledges).toHaveLength(1);
    expect(pickJumpLedge(desk.W * 0.7, desk.floorY, world.ledges, null, bodyDims)).toBeNull();

    // Positive control: after one `look` finishes, `pet.lastAct === 'look'` excludes direct `['look', 14]`,
    // so entering `look` again without `pet.lastAct` becoming `'wait'` proves `hopWindow` fell back to `look`.
    const allOff = Object.fromEntries(ROAM_BEHAVIOR_KEYS.map((k) => [k, false])) as Record<typeof ROAM_BEHAVIOR_KEYS[number], boolean>;
    const control = makePet({ roam: 'free', roamBehaviors: { ...allOff, look: true }, windowPlay: true, bounds: unreachableDesk });
    let prevMode = control.ctl.pet.mode;
    let sawHopFallbackLook = false;
    for (let i = 0; i < 1200; i++) {
      const wasLastAct = control.ctl.pet.lastAct;
      control.ctl.step(0.1);
      if (control.ctl.pet.mode === 'look' && prevMode !== 'look' && wasLastAct === 'look') {
        sawHopFallbackLook = true;
        break;
      }
      prevMode = control.ctl.pet.mode;
    }
    expect(sawHopFallbackLook).toBe(true);

    // With `look` disabled, hopWindow fallback must never enter `look`
    const gated = makePet({ roam: 'free', roamBehaviors: allOff, windowPlay: true, bounds: unreachableDesk });
    for (let i = 0; i < 600; i++) {
      gated.ctl.step(0.1);
      expect(gated.ctl.pet.mode).not.toBe('look');
    }
  });

  it('prevents look on window ledge-edge stop when look is disabled, with positive control when enabled', () => {
    const ledgeDesk = () => ({
      W: 1000, H: 600, floorY: 560, S: 0.42,
      ledges: [{ x0: 200, x1: 520, y: 360 }],
      windows: [{ id: 'w1', x0: 200, y0: 360, x1: 520, y1: 500 }],
    });
    const allOff = Object.fromEntries(ROAM_BEHAVIOR_KEYS.map((k) => [k, false])) as Record<typeof ROAM_BEHAVIOR_KEYS[number], boolean>;

    const walkToLedgeEdge = (lookEnabled: boolean) => {
      const { ctl } = makePet({ roam: 'free', roamBehaviors: { ...allOff, look: lookEnabled }, windowPlay: true, bounds: ledgeDesk, startX: 360 });
      // Hop onto the reachable ledge via windowPlay
      let landed = false;
      for (let i = 0; i < 800; i++) {
        ctl.step(0.05);
        if (ctl.pet.fy <= 362 && ctl.pet.mode === 'idle') { landed = true; break; }
      }
      expect(landed).toBe(true);
      // Pause roaming and drive a walk toward past the right ledge edge with walkId = 0 via public walkTo()
      ctl.setRoam('off');
      expect(ctl.walkTo(560, false, 0)).toBe(true);
      let stoppedMode: string | null = null;
      for (let i = 0; i < 200; i++) {
        ctl.step(0.05);
        if (ctl.pet.mode !== 'walk') { stoppedMode = ctl.pet.mode; break; }
      }
      return stoppedMode;
    };

    expect(walkToLedgeEdge(true)).toBe('look');
    expect(walkToLedgeEdge(false)).toBe('idle');
  });

  it('preserves existing toggles on malformed patches and spaces pet.nextAt when hot-cancelling active autonomous mode', () => {
    const onlyWalk = Object.fromEntries(ROAM_BEHAVIOR_KEYS.map((k) => [k, k === 'walk'])) as Record<typeof ROAM_BEHAVIOR_KEYS[number], boolean>;
    const { ctl } = makePet({ roam: 'free', roamBehaviors: onlyWalk });

    // Malformed / non-boolean fields must not overwrite existing valid booleans
    ctl.setRoamBehaviors(JSON.parse('{"walk":"false","sit":1}'));
    ctl.setRoamBehaviors({ sleep: undefined });
    expect(ctl.roamBehaviors.walk).toBe(true);
    expect(ctl.roamBehaviors.sleep).toBe(false);
    expect(ctl.roamBehaviors.sit).toBe(false);

    // Enter autonomous walk, then hot-disable walk -> cancels to idle with pet.nextAt strictly in the future
    let walking = false;
    for (let i = 0; i < 300; i++) {
      ctl.step(0.1);
      if (ctl.pet.mode === 'walk') { walking = true; break; }
    }
    expect(walking).toBe(true);
    ctl.setRoamBehaviors({ walk: false, sit: true });
    expect(ctl.pet.mode).toBe('idle');
    expect(ctl.pet.nextAt).toBeGreaterThan(ctl.time);
    // Next frame must stay calmly in idle rather than snapping straight into another behavior
    ctl.step(0.016);
    expect(ctl.pet.mode).toBe('idle');
  });

  it('allows a single enabled behavior to repeat across cycles instead of starving on lastAct', () => {
    const onlyWalk = Object.fromEntries(ROAM_BEHAVIOR_KEYS.map((k) => [k, k === 'walk'])) as Record<typeof ROAM_BEHAVIOR_KEYS[number], boolean>;
    const { ctl } = makePet({ roam: 'free', roamBehaviors: onlyWalk });

    let walkStarts = 0;
    let prevMode = ctl.pet.mode;
    for (let i = 0; i < 1200; i++) {
      ctl.step(0.1);
      if (ctl.pet.mode === 'walk' && prevMode !== 'walk') walkStarts++;
      expect(['idle', 'walk']).toContain(ctl.pet.mode);
      prevMode = ctl.pet.mode;
    }
    expect(walkStarts).toBeGreaterThanOrEqual(3);
  });

  it('stays safely idle when all 12 autonomous behaviors are disabled', () => {
    const allOff = Object.fromEntries(ROAM_BEHAVIOR_KEYS.map((k) => [k, false])) as Record<typeof ROAM_BEHAVIOR_KEYS[number], boolean>;
    const { ctl } = makePet({ roam: 'free', roamBehaviors: allOff });

    for (let i = 0; i < 400; i++) {
      ctl.step(0.1);
      ctl.render(true);
      expect(ctl.pet.mode).toBe('idle');
      expect(ctl.pet.expr).toBeNull();
    }
  });
});

describe('DesktopPetWorld roamBehaviors sync and persistence', () => {
  it('delivers roamBehaviors in init, broadcasts live config changes, and sanitizes prefs messages', async () => {
    const cfg = structuredClone(DESKTOP_PET_DEFAULTS);
    cfg.enabled = true;
    cfg.port = 0;
    cfg.window.enabled = false;
    cfg.asr.enabled = false;
    cfg.roamBehaviors.sleep = false;

    const dir = mkdtempSync(join(tmpdir(), 'pet-roam-behaviors-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const world = new DesktopPetWorld({
      cfg,
      timezone: 'Asia/Shanghai',
      persist: (patch) => mergePatch(cfg, patch),
      runtimesRoot: () => join(dir, 'rt'),
      modelsDir: () => join(dir, 'm'),
      language: () => 'zh',
    });
    const host = new FakeHost();
    await world.start(host);
    cleanup.push(() => world.stop());

    const page = await FakePage.open(world.petUrl.replace(/\/pet$/, ''));
    cleanup.push(() => page.close());

    // 1. Initial snapshot delivers normalized roamBehaviors
    expect(page.init.roamBehaviors).toEqual({
      ...ROAM_BEHAVIORS_DEFAULTS,
      sleep: false,
    });

    // 2. Live config change (as written via /api/config) broadcasts prefs automatically
    cfg.roamBehaviors.love = false;
    const afterConfig = await page.next((m) => m.t === 'prefs' && (m.roamBehaviors as Record<string, unknown> | undefined)?.love === false);
    expect(afterConfig.roamBehaviors).toEqual({
      ...ROAM_BEHAVIORS_DEFAULTS,
      sleep: false,
      love: false,
    });

    // 3. Page prefs message sanitizes non-boolean entries and persists valid booleans
    page.send({ t: 'prefs', roamBehaviors: { jump: false, walk: 'bad', sit: 0 } });
    const afterPage = await page.next((m) => m.t === 'prefs' && (m.roamBehaviors as Record<string, unknown> | undefined)?.jump === false);
    expect(cfg.roamBehaviors.jump).toBe(false);
    expect(cfg.roamBehaviors.walk).toBe(true);
    expect(cfg.roamBehaviors.sit).toBe(true);
    expect(afterPage.roamBehaviors).toEqual({
      ...ROAM_BEHAVIORS_DEFAULTS,
      sleep: false,
      love: false,
      jump: false,
    });
  });
});
