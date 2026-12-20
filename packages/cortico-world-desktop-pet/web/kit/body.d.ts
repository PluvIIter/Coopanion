export declare const FEATURES: ReadonlySet<string>;
export declare const KIT_EXPRESSIONS: readonly string[];
export declare const KIT_MOTIONS: readonly string[];
export declare const ROAM_ACTION_KEYS: readonly ['walk', 'run', 'look', 'jump', 'sit', 'sleep'];
export declare const ROAM_EXPR_KEYS: readonly ['happy', 'wink', 'love', 'sleepy', 'surprised', 'shy'];
export declare const ROAM_BEHAVIOR_KEYS: readonly (typeof ROAM_ACTION_KEYS[number] | typeof ROAM_EXPR_KEYS[number])[];

export type RoamActionKey = typeof ROAM_ACTION_KEYS[number];
export type RoamExprKey = typeof ROAM_EXPR_KEYS[number];
export type RoamBehaviorKey = RoamActionKey | RoamExprKey;
export type RoamBehaviorsRuntimeConfig = Partial<Record<RoamBehaviorKey, boolean>>;

export interface IdleWordSpec {
  weight?: number;
  calmWeight?: number;
  cooldown?: number | readonly [number, number];
  when?: () => boolean;
}

export type IdleWordDecl = boolean | IdleWordSpec | (() => boolean | IdleWordSpec | null | undefined);

export interface PackWordDef {
  expression?: { like: string; seconds?: number; sound?: string };
  motion?: { seconds: number | (() => number); face?: string; sound?: string };
  idle?: IdleWordDecl;
}

export interface IdleActionsRuntimeConfig {
  enabled?: boolean;
  frequency?: number;
  cooldownScale?: number;
  minIntervalSec?: number;
}

export interface PetState {
  x: number;
  fy: number;
  gy: number;
  vy?: number;
  airKind?: string;
  mode: string;
  modeT: number;
  facing: number;
  expr: string | null;
  exprUntil: number;
  nextAt: number;
  lastAct: string;
  pulse: { kind: string; t0: number; dur: number } | null;
}

export interface PetController {
  pet: PetState;
  time: number;
  step(dt: number): void;
  render(draw?: boolean): void;
  resize(): void;
  act(action: string): boolean;
  setExpr(name: string, seconds?: number): void;
  doWord(word: string): boolean;
  walkTo(x: number, run?: boolean, walkId?: number, y?: number): boolean;
  jumpToActiveWindow(walkId?: number | string): boolean;
  jumpToFloor(walkId?: number | string): boolean;
  stopWalk(walkId: number): void;
  pointerMove(p: { x: number; y: number; t?: number }): string;
  setSkin(skin: unknown): void;
  setRoam(roam: 'free' | 'calm' | 'off'): void;
  setRoamBehaviors(cfg: RoamBehaviorsRuntimeConfig): void;
  readonly roamBehaviors: Record<RoamBehaviorKey, boolean>;
  setWindowPlay(on: boolean): void;
  readonly windowPlay: boolean;
  setIdleActions(cfg: IdleActionsRuntimeConfig): void;
  resetIdleActions(): void;
  readonly idleActions: Required<IdleActionsRuntimeConfig>;
  readonly onWindow: boolean;
}

export declare function createPet(
  els: { petG: unknown; shadowEl: unknown; fxG: unknown },
  opts: {
    figure: {
      draw(petG: unknown, face: unknown, frame: { gesture: { kind: string; k: number } | null }): void;
      gestures?: readonly string[];
      setSkin?: (skin: unknown) => void;
    };
    bounds(): { W: number; H: number; floorY: number; S: number; windows?: unknown[]; ledges?: unknown[] };
    sfx: { play(name: string, kind?: string, ...args: unknown[]): void };
    roam?: 'free' | 'calm' | 'off';
    roamBehaviors?: RoamBehaviorsRuntimeConfig;
    windowPlay?: boolean;
    startX?: number;
    idleActions?: IdleActionsRuntimeConfig;
    words?: Record<string, PackWordDef>;
    onEvent?: (kind: string, detail?: unknown) => void;
    dialogOpen?: () => boolean;
    still?: () => boolean;
    isLowMotion?: () => boolean;
  },
): PetController;
