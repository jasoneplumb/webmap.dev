/**
 * Intent: Turn the map so the user's heading points up the screen (direction-up, #366)
 * Context: ADR-009 mechanism — #map becomes a square that covers the viewport at any bearing
 *          and is turned with a CSS transform. Leaflet keeps working in the unrotated
 *          container frame; only the input and "keep upright" edges are patched.
 * Pattern: Prototype patches installed once before createMap(), an instance hook on the map,
 *          and updateMapOrientation(state) called whenever the drawn heading changes.
 *
 * North-up is left exactly as it was before this module existed: the container geometry,
 * the control DOM and every patched method behave as stock Leaflet until the first time
 * direction-up actually turns the map. `?rotate=<deg>` is the one exception: it turns the
 * map to that bearing on load and holds it there, for the on-device checks in ADR-009.
 *
 * The applied bearing lives here rather than in AppState because the prototype patches
 * below run inside Leaflet with no state in reach — the same reason guidance.ts keeps its
 * banner element at module level. AppState holds the user's choice (orientationMode).
 */
import L from 'leaflet';
import type { AppState } from './types';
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
  rotateVec,
  screenToContainer,
  turnedFitPadding,
  viewportCorners,
  type MapOrientationMode,
  type Vec,
} from './map-rotation';

const MODE_STORAGE_KEY = 'webmap-orientation-mode';
/** Clearance from the screen edge for a preselected region's corner drag handles. */
const SELECTION_MARGIN_PX = 24;
/** How long the notice that `?rotate=` is holding the map stays up. */
const FIXED_BEARING_NOTICE_MS = 5000;

/**
 * Markers that draw a bearing in map space and must turn WITH the map, not stay upright.
 * Matched by divIcon className, so this list is a contract with the three places that
 * create them: location.ts (blue-dot), cue-events.ts (cue-heading-arrow) and
 * custom-zones.ts (custom-zone-arrow). A new marker that draws a map-space bearing must
 * be added here, or it will be counter-rotated and point the wrong way in direction-up.
 */
const ROTATES_WITH_MAP = ['blue-dot', 'cue-heading-arrow', 'custom-zone-arrow'];

/** Bearing currently applied to the container; 0 whenever rotation is off. */
let bearingDeg = 0;
/** True while #map is the oversized square — the whole time direction-up is in effect. */
let rotationOn = false;
/**
 * False until the map has been turned once. Until then the marker and popup patches write
 * nothing at all, so a session that stays north-up leaves no trace on Leaflet's elements.
 */
let hasRotated = false;
/** Set by `?rotate=<deg>`; overrides the orientation mode, the compass and the heading. */
let fixedBearingDeg: number | null = null;
let mapRef: L.Map | null = null;
const bearingListeners = new Set<() => void>();

interface DraggableInternals {
  _startPos: L.Point;
  _newPos: L.Point;
  _parentScale?: { x: number; y: number };
  _updatePosition(): void;
}

interface MarkerInternals {
  _icon?: HTMLElement | null;
  _shadow?: HTMLElement | null;
  options: L.MarkerOptions;
  _setPos(pos: L.Point): void;
}

interface PopupInternals {
  _map: L.Map;
  _container?: HTMLElement;
  _containerWidth: number;
  _containerLeft: number;
  _containerBottom: number;
  _autopanning?: boolean;
  options: L.PopupOptions;
  _getAnchor(): L.PointExpression;
  _updatePosition(): void;
  _animateZoom(e: unknown): void;
  _adjustPan(): void;
}

interface TooltipInternals {
  _map: L.Map;
  _container?: HTMLElement;
  options: L.TooltipOptions;
  _setPosition(pos: L.Point): void;
}

interface MapInternals {
  _controlContainer?: HTMLElement;
  _panAnim?: { stop(): void };
}

interface KeyboardInternals {
  _panKeys?: Record<string, [number, number]>;
  _setPanDelta(delta: number): void;
}

/** The visible viewport, which is what the container stops matching while the map is turned. */
function viewportSize(): Vec {
  return { x: window.innerWidth, y: window.innerHeight };
}

/** Middle of the container, which stays the middle of the screen while the map is turned. */
function containerCenter(map: L.Map): L.Point {
  return map.getSize().divideBy(2);
}

