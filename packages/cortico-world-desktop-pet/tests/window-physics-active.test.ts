import { describe, expect, it } from 'vitest';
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
});
