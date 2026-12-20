/**
 * Intent: Pure geometry and mode rules for turning the map (direction-up, #366)
 * Context: map-orientation.ts applies `transform: rotate(bearing)` to #map, sized to a square
 *          that covers the viewport at any bearing. Leaflet keeps working in the unrotated
 *          container frame; these functions translate between that frame and the screen, and
 *          decide which bearing the map should have. See ADR-009.
 * Pattern: No DOM and no map — plain values in, plain values out, so vitest covers them.
 *
 * Conventions: screen and container coordinates are CSS pixels, y down. A positive bearing
 * is a clockwise CSS rotation of the container, which is what `rotate(<deg>)` does.
 */
import { shortestArcDeg } from './geo';

export interface Vec {
  readonly x: number;
  readonly y: number;
}

/** How the map is oriented: north at the top, or the user's heading at the top. */
export type MapOrientationMode = 'north-up' | 'direction-up';

/** The map turns only when the heading has moved more than this from the applied bearing. */
export const BEARING_STEP_DEG = 5;

/**
 * Side of a square, centred on the viewport, that still covers everything the page can
 * paint after rotating by any angle about its centre. Rounded up to whole pixels.
 *
 * `viewport` is the layout viewport (innerWidth x innerHeight); the square is centred on
 * it, because Leaflet's centre must stay the viewport centre. That alone is not the area
 * to cover: iOS 26 Safari paints the page below innerHeight, under its floating
 * toolbar, and a square sized to the viewport diagonal left the page showing through in
 * the bottom corners near 45° (#372). No CSS or DOM measure reports that strip
 * (innerHeight, clientHeight, visualViewport and a fixed inset-0 box all stop above it;
 * 100lvh stops short of it), so the bound used is the device `screen`, which the
 * painted area can never exceed.
 *
 * The page extends only right and down from the viewport's top-left corner, so the
 * square must reach max(viewport, screen) on those sides, measured from the viewport
 * centre. `screen` is passed as reported. iOS keeps screen.width/height in portrait
 * terms whatever the orientation, so the sides are matched to the viewport's orientation
 * here.
 */
export function coveringSquareSide(viewport: Vec, screen: Vec): number {
  const long = Math.max(screen.x, screen.y);
  const short = Math.min(screen.x, screen.y);
  const landscape = viewport.x > viewport.y;
  const paintW = Math.max(viewport.x, landscape ? long : short);
  const paintH = Math.max(viewport.y, landscape ? short : long);
  return Math.ceil(2 * Math.hypot(paintW - viewport.x / 2, paintH - viewport.y / 2));
}

/**
 * Rotate a vector clockwise by `deg` in a y-down frame — the same mapping CSS
 * `rotate(<deg>)` applies to an element's points about its transform origin.
 */
export function rotateVec(v: Vec, deg: number): Vec {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
}

/**
 * Screen (client) point to a point in the unrotated container frame.
 *
 * `screenCenter` is the centre of the container's bounding client rect. An element rotated
 * about its own centre keeps that centre, so this holds at every bearing without needing
 * the viewport size. `size` is the container's untransformed size (offsetWidth/Height).
 */
export function screenToContainer(screen: Vec, screenCenter: Vec, size: Vec, bearingDeg: number): Vec {
  const local = rotateVec({ x: screen.x - screenCenter.x, y: screen.y - screenCenter.y }, -bearingDeg);
  return { x: local.x + size.x / 2, y: local.y + size.y / 2 };
}

/**
 * Correct a drag offset Leaflet's Draggable computed in screen space.
 *
 * Draggable divides the raw client delta by its parent's "scale", which it reads as
 * boundingRect.width / offsetWidth — on a rotated square that is |cos| + |sin|, not 1, so
 * the offset arrives shrunk as well as unrotated. Undo the division, then turn the screen
 * delta into the container frame.
 */
export function correctDragOffset(leafletOffset: Vec, parentScale: Vec, bearingDeg: number): Vec {
  const raw = { x: leafletOffset.x * parentScale.x, y: leafletOffset.y * parentScale.y };
  return rotateVec(raw, -bearingDeg);
}

/** Anything but the exact stored token reads as north-up, the behaviour before #366. */
export function parseOrientationMode(raw: string | null): MapOrientationMode {
  return raw === 'direction-up' ? 'direction-up' : 'north-up';
}

/**
 * Bearing fixed by `?rotate=<deg>` for the on-device checks in ADR-009, or null when the
 * parameter is absent or not a finite number. Degrees clockwise, as `rotate()` takes them,
 * reduced to within a turn so that CSS never receives exponential notation.
 */
export function parseFixedBearing(search: string): number | null {
  const raw = new URLSearchParams(search).get('rotate');
  if (raw === null || raw.trim() === '') return null;
  const deg = Number(raw);
  return Number.isFinite(deg) ? deg % 360 : null;
}

/**
 * Direction-up needs a compass: without a grant the map is north-up whatever was stored.
 * The stored value is left alone, so a later grant restores the user's choice.
 */
export function effectiveOrientationMode(
  compassGranted: boolean,
  stored: MapOrientationMode,
): MapOrientationMode {
  return compassGranted && stored === 'direction-up' ? 'direction-up' : 'north-up';
}

