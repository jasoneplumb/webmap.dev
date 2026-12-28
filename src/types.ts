/**
 * Intent: Shared mutable application state passed to all modules
 * Context: Created once in main.ts and threaded by reference through every module; no store or event bus
 * Pattern: Single state object mutated directly — works because this is a single-page app with no concurrent writers
 * Future: Will become unwieldy if state grows significantly; consider splitting into domain sub-objects
 */
import type L from 'leaflet';
import type { Keepalive } from './keepalive';
import type { Costing, Route } from './routing';
import type { OrientationPermission } from './orientation';
import type { MapOrientationMode } from './map-rotation';

// Three-state location button: off → active (following) → passive (dot visible, not following)
export type LocateState = 'off' | 'active' | 'passive';

export type GuidanceStatus = 'idle' | 'routing' | 'guiding' | 'off-route' | 'arrived';

export interface GuidanceState {
  status: GuidanceStatus;
  destination: { lat: number; lng: number; label: string } | null;
  costing: Costing;
  /** Prefer low-traffic roads over the fastest route (bike only). On by default; the sheet UI persists a change. */
  lowTraffic: boolean;
  route: Route | null;
  routePolyline: L.Polyline | null;
  routeGlow: L.Polyline | null;
  /** Translucent line for the part of the route already travelled; routePolyline/routeGlow hold the rest. */
  routeTraveled: L.Polyline | null;
  /** Index of the route segment the traveller has reached; progress only moves forward. */
  progressSegIdx: number;
  destMarker: L.Marker | null;
  currentStepIdx: number;
  distanceToManeuverM: number | null;
  /** Approximate straight-line distance from current GPS to destination — refreshed on each fix. */
  distanceToDestinationM: number | null;
  offRouteStreak: number;
  recalcInFlight: AbortController | null;
  recalcThrottleUntilMs: number;
  arrivedAt: number | null;
}

export interface AppState {
  // GPS position tracking
  youAreHereLocation: L.LatLng | null;
  youAreHereLocationlat: number;
  youAreHereLocationlng: number;
  prior: number; // last known accuracy in meters; used to filter redundant GPS updates

  // Control toggle states
  locateState: LocateState; // three-state location button (replaces centering boolean)

  // Watch/polling state
  updateCallback: number; // refcount: 0=stopped; each consumer (locate, future guidance) adds 1
  initialZoom: boolean; // when true, the next GPS fix recenters at INITIAL_FIX_ZOOM (location.ts); true only from load until that first fix: enabling Locate keeps the zoom (#403)

  // Persistent location marker refs (updated in place instead of adding new layers)
  locationMarker: L.Marker | null;
  accuracyCircle: L.Circle | null;

  // GPS-fix metadata kept across location updates — reused by guidance later
  lastSpeedMs: number;
  lastAltM: number | undefined;
  lastGpsAccuracy: number | null; // most recent GPS fix accuracy (metres)

  // Heading-cone wedge: hold last valid GPS bearing for ~10s when course is NaN at low speeds
  lastValidHeadingDeg: number | null;
  lastValidHeadingMs: number;

  // Device-orientation compass: permission state cached so subsequent taps skip the prompt
  compassPermission: OrientationPermission;
  // Smoothed device-compass heading (degrees clockwise from true north), or null before the
  // first reading. Written by compass.ts, read by heading-indicator.ts — this is what lets a
  // standing user see a direction at all, since GPS course is NaN below walking pace.
  compassHeadingDeg: number | null;
  // Heading currently DRAWN on the position marker, kept separately from the sources above so
  // the indicator can ease toward a new bearing instead of snapping to it.
  shownHeadingDeg: number | null;
  // The user's map orientation choice, loaded from localStorage at startup. It is the stored
  // choice, not what is on screen: direction-up only takes effect while the compass is
  // granted (effectiveOrientationMode in map-rotation.ts). Read by map-orientation.ts.
  orientationMode: MapOrientationMode;

  // Hysteresis state for GPS weak-signal badge — prevents flicker in marginal signal
  gpsWeakStreak: number;        // consecutive fixes with accuracy > TRAIL_MAX_ACCURACY_M
  gpsStrongStreak: number;      // consecutive fixes with accuracy < (TRAIL_MAX_ACCURACY_M - 5)
  gpsWeakBadgeVisible: boolean; // debounced badge state: true after 2+ weak, false after 2+ strong

  // Battery efficiency: adaptive GPS accuracy
  stationaryFixCount: number;   // consecutive fixes with no significant movement

  // Battery efficiency: screen-off optimization
  screenOff: boolean;           // true when document is hidden (Page Visibility API)

  // Battery efficiency: battery monitoring
  batteryLevel: number | null;          // current battery level 0–1, null if API unavailable
  batteryCharging: boolean;             // true if device is charging
  batteryDrainStartLevel: number | null; // battery level when recording started
  batteryDrainStartMs: number;          // performance.now() when drain tracking began

  // Background GPS keepalive: screen wake lock + silent audio loop
  keepalive: Keepalive | null;

  // Routed-guidance feature state machine
  guidance: GuidanceState;
}

export function createInitialState(): AppState {
  return {
    youAreHereLocation: null,
    youAreHereLocationlat: 0,
    youAreHereLocationlng: 0,
    prior: 1000,
    locateState: 'off',
    updateCallback: 0,
    initialZoom: true,
    locationMarker: null,
    accuracyCircle: null,
    lastSpeedMs: 0,
    lastAltM: undefined,
    lastGpsAccuracy: null,
    lastValidHeadingDeg: null,
    lastValidHeadingMs: 0,
    compassPermission: 'unknown',
    compassHeadingDeg: null,
    shownHeadingDeg: null,
    orientationMode: 'north-up',
    gpsWeakStreak: 0,
    gpsStrongStreak: 0,
    gpsWeakBadgeVisible: false,
    stationaryFixCount: 0,
    screenOff: false,
    batteryLevel: null,
    batteryCharging: false,
    batteryDrainStartLevel: null,
    batteryDrainStartMs: 0,
    keepalive: null,
    guidance: {
      status: 'idle',
      destination: null,
      costing: 'bicycle',
      lowTraffic: true,
      route: null,
      routePolyline: null,
      routeGlow: null,
      routeTraveled: null,
      progressSegIdx: 0,
      destMarker: null,
      currentStepIdx: 0,
      distanceToManeuverM: null,
      distanceToDestinationM: null,
      offRouteStreak: 0,
      recalcInFlight: null,
      recalcThrottleUntilMs: 0,
      arrivedAt: null,
    },
  };
}
