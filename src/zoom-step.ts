/**
 * Intent: Preload the target tile level on a one-level zoom step and cross-fade it in over
 *         the level being left, while every other zoom still holds its level until it settles.
 * Context: A "step" is a double-tap or double-click, a +/- button or a keyboard +/- (#400).
 *          Pinch, wheel and flyTo keep the #287 behaviour: no loads until the zoom settles.
 * Pattern: Pure helpers at the top (unit-tested); a small controller that marks a step's
 *          intent from the DOM; and an instance patch on each raster GridLayer's private
 *          zoom and prune hooks.
 */
import L from 'leaflet';

/** Length of the cross-fade. Matches Leaflet's zoom transition (0.25s in leaflet.css) and
 *  the `tile-step-fade-in` animation in style.css; change all three together. */
export const STEP_FADE_MS = 250;

/** The longest a layer keeps its old level after a step, however long the new tiles take.
 *  Past this the old level is pruned anyway, so a stalled request cannot pin it in memory.
 *  Counted from the LATEST step, not the first unresolved one: repeated steps keep the hold
 *  going until 4 s after the user stops. A cap counted from the first step would cut a later
 *  step's fade off part-way and prune the old level from under its still-transparent tiles. */
export const STEP_HOLD_CAP_MS = 4000;

/** True when a zoom moves exactly one whole level: the only kind this module treats as a
 *  step. Shift-click and shift-key zoom move three levels, so they stay on the held path. */
export function isOneLevelStep(fromZoom: number, toZoom: number): boolean {
  return Math.abs(toZoom - fromZoom) === 1;
}

/** How long to wait before the old level may be pruned: until the last tile to load has
 *  finished its fade. Zero once that has passed. */
export function msUntilFadesEnd(lastLoadAt: number, now: number, fadeMs = STEP_FADE_MS): number {
  return Math.max(0, lastLoadAt + fadeMs - now);
}

/** Half the size of the area a level must cover, in that level's pixels, for a view at
 *  `viewZoom`. Same formula as GridLayer._getTiledPixelBounds; see stepAwareZoom for why
 *  a step evaluates it at the TARGET zoom. The 2^dz scale is map.getZoomScale under
 *  EPSG:3857, the only CRS this app uses. */
export function tiledHalfSize(
  size: { x: number; y: number }, viewZoom: number, tileZoom: number,
): { x: number; y: number } {
  const scale = Math.pow(2, viewZoom - tileZoom);
  return { x: size.x / (scale * 2), y: size.y / (scale * 2) };
}

/** True when `keyCode` is one of Leaflet's keyboard zoom keys. */
export function isZoomKey(keyCode: number, codes: { zoomIn: number[]; zoomOut: number[] }): boolean {
  return codes.zoomIn.includes(keyCode) || codes.zoomOut.includes(keyCode);
}

export interface ZoomSteps {
  /** Mark that the user just asked for a one-level step. Call it before the zoom starts. */
  markIntent(): void;
  /** The target zoom while a step's animation runs, or null when no step is under way. */
  stepTarget(): number | null;
  /** True when the user asked for reduced motion: steps then snap, with no fade. */
  reduceMotion(): boolean;
}

/** Leaflet's keyboard zoom key table (Map.Keyboard.prototype.keyCodes, Leaflet 1.9.4). */
interface KeyboardHandlerClass {
  prototype: { keyCodes: { zoomIn: number[]; zoomOut: number[] } };
}

/**
 * Decide, for each zoom animation, whether it is a step.
 *
 * Intent comes from the controls that take one discrete step: the map's `dblclick` (which
 * Leaflet also fires for its simulated touch double-tap), the zoom control's buttons, and
 * Leaflet's keyboard zoom keys. The app's own touch double-tap calls markIntent itself. The
 * zoomanim that follows confirms it: a live intent, a one-level change, and no `noUpdate`
 * (pinch and flyTo set it).
 *
 * An intent lives for two animation frames. Each of those controls zooms synchronously,
 * and Map._tryAnimatedZoom fires zoomanim from the next requestAnimFrame, so the zoom it
 * belongs to always arrives in the first frame. Clearing it a frame after that, rather than
 * after a wall-clock window, matters when the control does not zoom at all (+ at max zoom,
 * a double-click while double-click zoom is disabled): an unclaimed intent must not still
 * be live when a wheel zoom arrives. ScrollWheelZoom waits 40 ms (wheelDebounceTime)
 * before zooming, which is more than two frames.
 *
 * MUST be created before any raster layer is added to the map. Leaflet runs `zoomanim`
 * listeners in the order they were added, so this one has to run before the layers'.
 */
