// Privacy: each request sends start + destination to the public FOSSGIS Valhalla
// instance. ADR-006 + the consent flow document the tradeoff before any nav action.
import L from 'leaflet';
import {
  type UnitSystem,
  unitSystem,
  valhallaUnits,
  metersPerValhallaUnit,
} from './units';

export type Costing = 'auto' | 'pedestrian' | 'bicycle';

export interface RouteStep {
  instruction: string;
  /** Valhalla maneuver type number — see https://valhalla.github.io/valhalla/api/turn-by-turn/api-reference/#maneuver-types */
  type: number;
  lengthM: number;
  durationS: number;
  streetNames: string[];
  /** Index into the decoded polyline where this step starts. */
  beginShapeIndex: number;
}

export interface Route {
  coords: L.LatLng[];
  steps: RouteStep[];
  distanceM: number;
  durationS: number;
}

export interface RouteRequest {
  start: L.LatLng;
  dest: L.LatLng;
  costing: Costing;
  signal?: AbortSignal;
  /** Unit system for Valhalla's instruction text. Defaults to the session locale. */
  units?: UnitSystem;
  /** Prefer low-traffic roads over the fastest route. Bike only; no effect for driving or walking. See lowTrafficOptions(). */
  lowTraffic?: boolean;
}

export const VALHALLA_URL = 'https://valhalla1.openstreetmap.de/route' as const;

// The value keeps the feature's first name ("Quiet roads") so a choice already saved in a browser survives the rename.
export const LOW_TRAFFIC_STORAGE_KEY = 'webmap.quietRoads' as const;

/**
 * The low-traffic preference applies to bike only. A driver cannot sidestep traffic by choosing a
 * quieter road, and for walkers every Valhalla option that moves routes off roads also pulls them
 * off trails (see lowTrafficOptions()).
 */
export function lowTrafficApplies(costing: Costing): boolean {
  return costing === 'bicycle';
}

/**
 * Valhalla `costing_options` that bias a route away from fast traffic.
 *
 * Valhalla has no "avoid roads faster than N mph" filter, so this is a soft bias, not a hard cap:
 *  - bicycle: `use_roads` 0 (0 = stay off roads shared with cars, 1 = indifferent) steers onto
 *    cycleways and paths, and `use_living_streets` 1 favours low-speed residential streets.
 *    `use_roads` 0 is the floor and no other bicycle option changed more routes. Across 26 routes in
 *    trail-heavy areas it lost no trail type on any route; cycleway share rose from 44% to 48%.
 *    Where there is no cycling infrastructure it does not produce long detours: on 16 suburban and
 *    rural US routes 10 were unchanged, the mean was +2.4% length (+1.7% at 0.1) and the largest was
 *    +23% (Cheyenne, WY), which 0.1 gives identically, so the floor is not what causes it.
 *  - pedestrian: no bias. Valhalla has no setting that penalises busy roads for walkers; the only
 *    levers (`walkway_factor`, `sidewalk_factor`) favour footways over shared-use trails, so any
 *    effect costs trails. Across 26 routes in trail-heavy areas `walkway_factor` 0.7 cut road
 *    walking by 13.6 points on average but lost a trail type (>= 5 points) on 5 routes, e.g. Chicago
 *    lakefront path 84% -> 28%; 0.9 still lost 3 and barely changed routes, and `sidewalk_factor`
 *    below 1 was worse (Springwater, OR trail share 35% -> 5%).
 * Returns undefined when the request should keep Valhalla's default (fastest) costing.
 */
export function lowTrafficOptions(
  costing: Costing,
  lowTraffic: boolean,
): Record<string, Record<string, number>> | undefined {
  if (!lowTraffic) return undefined;
  switch (costing) {
    case 'bicycle':
      return { bicycle: { use_roads: 0, use_living_streets: 1 } };
    case 'pedestrian':
    case 'auto':
      return undefined;
  }
}

