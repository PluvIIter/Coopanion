import { describe, expect, it } from 'vitest';

interface BubbleAnchor { x: number; y: number; below?: boolean }
interface Box { x: number; y: number; w: number; h: number }
interface Placement { below: boolean; top: number; bottom: number; clamped: boolean }
interface ParsedLayout { bubble: BubbleAnchor }

// Plain ESM web modules outside the TypeScript project.
const uiPath = '../web/ui.js';
const hostPath = '../web/body-host.js';

describe('bubblePlace', () => {
  it('places bubbles above the anchor when room exists', async () => {
    const { bubblePlace } = (await import(uiPath)) as {
      bubblePlace: (a: BubbleAnchor, box: Box | null, bh: number, gap: number, pageHeight: number, wasBelow?: boolean) => Placement;
    };
    const r = bubblePlace({ x: 400, y: 760 }, { x: 350, y: 740, w: 100, h: 120 }, 80, 18, 1080);
    expect(r).toEqual({ below: false, top: 662, bottom: 742, clamped: false });
  });

  it('places bubbles below when the body asks with below: true', async () => {
    const { bubblePlace } = (await import(uiPath)) as {
      bubblePlace: (a: BubbleAnchor, box: Box | null, bh: number, gap: number, pageHeight: number, wasBelow?: boolean) => Placement;
    };
    const r = bubblePlace({ x: 400, y: 160, below: true }, { x: 340, y: 0, w: 120, h: 160 }, 80, 18, 1080);
    expect(r).toEqual({ below: true, top: 178, bottom: 258, clamped: false });
  });

  it('keeps a ceiling-mounted below: true bubble below instead of flipping over the body when bottom room is tight', async () => {
    const { bubblePlace } = (await import(uiPath)) as {
      bubblePlace: (a: BubbleAnchor, box: Box | null, bh: number, gap: number, pageHeight: number, wasBelow?: boolean) => Placement;
    };
    // box.y = 0, box.h = 180, bh = 120, pageHeight = 300: below overflows by 26px, above has zero room over box.y = 0.
    const r = bubblePlace({ x: 310, y: 180, below: true }, { x: 250, y: 0, w: 120, h: 180 }, 120, 18, 300);
    expect(r).toEqual({ below: true, top: 172, bottom: 292, clamped: true });
  });

  it('flips a below: true bubble cleanly above box.y when carried to the bottom edge', async () => {
    const { bubblePlace } = (await import(uiPath)) as {
      bubblePlace: (a: BubbleAnchor, box: Box | null, bh: number, gap: number, pageHeight: number, wasBelow?: boolean) => Placement;
    };
    const r = bubblePlace({ x: 310, y: 700, below: true }, { x: 250, y: 560, w: 120, h: 140 }, 100, 18, 720);
    expect(r).toEqual({ below: false, top: 442, bottom: 542, clamped: false });
  });

  it('auto-flips below the body box when above would clip past the top edge', async () => {
    const { bubblePlace } = (await import(uiPath)) as {
      bubblePlace: (a: BubbleAnchor, box: Box | null, bh: number, gap: number, pageHeight: number, wasBelow?: boolean) => Placement;
    };
    const r = bubblePlace({ x: 400, y: 50 }, { x: 340, y: 20, w: 120, h: 110 }, 80, 18, 1080);
    expect(r).toEqual({ below: true, top: 148, bottom: 228, clamped: false });
  });

  it('stays clamped at the top margin when neither side has full room for a normal body', async () => {
    const { bubblePlace } = (await import(uiPath)) as {
      bubblePlace: (a: BubbleAnchor, box: Box | null, bh: number, gap: number, pageHeight: number, wasBelow?: boolean) => Placement;
    };
    const r = bubblePlace({ x: 200, y: 60 }, { x: 150, y: 20, w: 100, h: 120 }, 110, 18, 220);
    expect(r).toEqual({ below: false, top: 8, bottom: 118, clamped: true });
  });

  it('requires FLIP_HYSTERESIS extra room before flipping back to the preferred side', async () => {
    const { bubblePlace, FLIP_HYSTERESIS } = (await import(uiPath)) as {
      bubblePlace: (a: BubbleAnchor, box: Box | null, bh: number, gap: number, pageHeight: number, wasBelow?: boolean) => Placement;
      FLIP_HYSTERESIS: number;
    };
    const box = { x: 340, y: 20, w: 120, h: 110 };
    // At y = 108 with bh = 80, gap = 18 -> above top = 10 (>= 8, but < 8 + FLIP_HYSTERESIS): holds below if already below.
    expect(bubblePlace({ x: 400, y: 108 }, box, 80, 18, 1080, true).below).toBe(true);
    // Past 8 + FLIP_HYSTERESIS -> flips back above.
    expect(bubblePlace({ x: 400, y: 108 + FLIP_HYSTERESIS }, box, 80, 18, 1080, true).below).toBe(false);
    // Symmetric check for below: true returning from above fallback.
    const lowBox = { x: 250, y: 500, w: 120, h: 100 };
    // At y = 602, pageHeight = 720, bh = 100, gap = 18 -> below bottom = 720 > 712 (flipped above).
    expect(bubblePlace({ x: 310, y: 602, below: true }, lowBox, 100, 18, 720, true).below).toBe(false);
    // Moves up slightly so below bottom = 710 (<= 712, but > 712 - FLIP_HYSTERESIS): holds above while wasBelow = false.
    expect(bubblePlace({ x: 310, y: 592, below: true }, lowBox, 100, 18, 720, false).below).toBe(false);
    // Past 712 - FLIP_HYSTERESIS -> returns below.
    expect(bubblePlace({ x: 310, y: 592 - FLIP_HYSTERESIS, below: true }, lowBox, 100, 18, 720, false).below).toBe(true);
  });
});

describe('readLayout bubble.below', () => {
  it('keeps bubble.below only when explicitly true', async () => {
    const { readLayout } = (await import(hostPath)) as {
      readLayout: (l: unknown, size: { W: number; H: number; S: number }, scale: number) => ParsedLayout | null;
    };
    const size = { W: 1280, H: 720, S: 0.5 };
    const base = { x: 300, facing: 1, mode: 'idle', box: { x: 260, y: 0, w: 80, h: 140 }, hit: [], side: { x: 300, y: 70, reach: 40 } };

    expect(readLayout({ ...base, bubble: { x: 300, y: 140, below: true } }, size, 1)?.bubble).toEqual({ x: 300, y: 140, below: true });
    expect(readLayout({ ...base, bubble: { x: 300, y: 140, below: false } }, size, 1)?.bubble).toEqual({ x: 300, y: 140 });
    expect(readLayout({ ...base, bubble: { x: 300, y: 140, below: 'yes' } }, size, 1)?.bubble).toEqual({ x: 300, y: 140 });
  });
});
