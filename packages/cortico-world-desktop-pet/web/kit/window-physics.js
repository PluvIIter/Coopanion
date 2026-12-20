/**
 * 2.5D desktop window-platform physics for kit bodies (`web/kit/body.js`).
 *
 * Pure module (no DOM) so the physics, crowding filters and wall rules can be tested directly.
 * Coordinates are in stage pixels (origin at top-left of the pet window, +y downward, floor at `floorY`).
 *
 * Anti-crowding & depth rules:
 * 1. Maximized / near-fullscreen windows (>= 85% width and height) are treated as background (no internal walls).
 * 2. When many floating windows overlap, only the frontmost `MAX_INTERACTIVE_WINDOWS` non-maximized windows
 *    (plus the window the pet is currently standing on) act as interactive platforms and side walls.
 * 3. Ledges too close to the top edge (`y < body.height + TOP_CLEARANCE`) or too narrow are filtered out.
 * 4. Right-side window caption buttons (`RIGHT_BTN_GUARD`) are avoided when choosing autonomous landing targets.
 * 5. Side walls are strictly one-sided (outside-in only, never trapping a pet inside a window), depth-ordered
 *    (only windows in front of the current surface block it), inactive during calm taskbar `walk`, and subject
 *    to per-wall cooldown (`WALL_COOLDOWN_SEC`).
 */

export const GRAVITY = 2300;
export const AIR_DRAG = 0.4;
export const TOP_CLEARANCE = 12;
export const FLOOR_MARGIN = 12;
export const RIGHT_BTN_GUARD = 132;
export const MAX_JUMP_RISE = 340;
export const MAX_JUMP_VX = 460;
export const MAX_INTERACTIVE_WINDOWS = 3;
export const WALL_COOLDOWN_SEC = 20;
export const FOLLOW_TELEPORT_MAX = 260;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** Whether a window spans almost the entire usable stage (maximized / near-fullscreen). */
export function isMaximizedWindow(w, stage) {
  const width = w.x1 - w.x0;
  const height = w.y1 - w.y0;
  return width >= stage.W * 0.85 && height >= stage.floorY * 0.85;
}

/**
 * Turns raw `{ ledges, windows }` from `host/windows.cjs` into filtered interactive platforms and walls.
 *
 * `body`: `{ halfLeft, halfRight, height }` in stage pixels.
 * `surfaceId`: id of the window the pet is currently standing on, or `null`.
 */
export function buildWindowWorld(desk, stage, body, surfaceId = null) {
  if (!desk || !Array.isArray(desk.ledges) || !Array.isArray(desk.windows) || !(stage.W > 0) || !(stage.floorY > 0)) {
    return { ledges: [], walls: [], windowsById: new Map() };
  }

  const bodyW = Math.max(24, body.halfLeft + body.halfRight);
  const minLedgeW = Math.max(bodyW * 1.35, 64);
  const minLedgeY = body.height + TOP_CLEARANCE;
  const maxLedgeY = stage.floorY - FLOOR_MARGIN;

  const windowsById = new Map();
  const indexed = [];
  for (let i = 0; i < desk.windows.length; i++) {
    const w = desk.windows[i];
    if (!w || typeof w.id !== 'string') continue;
    const item = {
      id: w.id,
      x0: w.x0,
      y0: w.y0,
      x1: w.x1,
      y1: w.y1,
      active: w.active === true,
      zIndex: i,
      maximized: isMaximizedWindow(w, stage),
    };
    windowsById.set(w.id, item);
    indexed.push(item);
  }

  // Crowding cap: keep the frontmost non-maximized windows as interactive bodies, always retaining the current surface.
  const floatingIds = new Set();
  for (const w of indexed) {
    if (w.maximized) continue;
    if (floatingIds.size < MAX_INTERACTIVE_WINDOWS) floatingIds.add(w.id);
  }
  if (surfaceId && windowsById.has(surfaceId)) floatingIds.add(surfaceId);

  const walls = indexed.filter((w) => !w.maximized && floatingIds.has(w.id));

  const ledges = [];
  let unmatchedCount = 0;
  for (const raw of desk.ledges) {
    if (!raw || typeof raw.y !== 'number') continue;
    if (raw.y < minLedgeY || raw.y > maxLedgeY) continue;
    const spanW = raw.x1 - raw.x0;
    if (spanW < minLedgeW) continue;

    // Match this visible top span to its owning window (frontmost match wins).
    let owner = null;
    for (const w of indexed) {
      if (Math.abs(w.y0 - raw.y) <= 2 && raw.x0 >= w.x0 - 2 && raw.x1 <= w.x1 + 2) {
        owner = w;
        break;
      }
    }
    if (owner) {
      if (!floatingIds.has(owner.id)) continue;
    } else {
      if (floatingIds.size + unmatchedCount >= MAX_INTERACTIVE_WINDOWS) continue;
      unmatchedCount += 1;
    }

    // Keep autonomous landings off the window's top-right caption buttons when the ledge reaches that corner.
    const touchesWinRight = owner && Math.abs(raw.x1 - owner.x1) <= 6;
    const rightGuard = touchesWinRight && spanW >= bodyW * 1.5 + RIGHT_BTN_GUARD ? RIGHT_BTN_GUARD : 0;
    const safeX0 = raw.x0 + Math.min(body.halfLeft + 4, spanW * 0.35);
    const safeX1 = raw.x1 - rightGuard - Math.min(body.halfRight + 4, spanW * 0.35);

    ledges.push({
      x0: raw.x0,
      x1: raw.x1,
      y: raw.y,
      safeX0: safeX0 <= safeX1 ? safeX0 : (raw.x0 + raw.x1) / 2,
      safeX1: safeX0 <= safeX1 ? safeX1 : (raw.x0 + raw.x1) / 2,
      windowId: owner?.id ?? null,
      zIndex: owner?.zIndex ?? indexed.length,
      winX0: owner?.x0 ?? raw.x0,
      winY0: owner?.y0 ?? raw.y,
    });
  }

  return { ledges, walls, windowsById };
}

