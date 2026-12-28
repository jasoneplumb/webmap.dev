/**
 * Intent: Application entry point — wires all modules together and owns the GPS watch refcount
 * Context: Browser entry point; imports all feature modules and passes AppState + map by reference; no framework
 * Pattern: Single AppState object threaded through all modules; updateCallback refcount lets locate and guidance independently request/release GPS watching without stepping on each other
 * Future: Refcount pattern breaks silently if any module activates without a matching deactivate (e.g., on error path) — no guard or assertion currently exists
 */
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

// Fix Leaflet's default marker icon paths broken by Vite's asset pipeline
L.Icon.Default.mergeOptions({
  iconUrl: '/marker-icon.png',
  iconRetinaUrl: '/marker-icon-2x.png',
  shadowUrl: '/marker-shadow.png',
});
import 'esri-leaflet-geocoder/dist/esri-leaflet-geocoder.css';
import './style.css';
import changelogRaw from '../CHANGELOG.md?raw';

import { hasCompassOptIn, hasConsent, showConsentModal } from './consent';
import { requestOrientationPermission, type OrientationPermission } from './orientation';
import { createInitialState } from './types';
import { HILLSHADE_AZIMUTH_DEG, HILLSHADE_NW_AZIMUTH_DEG } from './hillshade';
import { createMap, initOfflineTileFallback, getTileLayers, syncTileGridToBase } from './map';
import { addLayersControl, type LayerDef, type LayersControl, type OfflineBadge, type OverlayDef } from './layers-control';
import { loadRegions, type RegionLayerId } from './offline-regions';
import { createSqueezeZonesOverlay } from './squeeze-zones';
import { createCueEventsOverlay } from './cue-events';
import { createCustomZonesOverlay, addDrawZoneControl } from './custom-zones';
import { addLocateControl, updateLocateIcon } from './controls';
import { addSearchControl, addReverseGeocoding } from './geocoding';
import { onLocationFound, onLocationError, clearLocationMarkers } from './location';
import { startWatching, stopWatching } from './timer';
import { addOfflineDownloadControl } from './offline-download';
import { addGuidanceControl, setGuidanceBannerTapHandler, setGuidanceStartHandler } from './guidance';
import { addCompassControl } from './compass';
import {
  attachMapOrientation,
  installRotationPatches,
  loadOrientationMode,
  updateMapOrientation,
} from './map-orientation';
import { isPointerDeviceNow } from './device';
import { initBattery } from './battery';
import { registerSW } from 'virtual:pwa-register';
import { scheduleSwUpdate } from './sw-update';

// Tell the index.html boot-watchdog the bundle loaded and is executing, so it
// cancels its reload timer. If the bundle ever fails to load (a stale service
// worker serving a 404'd chunk → blank page), this line never runs and the
// watchdog reloads once to recover.
window.__webmapBootOk?.();

// The orientation grant from the consent modal, if the user accepted with the compass option
// checked. Held here rather than awaited on the boot path: the OS prompt can sit unanswered
// indefinitely, and the app must not wait on it. Consumed once the compass control exists.
let pendingCompassRequest: Promise<OrientationPermission> | null = null;

// ── Consent gate — block all interaction until terms are accepted ─────────────
if (!hasConsent()) {
  // Show modal immediately; re-show on decline (user cannot bypass)
  const waitForConsent = async (): Promise<void> => {
    let accepted = false;
    while (!accepted) {
      const result = await showConsentModal();
      accepted = result.accepted;
      if (accepted) pendingCompassRequest = result.compassRequest;
    }
  };
  // The top-level await alternative requires ESM module output; use an async
  // IIFE that delays the rest of init until consent is granted.  The import
  // side-effects above (CSS, Leaflet icon config) are harmless before consent.
  void waitForConsent()
    .then(() => bootApp())
    .catch((err: unknown) => {
      console.error('[webmap] consent flow failed', err);
      // Only reload if consent wasn't recorded yet — avoids a reload loop if
      // initApp() itself threw after the user already accepted (next load will
      // skip straight to initApp() via the else branch with no catch needed).
      if (!hasConsent()) {
        location.reload();
      }
    });
} else {
  bootApp();
}