export function createZoomSteps(map: L.Map, zoomControl: L.Control.Zoom): ZoomSteps {
  const container = map.getContainer();
  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const zoomKeys = (L.Map as unknown as { Keyboard: KeyboardHandlerClass }).Keyboard.prototype.keyCodes;
  let intent = false;
  let intentGeneration = 0; // a newer mark keeps its own two frames, so an older clear yields
  let target: number | null = null;

  const markIntent = (): void => {
    intent = true;
    const generation = ++intentGeneration;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (generation === intentGeneration) intent = false;
    }));
  };

  map.on('dblclick', markIntent);
  // Capture phase: Control.Zoom stops each button's click from propagating (DomEvent.stop),
  // so a listener on the bubble phase never hears it.
  zoomControl.getContainer()?.addEventListener('click', markIntent, { capture: true });
  container.addEventListener('keydown', (e: KeyboardEvent) => {
    if (isZoomKey(e.keyCode, zoomKeys)) markIntent();
  });

  map.on('zoomanim', (e: L.ZoomAnimEvent) => {
    // While zoomanim fires, map.getZoom() is still the zoom being left: Map._animateZoom
    // fires the event before its _move.
    const isStep = intent && isOneLevelStep(map.getZoom(), e.zoom) && !e.noUpdate;
    intent = false;
    target = isStep ? e.zoom : null;
    container.classList.toggle('map-step-zoom', isStep);
  });
  map.on('zoomend', () => {
    target = null;
    container.classList.remove('map-step-zoom');
  });

  return {
    markIntent,
    stepTarget: () => target,
    reduceMotion: () => motionQuery.matches,
  };
}

/** Leaflet GridLayer internals that @types/leaflet doesn't declare.
 *
 *  Verified against Leaflet 1.9.4. These are private and the casts below hide any
 *  signature change from tsc, so package.json pins leaflet to an exact version.
 *  A bump has to be a deliberate, reviewed act, not a transparent `npm update`. If
 *  you raise it, re-read GridLayer._setView, _update, _getTiledPixelBounds, _tileReady,
 *  _pruneTiles and Map._animateZoom / _onZoomTransitionEnd first. */
interface GridLayerZoomInternals {
  _map: L.Map | null;
  _tileZoom: number | undefined;
  _setView(center: L.LatLng, zoom: number, noPrune: boolean, noUpdate: boolean): void;
  _animateZoom(e: L.ZoomAnimEvent): void;
  _getTiledPixelBounds(center: L.LatLng): L.Bounds;
  _pruneTiles(): void;
}

/**
 * Give a raster layer two zoom behaviours.
 *
 * **Held (pinch, wheel, flyTo, multi-level jumps).** The #287 behaviour. GridLayer's
 * _animateZoom hands the zoomanim event's `noUpdate` straight to _setView, and _setView
 * skips its whole update block (new level, _abortLoading, _resetGrid, _update,
 * _pruneTiles) when `noUpdate` is truthy and `updateWhenZooming` is false. Only
 * _setZoomTransforms still runs, so the level already on screen scales smoothly to the
 * target. Forcing `noUpdate` covers wheel zoom, which passes it undefined. Loading resumes
 * at Map._onZoomTransitionEnd: `zoom` -> _resetView -> a full _setView.
 *
 * **Step (one level, from a discrete control).** _setView runs its update with
 * `noPrune`, so the target level is created and its tiles requested as the animation
 * starts. _updateLevels gives a new level the transform for the CURRENT view and forces a
 * reflow before _setZoomTransforms moves every level to the target, so the new level
 * scales in step with the old one rather than appearing at its final size. Each tile that
 * loads fades in over the old level (`tile-step-fade-in`, style.css), whether it arrives
 * during the animation or after it.
 *
 * Two private hooks make the step work:
 * - _getTiledPixelBounds is evaluated at the target zoom. Leaflet uses
 *   max(target, current) while animating, which for a zoom OUT is the smaller current view,
 *   so the margin the zoom reveals would load only after it ended.
 * - _pruneTiles is held until the last tile has finished fading. With fadeAnimation off,
 *   _tileReady prunes on every arrival, and that would remove the old level from under a
 *   tile that is still transparent. Every event that can end the hold (a tile arriving or
 *   failing, the zoom ending) already calls _pruneTiles, so the hold re-checks itself then,
 *   with STEP_HOLD_CAP_MS as a backstop.
 *
 * MUST run before the layer is added to a map: GridLayer.getEvents() captures
 * `this._animateZoom` by reference when Leaflet wires the layer up in onAdd.
 */
