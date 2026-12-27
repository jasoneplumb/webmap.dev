import { describe, expect, it } from 'vitest';
import {
  STEP_FADE_MS,
  STEP_INTENT_WINDOW_MS,
  isIntentFresh,
  isOneLevelStep,
  isZoomKey,
  msUntilFadesEnd,
  tiledHalfSize,
} from './zoom-step';

describe('isOneLevelStep', () => {
  it('accepts a one-level step in either direction', () => {
    expect(isOneLevelStep(14, 15)).toBe(true);
    expect(isOneLevelStep(15, 14)).toBe(true);
  });

  it('rejects the three-level shift-zoom and a zoom that does not move', () => {
    expect(isOneLevelStep(14, 17)).toBe(false);
    expect(isOneLevelStep(14, 14)).toBe(false);
  });

  it('rejects a fractional change, as a pinch or wheel settle could give', () => {
    expect(isOneLevelStep(14, 14.5)).toBe(false);
    expect(isOneLevelStep(14.5, 15.5)).toBe(true); // a whole level, from wherever it starts
  });
});

describe('isIntentFresh', () => {
  it('is false when nothing was marked', () => {
    expect(isIntentFresh(null, 1000)).toBe(false);
  });

  it('holds for the whole window and not a millisecond past it', () => {
    expect(isIntentFresh(1000, 1000)).toBe(true);
    expect(isIntentFresh(1000, 1000 + STEP_INTENT_WINDOW_MS)).toBe(true);
    expect(isIntentFresh(1000, 1001 + STEP_INTENT_WINDOW_MS)).toBe(false);
  });

  it('is false for a mark from the future, so a clock that went backwards cannot tag a zoom', () => {
    expect(isIntentFresh(2000, 1000)).toBe(false);
  });
});

describe('msUntilFadesEnd', () => {
  it('waits out the rest of the newest tile\'s fade', () => {
    expect(msUntilFadesEnd(1000, 1100)).toBe(STEP_FADE_MS - 100);
  });

  it('is zero once that fade is over, never negative', () => {
    expect(msUntilFadesEnd(1000, 1000 + STEP_FADE_MS)).toBe(0);
    expect(msUntilFadesEnd(1000, 5000)).toBe(0);
  });

  it('is zero at once when there is no fade (reduced motion)', () => {
    expect(msUntilFadesEnd(1000, 1000, 0)).toBe(0);
  });
});

describe('tiledHalfSize', () => {
  const phone = { x: 390, y: 844 };

  it('is half the screen when the level is the one being shown', () => {
    expect(tiledHalfSize(phone, 15, 15)).toEqual({ x: 195, y: 422 });
  });

  it('covers the whole target view for a zoom out, not the smaller view being left', () => {
    // Leaving z15 for z14 on the z14 level. Leaflet evaluates max(target, current) = 15
    // while animating, which is a quarter of the area the finished zoom shows.
    expect(tiledHalfSize(phone, 14, 14)).toEqual({ x: 195, y: 422 });
    expect(tiledHalfSize(phone, 15, 14)).toEqual({ x: 97.5, y: 211 });
  });

  it('shrinks with each level the view sits above a clamped tile level', () => {
    // Hillshade stays on z15 tiles at z17: each is drawn 4x, so a quarter as many are needed.
    expect(tiledHalfSize(phone, 17, 15)).toEqual({ x: 48.75, y: 105.5 });
  });
});

describe('isZoomKey', () => {
  // Leaflet 1.9.4's Map.Keyboard.prototype.keyCodes.
  const codes = { zoomIn: [187, 107, 61, 171], zoomOut: [189, 109, 54, 173] };

  it('accepts every zoom-in and zoom-out code', () => {
    for (const code of [...codes.zoomIn, ...codes.zoomOut]) expect(isZoomKey(code, codes)).toBe(true);
  });

  it('rejects the arrow keys, which pan', () => {
    for (const code of [37, 38, 39, 40]) expect(isZoomKey(code, codes)).toBe(false);
  });
});