/** The orientation the user last chose. Missing, unreadable or unknown values are north-up. */
export function loadOrientationMode(): MapOrientationMode {
  try {
    return parseOrientationMode(localStorage.getItem(MODE_STORAGE_KEY));
  } catch {
    return 'north-up';
  }
}

/**
 * Flip the user's orientation choice, persist it, and apply it. Returns the new choice.
 * The choice is kept even when it cannot take effect (no compass grant), so it is what
 * the next grant or the next load starts from.
 */
export function toggleOrientationMode(state: AppState): MapOrientationMode {
  state.orientationMode = state.orientationMode === 'north-up' ? 'direction-up' : 'north-up';
  try {
    localStorage.setItem(MODE_STORAGE_KEY, state.orientationMode);
  } catch { /* localStorage unavailable — the choice still holds for this session */ }
  updateMapOrientation(state);
  return state.orientationMode;
}

/**
 * Set the counter-rotation about the element's own anchor on the transform Leaflet wrote,
 * replacing any earlier one, so that repeating it never accumulates.
 */
function counterRotate(el: HTMLElement | null | undefined, originX: number, originY: number): void {
  if (!el || !hasRotated) return;
  const placed = el.style.transform.replace(/ ?rotate\([^)]*\)/, '');
  if (bearingDeg === 0) {
    el.style.transformOrigin = '';
    el.style.transform = placed;
    return;
  }
  el.style.transformOrigin = `${originX}px ${originY}px`;
  el.style.transform = `${placed} rotate(${-bearingDeg}deg)`;
}

function marginOrigin(el: HTMLElement): [number, number] {
  // Leaflet places an icon's anchor with negative margins, so the anchor in the icon's own
  // box is minus those margins.
  return [-parseFloat(el.style.marginLeft || '0'), -parseFloat(el.style.marginTop || '0')];
}

/** Keep a marker's icon and shadow upright, unless it draws a map-space bearing. */
function uprightMarker(marker: MarkerInternals): void {
  const classes = (marker.options.icon?.options.className ?? '').split(/\s+/);
  if (ROTATES_WITH_MAP.some((c) => classes.includes(c))) return;
  if (marker._icon) counterRotate(marker._icon, ...marginOrigin(marker._icon));
  if (marker._shadow) counterRotate(marker._shadow, ...marginOrigin(marker._shadow));
}

/** Keep a popup upright, turned about the point it is attached to. */
function uprightPopup(popup: PopupInternals): void {
  const el = popup._container;
  if (!el) return;
  // Leaflet translates the popup to the attached point plus the source's popup anchor. The
  // anchor is a screen-space offset (a pin's popup sits above the pin), so the turn is about
  // the attached point itself; offsetLeft/Top are where layout puts the box before that
  // translation, including the stylesheet's margins.
  const anchor = L.point(popup._getAnchor());
  counterRotate(el, -anchor.x - el.offsetLeft, -anchor.y - el.offsetTop);
}

/**
 * Popup auto-pan against the viewport. Leaflet's own compares the popup with the container,
 * which while turned is a larger square in a rotated frame; the popup is upright on screen,
 * so the comparison is made there and the pan turned back.
 */
function turnedAdjustPan(popup: PopupInternals): void {
  const el = popup._container;
  if (!popup.options.autoPan || !el) return;
  const map = popup._map;
  (map as unknown as MapInternals)._panAnim?.stop();
  // keepInView re-runs this on the moveend of its own pan; that pass must do nothing.
  if (popup._autopanning) {
    popup._autopanning = false;
    return;
  }
  const marginBottom = parseInt(L.DomUtil.getStyle(el, 'marginBottom') ?? '', 10) || 0;
  const height = el.offsetHeight + marginBottom;
  const popupAnchor = L.point(popup._getAnchor());
  const attached = map.layerPointToContainerPoint(L.DomUtil.getPosition(el).subtract(popupAnchor));
  const fromCenter = rotateVec(attached.subtract(containerCenter(map)), bearingDeg);
  const viewport = viewportSize();
  const fallback = L.point(popup.options.autoPanPadding ?? [5, 5]);
  const pan = panIntoView(
    {
      x: viewport.x / 2 + fromCenter.x + popupAnchor.x + popup._containerLeft,
      y: viewport.y / 2 + fromCenter.y + popupAnchor.y - height - popup._containerBottom,
    },
    { x: popup._containerWidth, y: height },
    viewport,
    L.point(popup.options.autoPanPaddingTopLeft ?? fallback),
    L.point(popup.options.autoPanPaddingBottomRight ?? fallback),
  );
  if (pan.x === 0 && pan.y === 0) return;
  if (popup.options.keepInView) popup._autopanning = true;
  const turned = rotateVec(pan, -bearingDeg);
  map.fire('autopanstart').panBy([turned.x, turned.y]);
}

