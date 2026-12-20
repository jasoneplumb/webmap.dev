import { describe, expect, it } from 'vitest';
import {
  BEARING_STEP_DEG,
  alwaysVisibleSquareSide,
  correctDragOffset,
  coveringSquareSide,
  effectiveOrientationMode,
  isOnScreen,
  nextMapBearing,
  panIntoView,
  parseFixedBearing,
  parseOrientationMode,
  pivotPanOffset,
  roseAngleDeg,
  rotateVec,
  screenToContainer,
  turnedFitPadding,
  viewportCorners,
  type Vec,
} from './map-rotation';

function expectVec(actual: Vec, x: number, y: number): void {
  expect(actual.x).toBeCloseTo(x, 6);
  expect(actual.y).toBeCloseTo(y, 6);
}

/** Where a container point lands on screen: the inverse of screenToContainer. */
function containerToScreen(point: Vec, screenCenter: Vec, size: Vec, bearingDeg: number): Vec {
  const turned = rotateVec({ x: point.x - size.x / 2, y: point.y - size.y / 2 }, bearingDeg);
  return { x: turned.x + screenCenter.x, y: turned.y + screenCenter.y };
}

/** Every corner of the 0..paintW x 0..paintH page, seen from the viewport centre, is inside the square at every bearing. */
function expectCoversAtEveryBearing(viewport: Vec, paintW: number, paintH: number, side: number): void {
  const half = side / 2;
  const cx = viewport.x / 2;
  const cy = viewport.y / 2;
  for (let deg = 0; deg < 360; deg += 1) {
    for (const [px, py] of [[0, 0], [paintW, 0], [0, paintH], [paintW, paintH]] as const) {
      const local = rotateVec({ x: px - cx, y: py - cy }, -deg);
      expect(Math.abs(local.x)).toBeLessThanOrEqual(half);
      expect(Math.abs(local.y)).toBeLessThanOrEqual(half);
    }
  }
}

describe('coveringSquareSide', () => {
  it('is the viewport diagonal when the screen is no larger than the viewport', () => {
    // A full-screen PWA: viewport and screen agree.
    expect(coveringSquareSide({ x: 300, y: 400 }, { x: 300, y: 400 })).toBe(500);
    expect(coveringSquareSide({ x: 390, y: 844 }, { x: 390, y: 844 })).toBe(930);
  });

  it('reaches the bottom of the screen when the page paints below innerHeight (#372)', () => {
    // iPhone 17 Pro, Safari: innerHeight 714 on an 874 tall screen. The page paints under
    // the toolbar to ~812, which a 714 diagonal (820) leaves uncovered near 45 degrees.
    const viewport = { x: 402, y: 714 };
    const side = coveringSquareSide(viewport, { x: 402, y: 874 });
    expect(side).toBeGreaterThan(Math.hypot(402, 714));
    expectCoversAtEveryBearing(viewport, 402, 812, side);
    expectCoversAtEveryBearing(viewport, 402, 874, side);
  });

  it('matches portrait-reported screen sides to a landscape viewport', () => {
    // iOS reports screen.width/height in portrait terms in either orientation.
    const viewport = { x: 874, y: 340 };
    const side = coveringSquareSide(viewport, { x: 402, y: 874 });
    expectCoversAtEveryBearing(viewport, 874, 402, side);
    // Painted area 874 x 402, centre (437, 170): the farthest corner is (874, 402), 494.8 px
    // away, so the side is 990. Reading the screen as portrait (874 tall) would give 1657.
    expect(side).toBe(990);
  });

  it('never shrinks below the viewport diagonal', () => {
    expect(coveringSquareSide({ x: 1400, y: 900 }, { x: 1280, y: 800 })).toBe(Math.ceil(Math.hypot(1400, 900)));
  });
});

describe('rotateVec', () => {
  it('turns clockwise in a y-down frame, as CSS rotate() does', () => {
    // Up the screen (0, -1) turned 90 degrees clockwise points right.
    expectVec(rotateVec({ x: 0, y: -1 }, 90), 1, 0);
    expectVec(rotateVec({ x: 1, y: 0 }, 90), 0, 1);
  });

  it('is undone by the opposite angle', () => {
    const v = rotateVec(rotateVec({ x: 3, y: -7 }, 37), -37);
    expectVec(v, 3, -7);
  });
});

describe('screenToContainer', () => {
  const center = { x: 195, y: 422 };
  const size = { x: 930, y: 930 };

  it('maps the screen centre to the container centre at any bearing', () => {
    for (const deg of [0, 45, 133, -90]) {
      expectVec(screenToContainer(center, center, size, deg), 465, 465);
    }
  });

  it('is a plain offset when the map is not turned', () => {
    expectVec(screenToContainer({ x: 205, y: 402 }, center, size, 0), 475, 445);
  });

  it('round-trips through the forward mapping', () => {
    const screen = { x: 37, y: 610 };
    for (const deg of [0, 45, 90, 200, -30]) {
      const back = containerToScreen(screenToContainer(screen, center, size, deg), center, size, deg);
      expectVec(back, screen.x, screen.y);
    }
  });

  it('puts a tap above the centre to the left in a map turned 90 degrees clockwise', () => {
    // The container's left edge is at the top of the screen after a 90 degree turn.
    const p = screenToContainer({ x: center.x, y: center.y - 100 }, center, size, 90);
    expectVec(p, 365, 465);
  });
});