export function stepAwareZoom(layer: L.GridLayer, steps: ZoomSteps): void {
  const internals = layer as unknown as GridLayerZoomInternals;
  const basePixelBounds = internals._getTiledPixelBounds.bind(layer);
  const basePrune = internals._pruneTiles.bind(layer);

  // When the current hold began, and when its newest tile loaded. null: no hold.
  let holdStartedAt: number | null = null;
  let lastLoadAt = 0;
  let pruneTimer: ReturnType<typeof setTimeout> | undefined;

  const fadeLeft = (): number =>
    msUntilFadesEnd(lastLoadAt, performance.now(), steps.reduceMotion() ? 0 : STEP_FADE_MS);

  const dropHold = (): void => {
    holdStartedAt = null;
    if (pruneTimer !== undefined) clearTimeout(pruneTimer);
    pruneTimer = undefined;
  };

  const endHold = (): void => {
    dropHold();
    basePrune();
  };

  // `wait` is the time left on the newest tile's fade. When the check finds the layer still
  // zooming or loading, it re-checks a fade length later rather than every frame: the next
  // arrival calls _pruneTiles and reschedules it sooner anyway.
  const scheduleHoldCheck = (wait = fadeLeft()): void => {
    if (pruneTimer !== undefined) clearTimeout(pruneTimer);
    pruneTimer = setTimeout(() => {
      pruneTimer = undefined;
      if (holdStartedAt === null) return;
      const capped = performance.now() - holdStartedAt >= STEP_HOLD_CAP_MS;
      const settled = steps.stepTarget() === null && !layer.isLoading() && fadeLeft() === 0;
      if (capped || settled || !internals._map) endHold();
      else scheduleHoldCheck(STEP_FADE_MS);
    }, wait);
  };

  internals._animateZoom = (e: L.ZoomAnimEvent): void => {
    if (steps.stepTarget() === null) {
      // A held zoom owns its own pruning, so a hold left over from an earlier step is
      // dropped: kept, it would divert this zoom's settle-time prune into the step's
      // re-check and keep the stale level for up to STEP_HOLD_CAP_MS. Dropped WITHOUT a
      // prune: Leaflet prunes when this zoom settles, by which time the earlier step's
      // fades, 250 ms at most, have run their course. Tiles arriving from now on swap in
      // hard, as on every held zoom.
      dropHold();
      internals._setView(e.center, e.zoom, true, true);
      return;
    }
    holdStartedAt = performance.now();
    lastLoadAt = holdStartedAt;
    internals._setView(e.center, e.zoom, true, false);
  };

  internals._getTiledPixelBounds = (center: L.LatLng): L.Bounds => {
    const target = steps.stepTarget();
    const map = internals._map;
    const tileZoom = internals._tileZoom;
    if (target === null || !map || tileZoom === undefined) return basePixelBounds(center);
    const pixelCenter = map.project(center, tileZoom).floor();
    const half = tiledHalfSize(map.getSize(), target, tileZoom);
    return L.bounds(pixelCenter.subtract([half.x, half.y]), pixelCenter.add([half.x, half.y]));
  };

  internals._pruneTiles = (): void => {
    if (holdStartedAt === null) {
      basePrune();
      return;
    }
    scheduleHoldCheck();
  };

  // Leaflet adds `leaflet-tile-loaded` and fires `tileload` in the same task, so the fade
  // class lands before the tile's first visible frame. A failed tile fires `tileerror`
  // instead and gets no fade: the offline fallback paints it, and a hard swap is honest
  // about that.
  layer.on('tileload', (e: L.TileEvent) => {
    if (holdStartedAt === null) return;
    lastLoadAt = performance.now();
    if (steps.reduceMotion()) return;
    const tile = e.tile;
    tile.classList.add('tile-step-fade-in');
    tile.addEventListener('animationend', () => tile.classList.remove('tile-step-fade-in'), { once: true });
  });
  layer.on('tileerror', () => {
    if (holdStartedAt !== null) lastLoadAt = performance.now();
  });
}
