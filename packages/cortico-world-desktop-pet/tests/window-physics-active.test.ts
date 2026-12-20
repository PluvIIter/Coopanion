import { describe, expect, it } from 'vitest';
import { createPet } from '../web/kit/body.js';
import { pickActiveWindowLedge } from '../web/kit/window-physics.js';

describe('window-physics pickActiveWindowLedge', () => {
  const body = { halfLeft: 32, halfRight: 32, height: 64 };

  it('prefers the active foreground window ledge when reachable', () => {
    const ledges = [
      { windowId: 'bg', x0: 100, x1: 400, y: 500, safeX0: 140, safeX1: 260, zIndex: 1, winX0: 100, winY0: 500 },
      { windowId: 'active', x0: 250, x1: 600, y: 520, safeX0: 290, safeX1: 460, zIndex: 0, winX0: 250, winY0: 520 },
    ];
    const windowsById = new Map([
      ['bg', { id: 'bg', active: false }],
      ['active', { id: 'active', active: true }],
    ]);
    const res = pickActiveWindowLedge(260, 700, ledges, windowsById, null, body, () => 0.5);
    expect(res?.plan?.ledge.windowId).toBe('active');
  });

  it('returns fallbackX when active window is too high to jump directly', () => {
    const ledges = [
      { windowId: 'high', x0: 200, x1: 500, y: 120, safeX0: 240, safeX1: 360, zIndex: 0, winX0: 200, winY0: 120 },
    ];
    const windowsById = new Map([['high', { id: 'high', active: true }]]);
    const res = pickActiveWindowLedge(300, 700, ledges, windowsById, null, body, () => 0.5);
    expect(res?.plan).toBeUndefined();
    expect(res?.fallbackX).toBe(300);
  });

  it('returns null when no ledges are available (maximized/fullscreen)', () => {
    expect(pickActiveWindowLedge(300, 700, [], new Map(), null, body)).toBeNull();
  });

  it('does not jump to an unrelated background window when the active window is maximized', () => {
    const ledges = [
      { windowId: 'bg', x0: 100, x1: 400, y: 500, safeX0: 140, safeX1: 260, zIndex: 1, winX0: 100, winY0: 500 },
    ];
    const windowsById = new Map([
      ['max', { id: 'max', active: true, maximized: true }],
      ['bg', { id: 'bg', active: false, maximized: false }],
    ]);
    expect(pickActiveWindowLedge(260, 700, ledges, windowsById, null, body, () => 0.5)).toBeNull();
  });

  it('orders fallback ledges by zIndex front-to-back instead of screen top-y', () => {
    const ledges = [
      { windowId: 'back', x0: 100, x1: 400, y: 450, safeX0: 140, safeX1: 260, zIndex: 2, winX0: 100, winY0: 450 },
      { windowId: 'front', x0: 250, x1: 600, y: 520, safeX0: 290, safeX1: 460, zIndex: 0, winX0: 250, winY0: 520 },
    ];
    const windowsById = new Map([
      ['front', { id: 'front', active: false, maximized: false }],
      ['back', { id: 'back', active: false, maximized: false }],
    ]);
    const res = pickActiveWindowLedge(260, 700, ledges, windowsById, null, body, () => 0.5);
    expect(res?.plan?.ledge.windowId).toBe('front');
  });

  it('jumpToFloor ignores lower floating windows and fires arrived only on the floor', () => {
    const fakeEl = () => ({
      textContent: '',
      innerHTML: '',
      children: [] as unknown[],
      setAttribute() {},
      getAttribute: () => null,
      removeAttribute() {},
      replaceChildren() {},
      appendChild(c: unknown) { return c; },
    });
    const events: Array<{ kind: string; y?: number; walkId?: string }> = [];
    const desk = {
      W: 1000,
      H: 800,
      floorY: 760,
      S: 0.42,
      windows: [
        { id: 'upper', x0: 200, y0: 400, x1: 600, y1: 600, active: true },
        { id: 'lower', x0: 100, y0: 580, x1: 800, y1: 730, active: false },
      ],
      ledges: [
        { x0: 200, x1: 600, y: 400 },
        { x0: 100, x1: 800, y: 580 },
      ],
    };
    const ctl = createPet(
      { petG: fakeEl(), shadowEl: fakeEl(), fxG: fakeEl() },
      {
        figure: { draw() {}, gestures: [] },
        bounds: () => desk,
        sfx: { play() {} },
        roam: 'off',
        windowPlay: true,
        onEvent: (kind: string, detail?: unknown) => {
          const d = detail as { y?: number; walkId?: string } | undefined;
          if (kind === 'arrived' && d) events.push({ kind, y: d.y, walkId: d.walkId });
        },
      },
    );
    // Drop briefly onto the upper ledge at y=400
    ctl.pet.x = 400;
    ctl.pet.vy = 100;
    ctl.pet.mode = 'air';
    ctl.pet.fy = 398;
    ctl.pet.gy = 760;
    ctl.step(0.05);
    for (let i = 0; i < 15; i++) ctl.step(0.05);
    expect(ctl.onWindow).toBe(true);
    expect(ctl.pet.gy).toBe(400);

    // Jump to floor must bypass `lower` at y=580 and arrive at floorY=760
    expect(ctl.jumpToFloor('w-floor')).toBe(true);
    for (let i = 0; i < 60; i++) ctl.step(0.05);
    expect(ctl.onWindow).toBe(false);
    expect(ctl.pet.gy).toBe(760);
    const arrived = events.find((e) => e.walkId === 'w-floor');
    expect(arrived).toBeDefined();
    expect(ctl.pet.fy).toBe(760);
  });
});
