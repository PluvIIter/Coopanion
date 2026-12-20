export declare const GRAVITY: number;
export declare const AIR_DRAG: number;
export declare const TOP_CLEARANCE: number;
export declare const FLOOR_MARGIN: number;
export declare const RIGHT_BTN_GUARD: number;
export declare const MAX_JUMP_RISE: number;
export declare const MAX_JUMP_VX: number;
export declare const MAX_INTERACTIVE_WINDOWS: number;
export declare const WALL_COOLDOWN_SEC: number;
export declare const FOLLOW_TELEPORT_MAX: number;

export interface StageBounds {
  W: number;
  H: number;
  floorY: number;
}

export interface BodyDims {
  halfLeft: number;
  halfRight: number;
  height: number;
}

export interface RawLedge {
  x0: number;
  x1: number;
  y: number;
}

export interface RawWindow {
  id: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  active?: boolean;
}

export interface DeskWindows {
  ledges?: RawLedge[] | null;
  windows?: RawWindow[] | null;
}

export interface IndexedWindow {
  id: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  active: boolean;
  zIndex: number;
  maximized: boolean;
}

export interface PlatformLedge {
  x0: number;
  x1: number;
  y: number;
  safeX0: number;
  safeX1: number;
  windowId: string | null;
  zIndex: number;
  winX0: number;
  winY0: number;
}

export interface WindowWorld {
  ledges: PlatformLedge[];
  walls: IndexedWindow[];
  windowsById: Map<string, IndexedWindow>;
}

export type SurfaceSyncResult =
  | { kind: 'none' }
  | { kind: 'drop' }
  | { kind: 'follow'; dx: number; y: number; surface: PlatformLedge };

export interface WallHit {
  dist: number;
  side: 'left' | 'right';
  key: string;
  wallX: number;
  stopX: number;
  window: IndexedWindow;
  climbRise: number;
}

export interface JumpPlan {
  targetX: number;
  jumpV: number;
  jumpVx: number;
  facing: number;
  ledge: PlatformLedge;
}

export interface JumpOffPlan {
  dir: number;
  facing: number;
  jumpV: number;
  jumpVx: number;
}

export declare function isMaximizedWindow(w: { x0: number; y0: number; x1: number; y1: number }, stage: StageBounds): boolean;
export declare function buildWindowWorld(desk: DeskWindows | null | undefined, stage: StageBounds, body: BodyDims, surfaceId?: string | null): WindowWorld;
export declare function syncSurface(surface: PlatformLedge | null, desk: DeskWindows | null | undefined, stage: StageBounds, petX: number, body: BodyDims): SurfaceSyncResult;
export declare function findLandingLedge(prevY: number, nextY: number, x: number, ledges: readonly PlatformLedge[], body: BodyDims, ignoreWindowId?: string | null): PlatformLedge | null;
export declare function findBlockingWall(args: {
  prevX: number;
  nextX: number;
  fy: number;
  surface: PlatformLedge | null | undefined;
  walls: readonly IndexedWindow[];
  body: BodyDims;
  mode: string;
  now: number;
  cooldowns?: Map<string, number>;
}): WallHit | null;
export interface ActiveWindowLedgeChoice {
  plan?: JumpPlan;
  fallbackX?: number;
  alreadyOnTarget?: boolean;
}

export declare function planJumpToLedge(fromX: number, fromY: number, ledge: PlatformLedge | null | undefined, body: BodyDims, rng?: () => number): JumpPlan | null;
export declare function pickJumpLedge(fromX: number, fromY: number, ledges: readonly PlatformLedge[], currentWindowId: string | null, body: BodyDims, rng?: () => number): JumpPlan | null;
export declare function pickActiveWindowLedge(
  fromX: number,
  fromY: number,
  ledges: readonly PlatformLedge[],
  windowsById: ReadonlyMap<string, { id: string; active: boolean }> | null | undefined,
  currentWindowId: string | null,
  body: BodyDims,
  rng?: () => number,
): ActiveWindowLedgeChoice | null;
export declare function planJumpOffLedge(fromX: number, surface: PlatformLedge | null | undefined, stage: StageBounds, body: BodyDims, rng?: () => number): JumpOffPlan | null;
