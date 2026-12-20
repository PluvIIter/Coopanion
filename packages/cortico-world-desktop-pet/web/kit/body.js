/**
 * The pet kit: a body that stands on the floor of the stage (or anywhere on it, `ground: 'free'`), walks, runs, jumps, sits, sleeps,
 * is picked up and thrown, makes faces and short gestures, with particles (hearts, tears, z's,
 * dust, notes) and a shadow. A figure pack builds its body on it (`createBody`) and only draws:
 * Coo (web/coo/figure.js) and the whale (web/whale/figure.js) both do. A pack may also ignore the
 * kit and answer the body contract (web/figure-frame.js) on its own.
 *
 * Coordinates: the figure is drawn in logo units, facing right, ground at y=256, inside a 256 square.
 * The stage places it with translate(AX AY) rotate(rot) scale(kx ky) translate(-ax -ay); `toStage`
 * maps a logo point back to stage pixels for hit tests, particles and the bubble's spot.
 *
 * Nothing here plays sound or talks to the World: sounds are asked for through `opts.sfx` and what
 * happens to the body is told through `opts.onEvent`; the page around the frame does the rest.
 */
export { createRig } from './rig.js';
import {
  buildWindowWorld,
  findBlockingWall,
  findLandingLedge,
  pickActiveWindowLedge,
  pickJumpLedge,
  planJumpOffLedge,
  planJumpToLedge,
  syncSurface,
  WALL_COOLDOWN_SEC,
} from './window-physics.js';

export const f = n => Math.round(n * 10) / 10;
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, k) => a + (b - a) * k;
const rnd = (a, b) => a + Math.random() * (b - a);
const ease = (rate, dt) => 1 - Math.exp(-rate * dt);
const smooth = k => k * k * (3 - 2 * k);
/** 0 → 1 over [0, a] of k, holds, then back to 0 over [b, 1]: the shape of a gesture held for a moment. */
export const envelope = (k, a, b) => smooth(clamp(k / a, 0, 1)) * (1 - smooth(clamp((k - b) / (1 - b), 0, 1)));

/* ---------- legs and particles ---------- */
export const HIPS = [[104, 212], [150, 212]];
export const LEG_W = 30;
// a foot's round cap touches the ground
const FOOT_Y = 256 - LEG_W / 2;
export const STAND = HIPS.map(h => [h[0], h[1], h[0], FOOT_Y]);
export const DROP = 'M0 -9C4 -3 6 0 6 3.5A6 6 0 0 1 -6 3.5C-6 0 -4 -3 0 -9Z';
export function heartD(cx, cy, s) {
  const p = (x, y) => `${f(cx + x * s)} ${f(cy + y * s)}`;
  return `M${p(0, 14)}C${p(-7, 8)} ${p(-19, 1)} ${p(-19, -6)}C${p(-19, -15)} ${p(-8, -18)} ${p(0, -9)}C${p(8, -18)} ${p(19, -15)} ${p(19, -6)}C${p(19, 1)} ${p(7, 8)} ${p(0, 14)}Z`;
}

/* ---------- faces ----------
   What a face asks of the body and the figure: eye shapes and sizes, mouth gap, blush, marks over
   the head, particles. Coo draws these as they are; a figure with its own art reads what it can. */
const ring = o => ({ shape: 'ring', rx: 16, ry: 16, ...o });
const yawn = t => { const p = (t % 4.2) / 1.6; return p < 1 ? Math.sin(Math.PI * p) ** 2 : 0; };

export const FACES = {
  neutral:   { label: '平静', kao: '(0 0',  f: () => ({ gap: [50, 50], eyes: [ring(), ring()] }) },
  happy:     { label: '开心', kao: '(^ ^',  f: () => ({ gap: [58, 58], eyes: [{ shape: 'up' }, { shape: 'up' }], blush: .45 }) },
  wink:      { label: '眨眼', kao: '(0 ^',  f: () => ({ gap: [56, 52], eyes: [ring(), { shape: 'up' }] }) },
  love:      { label: '喜欢', kao: '(♡ ♡',  f: t => { const s = .8 + .08 * Math.sin(t * 9); return { gap: [56, 56], eyes: [{ shape: 'heart', s, sw: 8 }, { shape: 'heart', s, sw: 8 }], blush: .7, emit: 'heart' }; } },
  shy:       { label: '害羞', kao: '(o o *', f: () => ({ gap: [40, 40], eyes: [ring({ rx: 13, ry: 12, dx: -3, dy: 5 }), ring({ rx: 13, ry: 12, dx: -3, dy: 5 })], blush: 1, lookLock: true }) },
  surprised: { label: '惊讶', kao: '(O O',  f: () => ({ gap: [62, 62], eyes: [ring({ rx: 20, ry: 21 }), ring({ rx: 20, ry: 21 })], bang: true }) },
  angry:     { label: '生气', kao: '(ò ó',  f: () => ({ gap: [36, 36], eyes: [ring({ ry: 11, dy: 4 }), ring({ ry: 11, dy: 4 })], brows: 'angry', anger: true, shake: true }) },
  sad:       { label: '难过', kao: '(ó ò',  f: () => ({ gap: [34, 40], eyes: [ring({ ry: 14, dy: 4 }), ring({ ry: 14, dy: 4 })], brows: 'sad', emit: 'tear' }) },
  // a yawn narrows the eyes without squeezing them to a slit
  sleepy:    { label: '犯困', kao: '(- -',  f: t => { const y = yawn(t); return { gap: [50 + 14 * y, 50 + 14 * y], eyes: [{ shape: 'lid', ry: 10 - 5 * y }, { shape: 'lid', ry: 10 - 5 * y }] }; } },
  sleep:     { label: '睡着', kao: '(u u',  f: t => { const b = 40 + 6 * Math.sin(t * 1.7); return { gap: [b, b], eyes: [{ shape: 'down' }, { shape: 'down' }], emit: 'z' }; } },
  dizzy:     { label: '晕乎', kao: '(@ @',  f: t => ({ gap: [54 + 5 * Math.sin(t * 5), 48], eyes: [{ shape: 'spiral', rot: t * 7 }, { shape: 'spiral', rot: t * 7 + 1.4 }], orbit: true }) },
  dragged:   { label: '被拎起', kao: '(> <', f: t => { const g = 55 + 3 * Math.sin(t * 22); return { gap: [g, g], eyes: [{ shape: 'gt' }, { shape: 'lt' }], sweat: true }; } },
  // seated eyes rest open; once drowse passes .7 they are the closed sleep sprite (the shape swap hides under a blink)
  content:   { label: '惬意', f: (t, p) => { const d = p ? p.drowse : 0; const e = d > .7 ? { shape: 'down' } : { shape: 'lid', ry: 13.5 - 10 * d }; return { gap: [46, 46], eyes: [e, { ...e }] }; } },
  waking:    { label: '醒来', f: (t, p) => {
    const mt = p ? p.modeT : 1;
    const k = clamp(mt / .5, 0, 1), y = mt > .5 ? Math.sin(clamp((mt - .5) / .9, 0, 1) * Math.PI) : 0;
    const r = Math.max(0, 10 * k * (1 - .7 * y));
    return { gap: [50 + 12 * y, 50 + 12 * y], eyes: [{ shape: 'lid', ry: r }, { shape: 'lid', ry: r }] };
  } },
  squeeze:   { label: '回神', f: () => ({ gap: [44, 44], eyes: [{ shape: 'lid', ry: 0 }, { shape: 'lid', ry: 0 }] }) },
  listening: { label: '倾听', f: () => ({ gap: [44, 44], eyes: [ring({ rx: 17, ry: 18, dy: -1 }), ring({ rx: 17, ry: 18, dy: -1 })], listen: true }) },
  thinking:  { label: '思考', f: t => ({ gap: [46, 46], eyes: [ring({ rx: 14, ry: 15, dx: 3, dy: -4 }), ring({ rx: 14, ry: 15, dx: 3, dy: -4 })], think: true }) },
  run:       { label: '冲刺', f: t => { const g = 55 + 4 * Math.sin(t * 16); return { gap: [g, g], eyes: [ring(), ring()], sweat: true }; } },
  smug:      { label: '得意', kao: '(¬ ¬', f: () => ({ gap: [52, 46], eyes: [{ shape: 'lid', ry: 8, dx: 4 }, { shape: 'lid', ry: 8, dx: 4 }], blush: .25 }) },
  // `lookAt` holds the gaze (and with it a figure's head) on a point, here away from whoever is there
  pout:      { label: '嘟嘴', kao: '(o o 3', f: () => ({ gap: [28, 28], eyes: [ring({ rx: 14, ry: 13 }), ring({ rx: 14, ry: 13 })], blush: .6, lookAt: [-5, -1] }) },
  worried:   { label: '担心', kao: '(ó ò ;', f: () => ({ gap: [40, 44], eyes: [ring({ ry: 17, dy: 2 }), ring({ ry: 17, dy: 2 })], brows: 'sad', sweat: true }) },
  determined: { label: '认真', kao: '(ò ó', f: () => ({ gap: [42, 42], eyes: [ring({ ry: 13, dy: 1 }), ring({ ry: 13, dy: 1 })], brows: 'angry' }) },
  flustered: { label: '慌张', kao: '(> <;', f: t => ({ gap: [50 + 3 * Math.sin(t * 22), 48], eyes: [{ shape: 'gt' }, { shape: 'lt' }], blush: 1, sweat: true }) },
  // `wide`: eyes wider than open (a figure with drawn eyes may use its surprised ones)
  scared:    { label: '害怕', kao: '(O O;', f: () => ({ gap: [38, 38], eyes: [ring({ rx: 18, ry: 19 }), ring({ rx: 18, ry: 19 })], brows: 'sad', wide: true, shake: true, sweat: true }) },
  excited:   { label: '期待', kao: '(☆ ☆', f: () => ({ gap: [60, 60], eyes: [ring({ rx: 18, ry: 19, dy: -1 }), ring({ rx: 18, ry: 19, dy: -1 })], sparkle: true, blush: .4 }) },
  cry:       { label: '大哭', kao: '(T T', f: t => { const g = 36 + 6 * Math.abs(Math.sin(t * 9)); return { gap: [g, g], eyes: [{ shape: 'lid', ry: 0 }, { shape: 'lid', ry: 0 }], brows: 'sad', emit: 'tears', streams: true }; } },
  // a motion's own face (not one to ask for): eyes shut through a bow
  bowing:    { label: '鞠躬', f: () => ({ gap: [48, 48], eyes: [{ shape: 'lid', ry: 0 }, { shape: 'lid', ry: 0 }] }) },
  confused:  { label: '疑惑', kao: '(0 o ?', f: () => ({ gap: [44, 40], eyes: [ring(), ring({ rx: 14, ry: 11 })], question: true }) },
};

/** The faces a word can ask for, and the motions the kit does by name. */
export const KIT_EXPRESSIONS = ['neutral', 'happy', 'wink', 'love', 'shy', 'surprised', 'angry', 'sad', 'sleepy', 'thinking',
  'smug', 'pout', 'worried', 'determined', 'flustered', 'scared', 'excited', 'cry', 'confused'];
export const KIT_MOTIONS = ['stand', 'jump', 'hop', 'look', 'turn', 'nod', 'shake', 'spin', 'sit', 'sleep', 'dizzy', 'walk', 'run',
  'wave', 'bow', 'shiver', 'flap', 'dance'];
/** Built-in autonomous roaming actions and expressions that can be toggled individually. */
export const ROAM_ACTION_KEYS = ['walk', 'run', 'look', 'jump', 'sit', 'sleep'];
export const ROAM_EXPR_KEYS = ['happy', 'wink', 'love', 'sleepy', 'surprised', 'shy'];
export const ROAM_BEHAVIOR_KEYS = [...ROAM_ACTION_KEYS, ...ROAM_EXPR_KEYS];
/** The tone each face plays as it comes on (the host's synthesized sounds, web/sound.js), filed as a face sound. */
const FACE_TONES = {
  happy: 'happy', wink: 'wink', love: 'love', surprised: 'surprised', angry: 'angry', sad: 'sad', shy: 'shy', sleepy: 'yawn',
  smug: 'wink', worried: 'hmm', determined: 'pop', flustered: 'shy', scared: 'surprised', excited: 'sparkle', cry: 'sad', confused: 'hmm',
};
/** Body modes in which the figure travels across the stage or squashes fast (dancing steps and sways on the spot). */
const MOVING_MODES = new Set(['drag', 'air', 'crouch', 'land', 'walk', 'run', 'dance']);
/** Points on the body in logo units, for a figure that names none: where the eyes look from, where a tear starts,
 *  where z's and hearts start ([x from, x to, y]), the bubble's spot. `tears` (one start under each eye) has no default. */
