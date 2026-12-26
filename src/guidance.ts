// Routed-guidance state machine + top banner UI.

let bannerEl: HTMLElement | null = null;
let bannerTapHandler: (() => void) | null = null;
let startHandler: (() => void) | null = null;

/**
 * Register what happens when the user starts guidance — turning on active follow, in
 * practice. Injected for the same reason as the banner tap handler: guidance does not
 * own the locate state.
 */
export function setGuidanceStartHandler(handler: () => void): void {
  startHandler = handler;
}

/**
 * Register what a tap on the guidance banner does — re-centering, in practice.
 *
 * Kept as an injected callback rather than a guidance.ts import of the locate state:
 * guidance owns a banner, not the map's follow mode, and wiring it the other way would
 * make the routing module depend on locate internals to deliver one gesture.
 *
 * The banner content is aria-hidden (it repaints on every GPS fix; the live region
 * announces instead), so this tap target is deliberately NOT the accessible path to
 * re-centering — the locate button in the bottom-left cluster is, and it is always
 * present, whereas the banner exists only while a route is running.
 */
export function setGuidanceBannerTapHandler(handler: () => void): void {
  bannerTapHandler = handler;
  bannerEl?.classList.add('guidance-banner--tappable');
}
// Feeds off the GPS stream from location.ts via updateGuidance(); fetches
// routes from routing.ts; renders maneuvers / off-route / arrived states.

import L from 'leaflet';
import type { AppState } from './types';
import type { Costing, Route } from './routing';
import { fetchRoute, lowTrafficApplies } from './routing';
import { haversineDistance, pointToSegmentMeters, routeProgress, splitRoute } from './geo';
import { formatDistance } from './units';
import { showAlertDialog } from './dialog';
import { escapeHtml } from './html';

const DEFAULT_DOC_TITLE = 'webmap.dev';

// Surface a routing failure in a dialog — a toast is hidden behind the tray.
function showRoutingError(err: unknown, title = 'Routing unavailable'): void {
  const detail = err instanceof Error ? err.message : String(err);
  const message = detail
    ? detail.charAt(0).toUpperCase() + detail.slice(1)
    : 'Could not reach the routing service. Please try again.';
  showAlertDialog({ title, message });
}


// Profile-dependent thresholds (metres). `auto` is the default fallback if a
// future Costing value lands here before the maps are updated.
const ARRIVAL_RADIUS_M: Record<Costing, number> = {
  auto: 25,
  pedestrian: 10,
  bicycle: 15,
};
const OFF_ROUTE_THRESHOLD_M: Record<Costing, number> = {
  auto: 30,
  pedestrian: 15,
  bicycle: 20,
};
function arrivalRadius(c: Costing): number { return ARRIVAL_RADIUS_M[c] ?? ARRIVAL_RADIUS_M.auto; }
function offRouteThreshold(c: Costing): number { return OFF_ROUTE_THRESHOLD_M[c] ?? OFF_ROUTE_THRESHOLD_M.auto; }
const OFF_ROUTE_STREAK = 3;
const RECALC_THROTTLE_MS = 15_000;
const ARRIVED_TRANSIENT_MS = 3_000;
const STEP_ADVANCE_RADIUS_M = 10;

const ROUTE_COLORS: Record<Costing, string> = {
  auto: '#4287f5',
  bicycle: '#16a34a',
  pedestrian: '#9333ea',
};
const ROUTE_GLOW_COLORS: Record<Costing, string> = {
  auto: 'rgba(66,135,245,0.25)',
  bicycle: 'rgba(22,163,74,0.25)',
  pedestrian: 'rgba(147,51,234,0.25)',
};
function routeColor(c: Costing): string { return ROUTE_COLORS[c] ?? ROUTE_COLORS.auto; }
function routeGlowColor(c: Costing): string { return ROUTE_GLOW_COLORS[c] ?? ROUTE_GLOW_COLORS.auto; }
function routeLineOpts(c: Costing): L.PolylineOptions {
  return {
    color: routeColor(c),
    weight: 4,
    smoothFactor: 2,
    interactive: false,
  };
}
function routeGlowOpts(c: Costing): L.PolylineOptions {
  return {
    color: routeGlowColor(c),
    weight: 14,
    smoothFactor: 2,
    interactive: false,
  };
}

