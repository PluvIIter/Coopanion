import { describe, expect, it } from 'vitest';
import {
  AIR_DRAG,
  buildWindowWorld,
  findBlockingWall,
  findLandingLedge,
  FOLLOW_TELEPORT_MAX,
  GRAVITY,
  isMaximizedWindow,
  MAX_INTERACTIVE_WINDOWS,
  MAX_JUMP_RISE,
  pickJumpLedge,
  planJumpOffLedge,
  planJumpToLedge,
  RIGHT_BTN_GUARD,
  syncSurface,
  TOP_CLEARANCE,
  WALL_COOLDOWN_SEC,
} from '../web/kit/window-physics.js';
import { createPet } from '../web/kit/body.js';

const stage = { W: 1920, H: 1080, floorY: 1038 };
const body = { halfLeft: 32, halfRight: 32, height: 96 };

describe('2.5D window-platform physics', () => {
  it('treats maximized and near-fullscreen windows as background and caps interactive floating windows while retaining the standing surface', () => {
    const maximized = { id: 'max', x0: 0, y0: 0, x1: 1900, y1: 1020, active: false };
    expect(isMaximizedWindow(maximized, stage)).toBe(true);

    const desk = {
      windows: [
        maximized,
        { id: 'w1', x0: 100, y0: 300, x1: 500, y1: 700, active: true },
        { id: 'w2', x0: 550, y0: 360, x1: 950, y1: 760, active: false },
        { id: 'w3', x0: 1000, y0: 420, x1: 1400, y1: 820, active: false },
        { id: 'w4', x0: 1450, y0: 480, x1: 1850, y1: 880, active: false },
        { id: 'w5', x0: 200, y0: 600, x1: 600, y1: 950, active: false },
      ],
      ledges: [
        { x0: 100, x1: 500, y: 300 },
        { x0: 550, x1: 950, y: 360 },
        { x0: 1000, x1: 1400, y: 420 },
        { x0: 1450, x1: 1850, y: 480 },
        { x0: 200, x1: 600, y: 600 },
      ],
    };

    const capped = buildWindowWorld(desk, stage, body, null);
    expect(capped.walls.map((w) => w.id)).toEqual(['w1', 'w2', 'w3']);
    expect(capped.walls).toHaveLength(MAX_INTERACTIVE_WINDOWS);
    expect(capped.ledges.map((l) => l.windowId)).toEqual(['w1', 'w2', 'w3']);

    // Standing on a deeper window keeps that window active so the pet does not randomly fall through it.
    const standing = buildWindowWorld(desk, stage, body, 'w5');
    expect(standing.walls.map((w) => w.id)).toEqual(['w1', 'w2', 'w3', 'w5']);
    expect(standing.ledges.map((l) => l.windowId)).toContain('w5');
  });

  it('filters ledges lacking headroom or width and reserves top-right caption button clearance', () => {
    const desk = {
      windows: [
        { id: 'too-high', x0: 100, y0: body.height + TOP_CLEARANCE - 20, x1: 600, y1: 500, active: false },
        { id: 'too-narrow', x0: 650, y0: 400, x1: 710, y1: 700, active: false },
        { id: 'wide', x0: 800, y0: 420, x1: 1400, y1: 840, active: true },
      ],
      ledges: [
        { x0: 100, x1: 600, y: body.height + TOP_CLEARANCE - 20 },
        { x0: 650, x1: 710, y: 400 },
        { x0: 800, x1: 1400, y: 420 },
      ],
    };

    const world = buildWindowWorld(desk, stage, body, null);
    expect(world.ledges).toHaveLength(1);
    const ledge = world.ledges[0];
    expect(ledge.windowId).toBe('wide');
    expect(ledge.safeX1).toBeLessThanOrEqual(1400 - RIGHT_BTN_GUARD);
    expect(ledge.safeX0).toBeGreaterThan(800);
  });

  it('follows smooth window drags and drops cleanly when the window closes, gets covered, or teleports', () => {
    const baseDesk = {
      windows: [{ id: 'w1', x0: 400, y0: 500, x1: 900, y1: 900, active: true }],
      ledges: [{ x0: 400, x1: 900, y: 500 }],
    };
    const [surface] = buildWindowWorld(baseDesk, stage, body, null).ledges;

    // Smooth drag by (+40, -30) and z-order shift (another window brought in front)
    const movedDesk = {
      windows: [
        { id: 'front', x0: 100, y0: 200, x1: 350, y1: 600, active: true },
        { id: 'w1', x0: 440, y0: 470, x1: 940, y1: 870, active: false },
      ],
      ledges: [
        { x0: 100, x1: 350, y: 200 },
        { x0: 440, x1: 940, y: 470 },
      ],
    };
    const followed = syncSurface(surface, movedDesk, stage, 600, body);
    expect(followed.kind).toBe('follow');
    if (followed.kind !== 'follow') throw new Error('expected follow');
    expect(followed.dx).toBe(40);
    expect(followed.y).toBe(470);
    expect(followed.surface.zIndex).toBe(1);

    // Covering window 4px higher cuts w1's ledge -> must NOT latch onto the covering window's ledge
    const coveringHigherDesk = {
      windows: [
        { id: 'cover', x0: 400, y0: 466, x1: 980, y1: 880, active: true },
        { id: 'w1', x0: 440, y0: 470, x1: 940, y1: 870, active: false },
      ],
      ledges: [{ x0: 400, x1: 980, y: 466 }],
    };
    expect(syncSurface(followed.surface, coveringHigherDesk, stage, 640, body).kind).toBe('drop');

    // Narrow visible sliver (< 0.6 * bodyW) drops instead of clamping inside an inverted interval
    const sliverDesk = {
      windows: [{ id: 'w1', x0: 440, y0: 470, x1: 940, y1: 870, active: true }],
      ledges: [{ x0: 635, x1: 648, y: 470 }],
    };
    expect(syncSurface(followed.surface, sliverDesk, stage, 640, body).kind).toBe('drop');

    // Covered by another window over pet's x -> ledge span no longer covers petX
    const coveredDesk = {
      windows: [{ id: 'w1', x0: 440, y0: 470, x1: 940, y1: 870, active: false }],
      ledges: [{ x0: 440, x1: 520, y: 470 }],
    };
    expect(syncSurface(followed.surface, coveredDesk, stage, 640, body).kind).toBe('drop');

    // Teleported farther than FOLLOW_TELEPORT_MAX
    const teleportDesk = {
      windows: [{ id: 'w1', x0: 440 + FOLLOW_TELEPORT_MAX + 50, y0: 470, x1: 940 + FOLLOW_TELEPORT_MAX + 50, y1: 870, active: true }],
      ledges: [{ x0: 440 + FOLLOW_TELEPORT_MAX + 50, x1: 940 + FOLLOW_TELEPORT_MAX + 50, y: 470 }],
    };
    expect(syncSurface(followed.surface, teleportDesk, stage, 640, body).kind).toBe('drop');

    // Closed / minimized
    expect(syncSurface(followed.surface, { windows: [], ledges: [] }, stage, 640, body).kind).toBe('drop');
  });

  it('enforces one-way downward landing sweeps and respects ignoreWindowId when jumping down', () => {
    const desk = {
      windows: [
        { id: 'top', x0: 300, y0: 400, x1: 800, y1: 750, active: true },
        { id: 'lower', x0: 300, y0: 650, x1: 800, y1: 950, active: false },
      ],
      ledges: [
        { x0: 300, x1: 800, y: 400 },
        { x0: 300, x1: 800, y: 650 },
      ],
    };
    const { ledges } = buildWindowWorld(desk, stage, body, null);

    // Rising motion never catches a ledge.
    expect(findLandingLedge(410, 390, 500, ledges, body)).toBeNull();
    // Falling through top ledge catches it.
    expect(findLandingLedge(392, 406, 500, ledges, body)?.windowId).toBe('top');
    // Ignoring 'top' lets the pet drop through to 'lower'.
    expect(findLandingLedge(392, 406, 500, ledges, body, 'top')).toBeNull();
    expect(findLandingLedge(642, 656, 500, ledges, body, 'top')?.windowId).toBe('lower');
  });

  it('applies 2.5D depth rules, outside-in wall collision, and per-wall cooldowns without trapping the pet', () => {
    const desk = {
      windows: [
        { id: 'front', x0: 600, y0: 300, x1: 1000, y1: 900, active: true },
        { id: 'mid', x0: 200, y0: 550, x1: 700, y1: 950, active: false },
        { id: 'back', x0: 500, y0: 250, x1: 900, y1: 900, active: false },
      ],
      ledges: [
        { x0: 600, x1: 1000, y: 300 },
        { x0: 200, x1: 600, y: 550 },
      ],
    };
    const world = buildWindowWorld(desk, stage, body, null);
    const midSurface = world.ledges.find((l) => l.windowId === 'mid');
    const cooldowns = new Map<string, number>();

    // Calm taskbar walk passes through all side walls.
    expect(
      findBlockingWall({
        prevX: 550,
        nextX: 590,
        fy: 800,
        surface: null,
        walls: world.walls,
        body,
        mode: 'walk',
        now: 10,
        cooldowns,
      }),
    ).toBeNull();

    // Running on taskbar collides outside-in with front's left edge (x0 = 600).
    const runHit = findBlockingWall({
      prevX: 555,
      nextX: 580,
      fy: 800,
      surface: null,
      walls: world.walls,
      body,
      mode: 'run',
      now: 10,
      cooldowns,
    });
    expect(runHit?.window.id).toBe('front');
    expect(runHit?.side).toBe('left');
    expect(runHit?.stopX).toBe(600 - body.halfRight - 1);

    // Cooldown suppresses repeated collisions on the same wall side until expiry.
    cooldowns.set(runHit!.key, 10 + WALL_COOLDOWN_SEC);
    expect(
      findBlockingWall({
        prevX: 555,
        nextX: 580,
        fy: 800,
        surface: null,
        walls: world.walls,
        body,
        mode: 'run',
        now: 10 + WALL_COOLDOWN_SEC - 1,
        cooldowns,
      }),
    ).toBeNull();
    expect(
      findBlockingWall({
        prevX: 555,
        nextX: 580,
        fy: 800,
        surface: null,
        walls: world.walls,
        body,
        mode: 'run',
        now: 10 + WALL_COOLDOWN_SEC + 1,
        cooldowns,
      })?.window.id,
    ).toBe('front');

    // A pet already inside a window's horizontal span is never trapped by its walls.
    expect(
      findBlockingWall({
        prevX: 700,
        nextX: 750,
        fy: 800,
        surface: null,
        walls: world.walls,
        body,
        mode: 'run',
        now: 100,
        cooldowns: new Map(),
      }),
    ).toBeNull();

    // Standing on 'mid' ignores 'back' (behind it) but hits 'front' (in front and taller).
    const onMidHit = findBlockingWall({
      prevX: 555,
      nextX: 580,
      fy: 550,
      surface: midSurface,
      walls: world.walls,
      body,
      mode: 'walk',
      now: 100,
      cooldowns: new Map(),
    });
    expect(onMidHit?.window.id).toBe('front');
  });

  it('solves air-drag-compensated parabolic jumps that actually land on reachable ledges and rejects unreachable ones', () => {
    const desk = {
      windows: [
        { id: 'reachable', x0: 600, y0: 820, x1: 1100, y1: 1000, active: true },
        { id: 'too-high', x0: 600, y0: stage.floorY - MAX_JUMP_RISE - 40, x1: 1100, y1: 900, active: false },
      ],
      ledges: [
        { x0: 600, x1: 1100, y: 820 },
        { x0: 600, x1: 1100, y: stage.floorY - MAX_JUMP_RISE - 40 },
      ],
    };
    const { ledges } = buildWindowWorld(desk, stage, body, null);
    const reachable = ledges.find((l) => l.windowId === 'reachable')!;
    const tooHigh = ledges.find((l) => l.windowId === 'too-high')!;

    expect(planJumpToLedge(520, stage.floorY, tooHigh, body, () => 0.5)).toBeNull();

    const plan = planJumpToLedge(520, stage.floorY, reachable, body, () => 0.5);
    expect(plan).not.toBeNull();

    // Simulate the kit's exact air integration step-by-step and confirm landing hits the target ledge.
    let x = 520;
    let fy = stage.floorY;
    let vx = plan!.jumpVx;
    let vy = -plan!.jumpV;
    const dt = 1 / 60;
    let landed = null;
    for (let step = 0; step < 180; step++) {
      const prevFy = fy;
      vy += GRAVITY * dt;
      vx *= Math.exp(-dt * AIR_DRAG);
      x += vx * dt;
      fy += vy * dt;
      if (vy > 0) {
        landed = findLandingLedge(prevFy, fy, x, [reachable], body);
        if (landed) break;
      }
    }
    expect(landed?.windowId).toBe('reachable');
    expect(Math.abs(x - plan!.targetX)).toBeLessThan(12);

    // pickJumpLedge skips the current surface window and planJumpOffLedge picks a valid hop off.
    expect(pickJumpLedge(700, 820, [reachable], 'reachable', body, () => 0.5)).toBeNull();
    const hopOff = planJumpOffLedge(700, reachable, stage, body, () => 0.5);
    expect(hopOff).not.toBeNull();
    expect(hopOff!.jumpV).toBeGreaterThan(0);
    expect(Math.abs(hopOff!.jumpVx)).toBeGreaterThan(0);
  });

  it('caps unmatched raw ledges and rejects jump arcs whose peak would bonk the ceiling', () => {
    const desk = {
      windows: [
        { id: 'w1', x0: 100, y0: 400, x1: 350, y1: 800, active: true },
        { id: 'w2', x0: 400, y0: 400, x1: 650, y1: 800, active: false },
      ],
      ledges: [
        { x0: 100, x1: 350, y: 400 },
        { x0: 400, x1: 650, y: 400 },
        { x0: 700, x1: 950, y: 410 },
        { x0: 1000, x1: 1250, y: 410 },
      ],
    };
    const world = buildWindowWorld(desk, stage, body, null);
    expect(world.ledges.length).toBeLessThanOrEqual(MAX_INTERACTIVE_WINDOWS);

    // Ledge where peakY is between 0.5*height and 1.0*height must be rejected so jump never hits ceiling bounce
    const tooCloseToTop = {
      x0: 400, x1: 800, y: body.height + 20, safeX0: 480, safeX1: 720, windowId: 'top', zIndex: 0, winX0: 400, winY0: body.height + 20,
    };
    expect(planJumpToLedge(520, tooCloseToTop.y + 80, tooCloseToTop, body, () => 0.5)).toBeNull();
  });

  it('preserves bot walkTo across a window edge hop and honours stopWalk while airborne', () => {
    const fakeEl = () => ({
      textContent: '', innerHTML: '', children: [] as unknown[],
      setAttribute() {}, getAttribute() { return null; }, removeAttribute() {}, replaceChildren() {}, appendChild(c: unknown) { return c; },
    });
    const desk = {
      windows: [{ id: 'w1', x0: 300, y0: 460, x1: 620, y1: 560, active: true }],
      ledges: [{ x0: 300, x1: 620, y: 460 }],
    };
    const make = (events: Array<{ kind: string; detail: Record<string, unknown> }>) => createPet(
      { petG: fakeEl(), shadowEl: fakeEl(), fxG: fakeEl() },
      {
        figure: { draw() {} },
        bounds: () => ({ W: 1000, H: 600, floorY: 560, S: 0.42, ...desk }) as { W: number; H: number; floorY: number; S: number },
        sfx: { play() {} },
        roam: 'off',
        windowPlay: true,
        startX: 460,
        onEvent: (kind, detail) => events.push({ kind, detail: (detail ?? {}) as Record<string, unknown> }),
      },
    );

    // 1. Land on the window first, then walk to x=860 off the right edge: must arrive without interrupted
    const ev1: Array<{ kind: string; detail: Record<string, unknown> }> = [];
    const pet1 = make(ev1);
    pet1.resize();
    pet1.pet.fy = 445;
    pet1.pet.gy = 560;
    pet1.pet.mode = 'air';
    (pet1.pet as unknown as { vy: number }).vy = 200;
    for (let i = 0; i < 40 && !pet1.onWindow; i++) pet1.step(1 / 60);
    expect(pet1.onWindow).toBe(true);
    for (let i = 0; i < 40 && pet1.pet.mode !== 'idle'; i++) pet1.step(1 / 60);

    expect(pet1.walkTo(860, false, 42)).toBe(true);
    for (let i = 0; i < 800; i++) {
      pet1.step(1 / 60);
      if (ev1.some((e) => e.kind === 'arrived' && e.detail.walkId === 42)) break;
    }
    expect(ev1.filter((e) => e.kind === 'interrupted')).toHaveLength(0);
    expect(ev1.some((e) => e.kind === 'arrived' && e.detail.walkId === 42)).toBe(true);

    // 2. Calling stopWalk while airborne mid-hop emits interrupted once and stops resuming on land
    const ev2: Array<{ kind: string; detail: Record<string, unknown> }> = [];
    const pet2 = make(ev2);
    pet2.resize();
    pet2.pet.fy = 445;
    pet2.pet.gy = 560;
    pet2.pet.mode = 'air';
    (pet2.pet as unknown as { vy: number }).vy = 200;
    for (let i = 0; i < 40 && !pet2.onWindow; i++) pet2.step(1 / 60);
    for (let i = 0; i < 40 && pet2.pet.mode !== 'idle'; i++) pet2.step(1 / 60);

    expect(pet2.walkTo(860, false, 99)).toBe(true);
    for (let i = 0; i < 400 && pet2.pet.mode !== 'air'; i++) pet2.step(1 / 60);
    expect(pet2.pet.mode).toBe('air');
    pet2.stopWalk(99);
    for (let i = 0; i < 300; i++) pet2.step(1 / 60);
    expect(ev2.filter((e) => e.kind === 'interrupted' && e.detail.walkId === 99)).toHaveLength(1);
    expect(ev2.filter((e) => e.kind === 'arrived' && e.detail.walkId === 99)).toHaveLength(0);
  });
});