const ANCHORS = { gaze: [140, 117], tear: [166, 136], z: [196, 40], hearts: [90, 175, 34], bubble: [128, 0] };
/** The body's box in logo units, for a figure that names none (`figure.extent`), and its hit circles (`figure.hits`). */
const EXTENT = [20, 12, 236, 256];
export const DEFAULT_HITS = [[128, 128, 108]];
const DEFAULT_HALF_WIDTH = 104;
const EDGE_INSET = 8;
/** The smallest box holding box `a` and box `b` (when there is one), in stage pixels. */
const boxAround = (a, b) => {
  if (!b) return a;
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
};
/**
 * The fields of a figure, the options and the body's methods this kit took on after api 2's first release, by name:
 * a pack that also runs on older versions checks for one before relying on it. `figure.drawsPose`, `figure.outline`,
 * `figure.poke`, `figure.particles`, `figure.holdsAltitude` and `figure.anchors.head`; `opts.travelSpeed`; the body's
 * `toStage` and `travelTarget`. What the layout, the bounds, `set` and the manifest gained is not listed.
 */
export const FEATURES = new Set(['drawsPose', 'outline', 'poke', 'particles', 'holdsAltitude', 'anchors.head', 'travelSpeed', 'toStage', 'travelTarget', 'words.idle']);
/** Where a picked-up body hangs from, in logo units: the scruff, over the middle line. */
const SCRUFF_Y = 36;

/* ---------- the live pet: simulation, rendering, pointer ---------- */
/**
 * `els`: { petG, shadowEl, fxG }, SVG elements the body draws into (the shadow is an ellipse).
 * `opts.bounds()` returns { W, H, floorY, S } in stage pixels.
 * `opts.onEvent(kind, detail)` reports what happened to the body: arrived, interrupted, touch, mode, done.
 * `opts.sfx.play(name, kind, ...args)` asks for a sound (web/sound.js names them); an `sfx` without `play`
 * is called by name instead (`sfx.jump()`), for pages that record the calls.
 * `opts.startX` and `opts.startFacing` (1 right, -1 left) are where the pet first stands and which way it faces.
 * `opts.enter: 'drop'` starts the pet above the top edge, falling to the floor.
 * `opts.ground: 'free'` lets the body stand anywhere on the stage above the floor, as seen from above: it walks
 * to any point (`walkTo` with a y), is set down where it is let go of, a throw tosses it across the stage, and
 * free roaming wanders both ways. Its own ground line (where its feet are) then starts at `opts.startY`, else the floor.
 * `opts.travelSpeed({ run, elapsed, remaining })` sets the desired speed in stage pixels per second.
 * Elapsed time is in seconds and remaining distance in stage pixels. The body eases toward that speed.
 * `opts.words` are the pack's own words, beyond the kit's (KIT_EXPRESSIONS, KIT_MOTIONS):
 *   `{ id: { expression: { like, seconds?, sound? }, idle? } }` holds a face that takes its eyes and marks from the kit's
 *   face `like` (the figure gets the word as `frame.face` and may draw it its own way);
 *   `{ id: { motion: { seconds, face?, sound? }, idle? } }` is a gesture the figure draws from `frame.gesture`
 *   (`seconds` may be a positive number or a function returning one, for outfits whose animations differ in length).
 *   Optional `idle` lets the word enter `decide()`'s autonomous idle pool: `true`, `{ weight?, calmWeight?, cooldown?, when? }`,
 *   or a function returning that object (or falsy when unavailable). `cooldown` is seconds (`number` or `[min, max]`).
 * `opts.figure` draws the body: `figure.draw(petG, face, frame)` keeps its own elements inside `petG` (logo space,
 * feet at y=256), once for every frame drawn, rest included, so it should write only what changed. Its frame adds
 * the face's name, the mode, how long the mode has run, the talk level, drowsiness, how far the body sits, and
 * `status`: the kind of work the page's status bubble shows (src/status.ts), or null.
 * `figure.groupTilt(mode, tilt, lean)`, if present, returns the rotation (degrees) the whole group gets
 * instead of tilt + lean; the frame carries tilt, lean and that rotation (groupRot) so the figure can bend the rest.
 * `figure.colors.z`, if present, colours the sleep z's (otherwise they take the `eye` class).
 * `figure.gestures`, if present, names the short gestures (nod, shake) the figure draws itself: the body then
 * leaves them out, and the frame's `gesture` ({ kind, k: 0..1 }, or null) says which one is playing and how far.
 * `figure.anchors`, `figure.extent` ([x0, y0, x1, y1]) and `figure.hits` ([[x, y, r]]) are in logo units; each
 * is read every frame, so a getter may follow the skin. `extent` is the box the body fills in its present dress and
 * kind of pose, the body facing right, mirrored about x=128 when it faces left: each side comes as near the screen
 * edge as `extent` reaches on it, and the page's controls sit outside it, so it changes with the dress or the kind
 * of pose and not from frame to frame. `figure.outline`, if present, is the box drawn this frame, read after `draw`:
 * a drawing that leaves the stage is moved back onto it.
 * `figure.anchors.head`, if present, is the point over the head that the page's sliders open above.
 * `figure.drawsPose: true` has the figure draw its own turn, squash, stretch, breath, shake and tilt: the group is
 * only moved and scaled, and `extent`, `outline`, `hits` and `anchors` are as drawn, its turn included.
 * `figure.poke(p)`, if present, answers a short press at logo point `p` in place of the kit's own reaction, and may
 * return `{ part }`: the part pressed (one of the manifest's `parts`), carried by the touch event.
 * `figure.particles: false` leaves out the kit's hearts, tears, z's, notes and dust.
 * `figure.holdsAltitude: true` sets a free body dropped onto another display (`dropAt`) down where it is, without a fall.
 * `figure.setSkin(skin)` hears each skin change.
 */