// Travelled stretch: the costing colour at 85% translucency. It is drawn instead of the full
// line, not over it, so the opaque line and glow are trimmed to what remains (see updateTraveled).
const ROUTE_TRAVELED_OPACITY = 0.15;
function routeTraveledOpts(c: Costing): L.PolylineOptions {
  return { ...routeLineOpts(c), opacity: ROUTE_TRAVELED_OPACITY };
}

const DEST_ICON = L.divIcon({
  className: 'guidance-dest-marker',
  html: '<div class="guidance-dest-marker__inner"></div>',
  iconSize: [24, 24],
  iconAnchor: [12, 12],
});

let storedActivatePolling: (() => void) | null = null;
let storedDeactivatePolling: (() => void) | null = null;
let arrivedTimer: ReturnType<typeof setTimeout> | null = null;
const guidanceRenderListeners = new Set<() => void>();

/**
 * Text a screen reader should hear, which is deliberately NOT what the banner
 * shows. The visible dashboard carries distance and ETA, and those change on
 * every accepted GPS fix — putting them in a live region re-announces the whole
 * instruction roughly once a second, which is unusable. This returns only what
 * genuinely changes: the current maneuver, and status transitions.
 *
 * The wording intentionally differs from renderGuidanceDashboard()'s, which is
 * abbreviated to fit the banner ("Off route — recalculating…" vs "Off route,
 * recalculating"). Spoken copy wants punctuation a reader handles well and no
 * ellipses. Keep the two in step when adding a status.
 */
export function guidanceAnnouncement(state: AppState): string {
  const g = state.guidance;
  if (g.status === 'idle') return '';
  if (g.status === 'routing') {
    return `Routing to ${g.destination?.label ?? 'destination'}`;
  }
  if (g.status === 'arrived') {
    return g.destination ? `Arrived at ${g.destination.label}` : 'Arrived';
  }
  if (g.status === 'off-route') return 'Off route, recalculating';

  const route = g.route;
  if (!route) return '';
  const step = route.steps[Math.min(g.currentStepIdx, route.steps.length - 1)];
  return step?.instruction ?? '';
}

/**
 * Mounts the turn-by-turn banner and captures the GPS polling callbacks.
 *
 * The banner is a fixed element on document.body rather than a Leaflet control:
 * it spans the top of the viewport, which no single control corner does, and it
 * has to sit above the corner containers rather than stack inside one.
 * renderGuidanceDashboard() returns '' while idle, so the banner is only
 * visible during navigation — that's when covering the search bar is the right
 * trade, and it stays out of the way entirely the rest of the time.
 *
 * Sighted and assistive output are split on purpose: the banner is aria-hidden
 * and repaints on every fix, while a separate live region receives only
 * guidanceAnnouncement() and only when that text actually changes (#258).
 */
export function addGuidanceControl(
  map: L.Map,
  state: AppState,
  activatePolling: () => void,
  deactivatePolling: () => void,
): void {
  void map;
  storedActivatePolling = activatePolling;
  storedDeactivatePolling = deactivatePolling;

  const banner = document.createElement('div');
  banner.className = 'guidance-banner';
  bannerEl = banner;
  // Order-independent with setGuidanceBannerTapHandler: whichever runs second applies
  // the class. main.ts registers the handler after addGuidanceControl today, but a
  // affordance that silently depends on call order is a trap for the next edit.
  if (bannerTapHandler !== null) banner.classList.add('guidance-banner--tappable');
  // Tap-to-recenter. The listener sits on the container, not on rendered content:
  // renderBanner replaces innerHTML on every fix, so anything bound inside would be
  // discarded within the second.
  banner.addEventListener('click', () => { bannerTapHandler?.(); });
  // Hidden from assistive tech: it repaints on every GPS fix, and the live
  // region below is what announces. Without this the banner's own text would
  // be read again on each repaint.
  banner.setAttribute('aria-hidden', 'true');
  document.body.appendChild(banner);

  const live = document.createElement('div');
  live.className = 'sr-only';
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  // Announce the region as a whole. textContent replacement is already atomic in
  // practice, but this removes any doubt about partial reads across readers.
  live.setAttribute('aria-atomic', 'true');
  document.body.appendChild(live);

  let lastAnnounced = '';
  const renderBanner = (): void => {
    const html = renderGuidanceDashboard(state);
    banner.innerHTML = html;
    banner.classList.toggle('guidance-banner--visible', html !== '');

    // Writing identical text to a live region still re-announces it, so compare
    // before touching the DOM. The announcement excludes distance/ETA, so this
    // stays quiet through the fixes that only move those.
    const announcement = guidanceAnnouncement(state);
    if (announcement !== lastAnnounced) {
      lastAnnounced = announcement;
      live.textContent = announcement;
    }
  };

  renderBanner();
  onGuidanceRender(renderBanner);
}