/**
 * Prototype patches. MUST run before any marker, popup, tooltip or draggable exists.
 *
 * These reach into Leaflet private methods (Draggable._updatePosition, Marker._setPos,
 * Popup._updatePosition / _animateZoom / _adjustPan, Tooltip._setPosition), under the same
 * exact-version pin as the GridLayer patches in map.ts. Each one defers to the original and
 * adds nothing while the map is not turned.
 */
export function installRotationPatches(): void {
  const dragProto = L.Draggable.prototype as unknown as DraggableInternals;
  const origUpdate = dragProto._updatePosition;
  dragProto._updatePosition = function (this: DraggableInternals): void {
    if (bearingDeg !== 0 && this._parentScale) {
      const off = this._newPos.subtract(this._startPos);
      const fixed = correctDragOffset(off, this._parentScale, bearingDeg);
      this._newPos = this._startPos.add(L.point(fixed.x, fixed.y));
    }
    origUpdate.call(this);
  };

  const markerProto = L.Marker.prototype as unknown as MarkerInternals;
  const origSetPos = markerProto._setPos;
  markerProto._setPos = function (this: MarkerInternals, pos: L.Point): void {
    origSetPos.call(this, pos);
    uprightMarker(this);
  };
  // Dragging a marker writes its transform directly, bypassing _setPos. 'drag' fires after
  // both the icon and the shadow have been written.
  L.Marker.addInitHook(function (this: L.Marker): void {
    this.on('drag', () => uprightMarker(this as unknown as MarkerInternals));
  });

  const popupProto = L.Popup.prototype as unknown as PopupInternals;
  const origPopupUpdate = popupProto._updatePosition;
  popupProto._updatePosition = function (this: PopupInternals): void {
    origPopupUpdate.call(this);
    uprightPopup(this);
  };
  // The zoom animation positions popups through its own method, which overwrites the
  // transform.
  const origPopupZoom = popupProto._animateZoom;
  popupProto._animateZoom = function (this: PopupInternals, e: unknown): void {
    origPopupZoom.call(this, e);
    uprightPopup(this);
  };
  const origAdjustPan = popupProto._adjustPan;
  popupProto._adjustPan = function (this: PopupInternals): void {
    if (rotationOn) turnedAdjustPan(this);
    else origAdjustPan.call(this);
  };

  // Every tooltip placement, including the zoom animation's, goes through _setPosition.
  const tooltipProto = L.Tooltip.prototype as unknown as TooltipInternals;
  const origTooltipPos = tooltipProto._setPosition;
  tooltipProto._setPosition = function (this: TooltipInternals, pos: L.Point): void {
    const direction = this.options.direction;
    if (bearingDeg !== 0 && direction === 'auto') {
      // 'auto' opens toward the middle of the map: judge left and right as seen on screen.
      const fromCenter = this._map.layerPointToContainerPoint(pos)
        .subtract(containerCenter(this._map));
      this.options.direction = rotateVec(fromCenter, bearingDeg).x < 0 ? 'right' : 'left';
    }
    origTooltipPos.call(this, pos);
    this.options.direction = direction;
    const el = this._container;
    if (!el) return;
    const topLeft = L.DomUtil.getPosition(el);
    counterRotate(el, pos.x - topLeft.x - el.offsetLeft, pos.y - topLeft.y - el.offsetTop);
  };
}