export function createPet(els, opts) {
  const { petG, shadowEl, fxG } = els;
  let custom = opts.figure;
  const sfx = opts.sfx;
  const play = (name, kind, ...args) => (sfx.play ? sfx.play(name, kind, ...args) : sfx[name]?.(...args));
  const onEvent = opts.onEvent || (() => {});
  const words = opts.words || {};
  let W = 0, H = 0, floorY = 0, S = .42, T = 0;
  let roam = opts.roam ?? 'free';
  let windowPlay = opts.windowPlay === true;
  const DEFAULT_ROAM_BEHAVIORS = Object.fromEntries(ROAM_BEHAVIOR_KEYS.map((k) => [k, true]));
  const normRoamBehaviors = (v, base = DEFAULT_ROAM_BEHAVIORS) => {
    const out = { ...base };
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const k of ROAM_BEHAVIOR_KEYS) {
        if (typeof v[k] === 'boolean') out[k] = v[k];
      }
    }
    return out;
  };
  let roamBehaviors = normRoamBehaviors(opts.roamBehaviors);
  let autoMode = false, autoExpr = false;
  const DEFAULT_IDLE_ACTIONS = { enabled: true, frequency: 1, cooldownScale: 1, minIntervalSec: 0 };
  const normIdleActions = (v, base = DEFAULT_IDLE_ACTIONS) => ({
    enabled: typeof v?.enabled === 'boolean' ? v.enabled : base.enabled,
    frequency: typeof v?.frequency === 'number' && Number.isFinite(v.frequency) ? clamp(v.frequency, 0.25, 3) : base.frequency,
    cooldownScale: typeof v?.cooldownScale === 'number' && Number.isFinite(v.cooldownScale) ? clamp(v.cooldownScale, 0.25, 4) : base.cooldownScale,
    minIntervalSec: typeof v?.minIntervalSec === 'number' && Number.isFinite(v.minIntervalSec) ? clamp(Math.round(v.minIntervalSec), 0, 300) : base.minIntervalSec,
  });
  let idleActions = normIdleActions(opts.idleActions);
  const idleWordCooldowns = new Map();
  let nextIdleActionAt = 0;
  let skin = opts.skin || null;
  let skinKey = JSON.stringify(skin);
  let hold = 0; // until T: an order from outside is in progress, free roaming waits
  const freeGround = opts.ground === 'free';
  let surface = null;
  let ignoreLedgeWinId = null;
  let surfaceFollowUntil = 0;
  let pendingWalk = null;
  const wallCooldowns = new Map();
  const setWallCooldown = (key, expiry) => {
    if (wallCooldowns.size >= 32) {
      for (const [k, exp] of wallCooldowns) {
        if (exp <= T) wallCooldowns.delete(k);
      }
    }
    wallCooldowns.set(key, expiry);
  };
  let cachedDesk = null, cachedSurfaceId = null, cachedWorld = { ledges: [], walls: [], windowsById: new Map() };
  const startFacing = opts.startFacing === -1 ? -1 : 1;
  const pet = {
    x: 260, fy: 0, gy: 0, gvy: 0, targetY: 0, vx: 0, vy: 0, facing: startFacing, faceVis: startFacing, mode: 'idle', modeT: 0, dur: 0, target: 0,
    speed: 0, stride: 0, lift: 0, bob: 0, phase: 0, lastHalf: 0, lean: 0, tilt: 0, tiltV: 0,
    sq: 0, sqv: 0, sitK: 0, stretch: 0, low: 0, gap: [50, 50], look: [0, 0], drowse: 0,
    feet: STAND.map(l => [l[2], l[3]]), blinkT: 1.5, blinkAge: 9, expr: null, exprUntil: 0,
    nextAt: 1.2, emitAt: 0, airKind: 'jump', turned: false, startle: false, lastAct: '', wallHit: false,
    turnAcc: 0, dx: 0, dy: 0, jumpV: 700, jumpVx: 0, xf: null, blushK: 0,
    eyeSig: '', eyeCur: null, eyePrev: null, eyeDims: [[16, 16, 0, 0], [16, 16, 0, 0]], swapAge: 9,
    glance: [0, 0], glanceAt: 0, swing: 0, swingV: 0, prevA: null, velX: 0, talkK: 0, sfxAt: 0, skid: false, cue: 0,
    pulse: null, walkId: 0, walkWord: null, listening: false, thinking: false, thoughtShown: false, placed: false, noteAt: 0, tearN: 0,
    cursor: '', status: null,
  };
  const pointer = { x: -1e4, y: -1e4, inside: false, vx: 0, samples: [] };
  let press = null, strokeAcc = 0, petCool = 0;
  /** Whether the last frame found the horizontal speed not finite: a run of such frames is logged once. */
  let velXBad = false;
  const P = [];
  const anchors = () => ({ ...ANCHORS, ...custom?.anchors });
  let A = anchors();
  const figureExtent = () => custom?.extent ?? null;
  /**
   * How far the body reaches left and right of the line it turns about (x=128) when facing `face`, in logo units:
   * the turn mirrors `extent` about that line, so the two sides trade places as `faceVis` goes from 1 to -1.
   */
  const sideReach = (e = figureExtent(), face = pet.faceVis) => {
    if (!e) return [DEFAULT_HALF_WIDTH, DEFAULT_HALF_WIDTH];
    const scale = custom?.drawsPose ? 1 : face;
    const a = (e[0] - 128) * scale, b = (e[2] - 128) * scale;
    return [-Math.min(a, b), Math.max(a, b)];
  };
  /** The wider of the body's two sides, in logo units. */
  const halfWidth = (e = figureExtent()) => Math.max(...sideReach(e, 1));
  /** Where the body's middle may stand facing `face` (as it faces now when left out); a body wider than the stage stands in its middle. */
  const minX = (face) => Math.min(W / 2, sideReach(undefined, face)[0] * S + EDGE_INSET);
  const maxX = (face) => Math.max(W / 2, W - sideReach(undefined, face)[1] * S - EDGE_INSET);
  /** Where a walk toward stage x may end, for the way the body faces on that walk (see the walk step). */
  const walkEnd = (x) => {
    const face = !freeGround || Math.abs(x - pet.x) > 2 ? Math.sign(x - pet.x) || pet.facing : pet.facing;
    return clamp(x, minX(face), maxX(face));
  };
  /** The body's box in logo units: the figure's `extent`, else the kit's. */
  const bodyBox = () => figureExtent() ?? EXTENT;
  /** How far the box reaches above the ground line and below it (less than nothing for a box that ends above it), in stage pixels at rest. */
  const above = () => (256 - bodyBox()[1]) * S;
  const under = () => (bodyBox()[3] - 256) * S;
  /** The lowest ground line a free body stands on: its box's bottom stays on the floor. */
  const maxY = () => floorY - under();
  /** The highest ground line a free body stands on: its box's top stays on the stage. */
  const minY = () => Math.min(maxY(), above() + EDGE_INSET);
  const clampY = (y) => clamp(y, minY(), maxY());
  /** Where the feet rest: the floor, a standing window ledge, or a free body's own ground line. */
  const groundY = () => (freeGround ? pet.gy : (surface ? surface.y : floorY));
  const bodyDims = () => {
    const [l, r] = sideReach(undefined, pet.facing);
    return { halfLeft: l * S, halfRight: r * S, height: above() };
  };
  const worldDims = () => {
    const hw = halfWidth() * S;
    return { halfLeft: hw, halfRight: hw, height: above() };
  };
  function windowWorld() {
    if (freeGround || !windowPlay) return { ledges: [], walls: [], windowsById: new Map() };
    const b = opts.bounds();
    const desk = Array.isArray(b.ledges) && Array.isArray(b.windows) ? b : null;
    if (!desk) return { ledges: [], walls: [], windowsById: new Map() };
    const sid = surface?.windowId ?? null;
    if (desk !== cachedDesk || sid !== cachedSurfaceId) {
      cachedDesk = desk;
      cachedSurfaceId = sid;
      cachedWorld = buildWindowWorld(desk, { W, H, floorY }, worldDims(), sid);
    }
    return cachedWorld;
  }
  function dropFromSurface(kind = 'drop', vx = 0, vy = 0, ignoreWinId = null) {
    surface = null;
    ignoreLedgeWinId = ignoreWinId;
    pet.gy = floorY;
    pet.vx = vx;
    pet.vy = vy;
    pet.airKind = kind;
    pet.wallHit = false;
    setMode('air');
  }
  function startJumpTo(plan, ignoreWinId = null) {
    ignoreLedgeWinId = ignoreWinId;
    pet.facing = plan.facing;
    pet.wallHit = false;
    setMode('crouch', { jumpV: plan.jumpV, jumpVx: plan.jumpVx });
  }
  /** Where the body stands, for a walk's events and a drop's: a free body says how far down too. */
  const at = () => ({ x: Math.round(pet.x), ...(freeGround ? { y: Math.round(pet.gy) } : {}) });
  const faceDef = n => FACES[n] ?? FACES[words[n]?.expression?.like] ?? FACES.neutral;

  function resize() {
    const b = opts.bounds();
    const prevFloorY = floorY;
    const wasPlaced = pet.placed;
    W = b.W; H = b.H; floorY = b.floorY; S = b.S;
    cachedDesk = null;
    if (!pet.placed && W > 0) {
      pet.x = opts.startX != null ? opts.startX : W * .7; pet.placed = true;
      pet.gy = freeGround && opts.startY != null ? opts.startY : floorY;
      if (opts.enter === 'drop') { pet.fy = -8; pet.vy = 0; pet.vx = 0; pet.airKind = 'drop'; setMode('air'); }
    }
    pet.x = clamp(pet.x, minX(), maxX());
    pet.gy = freeGround ? clampY(pet.gy) : (surface ? clamp(surface.y, minY(), floorY) : floorY);
    if (pet.mode !== 'air' && pet.mode !== 'drag') {
      if (wasPlaced && pet.mode !== 'crouch' && !freeGround && !surface && floorY - prevFloorY > 12 && !opts.isLowMotion?.()) {
        pet.fy = prevFloorY;
        pet.vy = 0;
        pet.vx = 0;
        pet.airKind = 'drop';
        setMode('air');
      } else {
        pet.fy = pet.gy;
      }
    }
  }

  function toStage(lx, ly) {
    const c = pet.xf;
    if (!c) return { x: pet.x, y: groundY() };
    const x = (lx - c.ax) * c.kx, y = (ly - c.ay) * c.ky, r = c.rot * Math.PI / 180;
    return { x: c.AX + x * Math.cos(r) - y * Math.sin(r), y: c.AY + x * Math.sin(r) + y * Math.cos(r) };
  }
  /** Stage point `p` in logo units, where the body is drawn this frame (toStage's inverse; before the first frame, the feet). */
  function fromStage(p) {
    const c = pet.xf;
    if (!c) return { x: 128, y: 256 };
    const x = p.x - c.AX, y = p.y - c.AY, r = -c.rot * Math.PI / 180;
    return { x: c.ax + (x * Math.cos(r) - y * Math.sin(r)) / c.kx, y: c.ay + (x * Math.sin(r) + y * Math.cos(r)) / c.ky };
  }
  function stageBox(e) {
    const x0 = e[0], y0 = e[1], x1 = e[2], y1 = e[3];
    const corners = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => toStage(x, y));
    const xs = corners.map((p) => p.x), ys = corners.map((p) => p.y);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  }
  /** The hit circles in stage pixels. */
  function hits() {
    return (custom?.hits ?? DEFAULT_HITS).map(([x, y, r]) => ({ ...toStage(x, y), r: r * S }));
  }
  function hitPet(p) {
    return hits().some((c) => Math.hypot(p.x - c.x, p.y - c.y) < c.r);
  }

  function setMode(m, o = {}) {
    autoMode = false;
    const prev = pet.mode;
    // an arrival clears walkId before going idle, so anything else that ends a walk (a turn, a bow, listening) cuts it short
    if ((prev === 'walk' || prev === 'run') && pet.walkId) {
      onEvent('interrupted', { walkId: pet.walkId, ...at(), by: m });
      pet.walkId = 0;
    }
    // a bot walk or jump intent stays alive while crouching/airborne/landing; any other mode change interrupts it
    if (pendingWalk && m !== 'crouch' && m !== 'air' && m !== 'land') {
      const pw = pendingWalk;
      pendingWalk = null;
      onEvent('interrupted', { walkId: pw.walkId, ...at(), by: m });
    }
    // a walk or run asked for as a word is done once the body stops going, whatever stopped it
    if ((prev === 'walk' || prev === 'run') && pet.walkWord && m !== prev) { onEvent('done', { word: pet.walkWord }); pet.walkWord = null; }
    // walking, jumping, sitting, sleeping, dragging or going dizzy interrupts a standing pack gesture immediately
    if (pet.pulse && words[pet.pulse.kind]?.motion && m !== 'idle' && m !== 'look' && m !== 'land') {
      pet.pulse = null;
    }
    pet.mode = m; pet.modeT = 0; pet.turned = false; pet.startle = false; pet.skid = false; pet.cue = 0;
    Object.assign(pet, o);
    if (prev !== m) onEvent('mode', { mode: m });
  }
  const busy = () => pet.mode === 'drag' || pet.mode === 'air' || pet.mode === 'crouch';
  function pickTarget(minDist) {
    if (surface && windowPlay && !freeGround) {
      const lo = Math.max(minX(-1), surface.safeX0);
      const hi = Math.min(maxX(1), surface.safeX1);
      if (hi - lo > 24) {
        for (let i = 0; i < 8; i++) {
          const x = rnd(lo, hi);
          if (Math.abs(x - pet.x) > Math.min(minDist, (hi - lo) * 0.45)) return x;
        }
        return Math.abs(pet.x - lo) > Math.abs(hi - pet.x) ? lo : hi;
      }
    }
    for (let i = 0; i < 12; i++) {
      const x = walkEnd(rnd(minX(-1), maxX(1)));
      if (Math.abs(x - pet.x) > minDist) return x;
    }
    return pet.x - minX(-1) > maxX(1) - pet.x ? minX(-1) : maxX(1);
  }
  /** A ground line to walk to: anywhere for a free body, else where it stands. */
  const pickY = () => (freeGround ? rnd(minY(), maxY()) : pet.gy);

  function resolveMotionSeconds(m) {
    const raw = typeof m?.seconds === 'function' ? m.seconds() : m?.seconds;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 2;
  }

  function resolveIdleWord(def, calm) {
    if (!def || (!def.motion && !def.expression) || !def.idle) return null;
    const raw = typeof def.idle === 'function' ? def.idle() : def.idle;
    if (!raw) return null;
    const cfg = raw === true ? {} : raw;
    if (typeof cfg !== 'object') return null;
    if (typeof cfg.when === 'function' && !cfg.when()) return null;
    const dur = def.motion
      ? resolveMotionSeconds(def.motion)
      : (typeof def.expression?.seconds === 'number' && Number.isFinite(def.expression.seconds) && def.expression.seconds > 0
        ? def.expression.seconds
        : 3.2);
    const baseW = typeof cfg.weight === 'number' && Number.isFinite(cfg.weight) && cfg.weight > 0 ? cfg.weight : 6;
    const calmW = typeof cfg.calmWeight === 'number' && Number.isFinite(cfg.calmWeight) && cfg.calmWeight >= 0
      ? cfg.calmWeight
      : Math.max(1, baseW * 0.5);
    const weight = (calm ? calmW : baseW) * idleActions.frequency;
    if (!(weight > 0)) return null;
    let minCd = def.motion ? Math.max(20, dur * 3) : 20;
    let maxCd = def.motion ? Math.max(45, dur * 5) : 45;
    if (typeof cfg.cooldown === 'number' && Number.isFinite(cfg.cooldown) && cfg.cooldown >= 0) {
      minCd = cfg.cooldown;
      maxCd = cfg.cooldown;
    } else if (Array.isArray(cfg.cooldown) && cfg.cooldown.length >= 2) {
      const a = Number(cfg.cooldown[0]), b = Number(cfg.cooldown[1]);
      if (Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= 0) {
        minCd = Math.min(a, b);
        maxCd = Math.max(a, b);
      }
    }
    const lo = Math.max(idleActions.minIntervalSec, minCd * idleActions.cooldownScale);
    const hi = Math.max(lo, maxCd * idleActions.cooldownScale);
    return { weight, lo, hi, dur };
  }

  /** Runs a motion. Returns false when the body cannot take it now (in the air, being dragged). */
  function act(a) {
    if (busy()) return false;
    pet.expr = null; autoExpr = false; pet.lastAct = a;
    const seated = pet.mode === 'sleep' || pet.mode === 'sit';
    switch (a) {
      case 'stand': setMode(seated ? 'wake' : 'idle', seated ? { startle: false } : {}); pet.nextAt = T + 3; break;
      case 'walk': setMode('walk', { target: pickTarget(160), targetY: pickY() }); break;
      case 'run': setMode('run', { target: pet.x < W / 2 ? maxX(1) - rnd(0, 30) : minX(-1) + rnd(0, 30), targetY: pickY() }); break;
      case 'jump': setMode('crouch', { jumpV: 720, jumpVx: pet.facing * 40 }); break;
      case 'hop': setMode('crouch', { jumpV: 480, jumpVx: 0 }); break;
      case 'look': setMode('look'); break;
      case 'turn': if (!seated) setMode('idle'); pet.facing *= -1; play('tick', 'move'); break;
      case 'nod': pulse('nod', .7); play('nod', 'move'); break;
      case 'shake': pulse('shake', .7); play('shake', 'move'); break;
      case 'spin': if (!seated) setMode('idle'); pulse('spin', .6); play('spin', 'move'); break;
      case 'sit': setMode('sit', { dur: 1e9, willSleep: false }); break;
      case 'sleep': setMode('sleep', { dur: 1e9 }); break;
      case 'dizzy': setMode('dizzy'); break;
      case 'wave': pulse('wave', 1.6); holdFace('happy', 1.8); break;
      case 'bow': if (!seated) setMode('idle'); pulse('bow', 1.6); holdFace('bowing', 1.5); play('tick', 'move'); break;
      case 'shiver': pulse('shiver', 1.8); play('shiver', 'move'); break;
      case 'flap': setMode('crouch', { jumpV: 540, jumpVx: 0 }); pulse('flap', 1.4); holdFace('happy', 1.6); play('chirps', 'move'); break;
      case 'dance': setMode('dance', { dur: 3.2 }); holdFace('happy', 3.4); play('dance', 'move'); break;
      default: {
        // a gesture of the pack's own, drawn by its figure from frame.gesture
        const m = words[a]?.motion;
        if (!m) return false;
        const dur = resolveMotionSeconds(m);
        if (!seated) setMode('idle');
        pulse(a, dur);
        pet.nextAt = Math.max(pet.nextAt, T + dur + .6);
        if (m.face) holdFace(m.face, dur);
        if (m.sound) play(m.sound, 'move');
      }
    }
    return true;
  }
  function pulse(kind, dur) { pet.pulse = { kind, t0: T, dur }; }
  /** A motion's own face, without the expression's sound and bounce (act() has just cleared any held face). */
  function holdFace(n, seconds) { autoExpr = false; pet.expr = n; pet.exprUntil = T + seconds; pet.nextAt = Math.max(pet.nextAt, pet.exprUntil + .6); }

  function setExpr(n, seconds) {
    if (n === 'sleep') { act('sleep'); return; }
    if (busy()) return;
    autoExpr = false;
    if (n === 'dragged') {
      pet.expr = null;
      surface = null;
      ignoreLedgeWinId = null;
      if (!freeGround) pet.gy = floorY;
      pet.vy = -1150; pet.vx = rnd(-120, 120); pet.airKind = 'throw'; pet.wallHit = false; pet.sqv -= 3;
      play('whoosh', 'move'); play('jump', 'move');
      setMode('air'); return;
    }
    if (n === 'dizzy') { pet.expr = null; setMode('dizzy'); return; }
    if (pet.mode === 'look' || pet.mode === 'land') setMode('idle');
    const own = words[n]?.expression;
    pet.expr = n; pet.exprUntil = T + (seconds ?? own?.seconds ?? (n === 'sleepy' ? 4.4 : 3.2));
    pet.nextAt = Math.max(pet.nextAt, pet.exprUntil + .6);
    pet.sqv += n === 'surprised' ? -2.2 : .8;
    const tone = own?.sound ?? FACE_TONES[n];
    if (tone) play(tone, 'face');
    if (n === 'love') for (let i = 0; i < 4; i++) emitHeart();
  }

  /**
   * Does a word of the body's vocabulary: one of the kit's faces or motions, or one of the pack's own
   * (`opts.words`). A walk or run goes to the other side of the stage and reports `done` once it stops.
   * Returns false for a word it does not know or cannot take now.
   */
  function doWord(w) {
    if (w === 'neutral') { setExpr('neutral', .1); return true; }
    if (w === 'walk' || w === 'run') {
      const x = pet.x < W / 2 ? W * (.55 + Math.random() * .35) : W * (.1 + Math.random() * .35);
      if (!walkTo(x, w === 'run', 0, pickY())) return false;
      if (pet.mode === w) pet.walkWord = w;
      else onEvent('done', { word: w });
      return true;
    }
    if (KIT_MOTIONS.includes(w) || words[w]?.motion) return act(w);
    if (KIT_EXPRESSIONS.includes(w) || words[w]?.expression) {
      if (busy()) return false;
      setExpr(w);
      return true;
    }
    return false;
  }

  /**
   * Walks (or runs) to stage x, and for a free body to ground line y (where it stands now when left out).
   * Resolves the walk through onEvent('arrived' | 'interrupted').
   */
  function walkTo(x, run, walkId, y, keepExpr) {
    if (busy()) return false;
    if (pet.mode === 'sleep' || pet.mode === 'sit') setMode('wake', { startle: true });
    const targetY = freeGround && typeof y === 'number' && Number.isFinite(y) ? y : pet.gy;
    if (!keepExpr || autoExpr || T >= pet.exprUntil) { pet.expr = null; autoExpr = false; }
    if (Math.hypot(walkEnd(x) - pet.x, walkTarget(targetY) - pet.gy) < 2) { onEvent('arrived', { walkId, ...at() }); return true; }
    setMode(run ? 'run' : 'walk', { target: x, targetY, walkId });
    return true;
  }
  /** Where a walk's ground line target is reached: a free body's within its bounds as they are now. */
  const walkTarget = (y) => (freeGround ? clampY(y) : pet.gy);

  /** Stops the walk `walkId` where the pet stands; it reports the walk 'interrupted'. A finished walk is left alone. */
  function stopWalk(walkId) {
    if ((pet.mode === 'walk' || pet.mode === 'run') && pet.walkId === walkId) setMode('idle');
    else if (pendingWalk && pendingWalk.walkId === walkId) {
      const pw = pendingWalk;
      pendingWalk = null;
      onEvent('interrupted', { walkId: pw.walkId, ...at(), by: 'idle' });
    }
  }

  /**
   * Jumps onto the active foreground window's top edge (or nearest non-maximized floating window),
   * safely falling back to walking along the floor when fullscreen/maximized or unreachable.
   */
  function jumpToActiveWindow(walkId) {
    if (busy()) return false;
    if (pet.mode === 'sleep' || pet.mode === 'sit') setMode('wake', { startle: true });
    if (autoExpr || T >= pet.exprUntil) { pet.expr = null; autoExpr = false; }
    if (!freeGround) {
      const world = windowWorld();
      const pick = pickActiveWindowLedge(pet.x, groundY(), world.ledges, world.windowsById, surface?.windowId ?? null, bodyDims());
      if (pick?.alreadyOnTarget) {
        onEvent('arrived', { walkId, ...at() });
        return true;
      }
      if (pick?.plan) {
        startJumpTo(pick.plan);
        pendingWalk = { walkId, target: pick.plan.targetX, targetY: pick.plan.ledge.y, run: false, finishOnLand: true };
        return true;
      }
      if (pick && typeof pick.fallbackX === 'number') {
        return walkTo(pick.fallbackX, false, walkId, undefined, true);
      }
    }
    return walkTo(clamp(pet.x, W * 0.25, W * 0.75), false, walkId, undefined, true);
  }