// ── Public state-machine API ───────────────────────────────────────────────

export function onGuidanceRender(listener: () => void): () => void {
  guidanceRenderListeners.add(listener);
  return () => {
    guidanceRenderListeners.delete(listener);
  };
}

export function renderGuidanceDashboard(state: AppState): string {
  const g = state.guidance;

  if (g.status === 'idle') return '';

  if (g.status === 'routing') {
    return guidanceStatusHtml(`Routing to ${escapeHtml(g.destination?.label ?? '?')}…`);
  }

  if (g.status === 'arrived') {
    return '<div class="guidance-arrived">' +
      `Arrived${g.destination ? ' at ' + escapeHtml(g.destination.label) : ''}` +
      '</div>';
  }

  const route = g.route;
  if (!route) return '';

  if (g.status === 'off-route') {
    return guidanceStatusHtml('Off route — recalculating…');
  }

  if (g.recalcInFlight) {
    return guidanceStatusHtml(`Updating ${escapeHtml(costingLabel(g.costing))} route…`);
  }

  const stepIdx = Math.min(g.currentStepIdx, route.steps.length - 1);
  const step = route.steps[stepIdx];
  const remaining = g.distanceToDestinationM ?? route.distanceM;
  const remainingFraction = route.distanceM > 0 ? remaining / route.distanceM : 1;
  const remainingDurationMs = route.durationS * 1000 * remainingFraction;
  const eta = new Date(Date.now() + remainingDurationMs);
  const etaStr = eta.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const dist = g.distanceToManeuverM ?? step?.lengthM ?? 0;

  return '<div class="guidance-row guidance-row--maneuver">' +
    `<span class="maneuver-icon">${maneuverIcon(step?.type ?? 0)}</span>` +
    `<span class="maneuver-distance">${formatDistance(dist)}</span>` +
    `<span class="maneuver-text">${escapeHtml(step?.instruction ?? '')}</span>` +
    '</div>' +
    '<div class="guidance-row guidance-row--summary">' +
    `<span>${formatDistance(remaining)}</span>` +
    '<span class="guidance-row__sep">·</span>' +
    `<span>ETA ${escapeHtml(etaStr)}</span>` +
    '<span class="guidance-row__sep">·</span>' +
    `<span class="guidance-mode-chip">${escapeHtml(g.costing)}</span>` +
    (g.lowTraffic && lowTrafficApplies(g.costing)
      ? '<span class="guidance-mode-chip">low traffic</span>'
      : '') +
    '</div>';
}

export async function startGuidance(
  state: AppState,
  map: L.Map,
  dest: { lat: number; lng: number; label: string },
  showToast?: (msg: string, durationMs?: number) => void,
): Promise<void> {
  if (state.guidance.status !== 'idle') {
    showToast?.('Stop current navigation first', 2500);
    return;
  }
  if (state.youAreHereLocation === null) {
    showToast?.('Enable location to navigate', 3000);
    return;
  }

  state.guidance.status = 'routing';
  state.guidance.destination = dest;
  startHandler?.();
  render();

  const ac = new AbortController();
  state.guidance.recalcInFlight = ac;

  try {
    const route = await fetchRoute({
      start: state.youAreHereLocation,
      dest: L.latLng(dest.lat, dest.lng),
      costing: state.guidance.costing,
      lowTraffic: state.guidance.lowTraffic,
      signal: ac.signal,
    });
    if (state.guidance.recalcInFlight !== ac) return; // newer fetch supersedes
    state.guidance.recalcInFlight = null;
    enterGuiding(state, map, route);
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') return;
    state.guidance.recalcInFlight = null;
    state.guidance.status = 'idle';
    state.guidance.destination = null;
    render();
    showRoutingError(err);
  }
}