/**
 * Reconciles the pet's current window `surface` against the latest desktop windows.
 * Follows smooth window drags; drops cleanly if the window closed, got covered, or teleported far.
 */
export function syncSurface(surface, desk, stage, petX, body) {
  if (!surface) return { kind: 'none' };
  if (!desk || !Array.isArray(desk.ledges) || !Array.isArray(desk.windows)) return { kind: 'drop' };

  const minLedgeY = body.height + TOP_CLEARANCE;
  const maxLedgeY = stage.floorY - FLOOR_MARGIN;

  let dx = 0;
  let nextY = surface.y;
  let winX0 = surface.winX0;
  let winY0 = surface.winY0;
  let win = null;
  let nextZIndex = surface.zIndex;

  if (surface.windowId) {
    const winIdx = desk.windows.findIndex((w) => w && w.id === surface.windowId);
    if (winIdx < 0) return { kind: 'drop' };
    win = desk.windows[winIdx];
    dx = win.x0 - surface.winX0;
    const dy = win.y0 - surface.winY0;
    if (Math.abs(dx) > FOLLOW_TELEPORT_MAX || Math.abs(dy) > FOLLOW_TELEPORT_MAX) return { kind: 'drop' };
    nextY = win.y0;
    winX0 = win.x0;
    winY0 = win.y0;
    nextZIndex = winIdx;
  }

  if (nextY < minLedgeY || nextY > maxLedgeY) return { kind: 'drop' };

  const bodyW = Math.max(24, body.halfLeft + body.halfRight);
  const minVisibleW = Math.max(24, bodyW * 0.6);
  const nextX = petX + dx;
  const matching = desk.ledges.find(
    (l) => l
      && Math.abs(l.y - nextY) <= 2
      && (!win || (l.x0 >= win.x0 - 4 && l.x1 <= win.x1 + 4))
      && (l.x1 - l.x0) >= minVisibleW
      && nextX >= l.x0 - 8 && nextX <= l.x1 + 8,
  );
  if (!matching) return { kind: 'drop' };

  const spanW = matching.x1 - matching.x0;
  const touchesWinRight = win && Math.abs(matching.x1 - win.x1) <= 6;
  const rightGuard = touchesWinRight && spanW >= bodyW * 1.5 + RIGHT_BTN_GUARD ? RIGHT_BTN_GUARD : 0;
  const safeX0 = matching.x0 + Math.min(body.halfLeft + 4, spanW * 0.35);
  const safeX1 = matching.x1 - rightGuard - Math.min(body.halfRight + 4, spanW * 0.35);

  return {
    kind: 'follow',
    dx,
    y: matching.y,
    surface: {
      ...surface,
      x0: matching.x0,
      x1: matching.x1,
      y: matching.y,
      zIndex: nextZIndex,
      safeX0: safeX0 <= safeX1 ? safeX0 : (matching.x0 + matching.x1) / 2,
      safeX1: safeX0 <= safeX1 ? safeX1 : (matching.x0 + matching.x1) / 2,
      winX0,
      winY0,
    },
  };
}