const IGNORE_ALL_LEDGES = Symbol('ignoreAllLedges');

  /** Jumps down from a window ledge back to the taskbar floor; resolves immediately if already on floor. */
  function jumpToFloor(walkId) {
    if (busy()) return false;
    if (!surface || freeGround) {
      onEvent('arrived', { walkId, ...at() });
      return true;
    }
    if (pet.mode === 'sleep' || pet.mode === 'sit') setMode('wake', { startle: true });
    if (autoExpr || T >= pet.exprUntil) { pet.expr = null; autoExpr = false; }
    const plan = planJumpOffLedge(pet.x, surface, { W, H, floorY }, bodyDims());
    if (plan) startJumpTo(plan, IGNORE_ALL_LEDGES);
    else dropFromSurface('jump', pet.facing * 140, -320, IGNORE_ALL_LEDGES);
    pendingWalk = { walkId, target: pet.x, targetY: floorY, run: false, finishOnLand: true };
    return true;
  }

  function faceName() {
    const m = pet.mode;
    if (m === 'drag') return 'dragged';
    if (m === 'air' && pet.airKind === 'throw') return pet.vy < 0 ? 'dragged' : 'surprised';
    if (m === 'air' && pet.airKind === 'drop') return 'surprised';
    if (m === 'dizzy') return pet.modeT < 2.4 ? 'dizzy' : 'squeeze';
    if (m === 'wake') return pet.startle ? 'surprised' : 'waking';
    if (pet.listening && m !== 'sleep') return 'listening';
    if (m === 'sleep') return 'sleep';
    if (pet.expr && T < pet.exprUntil) return pet.expr;
    if (pet.thinking) return 'thinking';
    if (m === 'sit') return 'content';
    if (m === 'run') return 'run';
    return 'neutral';
  }

  function decide() {
    const calm = roam === 'calm';
    const world = windowWorld();
    const canHopWindow = !freeGround && windowPlay && world.ledges.length > 0;
    const idleWordEntries = [];
    const idleWordMap = new Map();
    if (idleActions.enabled && T >= nextIdleActionAt) {
      for (const [wId, def] of Object.entries(words)) {
        if ((idleWordCooldowns.get(wId) ?? 0) > T) continue;
        const spec = resolveIdleWord(def, calm);
        if (!spec) continue;
        const key = `word:${wId}`;
        idleWordMap.set(key, { wId, spec });
        idleWordEntries.push([key, spec.weight]);
      }
    }
    const enabledExprs = ROAM_EXPR_KEYS.filter((k) => roamBehaviors[k]);
    const opts2 = [
      ['walk', roamBehaviors.walk ? (calm ? 10 : 28) : 0],
      ['run', roamBehaviors.run && !calm && !surface ? 12 : 0],
      ['look', roamBehaviors.look ? 14 : 0],
      ['jump', roamBehaviors.jump ? (calm ? 2 : 8) : 0],
      ['sit', roamBehaviors.sit ? 16 : 0],
      ['expr', enabledExprs.length > 0 ? 12 : 0],
      ['wait', calm ? 30 : 10],
      ...(canHopWindow ? [['hopWindow', surface ? (calm ? 4 : 12) : (calm ? 8 : 20)]] : []),
      ...(surface && windowPlay ? [['jumpDown', calm ? 10 : 18]] : []),
      ...idleWordEntries,
    ].filter(o => o[1] > 0 && (o[0] !== pet.lastAct || o[0] === 'wait'));
    let r = Math.random() * opts2.reduce((a, o) => a + o[1], 0), pick = 'wait';
    for (const o of opts2) { if ((r -= o[1]) < 0) { pick = o[0]; break; } }
    const customIdle = idleWordMap.get(pick);
    if (customIdle) {
      if (doWord(customIdle.wId)) {
        pet.lastAct = pick;
        const cd = rnd(customIdle.spec.lo, customIdle.spec.hi);
        idleWordCooldowns.set(customIdle.wId, T + customIdle.spec.dur + cd);
        nextIdleActionAt = T + customIdle.spec.dur + Math.max(idleActions.minIntervalSec, Math.min(cd, 8 * idleActions.cooldownScale));
      } else {
        pick = 'wait';
      }
    } else if (pick === 'hopWindow') {
      const plan = pickJumpLedge(pet.x, groundY(), world.ledges, surface?.windowId ?? null, bodyDims());
      if (plan) { pet.lastAct = 'hopWindow'; startJumpTo(plan); }
      else if (roamBehaviors.look) { pick = 'look'; setMode('look'); autoMode = true; pet.lastAct = 'look'; }
      else { pick = 'wait'; }
    } else if (pick === 'jumpDown') {
      const fromWinId = surface?.windowId ?? null;
      const plan = planJumpOffLedge(pet.x, surface, { W, H, floorY }, bodyDims());
      if (plan) { pet.lastAct = 'jumpDown'; startJumpTo(plan, fromWinId); }
      else { dropFromSurface('jump', pet.facing * 140, -320, fromWinId); }
    } else if (pick === 'look') { setMode('look'); autoMode = true; pet.lastAct = 'look'; }
    else if (pick === 'expr') { setExpr(enabledExprs[Math.floor(Math.random() * enabledExprs.length)]); autoExpr = true; pet.lastAct = 'expr'; }
    // a sit she chose decides up front whether it ends in sleep, so she only gets drowsy when she will fall asleep
    else if (pick === 'sit') { setMode('sit', { dur: rnd(6, 9), willSleep: roamBehaviors.sleep && Math.random() < .6 }); autoMode = true; pet.lastAct = 'sit'; }
    else if (pick !== 'wait') { if (act(pick)) autoMode = true; }
    if (pick === 'wait') pet.lastAct = 'wait';
    if (pet.mode === 'idle' && T >= pet.nextAt) pet.nextAt = T + rnd(2, 4);
  }

  /* particles */
  function emit(type, p, o = {}) { if (custom?.particles === false) return; P.push({ type, x: p.x, y: p.y, vx: 0, vy: 0, age: 0, life: 1, ...o }); }
  function emitHeart() {
    emit('heart', toStage(rnd(A.hearts[0], A.hearts[1]), A.hearts[2] + pet.low), { vx: rnd(-20, 20), vy: rnd(-70, -45), life: 1.6 });
  }
  function dustAt(lx, n, spread) {
    for (let i = 0; i < n; i++) {
      emit('dust', toStage(lx, 250), { vx: rnd(-spread, spread) - pet.facing * rnd(10, 40), vy: rnd(-30, -8), life: rnd(.4, .65) });
    }
  }

  function step(dt) {
    // a frame that took no time has nothing to advance, and the horizontal speed below divides by its length
    if (!(dt > 0 && dt < Infinity)) return;
    T += dt; pet.modeT += dt;
    A = anchors();
    if (!freeGround && surface && pet.mode !== 'drag' && pet.mode !== 'air') {
      if (!windowPlay) {
        if ((pet.mode === 'walk' || pet.mode === 'run') && pet.walkId) {
          pendingWalk = { walkId: pet.walkId, target: pet.target, targetY: pet.targetY, run: pet.mode === 'run' };
          pet.walkId = 0;
        }
        dropFromSurface('drop', 0, 0);
      } else {
        const b = opts.bounds();
        const synced = syncSurface(surface, b, { W, H, floorY }, pet.x, bodyDims());
        if (synced.kind === 'drop') {
          if ((pet.mode === 'walk' || pet.mode === 'run') && pet.walkId) {
            pendingWalk = { walkId: pet.walkId, target: pet.target, targetY: pet.targetY, run: pet.mode === 'run' };
            pet.walkId = 0;
          }
          dropFromSurface('drop', 0, 0);
        } else if (synced.kind === 'follow') {
          const moved = synced.dx !== 0 || synced.y !== pet.gy;
          surface = synced.surface;
          if (synced.dx) {
            pet.x = clamp(pet.x + synced.dx, minX(), maxX());
            if (pet.mode === 'walk' || pet.mode === 'run') pet.target += synced.dx;
          }
          pet.gy = synced.y;
          pet.fy = synced.y;
          if (moved) surfaceFollowUntil = T + 0.25;
        }
      }
    }
    const m = pet.mode, mt = pet.modeT;
    // an extent that follows the skin, or a lopsided body turning round, can widen the body where it stands; carried and flying bodies keep to the edges on their own
    if (m !== 'drag' && m !== 'air') pet.x = clamp(pet.x, minX(), maxX());
    let sqT = 0, strideT = 0, liftT = 0, leanT = 0, sitT = 0, bobT = 0, rate = 0, lookT = [0, 0], tiltT = 0;
    let tk = 160, tc = 12, drowseT = 0;
    const still = !!opts.still?.();
    const free = roam !== 'off' && T > hold && !opts.dialogOpen?.() && !still;

    pet.blinkT -= dt; pet.blinkAge += dt;
    if (pet.blinkT <= 0) { pet.blinkAge = 0; pet.blinkT = Math.random() < .2 ? .28 : rnd(2.2, 5.2); }

    const head = toStage(A.gaze[0], A.gaze[1]);
    const pdx = pointer.x - head.x, pdy = pointer.y - head.y, pm = Math.hypot(pdx, pdy) || 1;
    const track = () => {
      if (!pointer.inside) {
        if (T > pet.glanceAt) { pet.glance = Math.random() < .45 ? [0, 0] : [rnd(-3, 5), rnd(-3, 3)]; pet.glanceAt = T + rnd(1.2, 3); }
        return pet.glance;
      }
      const k = Math.min(1, pm / 120);
      return [pdx * pet.facing / pm * 5 * k, pdy / pm * 4 * k];
    };

    switch (m) {
      case 'idle': {
        lookT = track();
        if (pointer.inside && !press && pdx * pet.facing < -50 && pm < 600) {
          pet.turnAcc += dt;
          if (pet.turnAcc > .9) { pet.facing *= -1; pet.turnAcc = 0; }
        } else pet.turnAcc = 0;
        if (pet.listening) { lookT = [3, -4]; tiltT = -7; leanT = -2; }
        if (free && !pet.listening && T > pet.nextAt && !(pet.expr && T < pet.exprUntil) && !pet.pulse) decide();
        break;
      }
      case 'walk': case 'run': {
        // held still: the walk waits where it is, standing, and goes on once released
        if (still) { pet.speed = 0; lookT = track(); break; }
        // the target is kept as asked and resolved each step: a body that widens on the way and narrows again still ends at the edge it was sent to
        const run = m === 'run', d = walkEnd(pet.target) - pet.x, dy = walkTarget(pet.targetY) - pet.gy, dist = Math.hypot(d, dy), dir = Math.sign(d) || pet.facing;
        // a free body walking up or down the stage keeps the way it faces
        if (!freeGround || Math.abs(d) > 2) pet.facing = dir;
        const vMax = run ? 250 : 78;
        const vT = Math.min(vMax, run ? dist * 4 + 20 : dist * 3 + 14);
        strideT = run ? 17 : 10; liftT = run ? 15 : 8; bobT = run ? 7 : 3; rate = run ? 4.4 : 2.1;
        leanT = run ? (dist < 50 && pet.speed > 120 ? -6 : 11) : 4;
        if (leanT < 0 && !pet.skid) { pet.skid = true; play('skid', 'move'); }
        const ramp = Math.min(1, mt / (run ? .35 : .25));
        const desired = opts.travelSpeed?.({ run, elapsed: mt, remaining: dist }) ?? vT * smooth(ramp);
        pet.speed = lerp(pet.speed, desired, ease(run ? 6 : 9, dt));
        const go = Math.min(dist, pet.speed * dt);
        const prevX = pet.x;
        if (dist > 0) { pet.x += d / dist * go; pet.gy += dy / dist * go; pet.fy = pet.gy; }
        if (!freeGround && windowPlay && dist > 0) {
          const dims = bodyDims();
          const world = windowWorld();
          if (!pet.walkId) {
            const hit = findBlockingWall({
              prevX,
              nextX: pet.x,
              fy: pet.fy,
              surface,
              walls: world.walls,
              body: dims,
              mode: m,
              now: T,
              cooldowns: wallCooldowns,
            });
            if (hit) {
              if (!run && hit.climbRise <= 180) {
                const targetLedge = world.ledges.find((l) => l.windowId === hit.window.id);
                const plan = targetLedge ? planJumpToLedge(prevX, pet.fy, targetLedge, dims) : null;
                if (plan) {
                  pet.x = prevX;
                  pet.speed = 0;
                  startJumpTo(plan);
                  break;
                }
              } else if (run) {
                setWallCooldown(hit.key, T + WALL_COOLDOWN_SEC);
                pet.x = clamp(hit.stopX, minX(), maxX());
                pet.speed = 0;
                pet.facing *= -1;
                pet.sqv += 2.2;
                play('land', 'move', false);
                setMode('idle');
                setExpr('surprised', 1.1);
                pet.nextAt = T + rnd(1.0, 2.0);
                break;
              }
            }
          }
          if (surface && (pet.x < surface.x0 + 6 || pet.x > surface.x1 - 6)) {
            if (!pet.walkId) {
              pet.x = clamp(pet.x, surface.x0 + 8, surface.x1 - 8);
              pet.speed = 0;
              if (roamBehaviors.look) { setMode('look'); autoMode = true; }
              else setMode('idle');
              pet.nextAt = T + rnd(1.0, 2.2);
              break;
            }
            pendingWalk = { walkId: pet.walkId, target: pet.target, targetY: pet.targetY, run };
            pet.walkId = 0;
            dropFromSurface('jump', dir * Math.max(90, pet.speed * 0.7), -120, surface.windowId);
            break;
          }
        }
        const k = clamp(pet.speed / vMax, 0, 1);
        strideT *= .4 + .6 * k; liftT *= .4 + .6 * k;
        pet.phase += Math.PI * 2 * rate * dt * Math.max(.35, k);
        lookT = [run ? 4 : 3, run ? 1 : 0];
        const half = Math.floor(pet.phase / Math.PI);
        if (half !== pet.lastHalf) {
          play('step', 'move', run, half & 1);
          if (run && pet.speed > 120) dustAt(128, dist < 50 ? 3 : 1, 20);
        }
        pet.lastHalf = half;
        if (dist < 1.5) {
          pet.speed = 0;
          const id = pet.walkId; pet.walkId = 0;
          setMode('idle'); pet.nextAt = T + rnd(1.2, 3.2);
          if (id) onEvent('arrived', { walkId: id, ...at() });
        }
        break;
      }
      case 'look': {
        if (!pet.cue) { pet.cue = 1; play('look', 'move'); }
        if (mt < .9) lookT = [4, -4];
        else if (mt < 1.8) { if (!pet.turned) { pet.turned = true; pet.facing *= -1; } lookT = [5, 0]; }
        else if (mt < 2.6) lookT = [1, 4];
        else { setMode('idle'); pet.nextAt = T + rnd(1, 2.5); }
        break;
      }
      case 'sit': {
        sitT = 1;
        lookT = track().map(v => v * (1 - pet.drowse));
        if (pet.listening) { lookT = [3, -4]; tiltT = -7; }
        // awake while sitting; a sit that ends in sleep closes over its last ~1.6s; a held sit (the word) never dozes off
        drowseT = pet.willSleep && free ? clamp((mt - (pet.dur - 1.6)) / 1.2, 0, 1) : .15;
        if (pet.drowse > .5) leanT = 7 * pet.drowse * Math.pow(Math.max(0, Math.sin(T * 1.3)), 6);
        if (free && mt > pet.dur) {
          if (pet.willSleep) { setMode('sleep', { dur: rnd(8, 12) }); autoMode = true; }
          else { setMode('idle'); pet.sqv -= 1.2; pet.nextAt = T + rnd(1.5, 3); }
        }
        break;
      }
      case 'sleep': {
        sitT = 1; drowseT = 1; leanT = 5;
        if (free && mt > pet.dur) setMode('wake');
        break;
      }
      case 'wake': {
        if (pet.startle) {
          sitT = 0; lookT = [3, -2];
          if (mt > .9) { setMode('idle'); pet.nextAt = T + rnd(1.5, 3); }
        } else {
          sitT = mt < 1.1 ? 1 : 0;
          if (mt > .5 && !pet.cue) { pet.cue = 1; play('yawn', 'face'); }
          sqT = mt > .5 && mt < 1.3 ? -.1 : 0;
          leanT = mt < .5 ? 5 : mt < 1.2 ? -5 : 0;
          lookT = mt > 1.2 ? track() : [0, 0];
          if (mt > 1.8) { setMode('idle'); pet.nextAt = T + rnd(1, 2); }
        }
        break;
      }
      case 'crouch': {
        sqT = .24; sitT = .3;
        if (mt > .16) {
          surface = null;
          if (!freeGround) pet.gy = floorY;
          pet.vy = -pet.jumpV; pet.vx = pet.jumpVx; pet.airKind = 'jump'; pet.wallHit = false; pet.sqv -= 2.6;
          play('jump', 'move');
          setMode('air');
        }
        break;
      }
      case 'air': {
        const prevX = pet.x, prevFy = pet.fy;
        pet.vy += 2300 * dt;
        pet.vx *= Math.exp(-dt * .4);
        pet.x += pet.vx * dt; pet.fy += pet.vy * dt;
        // a free body tossed across the stage: its ground line slides with the throw and slows
        if (freeGround && pet.gvy) {
          pet.gvy *= Math.exp(-dt * 1.2);
          pet.gy += pet.gvy * dt; pet.fy += pet.gvy * dt;
          if (pet.gy < minY()) { pet.fy += minY() - pet.gy; pet.gy = minY(); pet.gvy = Math.abs(pet.gvy) * .55; pet.sqv += .6; }
          if (pet.gy > maxY()) { pet.fy -= pet.gy - maxY(); pet.gy = maxY(); pet.gvy = -Math.abs(pet.gvy) * .55; pet.sqv += .6; }
        }
        if (pet.x < minX()) { pet.x = minX(); pet.vx = Math.abs(pet.vx) * .55; pet.sqv += .6; }
        if (pet.x > maxX()) { pet.x = maxX(); pet.vx = -Math.abs(pet.vx) * .55; pet.sqv += .6; }
        if (pet.fy - above() < 0 && pet.vy < 0) { pet.fy = above(); pet.vy = Math.abs(pet.vy) * .3; }
        if (!freeGround && windowPlay) {
          const dims = bodyDims();
          const world = windowWorld();
          if (pet.airKind === 'throw') {
            const hit = findBlockingWall({
              prevX,
              nextX: pet.x,
              fy: pet.fy,
              surface: null,
              walls: world.walls,
              body: dims,
              mode: 'air',
              now: T,
              cooldowns: wallCooldowns,
            });
            if (hit) {
              setWallCooldown(hit.key, T + WALL_COOLDOWN_SEC);
              pet.x = clamp(hit.stopX, minX(), maxX());
              const impactX = Math.abs(pet.vx);
              pet.vx = -pet.vx * .55;
              pet.sqv += clamp(impactX * .0022, .8, 2.8);
              play('land', 'move', impactX > 500);
              if (impactX > 520) pet.wallHit = true;
            }
          }
          if (pet.vy > 0 && ignoreLedgeWinId !== IGNORE_ALL_LEDGES) {
            const landed = findLandingLedge(prevFy, pet.fy, pet.x, world.ledges, dims, ignoreLedgeWinId);
            if (landed) {
              surface = landed;
              pet.gy = landed.y;
              land();
              break;
            }
          }
        }
        sqT = -Math.min(.12, Math.abs(pet.vy) / 6000);
        tiltT = clamp(pet.vx * .025, -30, 30);
        tk = 70; tc = 8;
        if (pet.fy >= pet.gy && pet.vy > 0) { surface = null; land(); }
        break;
      }
      case 'land': {
        sitT = .35 * (1 - smooth(clamp(mt / .35, 0, 1)));
        lookT = [2, 2];
        if (mt > .4) setMode('idle');
        break;
      }
      case 'dizzy': {
        sitT = mt < 2.6 ? 1 : 0;
        if (mt < 2.4 && T > pet.sfxAt) { play('chirps', 'move'); pet.sfxAt = T + .9; }
        if (mt >= 2.4 && !pet.cue) { pet.cue = 1; play('shake', 'move'); }
        if (mt < 2.4) tiltT = 8 * Math.sin(T * 4.5) * Math.min(1, mt * 2);
        else if (mt < 3) { const k = (mt - 2.4) / .6; tiltT = 12 * Math.sin(mt * 34) * (1 - k); }
        else { setMode('idle'); pet.sqv -= 1; pet.nextAt = T + rnd(1.5, 3); }
        break;
      }
      case 'dance': {
        // a little two-step on the spot: the feet take turns, the body sways with them, notes float up
        strideT = 5; liftT = 10; bobT = 3;
        pet.phase += Math.PI * 2 * 1.1 * dt;
        tiltT = 7 * Math.sin(pet.phase);
        lookT = [3, -2];
        const half = Math.floor(pet.phase / Math.PI);
        if (half !== pet.lastHalf) play('step', 'move', false, half & 1);
        pet.lastHalf = half;
        if (T > pet.noteAt) { emit('note', toStage(A.z[0], A.z[1] + pet.low), { vx: pet.facing * rnd(10, 30), vy: -34, life: 1.8 }); pet.noteAt = T + .6; }
        if (mt > pet.dur) { setMode('idle'); pet.nextAt = T + rnd(1.5, 3); }
        break;
      }
      case 'drag': {
        pet.dx = lerp(pet.dx, pointer.x, ease(28, dt));
        pet.dy = lerp(pet.dy, pointer.y, ease(28, dt));
        tiltT = clamp(pointer.vx * .035, -40, 40); tk = 90; tc = 5;
        if (Math.abs(pointer.vx) > 500 && T > pet.sfxAt) { play('squeak', 'touch'); pet.sfxAt = T + rnd(.4, .7); }
        break;
      }
    }

    // short gestures layered over whatever the body is doing
    // (a figure that lists a gesture in `figure.gestures` draws it itself, from the frame's `gesture`)
    if (pet.pulse) {
      const k = (T - pet.pulse.t0) / pet.pulse.dur;
      if (k >= 1) pet.pulse = null;
      else if (custom?.gestures?.includes(pet.pulse.kind)) { /* the figure's own */ }
      else if (pet.pulse.kind === 'nod') leanT += 9 * Math.abs(Math.sin(k * Math.PI * 2));
      else if (pet.pulse.kind === 'shake') tiltT += 10 * Math.sin(k * Math.PI * 6) * (1 - k);
      else if (pet.pulse.kind === 'wave') tiltT += 6 * Math.sin(k * Math.PI * 6) * Math.sin(k * Math.PI);
      else if (pet.pulse.kind === 'bow') leanT += 16 * envelope(k, .25, .7);
      else if (pet.pulse.kind === 'flap') { tiltT += 7 * Math.sin(k * Math.PI * 8) * (1 - k); sqT -= .06 * Math.abs(Math.sin(k * Math.PI * 8)) * (1 - k); }
      else if (pet.pulse.kind === 'spin' && k > .5 && !pet.pulse.flipped) { pet.pulse.flipped = true; pet.facing *= -1; }
      else if (pet.pulse.kind === 'spin' && k < .5 && !pet.pulse.first) { pet.pulse.first = true; pet.facing *= -1; pet.sqv -= 1; }
    }

    const fname = faceName(), fc = faceDef(fname).f(T, pet);
    // while the page shows the thought in its status bubble, the face keeps the eyes without a second thought trail
    if (pet.thinking && pet.thoughtShown && fname === 'thinking') fc.think = false;
    if (fc.lookLock || pet.mode === 'sleep' || pet.mode === 'drag') lookT = [0, 0];
    else if (fc.lookAt) lookT = fc.lookAt;

    // eye shape changes hide under a quick blink; same-shape changes (ring size) ease
    const sig = fc.eyes.map(e => e.shape).join();
    if (sig !== pet.eyeSig) {
      if (pet.eyeCur) { pet.eyePrev = pet.eyeCur; pet.swapAge = 0; }
      pet.eyeSig = sig;
      fc.eyes.forEach((e, i) => { pet.eyeDims[i] = [e.rx ?? 16, e.ry ?? 16, e.dx || 0, e.dy || 0]; });
    }
    pet.swapAge += dt;
    pet.eyeCur = fc.eyes.map((e, i) => {
      if (e.shape !== 'ring' && e.shape !== 'lid') return e;
      const d = pet.eyeDims[i], tgt = [e.rx ?? 16, e.ry ?? 16, e.dx || 0, e.dy || 0];
      for (let j = 0; j < 4; j++) d[j] = lerp(d[j], tgt[j], ease(16, dt));
      return { ...e, rx: d[0], ry: d[1], dx: d[2], dy: d[3] };
    });
    pet.blushK = lerp(pet.blushK, fc.blush || 0, ease(6, dt));

    // springs & easing
    pet.sqv += ((sqT - pet.sq) * 280 - pet.sqv * 14) * dt;
    pet.sq = clamp(pet.sq + pet.sqv * dt, -.35, .45);
    pet.tiltV += ((tiltT - pet.tilt) * tk - pet.tiltV * tc) * dt;
    pet.tilt += pet.tiltV * dt;
    pet.lean = lerp(pet.lean, leanT, ease(7, dt));
    pet.sitK = lerp(pet.sitK, sitT, ease(m === 'land' ? 18 : 6, dt));
    pet.drowse = lerp(pet.drowse, drowseT, ease(m === 'sleep' ? 1.5 : m === 'sit' ? 4 : 6, dt));
    pet.stretch = lerp(pet.stretch, m === 'drag' ? 1 : 0, ease(8, dt));
    pet.stride = lerp(pet.stride, strideT, ease(10, dt));
    pet.lift = lerp(pet.lift, liftT, ease(10, dt));
    pet.bob = lerp(pet.bob, bobT, ease(10, dt));
    pet.look[0] = lerp(pet.look[0], lookT[0], ease(9, dt));
    pet.look[1] = lerp(pet.look[1], lookT[1], ease(9, dt));
    pet.gap[0] = lerp(pet.gap[0], fc.gap[0], ease(8, dt));
    pet.gap[1] = lerp(pet.gap[1], fc.gap[1], ease(8, dt));
    // turning reads as a quick card flip rather than a mirror snap
    pet.faceVis = lerp(pet.faceVis, pet.facing, ease(15, dt));
    if (m !== 'walk' && m !== 'run' && m !== 'dance') pet.phase = lerp(pet.phase, Math.round(pet.phase / Math.PI) * Math.PI, ease(6, dt));
    pointer.vx *= Math.exp(-dt * 6);

    // secondary motion for ears/antenna/scarf: lags behind horizontal movement
    const AX = pet.mode === 'drag' ? pet.dx : pet.x;
    if (pet.prevA != null) pet.velX = lerp(pet.velX, (AX - pet.prevA) / dt, .25);
    // lerp keeps a NaN or an infinity for good, and the swing with it: a figure's warps that read the swing then
    // draw nothing. Start the speed over and say what it came from.
    if (!Number.isFinite(pet.velX)) {
      if (!velXBad) console.warn(`[pet] 横向速度不是有限数,已归零:velX=${pet.velX} x=${AX} 上一帧x=${pet.prevA} dt=${dt} 模式=${m}`);
      velXBad = true;
      pet.velX = 0;
    } else velXBad = false;
    pet.prevA = AX;
    // dancing stays put but rocks: the rock swings what hangs off the body (ears, hair, skirt), as moving does
    const swingT = clamp(-(pet.velX * .06 + (m === 'dance' ? pet.tiltV * .22 : 0)) * Math.sign(pet.faceVis || 1), -28, 28);
    pet.swingV += ((swingT - pet.swing) * 110 - pet.swingV * 7) * dt;
    pet.swing = clamp(pet.swing + pet.swingV * dt, -40, 40);

    pet.low = pet.sitK * 29 + pet.bob * Math.abs(Math.sin(pet.phase));
    pet.feet.forEach((ft, i) => {
      const hx = HIPS[i][0], hy = HIPS[i][1] + pet.low;
      let tx, ty;
      if (m === 'drag') { tx = hx + 7 * Math.sin(T * 11 + i * 2.2); ty = hy + 36; }
      else if (m === 'air') { tx = hx + (i ? 9 : -9); ty = hy + 33; }
      else {
        const ph = pet.phase + i * Math.PI;
        const sx = hx + pet.stride * Math.sin(ph), sy = FOOT_Y - pet.lift * Math.max(0, Math.cos(ph));
        tx = lerp(sx, hx + 26, pet.sitK); ty = lerp(sy, FOOT_Y, pet.sitK);
      }
      const r = m === 'drag' || m === 'air' ? 14 : 40;
      ft[0] = lerp(ft[0], tx, ease(r, dt)); ft[1] = lerp(ft[1], ty, ease(r, dt));
    });

    if (fc.emit && T > pet.emitAt) {
      if (fc.emit === 'heart') { emitHeart(); pet.emitAt = T + .45; }
      if (fc.emit === 'z') { emit('z', toStage(A.z[0], A.z[1] + pet.low), { vx: pet.facing * 16, vy: -26, life: 2.4 }); pet.emitAt = T + 1.3; play('snore', 'snore', pet.modeT); }
      if (fc.emit === 'tear') { emit('drop', toStage(A.tear[0] + pet.look[0], A.tear[1] + pet.low), { vx: pet.facing * rnd(10, 30), vy: -20, life: 3 }); pet.emitAt = T + .8; }
      if (fc.emit === 'tears') {
        // both eyes cry, taking turns; a figure that names only its one tear spot cries from there
        const eyes = A.tears ?? [A.tear], [ex, ey] = eyes[pet.tearN++ % eyes.length];
        emit('drop', toStage(ex + pet.look[0] + rnd(-6, 6), ey + pet.low), { vx: pet.facing * rnd(-20, 50), vy: rnd(-60, -20), life: 3 }); pet.emitAt = T + .22;
      }
    }
    strokeAcc *= Math.exp(-dt * 1.5);
    petCool -= dt;

    for (let i = P.length - 1; i >= 0; i--) {
      const p = P[i];
      p.age += dt; p.x += p.vx * dt; p.y += p.vy * dt;
      if (p.type === 'drop') { p.vy += 900 * dt; if (p.y > groundY()) p.age = p.life; }
      if (p.type === 'dust') p.vx *= Math.exp(-dt * 4);
      if (p.age >= p.life) P.splice(i, 1);
    }
    pet.talkK *= Math.exp(-dt * 12);
    pet._fc = fc; pet._fname = fname;
  }

  function land() {
    const impact = pet.vy, kind = pet.airKind, hitWall = pet.wallHit;
    pet.fy = pet.gy; pet.vy = 0; pet.vx = 0; pet.gvy = 0; pet.wallHit = false; ignoreLedgeWinId = null;
    pet.sqv += clamp(impact * .0024, .8, 4.5);
    play('land', 'move', kind !== 'jump' && (impact > 1000 || hitWall));
    dustAt(128, impact > 900 ? 7 : 3, 70);
    if (kind === 'throw' && (impact > 1000 || hitWall)) { setMode('dizzy'); onEvent('touch', { kind: 'crash' }); return; }
    if (pendingWalk) {
      const pw = pendingWalk;
      pendingWalk = null;
      if (pw.finishOnLand || Math.hypot(walkEnd(pw.target) - pet.x, walkTarget(pw.targetY) - pet.gy) < 2) {
        setMode('land');
        onEvent('arrived', { walkId: pw.walkId, ...at() });
      } else {
        setMode(pw.run ? 'run' : 'walk', { target: pw.target, targetY: pw.targetY, walkId: pw.walkId });
      }
      return;
    }
    setMode('land');
    if (kind === 'throw') { autoExpr = false; pet.expr = 'surprised'; pet.exprUntil = T + .9; pet.nextAt = T + 2; }
    else if (kind === 'drop') { autoExpr = false; pet.expr = 'happy'; pet.exprUntil = T + 1.6; pet.nextAt = T + 2.6; }
    else pet.nextAt = T + rnd(.8, 2);
  }

  /** What render last wrote into the group's transform, the shadow and the particles; the same value is not written again. */
  const drawn = { xf: '', shadow: '', fx: '' };
  /**
   * Places the body for this frame (`pet.xf`, which `layout` and the hit tests read) and, unless `draw` is false,
   * draws it: the figure into `petG`, the shadow and the particles.
   */
  function render(draw = true) {
    const fc = pet._fc || FACES.neutral.f(0), fname = pet._fname || 'neutral';
    const drag = pet.mode === 'drag';
    const br = Math.sin(T * (pet.mode === 'sleep' ? 1.7 : 2.4));
    const own = !!custom?.drawsPose;
    const sx = own ? 1 : (1 + pet.sq * .7) * (1 - .05 * pet.stretch) * (1 - .009 * br);
    const sy = own ? 1 : (1 - pet.sq) * (1 + .09 * pet.stretch) * (1 + .016 * br);
    const ax = 128, ay = drag ? SCRUFF_Y : 256;
    let AX = drag ? pet.dx : pet.x, AY = drag ? pet.dy : pet.fy;
    if (!own && fc.shake) AX += Math.sin(T * 60) * 1.4;
    else if (!own && pet.pulse?.kind === 'shiver') AX += Math.sin(T * 75) * 1.1 * envelope((T - pet.pulse.t0) / pet.pulse.dur, .08, .85);
    // a figure may keep tilt and lean off the whole group and bend its own parts instead
    const kx = S * (own ? 1 : pet.faceVis) * sx, ky = S * sy, lean = pet.lean * pet.faceVis;
    const rot = custom?.groupTilt ? custom.groupTilt(pet.mode, pet.tilt, lean) : own ? 0 : pet.tilt + lean;
    pet.xf = { AX, AY, ax, ay, kx, ky, rot };
    if (drag) {
      // a held body comes down to the floor and no lower, wherever it hangs from and however it is turned
      const held = stageBox(bodyBox()), over = held.y + held.h - floorY;
      if (over > 0) { AY -= over; pet.dy -= over; pet.xf.AY = AY; }
    }
    const extent = figureExtent();
    if (!drag && extent && Math.min(...sideReach(extent)) < DEFAULT_HALF_WIDTH) {
      // A figure narrow on either side can travel closer to that edge. Fit its transformed outline in the stage.
      const box = stageBox(extent);
      const inset = Math.min(EDGE_INSET, (W - box.w) / 2);
      AX += clamp(0, inset - box.x, W - inset - box.x - box.w);
      pet.xf.AX = AX;
    }
    if (!draw) return fname;
    const place = () => {
      const xf = `translate(${f(AX)} ${f(AY)}) rotate(${f(rot)}) scale(${kx.toFixed(4)} ${ky.toFixed(4)}) translate(${-ax} ${-ay})`;
      if (xf !== drawn.xf) { petG.setAttribute('transform', xf); drawn.xf = xf; }
    };
    // before the figure draws: it may read where it is on the screen
    place();

    const legs = pet.feet.map((ft, i) => [HIPS[i][0], HIPS[i][1] + pet.low, ft[0], ft[1]]);
    // drowsy blinks are slower
    const bd = .16 + .3 * pet.drowse, blink = pet.blinkAge < bd ? Math.sin(Math.PI * pet.blinkAge / bd) : 0;
    let eyes = pet.eyeCur || fc.eyes, eyeClose = 0;
    if (pet.swapAge < .07 && pet.eyePrev) { eyes = pet.eyePrev; eyeClose = pet.swapAge / .07; }
    else if (pet.swapAge < .16) eyeClose = 1 - (pet.swapAge - .07) / .09;
    const face = { ...fc, eyes, gap: pet.gap.map(g => Math.min(64, g + pet.talkK * 12)), blush: pet.blushK };
    const gesture = pet.pulse ? { kind: pet.pulse.kind, k: clamp((T - pet.pulse.t0) / pet.pulse.dur, 0, 1) } : null;
    custom.draw(petG, face, {
      look: pet.look, legs, low: pet.low, t: T, blink, eyeClose, acc: skin, swing: pet.swing,
      face: fname, mode: pet.mode, modeT: pet.modeT, talk: pet.talkK, status: pet.status, drowse: pet.drowse, sit: pet.sitK, facing: pet.faceVis, tilt: pet.tilt, lean, groupRot: rot, gesture,
    });

    if (custom.outline) {
      // what was drawn this frame stays on the stage, its bottom on the floor: the drawing moves, the body stays where it is
      const box = stageBox(custom.outline);
      const insetX = Math.min(EDGE_INSET, (W - box.w) / 2), top = Math.min(EDGE_INSET, floorY - box.h);
      AX += clamp(0, insetX - box.x, W - insetX - box.x - box.w);
      AY += clamp(0, top - box.y, floorY - box.y - box.h);
      pet.xf.AX = AX; pet.xf.AY = AY;
      // in the same frame, so the drawing never shows where it left the stage
      place();
    }

    const footY = drag ? pet.dy + (256 - SCRUFF_Y) * S * 1.09 : pet.fy;
    // a free body held up casts its shadow just under it, there being no floor below it to fall to
    const shadowY = freeGround && drag ? footY + 40 * S : groundY();
    const k = clamp(1 - (shadowY - footY) / 420, .3, 1);
    const shadow = [f(AX), f(shadowY - 2), f(72 * S * k * (1 + pet.sq * .5)), f(10 * S * k + 1), f(k)];
    if (shadow.join() !== drawn.shadow) {
      ['cx', 'cy', 'rx', 'ry', 'opacity'].forEach((name, i) => shadowEl.setAttribute(name, shadow[i]));
      drawn.shadow = shadow.join();
    }

    let s = '';
    const sc = S / .48;
    // sleep z's take the eye colour, or the figure's own colour for them
    const zPaint = custom?.colors?.z ? `stroke="${custom.colors.z}"` : 'class="eye"';
    for (const p of P) {
      const a = p.age / p.life;
      if (p.type === 'z') {
        const op = a < .15 ? a / .15 : 1 - (a - .15) / .85, z = (.7 + .9 * a) * sc;
        s += `<path ${zPaint} fill="none" stroke-width="${f(3 / z)}" stroke-linecap="round" stroke-linejoin="round" opacity="${f(op)}" transform="translate(${f(p.x + Math.sin(p.age * 2.5) * 6)} ${f(p.y)}) scale(${f(z)})" d="M-6 -7H6L-6 7H6"/>`;
      } else if (p.type === 'heart') {
        s += `<path class="p-heart" fill="none" stroke-width="5" stroke-linejoin="round" opacity="${f(1 - a * a)}" transform="translate(${f(p.x + Math.sin(p.age * 4) * 5)} ${f(p.y)}) scale(${f((.45 + .35 * a) * sc)})" d="${heartD(0, 0, 1)}"/>`;
      } else if (p.type === 'dust') {
        s += `<circle class="p-dust" fill="none" stroke-width="2" cx="${f(p.x)}" cy="${f(p.y)}" r="${f((3 + 8 * a) * sc)}" opacity="${f(.7 * (1 - a))}"/>`;
      } else if (p.type === 'note') {
        const op = a < .15 ? a / .15 : 1 - (a - .15) / .85, z = (.8 + .4 * a) * sc;
        s += `<g opacity="${f(op)}" transform="translate(${f(p.x + Math.sin(p.age * 3) * 8)} ${f(p.y)}) scale(${f(z)})"><path ${zPaint} fill="none" stroke-width="2.4" stroke-linecap="round" d="M3 4V-9L9 -6"/><circle ${zPaint} fill="none" stroke-width="3.6" cx="0" cy="4.5" r="1.8"/></g>`;
      } else if (p.type === 'drop') {
        s += `<path class="tearf" transform="translate(${f(p.x)} ${f(p.y)}) scale(${f(.9 * sc)})" d="${DROP}"/>`;
      }
    }
    if (s !== drawn.fx) { fxG.innerHTML = s; drawn.fx = s; }
    return fname;
  }

  /* pointer: stage-pixel coordinates; `p.t` is when it happened (ms), else now */
  const now = (p) => p?.t ?? performance.now();
  function velocity() {
    const s = pointer.samples;
    if (s.length < 2) return { x: 0, y: 0 };
    const a = s[0], b = s[s.length - 1], dt = Math.max(.016, (b.t - a.t) / 1000);
    return { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt };
  }
  /** Picks the body up by the scruff; it then follows the pointer until let go of. */
  function grab() {
    const scruff = toStage(128, SCRUFF_Y);
    surface = null;
    ignoreLedgeWinId = null;
    if (!freeGround) pet.gy = floorY;
    pet.expr = null; autoExpr = false;
    setMode('drag', { dx: scruff.x, dy: scruff.y });
    play('grab', 'touch');
    pet.sqv -= 1.2; pet.tiltV = 0;
    onEvent('touch', { kind: 'grab' });
  }
  function pointerDown(p) {
    Object.assign(pointer, { x: p.x, y: p.y, inside: true });
    if (!hitPet(p)) return false;
    press = { x: p.x, y: p.y, t: now(p) };
    pointer.samples = [{ t: now(p), x: p.x, y: p.y }];
    // caught while falling or flying: held at once, since the body would fall on while the pointer moved the drag threshold
    if (pet.mode === 'air') grab();
    return true;
  }
  /** Returns the cursor the stage should show. */
  function pointerMove(p) {
    const t = now(p);
    const ddx = p.x - pointer.x, ddy = p.y - pointer.y;
    Object.assign(pointer, { x: p.x, y: p.y, inside: true });
    pointer.samples.push({ t, x: p.x, y: p.y });
    while (pointer.samples.length > 2 && t - pointer.samples[0].t > 110) pointer.samples.shift();
    pointer.vx = lerp(pointer.vx, velocity().x, .35);

    if (press && pet.mode !== 'drag' && Math.hypot(p.x - press.x, p.y - press.y) > 6) grab();
    if (press) return (pet.cursor = 'grabbing');
    const over = hitPet(p);
    if (over && ['idle', 'look', 'sit', 'sleep'].includes(pet.mode)) {
      strokeAcc += Math.hypot(ddx, ddy);
      if (strokeAcc > 320 && petCool <= 0) {
        strokeAcc = 0; petCool = 2.5;
        play('purr', 'touch');
        if (pet.mode === 'sleep') emitHeart();
        else setExpr(Math.random() < .5 ? 'love' : 'shy');
        onEvent('touch', { kind: 'pet', asleep: pet.mode === 'sleep' });
      }
    }
    return (pet.cursor = over ? 'grab' : '');
  }
  /** Lets go of the body; a `cancelled` press (the system took the pointer) is no tap. */
  function pointerUp(p, cancelled = false) {
    pet.cursor = '';
    if (!press) return;
    if (pet.mode === 'drag') {
      // hand over from the scruff anchor to the feet anchor without a visual jump
      const foot = toStage(128, 256);
      const v = velocity();
      pet.x = clamp(foot.x, minX(), maxX());
      const speed = Math.hypot(v.x, v.y);
      if (freeGround) {
        // set down where it was let go of, its box's bottom where it was held; a throw tosses it on across the stage, higher the faster it went
        const held = stageBox(bodyBox()), low = held.y + held.h - under();
        pet.gy = clampY(low); pet.fy = Math.min(pet.gy, foot.y);
        pet.vx = clamp(v.x, -1800, 1800); pet.gvy = clamp(v.y, -1800, 1800) * .6; pet.vy = -Math.min(1400, speed * .6);
      } else {
        surface = null;
        ignoreLedgeWinId = null;
        pet.gy = floorY;
        pet.fy = Math.min(floorY, foot.y);
        pet.vx = clamp(v.x, -1800, 1800); pet.vy = clamp(v.y, -1800, 1400);
      }
      pet.airKind = 'throw';
      pet.wallHit = false;
      if (speed > 700) play('whoosh', 'move');
      setMode('air');
      onEvent('touch', speed > 700 ? { kind: 'throw', x: Math.round(pet.x) } : { kind: 'drop', ...at() });
    } else if (!cancelled && now(p) - press.t < 400) {
      if (custom?.poke) {
        const asleep = pet.mode === 'sleep';
        if (asleep || pet.mode === 'sit') setMode('wake', { startle: false });
        const said = custom.poke(fromStage(p));
        const part = typeof said?.part === 'string' ? said.part : undefined;
        onEvent('touch', { kind: 'poke', ...(part && { part }), ...(asleep && { woke: true }) });
        press = null;
        return;
      }
      if (pet.mode === 'sleep' || pet.mode === 'sit') {
        const wasAsleep = pet.mode === 'sleep';
        setMode('wake', { startle: true }); pet.sqv -= 2.2; pet.nextAt = T + 2.4;
        play('surprised', 'face');
        onEvent('touch', { kind: 'poke', woke: wasAsleep });
      } else if (pet.mode !== 'dizzy') {
        play('poke', 'touch');
        const r = ['happy', 'wink', 'surprised', 'love', 'angry'][Math.floor(Math.random() * 5)];
        setExpr(r);
        if (Math.random() < .5 && pet.mode === 'idle') setMode('crouch', { jumpV: 480, jumpVx: 0 });
        onEvent('touch', { kind: 'poke' });
      }
    }
    press = null;
  }
  /**
   * Ends a drag with the body dropped from under stage point `p` with no throw: the pointer was let
   * go of on another display and the stage now covers that one. Call after `resize()` has taken the
   * new size.
   */
  function dropAt(p) {
    press = null;
    if (pet.mode !== 'drag') return;
    Object.assign(pointer, { x: p.x, y: p.y, vx: 0, samples: [] });
    pet.x = clamp(p.x, minX(), maxX());
    pet.fy = Math.min(freeGround ? maxY() : floorY, p.y + (256 - SCRUFF_Y) * S);
    if (freeGround) pet.gy = clampY(pet.fy);
    else { surface = null; ignoreLedgeWinId = null; pet.gy = floorY; }
    pet.vx = 0; pet.vy = 0; pet.gvy = 0; pet.wallHit = false;
    if (freeGround && custom?.holdsAltitude) setMode('idle');
    else { pet.airKind = 'drop'; setMode('air'); }
    onEvent('touch', { kind: 'drop', ...at() });
  }
  /**
   * Keeps a held body under the pointer when the stage moved to another display mid-drag: every
   * point on screen now sits (dx, dy) stage pixels from where it was.
   */
  function shiftDrag(dx, dy) {
    if (pet.mode !== 'drag') return;
    pet.dx += dx; pet.dy += dy; pet.x += dx;
    pointer.x += dx; pointer.y += dy;
    for (const s of pointer.samples) { s.x += dx; s.y += dy; }
    if (press) { press.x += dx; press.y += dy; }
  }
  function pointerLeave() { if (!press) pointer.inside = false; }

  /** Head top in stage pixels, for placing a speech bubble. */
  const anchor = () => toStage(A.bubble[0], A.bubble[1] + pet.low);

  /**
   * Where the body is and what it is doing, in stage pixels, for the page around it: its box and hit
   * circles, the bubble's spot, the point the hover buttons sit beside (`side`, with `reachLeft` and `reachRight`
   * from where the body stands to its edge on each side, and `reach`, the wider of the two), and the cursor to show.
   */
  function layout() {
    const extent = figureExtent();
    const box = boxAround(stageBox(extent ?? EXTENT), custom?.outline && stageBox(custom.outline));
    const side = toStage(128, 128 + pet.low);
    const half = halfWidth(extent), [left, right] = sideReach(extent);
    // a narrow figure's drawing may be moved in from an edge: its box then reaches further on one side
    const narrow = half < DEFAULT_HALF_WIDTH && pet.mode !== 'drag';
    const reachLeft = narrow ? Math.max(left * S, pet.x - box.x) : left * S;
    const reachRight = narrow ? Math.max(right * S, box.x + box.w - pet.x) : right * S;
    const reach = narrow ? Math.max(half * S, reachLeft, reachRight) : half * S;
    return {
      x: pet.x, ...(freeGround ? { y: pet.gy } : {}), onWindow: !!surface, facing: pet.facing, mode: pet.mode, busy: busy(), pressing: !!press, cursor: pet.cursor,
      moving: !!press || MOVING_MODES.has(pet.mode) || !!pet.pulse || Math.abs(pet.faceVis - pet.facing) > .05 || T < surfaceFollowUntil,
      box, hit: hits(), bubble: anchor(), ...(custom?.anchors?.head && { head: toStage(...custom.anchors.head) }), side: { x: side.x, y: side.y, reach, reachLeft, reachRight },
    };
  }

  resize();
  custom?.setSkin?.(skin);
  return {
    pet, step, render, resize, act, setExpr, doWord, walkTo, stopWalk, jumpToActiveWindow, jumpToFloor, toStage, hitPet, busy, layout,
    pointerDown, pointerMove, pointerUp, pointerLeave, dropAt, shiftDrag,
    get pressing() { return !!press; },
    /** Pressed, carried, airborne, walking, running, dancing, turning round, or in a short gesture (nod, wave, bow…): motion that frames far apart show as jumps. */
    get moving() {
      return !!press || MOVING_MODES.has(pet.mode) || !!pet.pulse || Math.abs(pet.faceVis - pet.facing) > .05 || T < surfaceFollowUntil;
    },
    get time() { return T; },
    /** The stage, where the body's middle may stand as it faces now (`minX`, `maxX`), and the highest and lowest ground lines of a free body (`minY`, `maxY`). */
    get bounds() { return { W, H, floorY, S, minX: minX(), maxX: maxX(), minY: minY(), maxY: maxY() }; },
    /** Where the walk under way ends as the body is now: its target in reach of the stage edges. */
    travelTarget: () => ({ x: walkEnd(pet.target), y: walkTarget(pet.targetY) }),
    /** Where a walk to the left ends at the farthest (`minX`), and one to the right (`maxX`). */
    get walkBounds() { return { minX: minX(-1), maxX: maxX(1) }; },
    /** A free body stands anywhere on the stage (`opts.ground`). */
    freeGround,
    setSkin(s) {
      const nextKey = JSON.stringify(s || null);
      skin = s;
      cachedDesk = null;
      if (nextKey !== skinKey) {
        skinKey = nextKey;
        idleWordCooldowns.clear();
        nextIdleActionAt = 0;
      }
      custom?.setSkin?.(s);
    },
    /** Swaps the body's drawing (see `opts.figure`). */
    setFigure(fig) {
      if (fig === custom) return;
      // a swapped-out figure may hold a WebGL context; release it now instead of waiting for GC
      custom?.dispose?.();
      custom = fig;
      cachedDesk = null;
      custom.setSkin?.(skin);
      A = anchors();
      petG.textContent = '';
      render();
    },
    get figure() { return custom; },
    get skin() { return skin; },
    setRoam(r) { roam = r; if (r !== 'off') pet.nextAt = T + 1; },
    get roam() { return roam; },
    setRoamBehaviors(cfg) {
      const next = cfg && typeof cfg === 'object' && !Array.isArray(cfg)
        ? normRoamBehaviors(cfg, roamBehaviors)
        : roamBehaviors;
      roamBehaviors = next;
      if (autoMode) {
        const cancelToIdle = () => { setMode('idle'); pet.nextAt = Math.max(pet.nextAt, T + rnd(1, 2)); };
        if (!next.sleep && pet.mode === 'sit') pet.willSleep = false;
        if ((!next.sleep || !next.sit) && pet.mode === 'sleep') setMode('wake', { startle: false });
        else if (!next.sit && pet.mode === 'sit') cancelToIdle();
        else if (!next.look && pet.mode === 'look') cancelToIdle();
        else if (!next.walk && pet.mode === 'walk') { pet.speed = 0; cancelToIdle(); }
        else if (!next.run && pet.mode === 'run') { pet.speed = 0; cancelToIdle(); }
      }
      if (autoExpr && pet.expr && next[pet.expr] === false) {
        pet.expr = null;
        pet.exprUntil = 0;
        autoExpr = false;
        pet.nextAt = Math.max(pet.nextAt, T + rnd(1, 2));
      }
    },
    get roamBehaviors() { return { ...roamBehaviors }; },
    setWindowPlay(on) {
      const next = !!on;
      if (next === windowPlay) return;
      windowPlay = next;
      cachedDesk = null;
      if (!windowPlay && surface && pet.mode !== 'drag') dropFromSurface('drop', 0, 0);
    },
    get windowPlay() { return windowPlay; },
    setIdleActions(cfg) {
      const prev = idleActions;
      const next = cfg && typeof cfg === 'object' && !Array.isArray(cfg)
        ? normIdleActions(cfg, prev)
        : prev;
      idleActions = next;
      if (next.cooldownScale < prev.cooldownScale || next.minIntervalSec < prev.minIntervalSec || (!prev.enabled && next.enabled)) {
        idleWordCooldowns.clear();
        nextIdleActionAt = 0;
      }
    },
    get idleActions() { return { ...idleActions }; },
    resetIdleActions() { idleWordCooldowns.clear(); nextIdleActionAt = 0; },
    get onWindow() { return !!surface; },
    /** Outside orders keep free roaming quiet for `seconds`. */
    holdRoam(seconds) { hold = Math.max(hold, T + seconds); },
    talk() { pet.talkK = 1; },
    setListening(on) { pet.listening = on; if (on && (pet.mode === 'walk' || pet.mode === 'run')) setMode('idle'); },
    setThinking(on) { pet.thinking = on; },
    /** What the bot is busy with as the page's status bubble names it (`kind`), or null; the figure reads it from `frame.status`. */
    setStatus(kind) { pet.status = typeof kind === 'string' ? kind : null; },
    /** The page shows the bot's thinking in a bubble of its own. */
    setThoughtShown(on) { pet.thoughtShown = on; },
    anchor,
    emitHeart,
  };
}