/**
 * Move Leaflet's controls out of the map container into an unrotated sibling layer, so
 * they do not turn with the map. Done once, the first time the map is about to turn, and
 * not undone: the layer sits where the controls always were, so north-up afterwards looks
 * the same. The layer carries the container classes leaflet.css scopes control styles to.
 */
function detachControls(map: L.Map): void {
  const controls = (map as unknown as MapInternals)._controlContainer;
  if (!controls || controls.parentElement?.classList.contains('map-ui-layer')) return;
  const container = map.getContainer();
  // Directly after #map rather than at the end of <body>: overlays appended to <body> later
  // (the toast, dialogs) share z-index levels with the controls and rely on DOM order to
  // paint above them, as they did when the controls were inside the map.
  const ui = L.DomUtil.create('div', 'leaflet-container map-ui-layer');
  container.insertAdjacentElement('afterend', ui);
  for (const cls of ['leaflet-touch', 'leaflet-retina']) {
    if (container.classList.contains(cls)) ui.classList.add(cls);
  }
  ui.appendChild(controls);
}

/** Container geometry: the covering square while rotation is on, the stylesheet's box otherwise. */
function applyGeometry(map: L.Map): void {
  const el = map.getContainer();
  document.body.classList.toggle('map-rotated', rotationOn);
  if (rotationOn) {
    const { x: w, y: h } = viewportSize();
    const side = coveringSquareSide({ x: w, y: h }, { x: window.screen.width, y: window.screen.height });
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    el.style.width = `${side}px`;
    el.style.height = `${side}px`;
    el.style.left = `${(w - side) / 2}px`;
    el.style.top = `${(h - side) / 2}px`;
    el.style.transformOrigin = '50% 50%';
    el.style.transform = `rotate(${bearingDeg}deg)`;
  } else {
    // Remove exactly what was set above, and nothing else the container may carry inline.
    for (const prop of ['right', 'bottom', 'width', 'height', 'left', 'top', 'transform-origin', 'transform']) {
      el.style.removeProperty(prop);
    }
  }
  // Default pan: true keeps the geographic centre at the container centre, which is also
  // the viewport centre because the square grows symmetrically about it.
  map.invalidateSize();
}

/**
 * Re-run the upright counter-rotation on everything already placed.
 *
 * map.eachLayer() reaches markers inside a LayerGroup or FeatureGroup too (the dropped pin,
 * search results, cue markers): LayerGroup.onAdd and LayerGroup.addLayer both hand every
 * child to map.addLayer(), which registers it in the map's own layer table.
 */
function refreshUpright(map: L.Map): void {
  map.eachLayer((layer) => {
    if (layer instanceof L.Marker) {
      // Marker.update() re-runs _setPos; @types/leaflet omits it.
      (layer as unknown as { update(): void }).update();
    } else if (layer instanceof L.Popup || layer instanceof L.Tooltip) {
      // Position only: update() would also rewrite the content, dropping focus from a field
      // inside it, and auto-pan the map on every bearing step.
      (layer as unknown as { _updatePosition(): void })._updatePosition();
    }
  });
}

/** Point the arrow keys' pan offsets along the screen's axes rather than the container's. */
function syncKeyboardPan(map: L.Map): void {
  const keyboard = (map as unknown as { keyboard?: KeyboardInternals }).keyboard;
  if (!keyboard) return;
  keyboard._setPanDelta(map.options.keyboardPanDelta ?? 80);
  if (bearingDeg === 0 || !keyboard._panKeys) return;
  for (const [code, [x, y]] of Object.entries(keyboard._panKeys)) {
    const turned = rotateVec({ x, y }, -bearingDeg);
    keyboard._panKeys[code] = [turned.x, turned.y];
  }
}

/**
 * Turn rotation on or off and set the bearing, holding `pivot` still on screen.
 *
 * The container turns about the viewport centre, so a pivot away from the centre would
 * swing round it; the map is panned by the difference so the turn reads as being about the
 * pivot instead. A pivot that is off screen is ignored: turning about a point the user cannot
 * see would swing the viewed area round it, so the map turns about the screen centre.
 * Geometry is only touched when rotation switches on or off — a bearing step
 * is one transform write, not a resize and a tile reload.
 */