/**
 * Sweeps a falling pet's feet from `prevY` to `nextY` against visible ledges (one-way platforms).
 * Skips `ignoreWindowId` when the pet intentionally hopped down off that window.
 * Returns the highest ledge crossed, or `null`.
 */
export function findLandingLedge(prevY, nextY, x, ledges, body, ignoreWindowId = null) {
  if (!(nextY >= prevY) || !ledges.length) return null;
  for (const l of ledges) {
    if (ignoreWindowId && l.windowId === ignoreWindowId) continue;
    if (prevY <= l.y + 4 && nextY >= l.y) {
      const pad = Math.min(Math.max(12, Math.min(body.halfLeft, body.halfRight) * 0.45), (l.x1 - l.x0) * 0.22);
      if (x >= l.x0 + pad && x <= l.x1 - pad) return l;
    }
  }
  return null;
}

/**
 * Detects a one-sided, depth-filtered side wall collision for horizontal motion `prevX -> nextX`.
 *
 * - Calm `walk` on the taskbar (`surface === null`) never collides with walls (2.5D depth pass-through).
 * - Standing on a window (`surface !== null`) only collides with windows strictly in front (`zIndex < surface.zIndex`)
 *   and meaningfully taller (`y0 < surface.y - body.height * 0.45`).
 * - Moving right only hits a window's outer left edge (`x0`); moving left only hits outer right edge (`x1`).
 * - Respects per-wall `cooldowns` (`Map<string, number>` storing expiry timestamp in seconds).
 */
export function findBlockingWall({ prevX, nextX, fy, surface, walls, body, mode, now, cooldowns }) {
  const dx = nextX - prevX;
  if (Math.abs(dx) < 0.01 || !walls.length) return null;
  if (mode === 'walk' && !surface) return null;

  const movingRight = dx > 0;
  const bodyTop = fy - body.height;
  const bodyBottom = fy - 8;
  const prevEdge = movingRight ? prevX + body.halfRight : prevX - body.halfLeft;
  const nextEdge = movingRight ? nextX + body.halfRight : nextX - body.halfLeft;

  let best = null;
  for (const w of walls) {
    if (surface && w.id === surface.windowId) continue;
    if (surface) {
      // Only foreground windows in front of the current surface and taller than it form a wall.
      if (w.zIndex >= surface.zIndex) continue;
      if (w.y0 >= surface.y - body.height * 0.45) continue;
    }
    // Vertical overlap check against the pet's torso.
    if (bodyBottom <= w.y0 + 4 || bodyTop >= w.y1 - 4) continue;

    const side = movingRight ? 'left' : 'right';
    const key = `${w.id}:${side}`;
    if (cooldowns && (cooldowns.get(key) ?? -Infinity) > now) continue;

    if (movingRight) {
      // Outside-in only: do not trap a pet that is already inside the window's horizontal span.
      if (prevEdge <= w.x0 + 8 && nextEdge >= w.x0) {
        const dist = w.x0 - prevEdge;
        if (!best || dist < best.dist) {
          best = {
            dist,
            side,
            key,
            wallX: w.x0,
            stopX: w.x0 - body.halfRight - 1,
            window: w,
            climbRise: fy - w.y0,
          };
        }
      }
    } else if (prevEdge >= w.x1 - 8 && nextEdge <= w.x1) {
      const dist = prevEdge - w.x1;
      if (!best || dist < best.dist) {
        best = {
          dist,
          side,
          key,
          wallX: w.x1,
          stopX: w.x1 + body.halfLeft + 1,
          window: w,
          climbRise: fy - w.y0,
        };
      }
    }
  }
  return best;
}

/**
 * Solves a parabolic launch `(jumpV, jumpVx, facing, targetX)` from `(fromX, fromY)` onto `ledge`.
 * Returns `null` if the ledge is out of vertical or horizontal reach.
 */