/* ---------- the body a pack hands the figure frame ---------- */
/** Colours of what the kit draws itself (shadow, particles; z's take the `eye` class without a figure colour). */
const KIT_CSS = `
:root{--shadow:rgba(27,22,38,.12);--tear:#5AAEF0;--heart:#F0567A;--dust:#A39DB0;--skin-eye:#00A870}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--shadow:rgba(0,0,0,.32);--tear:#6BBDF7;--heart:#FF6F93;--dust:#5B6472;--skin-eye:#2FD59B}}
:root[data-theme="dark"]{--shadow:rgba(0,0,0,.32);--tear:#6BBDF7;--heart:#FF6F93;--dust:#5B6472;--skin-eye:#2FD59B}
.shadow{fill:var(--shadow)} .tearf{fill:var(--tear)} .p-heart{stroke:var(--heart)} .p-dust{stroke:var(--dust)} .eye{stroke:var(--skin-eye)}
svg.kit{position:absolute;inset:0;width:100%;height:100%;display:block;overflow:visible}
`;
const SVGNS = 'http://www.w3.org/2000/svg';

/**
 * The body contract (api 2, web/figure-frame.js) on top of `createPet`: what a pack's factory returns.
 * `host` is what the frame gives the factory: `root` (the element to draw in), `bounds()`, `emit(kind, detail)`
 * for what happens to the body, `sound(name, kind, ...args)` for what it wants heard, and `start` ({ x, y, facing,
 * enter, skin }: where it stands (`y`, its ground line, only for a free body that stood off the floor), or enter
 * 'drop' to fall in from above, and the skin to wear). `opts` are createPet's, with `figure` required; `opts.css` is
 * more style for the frame's document (a figure's own classes) and `opts.skinCss(skin)` the style that follows the skin.
 * `opts.moves` answers the pack's own targets (its manifest's `moves`): `{ id: (params, bounds) => ({ x, y? }) | null }`
 * gives the stage point to walk to for those params (bounds as `bounds()` gives them, with `minX` and `maxX` where a
 * walk to the left and to the right ends at the farthest, and `minY` and `maxY`);
 * null, or a target it does not name, answers the move `busy`.
 *
 * The body takes these calls from the page: step(dt, draw), layout(), do(word), walk(x, run, id), stopWalk(id), pointer(type, p),
 * drop(p), shift(dx, dy), place(x, facing, y), move(args, id), set({ roam, hold, dialogOpen, still, listening, thinking, thoughtShown, status, skin, theme }),
 * cue(kind), talk(), setScheme(id, o), dispose(); `words` lists every word its do() knows.
 */