export function loadLowTraffic(): boolean {
  try {
    // On unless the user turned it off: only an explicit '0' disables it.
    return localStorage.getItem(LOW_TRAFFIC_STORAGE_KEY) !== '0';
  } catch {
    return true; // localStorage unavailable: keep the default
  }
}

export function saveLowTraffic(enabled: boolean): void {
  try {
    localStorage.setItem(LOW_TRAFFIC_STORAGE_KEY, enabled ? '1' : '0');
  } catch { /* localStorage unavailable */ }
}

/**
 * Decode Valhalla's polyline6 (precision 6 — twice the resolution of standard Google polyline5).
 * Reference: https://valhalla.github.io/valhalla/decoding/
 */
export function decodePolyline6(s: string): L.LatLng[] {
  const out: L.LatLng[] = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  while (i < s.length) {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      b = s.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >>> 1) : result >>> 1;
    result = 0;
    shift = 0;
    do {
      b = s.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += result & 1 ? ~(result >>> 1) : result >>> 1;
    out.push(L.latLng(lat / 1e6, lng / 1e6));
  }
  return out;
}

interface ValhallaManeuver {
  type: number;
  instruction: string;
  length: number; // in the units requested via directions_options
  time: number; // seconds
  street_names?: string[];
  begin_shape_index: number;
}

interface ValhallaResponse {
  trip: {
    legs: Array<{
      shape: string;
      maneuvers: ValhallaManeuver[];
    }>;
    summary: {
      length: number; // in the units requested via directions_options
      time: number; // seconds
    };
  };
}

/** Fetch a route from Valhalla. AbortController-friendly. */
export async function fetchRoute(req: RouteRequest): Promise<Route> {
  if (
    !isFinite(req.start.lat) || !isFinite(req.start.lng) ||
    !isFinite(req.dest.lat)  || !isFinite(req.dest.lng)
  ) {
    throw new Error('Routing failed: invalid coordinates');
  }
  const system = req.units ?? unitSystem();
  const costingOptions = lowTrafficOptions(req.costing, req.lowTraffic ?? false);
  const body = {
    locations: [
      { lat: req.start.lat, lon: req.start.lng },
      { lat: req.dest.lat, lon: req.dest.lng },
    ],
    costing: req.costing,
    ...(costingOptions ? { costing_options: costingOptions } : {}),
    directions_options: { units: valhallaUnits(system) },
  };
  let res: Response;
  try {
    res = await fetch(VALHALLA_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: req.signal,
    });
  } catch (err) {
    // An aborted request must propagate unchanged so callers can detect it.
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    // fetch() rejects with a TypeError for any network-level failure (DNS,
    // connection refused, TLS, blocked CORS preflight). The browser surfaces
    // these in the console as an opaque "CORS request did not succeed" with a
    // null status — there is no HTTP response to inspect. Convert it into a
    // message a user can act on instead of leaking the raw TypeError.
    throw new Error('routing service unavailable — check your connection or try again later');
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const json = (await res.json()) as ValhallaResponse;
  if (json.trip.legs.length > 1) {
    // Two-point requests should always return exactly one leg. Guard against
    // a future change that introduces multi-waypoint without updating
    // distance/duration aggregation.
    throw new Error('Routing returned multi-leg trip — only single leg supported');
  }
  const leg = json.trip.legs[0];
  if (!leg) throw new Error('Routing returned no legs');
  const mPerUnit = metersPerValhallaUnit(system);
  const coords = decodePolyline6(leg.shape);
  const steps: RouteStep[] = leg.maneuvers.map((m) => ({
    instruction: m.instruction,
    type: m.type,
    lengthM: m.length * mPerUnit,
    durationS: m.time,
    streetNames: m.street_names ?? [],
    beginShapeIndex: m.begin_shape_index,
  }));
  return {
    coords,
    steps,
    distanceM: json.trip.summary.length * mPerUnit,
    durationS: json.trip.summary.time,
  };
}