describe('correctDragOffset', () => {
  it('leaves an offset alone when the map is not turned', () => {
    expectVec(correctDragOffset({ x: 12, y: -4 }, { x: 1, y: 1 }, 0), 12, -4);
  });

  it('undoes the scale Leaflet read off the rotated bounding box, then unrotates', () => {
    // At 45 degrees a square's bounding box is sqrt(2) wide, so Leaflet divided by sqrt(2).
    const scale = Math.SQRT2;
    const screenDelta = { x: 100, y: 0 };
    const leafletOffset = { x: screenDelta.x / scale, y: screenDelta.y / scale };
    const fixed = correctDragOffset(leafletOffset, { x: scale, y: scale }, 45);
    // Turning the corrected container offset back onto the screen gives the finger's delta.
    expectVec(rotateVec(fixed, 45), 100, 0);
  });
});

describe('parseOrientationMode', () => {
  it('reads the stored token and treats everything else as north-up', () => {
    expect(parseOrientationMode('direction-up')).toBe('direction-up');
    expect(parseOrientationMode('north-up')).toBe('north-up');
    expect(parseOrientationMode(null)).toBe('north-up');
    expect(parseOrientationMode('garbage')).toBe('north-up');
  });
});

describe('parseFixedBearing', () => {
  it('reads the bearing from ?rotate=', () => {
    expect(parseFixedBearing('?rotate=45')).toBe(45);
    expect(parseFixedBearing('?debug=1&rotate=-22.5')).toBe(-22.5);
  });

  it('reduces to within a turn', () => {
    expect(parseFixedBearing('?rotate=405')).toBe(45);
    expect(Math.abs(parseFixedBearing('?rotate=1e300') ?? Number.NaN)).toBeLessThan(360);
  });

  it('keeps zero, which turns the oversized square without an angle', () => {
    expect(parseFixedBearing('?rotate=0')).toBe(0);
  });

  it('is null without a finite number, leaving orientation alone', () => {
    for (const search of ['', '?other=45', '?rotate', '?rotate=', '?rotate=%20', '?rotate=north', '?rotate=Infinity']) {
      expect(parseFixedBearing(search)).toBeNull();
    }
  });
});

describe('effectiveOrientationMode', () => {
  it('is direction-up only with a compass grant and a stored direction-up', () => {
    expect(effectiveOrientationMode(true, 'direction-up')).toBe('direction-up');
    expect(effectiveOrientationMode(true, 'north-up')).toBe('north-up');
    expect(effectiveOrientationMode(false, 'direction-up')).toBe('north-up');
    expect(effectiveOrientationMode(false, 'north-up')).toBe('north-up');
  });
});

describe('nextMapBearing', () => {
  it('turns the map against the heading so the heading points up', () => {
    expect(nextMapBearing(0, 90, BEARING_STEP_DEG)).toBe(-90);
  });

  it('holds the applied bearing until the heading moves more than the threshold', () => {
    expect(nextMapBearing(-90, 93, 5)).toBe(-90);
    expect(nextMapBearing(-90, 95, 5)).toBe(-90); // exactly 5 is not "more than"
    expect(nextMapBearing(-90, 96, 5)).toBe(-96);
    expect(nextMapBearing(-90, 84, 5)).toBe(-84);
  });

  it('crosses north by the short way round', () => {
    // Heading 350 then 4: a 14 degree turn through north, not 346 the other way.
    const applied = nextMapBearing(0, 350, 5); // 10: the short way from 0 to -350
    expect(applied).toBe(10);
    expect(nextMapBearing(applied, 4, 5)).toBe(-4);
  });

  it('stays unwrapped across repeated turns', () => {
    let b = 0;
    for (const h of [90, 180, 270, 0, 90]) b = nextMapBearing(b, h, 5);
    expect(b).toBe(-450);
  });
});

describe('pivotPanOffset', () => {
  it('needs no pan when the pivot is at the centre', () => {
    expectVec(pivotPanOffset({ x: 0, y: 0 }, 0, 90), 0, 0);
  });

  it('needs no pan when the bearing does not change', () => {
    expectVec(pivotPanOffset({ x: 40, y: -10 }, 30, 30), 0, 0);
  });

  it('keeps the pivot at the same screen point across the turn', () => {
    const center = { x: 200, y: 300 };
    const size = { x: 930, y: 930 };
    const pivot = { x: size.x / 2 + 120, y: size.y / 2 - 80 };
    const before = containerToScreen(pivot, center, size, 20);
    const o = pivotPanOffset({ x: 120, y: -80 }, 20, -65);
    // panBy(o) moves a container point from p to p - o.
    const after = containerToScreen({ x: pivot.x - o.x, y: pivot.y - o.y }, center, size, -65);
    expectVec(after, before.x, before.y);
  });
});