function setRotation(map: L.Map, on: boolean, deg: number, pivot: L.LatLng | null): void {
  const next = on ? deg : 0;
  if (on === rotationOn && next === bearingDeg) return;

  let pan: { x: number; y: number } | null = null;
  if (pivot !== null) {
    const fromCenter = map.latLngToContainerPoint(pivot).subtract(containerCenter(map));
    if (isOnScreen(fromCenter, viewportSize(), bearingDeg)) {
      pan = pivotPanOffset(fromCenter, bearingDeg, next);
    }
  }

  const geometryChanged = on !== rotationOn;
  if (on && !hasRotated) {
    hasRotated = true;
    detachControls(map);
  }
  rotationOn = on;
  bearingDeg = next;
  if (geometryChanged) applyGeometry(map);
  else map.getContainer().style.transform = `rotate(${bearingDeg}deg)`;

  if (pan !== null && (Math.abs(pan.x) > 0.5 || Math.abs(pan.y) > 0.5)) {
    map.panBy([pan.x, pan.y], { animate: false });
  }
  syncKeyboardPan(map);
  refreshUpright(map);
  bearingListeners.forEach((listener) => listener());
}

/** Bearing the map is turned to, or null while it is not turned. */
export function turnedMapBearing(): number | null {
  return rotationOn ? bearingDeg : null;
}

/** Call `listener` after every change to turnedMapBearing(). Returns the unsubscribe. */
export function onMapBearingChange(listener: () => void): () => void {
  bearingListeners.add(listener);
  return () => { bearingListeners.delete(listener); };
}

/**
 * A north-aligned area around the screen centre that stays wholly visible at any bearing,
 * for preselecting a region on a turned map. Null while the map is not turned.
 */
export function turnedSelectionBounds(map: L.Map): L.LatLngBounds | null {
  if (!rotationOn) return null;
  const half = alwaysVisibleSquareSide(viewportSize(), SELECTION_MARGIN_PX) / 2;
  const center = containerCenter(map);
  return L.latLngBounds(
    map.containerPointToLatLng(center.subtract([half, half])),
    map.containerPointToLatLng(center.add([half, half])),
  );
}

/**
 * Make the map's two public "what fits / what shows" methods answer for the screen while the
 * map is turned, rather than for the oversized square. getSize() is deliberately left alone:
 * Leaflet's renderer, tiles and projections need the real container size.
 */
function patchViewportQueries(map: L.Map): void {
  // fitBounds and flyToBounds both pick their zoom here. Their asymmetric-padding centre
  // offset is applied in the container frame; every caller in this app pads symmetrically.
  const stockGetBoundsZoom = map.getBoundsZoom.bind(map);
  map.getBoundsZoom = (bounds: L.LatLngBoundsExpression, inside?: boolean, padding?: L.Point): number => {
    if (!rotationOn || inside) return stockGetBoundsZoom(bounds, inside, padding);
    const target = L.latLngBounds(bounds as L.LatLngBoundsLiteral);
    const zoom = map.getZoom() || 0;
    const box = L.bounds(
      map.project(target.getSouthEast(), zoom),
      map.project(target.getNorthWest(), zoom),
    ).getSize();
    const turned = turnedFitPadding(
      box, map.getSize(), viewportSize(), L.point(padding ?? [0, 0]), bearingDeg,
    );
    return stockGetBoundsZoom(target, false, L.point(turned.x, turned.y));
  };

  // Geographic bounds of what is on screen: the box around the turned viewport. The address
  // search biases its results with this. The override applies to EVERY caller, libraries
  // included: while turned, do not read getBounds() as the extent of the container. For that,
  // convert the corners of getSize() with containerPointToLatLng.
  const stockGetBounds = map.getBounds.bind(map);
  map.getBounds = (): L.LatLngBounds => {
    if (!rotationOn) return stockGetBounds();
    const center = containerCenter(map);
    return L.latLngBounds(
      viewportCorners(viewportSize(), bearingDeg)
        .map((corner) => map.containerPointToLatLng(center.add([corner.x, corner.y]))),
    );
  };
}