export function setGuidanceCosting(
  state: AppState,
  map: L.Map,
  costing: Costing,
  showToast?: (msg: string, durationMs?: number) => void,
): Promise<boolean> {
  const previous = state.guidance.costing;
  return changeRoutingPreference(
    state, map, previous !== costing,
    () => { state.guidance.costing = costing; },
    () => { state.guidance.costing = previous; },
    "Couldn't change route type",
    'Enable location to update route type',
    showToast,
  );
}

/** Switch the low-traffic preference; re-routes immediately when a route is active. */
export function setGuidanceLowTraffic(
  state: AppState,
  map: L.Map,
  lowTraffic: boolean,
  showToast?: (msg: string, durationMs?: number) => void,
): Promise<boolean> {
  const previous = state.guidance.lowTraffic;
  return changeRoutingPreference(
    state, map, previous !== lowTraffic,
    () => { state.guidance.lowTraffic = lowTraffic; },
    () => { state.guidance.lowTraffic = previous; },
    "Couldn't change route preference",
    'Enable location to update route',
    showToast,
  );
}

/**
 * Apply a routing preference (costing, low-traffic roads) and, when a route is already active,
 * fetch a replacement for the current destination. On failure the preference is reverted so
 * the UI and the displayed route stay consistent. Resolves false when the change did not land.
 */
async function changeRoutingPreference(
  state: AppState,
  map: L.Map,
  changed: boolean,
  apply: () => void,
  revert: () => void,
  errorTitle: string,
  noLocationMsg: string,
  showToast?: (msg: string, durationMs?: number) => void,
): Promise<boolean> {
  if (!changed) return true;

  apply();

  const shouldReroute =
    state.guidance.status === 'routing' ||
    state.guidance.status === 'guiding' ||
    state.guidance.status === 'off-route';

  if (!shouldReroute) {
    render();
    return true;
  }

  const dest = state.guidance.destination;
  const here = state.youAreHereLocation;
  if (!dest || !here) {
    render();
    showToast?.(noLocationMsg, 3000);
    return true;
  }

  if (state.guidance.recalcInFlight) {
    state.guidance.recalcInFlight.abort();
    state.guidance.recalcInFlight = null;
  }

  const ac = new AbortController();
  state.guidance.recalcInFlight = ac;
  applyRouteStyle(state);
  render();

  try {
    const route = await fetchRoute({
      start: here,
      dest: L.latLng(dest.lat, dest.lng),
      costing: state.guidance.costing,
      lowTraffic: state.guidance.lowTraffic,
      signal: ac.signal,
    });
    if (state.guidance.recalcInFlight !== ac) return false;
    state.guidance.recalcInFlight = null;
    enterGuiding(state, map, route);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') return false;
    if (state.guidance.recalcInFlight === ac) state.guidance.recalcInFlight = null;
    revert();
    applyRouteStyle(state);
    render();
    showRoutingError(err, errorTitle);
    return false;
  }
}

export function stopGuidance(state: AppState, map: L.Map): void {
  if (state.guidance.status === 'idle') return;

  const wasActive =
    state.guidance.status === 'guiding' ||
    state.guidance.status === 'off-route' ||
    state.guidance.status === 'arrived';

  if (state.guidance.recalcInFlight) {
    state.guidance.recalcInFlight.abort();
    state.guidance.recalcInFlight = null;
  }
  if (arrivedTimer !== null) {
    clearTimeout(arrivedTimer);
    arrivedTimer = null;
  }
  if (state.guidance.routePolyline) map.removeLayer(state.guidance.routePolyline);
  if (state.guidance.routeGlow) map.removeLayer(state.guidance.routeGlow);
  if (state.guidance.routeTraveled) map.removeLayer(state.guidance.routeTraveled);
  if (state.guidance.destMarker) map.removeLayer(state.guidance.destMarker);

  if (wasActive) storedDeactivatePolling?.();

  document.title = DEFAULT_DOC_TITLE;

  state.guidance.status = 'idle';
  state.guidance.destination = null;
  state.guidance.route = null;
  state.guidance.routePolyline = null;
  state.guidance.routeGlow = null;
  state.guidance.routeTraveled = null;
  state.guidance.progressSegIdx = 0;
  state.guidance.destMarker = null;
  state.guidance.currentStepIdx = 0;
  state.guidance.distanceToManeuverM = null;
  state.guidance.distanceToDestinationM = null;
  state.guidance.offRouteStreak = 0;
  state.guidance.arrivedAt = null;
  render();
}