export function planJumpToLedge(fromX, fromY, ledge, body, rng = Math.random) {
  if (!ledge) return null;
  const rise = fromY - ledge.y;
  if (rise > MAX_JUMP_RISE) return null;

  const targetX = ledge.safeX0 < ledge.safeX1
    ? ledge.safeX0 + rng() * (ledge.safeX1 - ledge.safeX0)
    : ledge.safeX0;
  const dx = targetX - fromX;
  if (Math.abs(dx) < 18 && Math.abs(rise) < 20) return null;

  const extra = clamp(38 + Math.max(0, rise) * 0.14, 34, 72);
  const peakY = Math.min(fromY, ledge.y) - extra;
  if (peakY < body.height) return null;

  const vy0 = Math.sqrt(2 * GRAVITY * Math.max(24, fromY - peakY));
  const tUp = vy0 / GRAVITY;
  const tDown = Math.sqrt((2 * Math.max(20, ledge.y - peakY)) / GRAVITY);
  const flightT = tUp + tDown;
  if (!(flightT > 0.08)) return null;

  const effectiveT = (1 - Math.exp(-AIR_DRAG * flightT)) / AIR_DRAG;
  const jumpVx = dx / effectiveT;
  if (Math.abs(jumpVx) > MAX_JUMP_VX) return null;

  return {
    targetX,
    jumpV: vy0,
    jumpVx,
    facing: Math.abs(dx) > 4 ? Math.sign(dx) : 1,
    ledge,
  };
}

/** Picks a reachable window ledge different from `currentWindowId` and solves its jump arc. */
export function pickJumpLedge(fromX, fromY, ledges, currentWindowId, body, rng = Math.random) {
  const candidates = [];
  for (const l of ledges) {
    if (currentWindowId && l.windowId === currentWindowId) continue;
    // Prefer ledges reasonably close horizontally so arcs look playful, not cross-monitor leaps.
    const nearestX = clamp(fromX, l.safeX0, l.safeX1);
    if (Math.abs(nearestX - fromX) > 440) continue;
    const plan = planJumpToLedge(fromX, fromY, l, body, rng);
    if (plan) candidates.push(plan);
  }
  if (!candidates.length) return null;
  return candidates[Math.floor(rng() * candidates.length)];
}

/**
 * Picks the best ledge to jump onto for the active foreground window (or nearest visible ledge).
 * Returns `{ plan }` when directly jumpable, `{ fallbackX }` when a window is maximized/too high
 * or too far to jump directly, or `null` when no ledge metadata exists.
 */
export function pickActiveWindowLedge(fromX, fromY, ledges, windowsById, currentWindowId, body, rng = Math.random) {
  if (!Array.isArray(ledges) || !ledges.length) return null;
  let activeWin = null;
  if (windowsById) {
    for (const w of windowsById.values()) {
      if (w?.active) { activeWin = w; break; }
    }
  }
  const activeLedges = [];
  const otherLedges = [];
  for (const l of ledges) {
    const win = windowsById?.get?.(l.windowId);
    if (win?.active) activeLedges.push(l);
    else if (!currentWindowId || l.windowId !== currentWindowId) otherLedges.push(l);
  }
  // If the foreground active window is known and maximized (filtered out of ledges), do not jump onto an unrelated background window.
  if (activeWin?.maximized && activeLedges.length === 0) {
    return null;
  }
  // Sort fallback ledges front-to-back by z-order instead of screen top-y order.
  otherLedges.sort((a, b) => (a.zIndex ?? 999) - (b.zIndex ?? 999));
  const ordered = activeLedges.length ? activeLedges : otherLedges;
  let nearestFallbackX = null;
  let nearestDist = Infinity;
  for (const l of ordered) {
    if (currentWindowId && l.windowId === currentWindowId) {
      return { alreadyOnTarget: true, fallbackX: clamp(fromX, l.safeX0, l.safeX1) };
    }
    const plan = planJumpToLedge(fromX, fromY, l, body, rng);
    if (plan) return { plan };
    const safeX = clamp(fromX, l.safeX0, l.safeX1);
    const dist = Math.abs(safeX - fromX);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestFallbackX = safeX;
    }
  }
  if (nearestFallbackX !== null) return { fallbackX: nearestFallbackX };
  return null;
}

/** Plans a playful hop down off `surface` toward the floor or a lower ledge. */
export function planJumpOffLedge(fromX, surface, stage, body, rng = Math.random) {
  if (!surface) return null;
  const roomLeft = surface.x0 - (body.halfLeft + 16);
  const roomRight = stage.W - (body.halfRight + 16) - surface.x1;
  let dir;
  if (roomLeft > 40 && roomRight > 40) {
    dir = Math.abs(fromX - surface.x0) < Math.abs(surface.x1 - fromX) ? -1 : 1;
  } else if (roomRight > 40) {
    dir = 1;
  } else if (roomLeft > 40) {
    dir = -1;
  } else {
    dir = rng() < 0.5 ? -1 : 1;
  }
  const jumpV = 360 + rng() * 140;
  const jumpVx = dir * (150 + rng() * 90);
  return { dir, facing: dir, jumpV, jumpVx };
}