/**
 * Container point for a client (viewport) position, correct at any bearing.
 *
 * For callers that hold raw touch coordinates rather than a MouseEvent — double-tap zoom and
 * long-press pin drop. The bounding rect of a rotated square is not Leaflet's container
 * frame, so they must not subtract it themselves. mouseEventToContainerPoint reads only
 * clientX and clientY, which is what makes the narrowed argument sound.
 */
export function clientToContainerPoint(map: L.Map, clientX: number, clientY: number): L.Point {
  const position: Pick<MouseEvent, 'clientX' | 'clientY'> = { clientX, clientY };
  return map.mouseEventToContainerPoint(position as MouseEvent);
}

/**
 * Say why the map is turned and why the compass does not move it, for someone who opened a
 * link carrying `?rotate=`. Not the shared toast: the first GPS fix clears that one.
 */
function announceFixedBearing(deg: number): void {
  const notice = document.createElement('div');
  notice.className = 'fixed-bearing-notice';
  notice.setAttribute('role', 'status');
  notice.textContent = `Map held at ${deg}° by ?rotate`;
  notice.style.animationDuration = `${FIXED_BEARING_NOTICE_MS}ms`;
  document.body.appendChild(notice);
  setTimeout(() => notice.remove(), FIXED_BEARING_NOTICE_MS);
}

/** Instance wiring. Call once, after createMap(). */
export function attachMapOrientation(map: L.Map): void {
  mapRef = map;
  fixedBearingDeg = parseFixedBearing(window.location.search);
  if (fixedBearingDeg !== null) announceFixedBearing(fixedBearingDeg);
  const container = map.getContainer();
  patchViewportQueries(map);

  // Every Leaflet input path that needs a container point — map clicks and contextmenu
  // (pin drop), canvas hit-testing, pinch, wheel, box zoom — goes through this method.
  const stockMouseEventToContainerPoint = map.mouseEventToContainerPoint.bind(map);
  map.mouseEventToContainerPoint = (e: MouseEvent): L.Point => {
    if (!rotationOn) return stockMouseEventToContainerPoint(e);
    const rect = container.getBoundingClientRect();
    const p = screenToContainer(
      { x: e.clientX, y: e.clientY },
      { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      { x: container.offsetWidth, y: container.offsetHeight },
      bearingDeg,
    );
    return L.point(p.x - container.clientLeft, p.y - container.clientTop);
  };

  // One geometry pass per frame: iOS fires resize repeatedly while the URL bar and the
  // keyboard animate, and each pass is a synchronous invalidateSize().
  let resizeRaf: number | null = null;
  window.addEventListener('resize', () => {
    if (!rotationOn || resizeRaf !== null) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = null;
      if (rotationOn) applyGeometry(map);
    });
  });
}

/**
 * Whether a finger or mouse button is down on something draggable: the map, a pin or a
 * region handle. Leaflet's static record of it, cleared on release (and when a second
 * finger turns the drag into a pinch).
 */
function dragInProgress(): boolean {
  return Boolean((L.Draggable as unknown as { _dragging?: unknown })._dragging);
}

/**
 * Bring the map's rotation in line with the orientation mode and the heading currently
 * drawn on the position marker. Cheap when nothing changes, so it is safe to call from
 * the heading indicator at orientation-event rate. A no-op until attachMapOrientation().
 *
 * The bearing is held while a drag is in progress: Leaflet measures a drag from where it
 * started, so the patched offset correction would turn the whole distance already dragged
 * and swing the content out from under the finger (#373). The first call after release
 * catches up. Returning to north-up is a deliberate choice and is never held.
 */
export function updateMapOrientation(state: AppState): void {
  const map = mapRef;
  if (map === null) return;
  const pivot = state.youAreHereLocation;
  if (fixedBearingDeg !== null) {
    setRotation(map, true, fixedBearingDeg, pivot);
    return;
  }

  const mode = effectiveOrientationMode(state.compassPermission === 'granted', state.orientationMode);
  if (mode === 'north-up') {
    setRotation(map, false, 0, pivot);
    return;
  }
  // No heading yet: there is nothing to point up, so the map stays as it is.
  const heading = state.shownHeadingDeg;
  if (heading === null || dragInProgress()) return;
  setRotation(map, true, nextMapBearing(bearingDeg, heading, BEARING_STEP_DEG), pivot);
}