/** Called from location.ts on every accepted GPS fix. No-op when idle/routing/arrived. */
export function updateGuidance(e: L.LocationEvent, state: AppState, map: L.Map): void {
  if (
    state.guidance.status === 'idle' ||
    state.guidance.status === 'routing' ||
    state.guidance.status === 'arrived'
  ) {
    return;
  }

  const route = state.guidance.route;
  const dest = state.guidance.destination;
  if (!route || !dest) return;

  const here = e.latlng;

  // Approximate remaining distance: straight-line to destination. Updates the
  // pill's countdown so it doesn't flash full-route distance until arrival.
  const distToDest = haversineDistance(here.lat, here.lng, dest.lat, dest.lng);
  state.guidance.distanceToDestinationM = distToDest;

  // Arrived check: within radius of final destination
  if (distToDest <= arrivalRadius(state.guidance.costing)) {
    setArrived(state, map);
    return;
  }

  // Off-route check
  const threshold = offRouteThreshold(state.guidance.costing);
  let minDist = Infinity;
  for (let i = 0; i < route.coords.length - 1; i++) {
    const a = route.coords[i]!;
    const b = route.coords[i + 1]!;
    const d = pointToSegmentMeters(here, a, b);
    if (d < minDist) minDist = d;
    if (d < threshold) break;
  }

  if (minDist > threshold) {
    state.guidance.offRouteStreak += 1;
    if (state.guidance.offRouteStreak >= OFF_ROUTE_STREAK) {
      maybeRecalc(state, map);
    }
  } else {
    state.guidance.offRouteStreak = 0;
    if (state.guidance.status === 'off-route') {
      state.guidance.status = 'guiding';
    }
    updateTraveled(state, here);
  }

  // Step advance: when we approach the next maneuver location, increment.
  if (state.guidance.currentStepIdx < route.steps.length - 1) {
    const nextStep = route.steps[state.guidance.currentStepIdx + 1]!;
    const nextLoc = route.coords[nextStep.beginShapeIndex];
    if (nextLoc) {
      const distToNext = haversineDistance(here.lat, here.lng, nextLoc.lat, nextLoc.lng);
      if (distToNext < STEP_ADVANCE_RADIUS_M) {
        state.guidance.currentStepIdx += 1;
      }
      state.guidance.distanceToManeuverM = distToNext;
    }
  }

  render();
}

// ── Internal transitions ───────────────────────────────────────────────────

function enterGuiding(state: AppState, map: L.Map, route: Route): void {
  const wasInactive =
    state.guidance.status !== 'guiding' && state.guidance.status !== 'off-route';
  if (wasInactive) storedActivatePolling?.();

  if (state.guidance.destination) {
    document.title = state.guidance.destination.label;
  }

  state.guidance.status = 'guiding';
  state.guidance.route = route;
  state.guidance.currentStepIdx = 0;
  state.guidance.offRouteStreak = 0;
  state.guidance.distanceToManeuverM = null;

  if (state.guidance.routePolyline) map.removeLayer(state.guidance.routePolyline);
  if (state.guidance.routeGlow) map.removeLayer(state.guidance.routeGlow);
  if (state.guidance.routeTraveled) map.removeLayer(state.guidance.routeTraveled);
  state.guidance.progressSegIdx = 0;
  state.guidance.routeTraveled = L.polyline([], routeTraveledOpts(state.guidance.costing)).addTo(map);
  state.guidance.routeGlow = L.polyline(route.coords, routeGlowOpts(state.guidance.costing)).addTo(map);
  state.guidance.routePolyline = L.polyline(route.coords, routeLineOpts(state.guidance.costing)).addTo(map);

  if (state.guidance.destMarker) map.removeLayer(state.guidance.destMarker);
  if (state.guidance.destination) {
    state.guidance.destMarker = L.marker(
      L.latLng(state.guidance.destination.lat, state.guidance.destination.lng),
      { icon: DEST_ICON, interactive: false },
    ).addTo(map);
  }

  render();
}