export function createBody(host, opts) {
  const doc = host.root.ownerDocument;
  const style = doc.createElement('style');
  style.textContent = KIT_CSS + (opts.css ?? '');
  doc.head.appendChild(style);
  const svg = doc.createElementNS(SVGNS, 'svg');
  svg.setAttribute('class', 'kit');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = '<ellipse class="shadow" cx="0" cy="0" rx="0" ry="0"/><g></g><g></g>';
  host.root.appendChild(svg);
  const [shadowEl, petG, fxG] = svg.children;
  const skinStyle = doc.createElement('style');
  doc.head.appendChild(skinStyle);
  const start = host.start ?? {};
  if (opts.skinCss && start.skin) skinStyle.textContent = opts.skinCss(start.skin);
  let dialogOpen = false, still = false, motionLevel = 'system';
  let lastScheme = start.skin?.scheme ?? null;
  const ctl = createPet({ petG, shadowEl, fxG }, {
    ...opts,
    skin: start.skin ?? null, startX: start.x, startFacing: start.facing, startY: start.y, enter: start.enter,
    bounds: host.bounds,
    onEvent: host.emit,
    sfx: { play: host.sound },
    dialogOpen: () => dialogOpen,
    still: () => still,
    isLowMotion: () => motionLevel === 'low' || (motionLevel === 'system' && typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches),
  });
  return {
    step(dt, draw = true) { ctl.step(dt); ctl.render(draw); },
    layout: ctl.layout,
    /** Logo point (x, y) in stage pixels, where the body is drawn this frame. */
    toStage: ctl.toStage,
    travelTarget: ctl.travelTarget,
    resize: ctl.resize,
    do: ctl.doWord,
    words: [...KIT_EXPRESSIONS, ...KIT_MOTIONS, ...Object.keys(opts.words ?? {}).filter((w) => opts.words[w]?.expression || opts.words[w]?.motion)],
    walk: (x, run, id) => ctl.walkTo(x, run, id),
    jumpToActiveWindow: (id) => ctl.jumpToActiveWindow(id),
    jumpToFloor: (id) => ctl.jumpToFloor(id),
    stopWalk: (id) => ctl.stopWalk(id),
    move(args, id) {
      const to = opts.moves?.[args?.to];
      const p = typeof to === 'function' ? to(args.params ?? {}, { ...host.bounds(), ...ctl.bounds, ...ctl.walkBounds }) : null;
      return !!p && ctl.walkTo(p.x, !!args.run, id, p.y);
    },
    pointer(type, p) {
      if (type === 'down') ctl.pointerDown(p);
      else if (type === 'move') ctl.pointerMove(p);
      else if (type === 'up' || type === 'cancel') ctl.pointerUp(p, type === 'cancel');
      else if (type === 'leave') ctl.pointerLeave();
    },
    drop: ctl.dropAt,
    shift: ctl.shiftDrag,
    /** Puts a body that is standing at stage x, turned to `facing` (1 right, -1 left); a free body also on ground line `y`. */
    place(x, facing, y) {
      if (ctl.pet.mode === 'drag' || ctl.pet.mode === 'air') return;
      if (facing === 1 || facing === -1) ctl.pet.facing = ctl.pet.faceVis = facing;
      const { minX, maxX, minY, maxY } = ctl.bounds;
      ctl.pet.x = ctl.pet.target = clamp(x, minX, maxX);
      if (ctl.freeGround && typeof y === 'number' && Number.isFinite(y)) ctl.pet.gy = ctl.pet.targetY = ctl.pet.fy = clamp(y, minY, maxY);
    },
    set(s) {
      if (s.roam) ctl.setRoam(s.roam);
      if (s.roamBehaviors && typeof s.roamBehaviors === 'object' && !Array.isArray(s.roamBehaviors)) ctl.setRoamBehaviors(s.roamBehaviors);
      if (typeof s.windowPlay === 'boolean') ctl.setWindowPlay(s.windowPlay);
      if (s.idleActions && typeof s.idleActions === 'object') ctl.setIdleActions(s.idleActions);
      if (typeof s.hold === 'number') ctl.holdRoam(s.hold);
      if (typeof s.dialogOpen === 'boolean') dialogOpen = s.dialogOpen;
      if (typeof s.still === 'boolean') still = s.still;
      if (typeof s.motion === 'string') motionLevel = s.motion;
      if (typeof s.listening === 'boolean') ctl.setListening(s.listening);
      if (typeof s.thinking === 'boolean') ctl.setThinking(s.thinking);
      if (typeof s.thoughtShown === 'boolean') ctl.setThoughtShown(s.thoughtShown);
      if ('status' in s) ctl.setStatus(s.status);
      if (s.skin) { ctl.setSkin(s.skin); if (opts.skinCss) skinStyle.textContent = opts.skinCss(s.skin); }
      if (s.theme) doc.documentElement.dataset.theme = s.theme;
    },
    /** The page's own moments: a talk key tapped (`perk`), speech heard (`heard`), an answer sent (`cheer`), a dress pick (`bounce`). */
    cue(kind) {
      if (kind === 'perk') { ctl.pet.sqv += .6; ctl.setExpr('surprised', .5); }
      else if (kind === 'heard') ctl.pet.sqv += .9;
      else if (kind === 'cheer') ctl.setExpr('happy');
      else if (kind === 'bounce') ctl.pet.sqv += 1.2;
    },
    talk: ctl.talk,
    setScheme: (id, o) => {
      if (id !== lastScheme) {
        lastScheme = id;
        ctl.resetIdleActions();
      }
      return opts.figure.setScheme?.(id, o);
    },
    get z() { return opts.figure.colors?.z ?? null; },
    dispose() { opts.figure.dispose?.(); svg.remove(); style.remove(); skinStyle.remove(); },
  };
}