// Run initApp with a one-shot self-heal: if initialization throws (e.g. a stale
// service worker serving a shell/chunk hash mismatch right after a deploy),
// reload once to pick up a consistent asset set rather than leaving a blank
// page that the user has to reload manually. The sessionStorage guard prevents
// a reload loop if the failure is persistent (then the error surfaces instead).
function bootApp(): void {
  try {
    initApp();
    try { sessionStorage.removeItem('webmap-boot-retry'); } catch { /* sessionStorage unavailable */ }
  } catch (err: unknown) {
    console.error('[webmap] app initialization failed', err);
    let retried = false;
    try { retried = sessionStorage.getItem('webmap-boot-retry') === '1'; } catch { /* ignore */ }
    if (!retried) {
      try { sessionStorage.setItem('webmap-boot-retry', '1'); } catch { /* ignore */ }
      location.reload();
    }
  }
}

function initApp(): void {

// One-shot cleanup of localStorage keys written by the now-deleted recording feature.
// Harmless if absent.
try {
  localStorage.removeItem('webmap-trail-backup');
  localStorage.removeItem('webmap-trail-backup-dismissed');
} catch { /* localStorage unavailable */ }

const state = createInitialState();
state.orientationMode = loadOrientationMode();
// Before createMap(): the patches go on Leaflet prototypes and must precede every marker,
// popup and draggable. They change nothing until direction-up first turns the map.
installRotationPatches();
const map = createMap();

// Dev-only handle on the map, used by scripts/capture-screenshots.mjs to frame
// each README shot (and handy in the console). `import.meta.env.DEV` is a
// compile-time constant, so Rollup drops this block from production builds.
if (import.meta.env.DEV) {
  (window as unknown as { __webmapMap?: L.Map }).__webmapMap = map;
}

// Wire GPS location callbacks
// iOS Safari sometimes fires a transient PERMISSION_DENIED (code 1) when
// watchPosition is first called, even when permission is already granted,
// before delivering the first fix. Debounce it: if locationfound arrives
// within 3s of the error, the error was spurious and we discard it.
let permissionDeniedTimer: ReturnType<typeof setTimeout> | undefined;

// Gates the GPS-status toast so it shows at most once per loss/acquisition
// episode rather than on every error tick. Reset to false on the next fix.
let gpsToastShown = false;

// Desktop acquisition guidance is deferred behind this timer: kCLErrorLocationUnknown
// (POSITION_UNAVAILABLE) is frequently transient, so wait for a grace period of
// continued failure before showing the (sticky) "enable Location Services" help.
let gpsHelpTimer: ReturnType<typeof setTimeout> | undefined;

// Hide the shared locate toast (clears a stale GPS message once a fix arrives).
function hideToast(): void {
  document.getElementById('locate-toast')?.classList.remove('visible');
}

function cancelPermissionDeniedTimer(): void {
  if (permissionDeniedTimer !== undefined) {
    clearTimeout(permissionDeniedTimer);
    permissionDeniedTimer = undefined;
  }
}

map.on('locationfound', (e: L.LocationEvent) => {
  cancelPermissionDeniedTimer();
  if (gpsHelpTimer !== undefined) { clearTimeout(gpsHelpTimer); gpsHelpTimer = undefined; }
  gpsToastShown = false; // signal recovered — allow a future loss to toast again
  hideToast();           // clear any "looking for GPS" / "signal lost" message
  onLocationFound(e, state, map);
});
map.on('locationerror', (e: L.ErrorEvent) => {
  // Leaflet error code 1 = PERMISSION_DENIED (browser or OS blocked access)
  // On iOS Safari the permissions API is unreliable, so this event is the
  // only trustworthy signal that location was actually denied.
  if (e.code === 1 && state.locateState !== 'off') {
    // Defer acting on the denial — if a fix arrives first, this was spurious.
    cancelPermissionDeniedTimer();
    permissionDeniedTimer = setTimeout(() => {
      permissionDeniedTimer = undefined;
      if (state.locateState === 'off') return; // already handled
      showToast(
        /iPhone|iPad|iPod/.test(navigator.userAgent)
          ? 'Location access is denied. On iPhone: Settings > Privacy & Security > Location Services > Safari Websites > Allow'
          : 'Location access is blocked. Click the location (or site-info) icon in your browser’s address bar and set Location to Allow, then reload.',
        0,
      );
      state.locateState = 'off';
      // Force-stop ALL watching regardless of refcount.
      state.updateCallback = 0;
      stopWatching(map);
      clearLocationMarkers(state, map);
      updateLocateIcon('off');
    }, 3000);
    return;
  }
  onLocationError(state);
  if (state.locateState === 'off') return;

  if (state.locationMarker !== null) {
    // Already had a fix — a transient drop. One gentle toast per episode.
    if (!gpsToastShown) { gpsToastShown = true; showToast('GPS signal lost'); }
    return;
  }

  // Still acquiring (no fix yet).
  if (/iPhone|iPad|iPod|Android/.test(navigator.userAgent)) {
    if (!gpsToastShown) { gpsToastShown = true; showToast('Looking for GPS signal…'); }
    return;
  }

  // Desktop: POSITION_UNAVAILABLE (e.g. macOS kCLErrorLocationUnknown) is often
  // transient, so defer the sticky help until it persists. locationfound clears
  // this timer, so a quick recovery never nags.
  if (gpsHelpTimer === undefined) {
    gpsHelpTimer = setTimeout(() => {
      gpsHelpTimer = undefined;
      if (state.locationMarker !== null || state.locateState === 'off') return;
      showToast(
        'Can’t determine your location. Enable Location Services for your browser ' +
        '(Mac: System Settings → Privacy & Security → Location Services), then fully quit and reopen it.',
        0,
      );
    }, 12000);
  }
});

// Polling refcount helpers — shared by locate and guidance
function activatePolling(): void {
  state.updateCallback += 1;
  if (import.meta.env.DEV && state.updateCallback > 2) {
    console.warn('[webmap] updateCallback > 2 — possible activatePolling() leak', state.updateCallback);
  }
  if (state.updateCallback === 1) startWatching(map);
}

function deactivatePolling(): void {
  state.prior = 1000;
  state.updateCallback -= 1;
  if (import.meta.env.DEV && state.updateCallback < 0) {
    console.warn('[webmap] updateCallback < 0 — possible deactivatePolling() leak', state.updateCallback);
  }
  if (state.updateCallback === 0) stopWatching(map);
}

// ── Toast ────────────────────────────────────────────────────────────────────

let toastTimer: ReturnType<typeof setTimeout> | undefined;

// durationMs = 0 → sticky: persists until the user taps ×
function showToast(message: string, durationMs = 3000): void {
  let toast = document.getElementById('locate-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'locate-toast';
    // On <body>, not inside #map: the map container turns in direction-up, and a toast
    // inside it would turn and shift with it. Same box either way while north-up.
    document.body.appendChild(toast);
  }
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  toast.classList.remove('dismissible');
  toast.innerHTML = '';

  if (durationMs === 0) {
    toast.classList.add('dismissible');
    const span = document.createElement('span');
    span.textContent = message;
    const btn = document.createElement('button');
    btn.className = 'toast-close';
    btn.setAttribute('aria-label', 'Dismiss');
    btn.textContent = '×';
    btn.addEventListener('click', () => {
      toast?.classList.remove('visible', 'dismissible');
    });
    toast.appendChild(span);
    toast.appendChild(btn);
  } else {
    toast.textContent = message;
    toastTimer = setTimeout(() => {
      toast?.classList.remove('visible');
      toastTimer = undefined;
    }, durationMs);
  }

  toast.classList.add('visible');
}

// ── Three-state locate button ─────────────────────────────────────────────────
// States: off → active (following) → passive (dot visible, not following)
// Pan while active automatically drops to passive.

function startLocating(): void {
  state.locateState = 'active';
  // Keeps the current zoom: following pans to each fix (location.ts), so the next
  // fix centres the user without changing the zoom they chose (#403), as
  // reactivateLocate() already did for passive → active. The one zoom change left
  // is the first fix after the app opens, which replaces the world-view placeholder:
  // state.initialZoom starts true in createInitialState() and nothing re-arms it.
  activatePolling();
  updateLocateIcon('active');
}

function reactivateLocate(): void {
  state.locateState = 'active';
  if (state.youAreHereLocation !== null) {
    map.flyTo(state.youAreHereLocation, map.getZoom(), { animate: true, duration: 0.8 });
  }
  updateLocateIcon('active');
}

addLocateControl(map, () => {
  switch (state.locateState) {
    case 'off':
      // Start locating synchronously so map.locate() fires within the user
      // gesture — iOS Safari silently denies the permission prompt otherwise.
      startLocating();
      break;

    case 'active':
      // Turn off: release locate's polling refcount and remove location markers
      state.locateState = 'off';
      deactivatePolling();
      clearLocationMarkers(state, map);
      updateLocateIcon('off');
      break;

    case 'passive':
      reactivateLocate();
      break;
  }
});
startLocating();

// Drag and wheel-zoom move the view off the user's position; button-zoom is deliberate so it keeps active.
function dropToPassive(showTouchHint: boolean): void {
  if (state.locateState !== 'active') return;
  state.locateState = 'passive';
  updateLocateIcon('passive');

  if (showTouchHint && navigator.maxTouchPoints > 0 && !sessionStorage.getItem('locate-hint-shown')) {
    sessionStorage.setItem('locate-hint-shown', '1');
    // Names the control, not a gesture: double-tap zooms now (#296), and the banner
    // shortcut only exists while a route is running, so the button is the one answer
    // that is always true.
    showToast('Tap the locate button to re-center', 2500);
  }

  const locateImg = document.getElementById('locate');
  if (locateImg) {
    locateImg.classList.remove('locate-passive-pulse');
    // Force reflow so re-adding the class restarts the animation
    void locateImg.offsetWidth;
    locateImg.classList.add('locate-passive-pulse');
    locateImg.addEventListener('animationend', () => {
      locateImg.classList.remove('locate-passive-pulse');
    }, { once: true });
  }
}

map.on('dragstart', () => dropToPassive(true));
// passive: true — we observe only; Leaflet owns wheel-zoom mechanics.
map.getContainer().addEventListener('wheel', () => dropToPassive(false), { passive: true });

// Re-centering used to live on a map double-tap, which cost the gesture its
// universal meaning — every other map zooms in on double-tap, and this one
// silently did not while locate was passive. Double-tap is back to zoom (see
// geocoding.ts); tapping the guidance banner re-centers instead, which is
// where a rider's attention already is while following a route. The locate
// button in the bottom-left cluster remains the general affordance, and the
// only one when no route is running.
setGuidanceBannerTapHandler(() => {
  if (state.locateState === 'passive') reactivateLocate();
});

// Starting guidance means following the user: off → active, passive → active. Both keep the zoom.
setGuidanceStartHandler(() => {
  if (state.locateState === 'off') startLocating();
  else if (state.locateState === 'passive') reactivateLocate();
});

// Initialize custom layers control with free OSM tile sources
const tileLayers = getTileLayers();

const SATELLITE_BASE_ID = 'satellite';
// Named because two declarations below have to agree on it: the base map's own id, and
// the Cycle blend overlay's redundantOverBases. They are the same layer style, so a typo
// that decoupled them would silently restore the double fetch. (#305)
const CYCLE_BASE_ID = 'cycle';

// The Hillshade sun follows the base map rather than a rider setting: south-east
// over Satellite, so the shading agrees with the real shadows baked into the
// imagery, and the classic north-west cartographic light over every drawn base.
// There is one right answer per base, so a checkbox only offered a way to get it
// wrong. Cheap to switch — setAzimuth re-lights from the elevation cache without
// refetching a tile (#249).
function syncHillshadeSun(baseId: string | null): void {
  tileLayers.hillshadeLayer.setAzimuth(
    baseId === SATELLITE_BASE_ID ? HILLSHADE_AZIMUTH_DEG : HILLSHADE_NW_AZIMUTH_DEG);
}

/** Every base in layerDefs is a plain TileLayer today. LayerDef.tileLayer is typed
 *  L.Layer so a base CAN be a composite LayerGroup, so this handles that shape rather
 *  than assuming it away — the LayerGroup branch is defensive, not describing a base
 *  that currently exists. Where it applies, the first tile layer in the group is the
 *  one whose seams the user actually sees. */
function baseTileLayerOf(layer: L.Layer): L.TileLayer | null {
  if (layer instanceof L.TileLayer) return layer;
  if (layer instanceof L.LayerGroup) {
    for (const child of layer.getLayers()) {
      if (child instanceof L.TileLayer) return child;
    }
  }
  return null;
}

/** Everything that has to follow the active base map. Tile seams move when the base
 *  does — tileSize and the native-zoom clamp differ across bases — so the zoom
 *  wireframe is re-pointed here alongside the hillshade sun. */
function syncToBase(baseId: string | null): void {
  syncHillshadeSun(baseId);
  const def = layerDefs.find((d) => d.id === baseId);
  const base = def ? baseTileLayerOf(def.tileLayer) : null;
  if (base) syncTileGridToBase(base);
}

// ── Offline coverage badges for the layers popover ────────────────────────────
// Providers whose terms allow bulk pre-download (OSM, Terrarium) badge with their
// saved-region count; everything else survives offline only for browsed ground.
// Evaluated lazily on every popover open — see LayerDef.offlineBadge.
const passiveBadge = (): OfflineBadge => ({ text: 'offline: browsed areas', saved: false });
function savedRegionBadge(layer: RegionLayerId): () => OfflineBadge {
  return () => {
    const n = loadRegions().filter((r) => r.layers.includes(layer)).length;
    return n > 0
      ? { text: n === 1 ? 'offline: 1 saved region' : `offline: ${n} saved regions`, saved: true }
      : passiveBadge();
  };
}

const layerDefs: LayerDef[] = [
  {
    id: CYCLE_BASE_ID,
    name: 'Cycle',
    description: 'Bike routes & cycling map (OpenCycleMap)',
    tileLayer: tileLayers.cycleLayer,
    offlineBadge: passiveBadge,
  },
  {
    id: 'outdoors',
    name: 'Outdoors',
    description: 'Hiking trails & terrain',
    tileLayer: tileLayers.outdoorsLayer,
    offlineBadge: passiveBadge,
  },
  {
    id: 'osm-streets',
    name: 'Streets',
    description: 'Street map with roads and labels',
    tileLayer: tileLayers.osmStreetsLayer,
    offlineBadge: savedRegionBadge('streets'),
  },
  {
    id: 'parks',
    name: 'Parks & POIs',
    description: 'Highlights parks and amenities',
    tileLayer: tileLayers.humanitarianLayer,
    offlineBadge: passiveBadge,
  },
  {
    id: SATELLITE_BASE_ID,
    name: 'Satellite',
    description: 'Aerial imagery (Esri World Imagery)',
    tileLayer: tileLayers.satelliteLayer,
    offlineBadge: passiveBadge,
  },
];

// File-backed overlays must be able to switch themselves off (file picker
// cancelled, malformed file), but the control doesn't exist until
// addLayersControl below — late-bind through this variable and defer to the
// next tick so a disable during the control's own toggle handling never
// re-enters it.
let layersControl: LayersControl | null = null;
const squeezeZonesOverlay = createSqueezeZonesOverlay(showToast, () => {
  setTimeout(() => layersControl?.setOverlayEnabled('squeeze-zones', false), 0);
});
const cueEventsOverlay = createCueEventsOverlay(showToast, () => {
  setTimeout(() => layersControl?.setOverlayEnabled('cue-events', false), 0);
});
const customZonesOverlay = createCustomZonesOverlay(showToast);

const overlayDefs: OverlayDef[] = [
  {
    id: 'hillshade',
    zIndex: 20,
    name: 'Hillshade',
    description: 'Terrain shading over any base map',
    tileLayer: tileLayers.hillshadeLayer,
    offlineBadge: savedRegionBadge('hillshade'),
  },
  {
    id: 'cycle-blend',
    zIndex: 10,
    name: 'Cycle blend',
    description: 'The Cycle base map composited over any base — lighter colors turn transparent',
    tileLayer: tileLayers.cycleBlendLayer,
    // Over the Cycle base this overlay IS the base — identical tile URLs — so its
    // multiply is self-multiplication, which the base now applies as a filter from a
    // single fetch. See .self-multiply in style.css and #305.
    redundantOverBases: [CYCLE_BASE_ID],
    offlineBadge: passiveBadge,
  },
  {
    id: 'hiking-routes',
    zIndex: 30,
    name: 'Hiking routes',
    tileLayer: tileLayers.hikingLayer,
    offlineBadge: passiveBadge,
  },
  {
    id: 'cycling-routes',
    zIndex: 30,
    name: 'Cycling routes',
    tileLayer: tileLayers.cyclingLayer,
    offlineBadge: passiveBadge,
  },
  {
    id: 'bike-infra',
    zIndex: 30,
    name: 'Bike infrastructure',
    description: 'Bike lanes & paths (CyclOSM-lite) — composes over any base, no baked-in hillshade',
    tileLayer: tileLayers.bikeInfraLayer,
    offlineBadge: passiveBadge,
  },
  {
    id: 'squeeze-zones',
    name: 'Squeeze zones',
    description: 'Cycling squeeze zones from a GeoJSON file on your device — works offline once loaded',
    tileLayer: squeezeZonesOverlay.group,
    requestFilePick: squeezeZonesOverlay.requestFilePick,
  },
  {
    id: 'cue-events',
    name: 'Cue events',
    description: 'Where cues fired on a ride, from a GeoJSON file on your device — colored by review outcome',
    tileLayer: cueEventsOverlay.group,
    requestFilePick: cueEventsOverlay.requestFilePick,
    rowAction: {
      label: 'Export reviews',
      title: 'Download graded cues as a reviews sidecar (JSON)',
      onClick: cueEventsOverlay.requestReviewExport,
    },
  },
  {
    id: 'custom-squeeze-zones',
    name: 'Custom squeeze zones',
    description: 'Zones you draw yourself with the Draw zone map button — shown in blue, separate from the derived overlay above',
    tileLayer: customZonesOverlay.group,
    requestFilePick: customZonesOverlay.requestFilePick,
    rowAction: {
      label: 'Export',
      title: 'Download your custom zones as a GeoJSON file',
      onClick: customZonesOverlay.requestExport,
    },
  },
];

layersControl = addLayersControl(
  map, layerDefs, overlayDefs,
  // No overlays by default (#291): three GridLayers drawing at once, two of them
  // mix-blend-mode, de-synchronise during a zoom. Measured in #354 (emulated phone,
  // 4x CPU throttle, out 5 levels and back): Satellite alone creates ~100 tiles in
  // ~1 s of main-thread time; with Hillshade and Cycle-blend it is ~210 tiles in 11-15 s.
  // Users who want the old look switch Hillshade / Cycle-blend on; that choice persists.
  [], SATELLITE_BASE_ID, syncToBase);
// selectBaseMap fires syncToBase on every later switch, but the FIRST base
// comes from persisted state (or the default above) without going through it.
syncToBase(layersControl.activeBaseId);

addOfflineDownloadControl(map, showToast);
// Registered here, not with the other controls below: Leaflet stacks a corner's
// controls in registration order, so this puts draw-zone directly beneath the
// download button in the top-right column.
addDrawZoneControl(map, customZonesOverlay, showToast, () => layersControl?.setOverlayEnabled('custom-squeeze-zones', true));
addSearchControl(map, state, showToast);
addReverseGeocoding(map, state, showToast);
addGuidanceControl(map, state, activatePolling, deactivatePolling);
const compassControl = addCompassControl(map, state);
if (pendingCompassRequest !== null) {
  // Fresh install: the grant was requested from the consent tap and may still be pending.
  void pendingCompassRequest.then((permission) => { compassControl.applyPermission(permission); });
} else if (hasCompassOptIn() && !isPointerDeviceNow()) {
  // Returning visitor who opted in previously. There is no gesture on this path, so the
  // request may be refused outright — on a platform that already remembers the grant it
  // resolves straight to 'granted', and where it does not, the rose stays tappable and
  // nothing is worse than before.
  //
  // The pointer-device guard is for the cohort the old consent bug created: a desktop that
  // was shown the compass row, left it checked, and so carries a stored opt-in. Without it
  // that machine asks the permission API for orientation on every single load, and throws
  // the answer away — there is no rose for it to drive. (#343)
  void requestOrientationPermission().then((permission) => {
    if (permission === 'granted') compassControl.applyPermission(permission);
  });
}

// ── Version badge + changelog panel ───────────────────────────────────────────
const versionBadge = document.createElement('button');
versionBadge.id = 'version-badge';
versionBadge.textContent = `v${__APP_VERSION__}`;
versionBadge.setAttribute('aria-expanded', 'false');
versionBadge.setAttribute('aria-controls', 'changelog-panel');
// Append to the bottom-left Leaflet cluster so the badge stacks naturally
// with scale + zoom rather than living as an absolute-positioned overlay.
// The cluster is guaranteed to exist here because createMap() registers
// scale + zoom at bottomleft before this code runs; throw loudly rather
// than silently fall back if that invariant ever breaks.
const bottomLeftCluster = document.querySelector('.leaflet-bottom.leaflet-left');
if (!bottomLeftCluster) {
  throw new Error('version-badge: .leaflet-bottom.leaflet-left not found — createMap() must register a bottomleft control before main.ts wires the badge');
}
bottomLeftCluster.appendChild(versionBadge);

// A native modal <dialog> on <body>, not a panel inside #map. Inside the map it turned with
// the map in direction-up, and its fixed positioning resolved against the rotated container.
// showModal() puts it in the top layer, which no ancestor transform or z-index can reach,
// and brings the focus trap, Escape and the backdrop with it.
const changelogDialog = document.createElement('dialog');
changelogDialog.id = 'changelog-panel';
changelogDialog.setAttribute('aria-labelledby', 'changelog-panel__title');

function renderChangelog(md: string): string {
  return md
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .split('\n')
    // The file's own "# Changelog" heading is the dialog title; do not repeat it as body text.
    .filter(line => !/^# /.test(line))
    .map(line => {
      if (/^## /.test(line)) return `<h2>${line.slice(3)}</h2>`;
      if (/^### /.test(line)) return `<h3>${line.slice(4)}</h3>`;
      if (/^- /.test(line)) {
        return `<li>${line.slice(2).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</li>`;
      }
      if (line.trim() === '') return '<br>';
      return `<p>${line}</p>`;
    })
    .join('');
}

changelogDialog.innerHTML = `<div id="changelog-panel__header"><h1 id="changelog-panel__title">What's new</h1><button id="changelog-panel__close" type="button" aria-label="Close changelog">✕</button></div><div id="changelog-panel__body" tabindex="0">${renderChangelog(changelogRaw)}</div>`;
document.body.appendChild(changelogDialog);

versionBadge.addEventListener('click', () => {
  if (changelogDialog.open) {
    changelogDialog.close();
    return;
  }
  changelogDialog.showModal();
  versionBadge.setAttribute('aria-expanded', 'true');
  // Always open at the newest entry, whatever was scrolled to last time.
  const body = document.getElementById('changelog-panel__body');
  if (body) body.scrollTop = 0;
});
document.getElementById('changelog-panel__close')?.addEventListener('click', () => changelogDialog.close());
// A tap on the backdrop lands on the dialog element itself; anything inside it has its own target.
changelogDialog.addEventListener('click', (e) => {
  if (e.target === changelogDialog) changelogDialog.close();
});
// One place for every way out — the close button, the backdrop, Escape.
changelogDialog.addEventListener('close', () => {
  versionBadge.setAttribute('aria-expanded', 'false');
});

// The map is deliberately NOT focused here any more. This ran after
// addSearchControl, so it stole focus from the search box the instant it was
// given (#265), and the empty-input blur handler then collapsed the control
// 150ms later — the search looked like it opened and shut itself.
//
// Nothing is lost: Leaflet's keyboard handler focuses the map container on the
// first mousedown over it (Keyboard._onMouseDown), so zoom and pan shortcuts
// start working as soon as the map is touched. Focus on load belongs to the
// thing you can type into.

// ── Offline detection ─────────────────────────────────────────────────────────
// The banner is created lazily (not in static HTML) so it isn't a position:fixed +
// transform compositing layer at first paint — that, with #map, contributed to the
// iOS-26 WKWebView whole-page render freeze. It only ever exists once the app has
// been offline.
function updateOfflineBanner(): void {
  let banner = document.getElementById('offline-banner');
  if (navigator.onLine) {
    banner?.classList.remove('visible');
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'offline-banner';
    banner.className = 'offline-banner';
    banner.innerHTML = '<span>You are offline — cached tiles and GPS location still work</span>';
    document.body.appendChild(banner);
    // Mount hidden, then reveal next frame so the slide-in transition plays.
    requestAnimationFrame(() => banner!.classList.add('visible'));
  } else {
    banner.classList.add('visible');
  }
}

window.addEventListener('online', updateOfflineBanner);
window.addEventListener('offline', updateOfflineBanner);
updateOfflineBanner();

initOfflineTileFallback(showToast);

// Map orientation (north-up / direction-up, ADR-009). Attached last so every control already
// exists when direction-up first moves them into the unrotated layer.
attachMapOrientation(map);
updateMapOrientation(state);

// ── Screen-off optimization ───────────────────────────────────────────────────
// Suppress map rendering and UI updates when the screen is off to reduce
// CPU/GPU work. GPS fixes are still processed (guidance keeps advancing).
document.addEventListener('visibilitychange', () => {
  state.screenOff = document.hidden;
  // When screen comes back on, re-render latest state to catch up
  if (!document.hidden) {
    if (state.locationMarker !== null && state.youAreHereLocation !== null) {
      state.locationMarker.setLatLng(state.youAreHereLocation);
    }
    if (state.accuracyCircle !== null && state.youAreHereLocation !== null && state.lastGpsAccuracy !== null) {
      state.accuracyCircle.setLatLng(state.youAreHereLocation);
      state.accuracyCircle.setRadius(state.lastGpsAccuracy);
    }
    updateLocateIcon(state.locateState);
  }
});

// ── Battery monitoring ────────────────────────────────────────────────────────
initBattery(state);

// Note: vite-plugin-pwa also exposes onOfflineReady for first-install caching.
// Not wired here — silent first-install caching is acceptable.
const updateSW = registerSW({
  onNeedRefresh() {
    // Apply the update only after the page is visible AND a real paint has
    // happened — otherwise workbox-window's reload races first paint and leaves
    // a blank page (the user then has to reload manually). scheduleSwUpdate owns
    // the visibility + post-paint gating so the logic stays unit-testable.
    scheduleSwUpdate({
      isHidden: () => document.hidden,
      onVisible: (cb) => {
        const onChange = (): void => {
          if (document.hidden) return;
          document.removeEventListener('visibilitychange', onChange);
          cb();
        };
        document.addEventListener('visibilitychange', onChange);
      },
      raf: (cb) => requestAnimationFrame(cb),
      apply: () => { updateSW(true); },
    });
  },
});

} // end initApp