/**
 * Split the drawn route at the traveller's projected position: the translucent line takes the
 * stretch behind, the opaque line and glow keep only the stretch ahead.
 */
function updateTraveled(state: AppState, here: L.LatLng): void {
  const route = state.guidance.route;
  const traveledLayer = state.guidance.routeTraveled;
  if (!route || !traveledLayer) return;
  const progress = routeProgress(here, route.coords, state.guidance.progressSegIdx);
  if (!progress || progress.segIdx < state.guidance.progressSegIdx) return;
  state.guidance.progressSegIdx = progress.segIdx;
  const { traveled, remaining } = splitRoute(route.coords, progress);
  traveledLayer.setLatLngs(traveled);
  state.guidance.routePolyline?.setLatLngs(remaining);
  state.guidance.routeGlow?.setLatLngs(remaining);
}

function applyRouteStyle(state: AppState): void {
  const c = state.guidance.costing;
  state.guidance.routePolyline?.setStyle(routeLineOpts(c));
  state.guidance.routeGlow?.setStyle(routeGlowOpts(c));
  state.guidance.routeTraveled?.setStyle(routeTraveledOpts(c));
}

function maybeRecalc(state: AppState, map: L.Map): void {
  const now = performance.now();
  if (now < state.guidance.recalcThrottleUntilMs) return;
  if (state.guidance.recalcInFlight) return;

  state.guidance.status = 'off-route';
  state.guidance.recalcThrottleUntilMs = now + RECALC_THROTTLE_MS;
  render();

  const dest = state.guidance.destination;
  const here = state.youAreHereLocation;
  if (!dest || !here) return;

  const ac = new AbortController();
  state.guidance.recalcInFlight = ac;

  fetchRoute({
    start: here,
    dest: L.latLng(dest.lat, dest.lng),
    costing: state.guidance.costing,
    lowTraffic: state.guidance.lowTraffic,
    signal: ac.signal,
  })
    .then((route) => {
      if (state.guidance.recalcInFlight !== ac) return;
      state.guidance.recalcInFlight = null;
      enterGuiding(state, map, route);
    })
    .catch((err: unknown) => {
      if (err instanceof Error && err.name === 'AbortError') return;
      state.guidance.recalcInFlight = null;
      // Stay in off-route; next streak will retry past the throttle window.
    });
}

function setArrived(state: AppState, map: L.Map): void {
  state.guidance.status = 'arrived';
  state.guidance.arrivedAt = performance.now();
  render();
  if (arrivedTimer !== null) clearTimeout(arrivedTimer);
  arrivedTimer = setTimeout(() => {
    arrivedTimer = null;
    stopGuidance(state, map);
  }, ARRIVED_TRANSIENT_MS);
}

// ── Render ─────────────────────────────────────────────────────────────────

function render(): void {
  for (const listener of guidanceRenderListeners) listener();
}

function costingLabel(c: Costing): string {
  switch (c) {
    case 'auto': return 'drive';
    case 'bicycle': return 'bike';
    case 'pedestrian': return 'walk';
  }
}

function guidanceStatusHtml(text: string): string {
  return '<div class="guidance-row guidance-row--maneuver">' +
    '<span class="guidance-spinner" aria-hidden="true"></span>' +
    `<span>${text}</span>` +
    '</div>';
}

function maneuverIcon(type: number): string {
  // Valhalla maneuver type codes — minimal subset; everything else falls back to →
  // https://valhalla.github.io/valhalla/api/turn-by-turn/api-reference/#maneuver-types
  switch (type) {
    case 1: return '↑';
    case 4: case 5: case 6: return '🏁'; // destination variants
    case 9: case 10: case 11: return '↰'; // left family
    case 12: case 13: return '↶'; // u-turn
    case 14: case 15: case 16: return '↱'; // right family
    case 17: case 18: return '↑'; // continue / straight
    default: return '→';
  }
}

