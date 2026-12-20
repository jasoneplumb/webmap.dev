import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import L from 'leaflet';
import {
  attachMapOrientation,
  toggleOrientationMode,
  turnedMapBearing,
  updateMapOrientation,
} from './map-orientation';
import { createInitialState, type AppState } from './types';

/** Leaflet's record of the draggable a finger or button is currently down on. */
const draggable = L.Draggable as unknown as { _dragging: unknown };

describe('updateMapOrientation while a drag is in progress (#373)', () => {
  let map: L.Map;
  let el: HTMLElement;
  let state: AppState;

  beforeAll(() => {
    el = document.createElement('div');
    document.body.appendChild(el);
    map = L.map(el).setView([47.6, -122.3], 15);
    attachMapOrientation(map);
    state = createInitialState();
    state.compassPermission = 'granted';
    state.orientationMode = 'direction-up';
  });

  afterAll(() => {
    draggable._dragging = false;
    state.orientationMode = 'north-up';
    updateMapOrientation(state);
    map.remove();
    el.remove();
  });

  /** A heading of H puts the map at bearing -H. */
  function headTo(headingDeg: number): number | null {
    state.shownHeadingDeg = headingDeg;
    updateMapOrientation(state);
    return turnedMapBearing();
  }

  it('shows no fixed-bearing notice without ?rotate=', () => {
    expect(document.querySelector('.fixed-bearing-notice')).toBeNull();
  });

  it('does not make the first turn under a finger', () => {
    draggable._dragging = {};
    expect(headTo(315)).toBeNull();
    draggable._dragging = false;
    expect(headTo(315)).toBeCloseTo(45);
  });

  it('holds the bearing until the drag ends, then catches up', () => {
    draggable._dragging = {};
    expect(headTo(285)).toBeCloseTo(45);
    draggable._dragging = false;
    expect(headTo(285)).toBeCloseTo(75);
  });

  it('still returns to north up during a drag', () => {
    draggable._dragging = {};
    state.orientationMode = 'north-up';
    updateMapOrientation(state);
    expect(turnedMapBearing()).toBeNull();
  });
});

// Last in the file: the override is module state, read when a map is attached.
describe('updateMapOrientation with ?rotate= (#379)', () => {
  let map: L.Map;
  let el: HTMLElement;

  beforeAll(() => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '?rotate=45');
    el = document.createElement('div');
    document.body.appendChild(el);
    map = L.map(el).setView([47.6, -122.3], 15);
    attachMapOrientation(map);
  });

  afterAll(() => {
    vi.useRealTimers();
    window.history.replaceState(null, '', window.location.pathname);
    map.remove();
    el.remove();
  });

  it('says the map is held, then clears the notice', () => {
    const notice = (): Element | null => document.querySelector('.fixed-bearing-notice');
    expect(notice()?.textContent).toBe('Map held at 45° by ?rotate');
    vi.advanceTimersByTime(5000);
    expect(notice()).toBeNull();
  });

  it('turns the map with no compass grant or heading', () => {
    updateMapOrientation(createInitialState());
    expect(turnedMapBearing()).toBe(45);
  });

  it('holds the bearing against a heading and either orientation mode', () => {
    const state = createInitialState();
    state.compassPermission = 'granted';
    state.shownHeadingDeg = 200;
    expect(toggleOrientationMode(state)).toBe('direction-up');
    expect(turnedMapBearing()).toBe(45);
    expect(toggleOrientationMode(state)).toBe('north-up');
    expect(turnedMapBearing()).toBe(45);
  });
});