describe('isOnScreen', () => {
  const viewport = { x: 390, y: 844 };

  it('judges a point by where the turned map puts it on screen', () => {
    // 300 px up the container: on the tall screen at 0, off the narrow side at 90.
    expect(isOnScreen({ x: 0, y: -300 }, viewport, 0)).toBe(true);
    expect(isOnScreen({ x: 0, y: -300 }, viewport, 90)).toBe(false);
    expect(isOnScreen({ x: -300, y: 0 }, viewport, 90)).toBe(true);
  });
});

describe('viewportCorners', () => {
  it('returns corners that turn back onto the screen corners', () => {
    for (const corner of viewportCorners({ x: 400, y: 800 }, 33)) {
      const onScreen = rotateVec(corner, 33);
      expect(Math.abs(onScreen.x)).toBeCloseTo(200, 6);
      expect(Math.abs(onScreen.y)).toBeCloseTo(400, 6);
    }
  });
});

describe('alwaysVisibleSquareSide', () => {
  it('keeps every corner the margin inside the screen at every bearing', () => {
    const viewport = { x: 390, y: 844 };
    const half = alwaysVisibleSquareSide(viewport, 24) / 2;
    const inner = { x: viewport.x - 48 + 1e-9, y: viewport.y - 48 + 1e-9 };
    for (let deg = 0; deg < 360; deg += 5) {
      expect(isOnScreen({ x: half, y: half }, inner, deg)).toBe(true);
    }
  });

  it('is empty when the margins take the whole screen', () => {
    expect(alwaysVisibleSquareSide({ x: 40, y: 800 }, 24)).toBe(0);
  });
});

describe('turnedFitPadding', () => {
  const container = { x: 930, y: 930 };
  const viewport = { x: 390, y: 844 };
  const padding = { x: 100, y: 100 };

  /** The box's on-screen extent at the scale Leaflet would derive from the padding. */
  function fitted(box: Vec, bearing: number): Vec {
    const pad = turnedFitPadding(box, container, viewport, padding, bearing);
    const scale = Math.min((container.x - pad.x) / box.x, (container.y - pad.y) / box.y);
    const r = (bearing * Math.PI) / 180;
    const c = Math.abs(Math.cos(r));
    const s = Math.abs(Math.sin(r));
    return { x: (box.x * c + box.y * s) * scale, y: (box.x * s + box.y * c) * scale };
  }

  it('fills the padded viewport on one axis and stays inside it on the other', () => {
    for (const bearing of [0, 30, 45, 90, 135, 180, -60]) {
      for (const box of [{ x: 500, y: 100 }, { x: 100, y: 500 }]) {
        const size = fitted(box, bearing);
        const used = Math.max(size.x / (viewport.x - 100), size.y / (viewport.y - 100));
        expect(used).toBeCloseTo(1, 6);
      }
    }
  });

  it('solves for a box with no height at a quarter turn', () => {
    const pad = turnedFitPadding({ x: 100, y: 0 }, container, viewport, padding, 0);
    expect((container.x - pad.x) / 100).toBeCloseTo(2.9, 6);
    // Leaflet divides what is left by 0 and ignores the infinite scale; 0 / 0 would not be.
    expect(container.y - pad.y).toBeGreaterThan(0);
  });

  it('leaves the padding alone for a point or when the padding leaves no room', () => {
    expect(turnedFitPadding({ x: 0, y: 0 }, container, viewport, padding, 45)).toBe(padding);
    const huge = { x: 1000, y: 1000 };
    expect(turnedFitPadding({ x: 10, y: 10 }, container, viewport, huge, 45)).toBe(huge);
  });
});

describe('panIntoView', () => {
  const viewport = { x: 400, y: 800 };
  const pad = { x: 5, y: 5 };
  const size = { x: 100, y: 50 };

  it('does not pan for a box already inside', () => {
    expectVec(panIntoView({ x: 50, y: 50 }, size, viewport, pad, pad), 0, 0);
  });

  it('pans just far enough from each edge', () => {
    expectVec(panIntoView({ x: -20, y: -10 }, size, viewport, pad, pad), -25, -15);
    expectVec(panIntoView({ x: 350, y: 790 }, size, viewport, pad, pad), 55, 45);
  });

  it('favours the left and top edges when the box cannot fit', () => {
    expectVec(panIntoView({ x: -10, y: 10 }, { x: 500, y: 50 }, viewport, pad, pad), -15, 0);
  });
});

describe('roseAngleDeg', () => {
  it('shows the map\'s north while the map is turned, whatever the device faces', () => {
    expect(roseAngleDeg(-90, 10)).toBe(-90);
    expect(roseAngleDeg(0, 120)).toBe(0);
  });

  it('shows north relative to the device while the map is not turned', () => {
    expect(roseAngleDeg(null, 120)).toBe(-120);
    expect(roseAngleDeg(null, null)).toBeNull();
  });
});