/**
 * Bearing the map should have so `headingDeg` points up the screen, with hysteresis: the
 * applied bearing is kept until the heading has moved more than `thresholdDeg` from it.
 *
 * The container is turned clockwise by the bearing, so heading H points up at bearing -H.
 * The result is unwrapped (applied + shortest arc) rather than normalised, so a turn through
 * north is a small step and never a jump of nearly 360.
 */
export function nextMapBearing(appliedDeg: number, headingDeg: number, thresholdDeg: number): number {
  const d = shortestArcDeg(appliedDeg, -headingDeg);
  return Math.abs(d) > thresholdDeg ? appliedDeg + d : appliedDeg;
}

/**
 * Pan (as Leaflet's panBy offset, container pixels) that keeps a pivot fixed on screen while
 * the container turns from `fromDeg` to `toDeg` about its own centre.
 *
 * `pivotFromCenter` is the pivot's offset from the container centre in the container frame.
 * Its screen offset is rotate(v, bearing); holding that constant across the turn means the
 * pivot must sit at rotate(v, from - to) afterwards, and panBy(o) moves a point from p to p - o.
 */
export function pivotPanOffset(pivotFromCenter: Vec, fromDeg: number, toDeg: number): Vec {
  const after = rotateVec(pivotFromCenter, fromDeg - toDeg);
  return { x: pivotFromCenter.x - after.x, y: pivotFromCenter.y - after.y };
}

/**
 * Whether a point is within the visible viewport. `fromCenter` is its offset from the
 * container centre (which is also the viewport centre) in the container frame.
 */
export function isOnScreen(fromCenter: Vec, viewport: Vec, bearingDeg: number): boolean {
  const s = rotateVec(fromCenter, bearingDeg);
  return Math.abs(s.x) <= viewport.x / 2 && Math.abs(s.y) <= viewport.y / 2;
}

/**
 * The four corners of the viewport as offsets from the container centre, in the container
 * frame. Their bounding box is what is geographically visible while the map is turned.
 */
export function viewportCorners(viewport: Vec, bearingDeg: number): Vec[] {
  const x = viewport.x / 2;
  const y = viewport.y / 2;
  return [{ x: -x, y: -y }, { x, y: -y }, { x, y }, { x: -x, y }]
    .map((corner) => rotateVec(corner, -bearingDeg));
}

/**
 * Side of the largest centred square whose corners stay at least `margin` inside the screen
 * at every bearing: its diagonal is the viewport's shorter side less the margin on both ends.
 */
export function alwaysVisibleSquareSide(viewport: Vec, margin: number): number {
  return Math.max(0, Math.min(viewport.x, viewport.y) - 2 * margin) / Math.SQRT2;
}

/**
 * Padding to hand Leaflet's getBoundsZoom so that it fits a box into the turned viewport.
 *
 * Leaflet picks the zoom at which `box` (container frame, pixels) fits inside
 * `container - padding`. What has to fit is the box as it appears on screen, turned by the
 * bearing, inside `viewport - padding`. Returning `container - box * scale` for the scale
 * that satisfies the second makes Leaflet's own arithmetic arrive at that scale, leaving
 * its zoom snapping and clamping in charge. A box with no extent, or padding that leaves no
 * room, has no scale to solve for; the padding is returned unchanged.
 */
export function turnedFitPadding(
  box: Vec,
  container: Vec,
  viewport: Vec,
  padding: Vec,
  bearingDeg: number,
): Vec {
  const r = (bearingDeg * Math.PI) / 180;
  const c = Math.abs(Math.cos(r));
  const s = Math.abs(Math.sin(r));
  const scale = Math.min(
    (viewport.x - padding.x) / (box.x * c + box.y * s),
    (viewport.y - padding.y) / (box.x * s + box.y * c),
  );
  if (!Number.isFinite(scale) || scale <= 0) return padding;
  // A zero-width side must leave Leaflet some room, or it divides 0 by 0.
  return {
    x: box.x > 0 ? container.x - box.x * scale : 0,
    y: box.y > 0 ? container.y - box.y * scale : 0,
  };
}

/**
 * Screen-space pan that brings a box inside the viewport with the given margins — the rule
 * Leaflet's popup auto-pan applies, so the left and top edges win when the box is too big.
 * `topLeft` is in viewport pixels; the result is a panBy offset in the same frame.
 */
export function panIntoView(
  topLeft: Vec,
  size: Vec,
  viewport: Vec,
  paddingTopLeft: Vec,
  paddingBottomRight: Vec,
): Vec {
  const axis = (start: number, length: number, room: number, before: number, after: number): number => {
    let d = 0;
    if (start + length + after > room) d = start + length - room + after;
    if (start - d - before < 0) d = start - before;
    return d;
  };
  return {
    x: axis(topLeft.x, size.x, viewport.x, paddingTopLeft.x, paddingBottomRight.x),
    y: axis(topLeft.y, size.y, viewport.y, paddingTopLeft.y, paddingBottomRight.y),
  };
}

/**
 * Angle to draw the compass rose at. While the map is turned the rose shows the MAP's north,
 * which is at the map's bearing on screen; otherwise it shows where north is relative to the
 * device. Null when there is nothing to show yet.
 */
export function roseAngleDeg(
  turnedMapBearingDeg: number | null,
  compassHeadingDeg: number | null,
): number | null {
  if (turnedMapBearingDeg !== null) return turnedMapBearingDeg;
  return compassHeadingDeg === null ? null : -compassHeadingDeg;
}
