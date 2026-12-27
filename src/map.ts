/**
 * Intent: Map initialization — creates the Leaflet map, tile layers, and controls
 * Context: Called once from main.ts on startup; returns the configured L.Map instance used everywhere
 * Pattern: Tile layer refs are module-level so initOfflineTileFallback can attach error handlers
 * Future: Tile layer config (tokens, URLs, zoom limits) is hardcoded; no runtime layer switching beyond the built-in layer control
 */
import L from 'leaflet';
import { isDoubleTap, isTapCandidate, type TapSample } from './geo';
import { createHillshadeLayer, type HillshadeLayer } from './hillshade';
import { createTileGridLayer, geometryOf, type TileGridLayer } from './tile-grid';
import { OSM_TILE_CACHE_NAME, REGION_TILE_CACHE_NAME } from './sw-constants';
import { hasSavedLayer, savedRegionCoversTile } from './offline-regions';
import { attributionPrefix, sourceCredit } from './attribution';
import { clientToContainerPoint } from './map-orientation';

/** Leaflet grid-layer internals that @types/leaflet doesn't declare.
 *
 *  Verified against Leaflet 1.9.4. These are private and the casts below hide any
 *  signature change from tsc, so package.json pins leaflet to an exact version —
 *  a bump has to be a deliberate, reviewed act, not a transparent `npm update`. If
 *  you raise it, re-read GridLayer._setView and Map._onZoomTransitionEnd first. */
interface GridLayerZoomInternals {
  _setView(center: L.LatLng, zoom: number, noPrune: boolean, noUpdate: boolean): void;
  _animateZoom(e: L.ZoomAnimEvent): void;
}

/**
 * Hold a grid layer on its current tile level for the whole zoom gesture, and load
 * the new level only once the gesture settles.
 *
 * GridLayer._animateZoom hands the zoomanim event's `noUpdate` straight to _setView,
 * and _setView skips its ENTIRE update block — new level, _abortLoading, _resetGrid,
 * _update, _pruneTiles — when `noUpdate` is truthy and `updateWhenZooming` is false
 * (see tilePerf). Only _setZoomTransforms still runs, so the level already on screen
 * scales smoothly to the target instead of a second level fading in over it.
 *
 * Pinch and flyTo already pass noUpdate truthy — that's the only reason
 * updateWhenZooming bought us anything. Wheel and button zoom pass undefined, which
 * is why they alone fetch mid-animation; forcing it true covers every zoom path.
 * Loading resumes by itself at Map._onZoomTransitionEnd, which fires `zoom` ->
 * _resetView -> a full _setView with noUpdate false.
 *
 * Trade-off: nothing refines mid-gesture, so a fast multi-step zoom shows one
 * increasingly upscaled level until it settles. See #287.
 *
 * MUST run before the layer is added to a map — GridLayer.getEvents() captures
 * `this._animateZoom` by reference when Leaflet wires the layer up in onAdd.
 */
function deferTileLoadsUntilZoomEnds(layer: L.GridLayer): void {
  const internals = layer as unknown as GridLayerZoomInternals;
  internals._animateZoom = (e: L.ZoomAnimEvent): void => {
    internals._setView(e.center, e.zoom, true, true);
  };
}

// Module-level tile layer refs — set during createMap(), read by initOfflineTileFallback()
let osmStreetsLayer: L.TileLayer | null = null;
let cycleLayer: L.TileLayer | null = null;
let bikeInfraLayer: L.TileLayer | null = null;
let cycleBlendLayer: L.TileLayer | null = null;
let outdoorsLayer: L.TileLayer | null = null;
let humanitarianLayer: L.TileLayer | null = null;
let satelliteLayer: L.TileLayer | null = null;
let hillshadeLayer: HillshadeLayer | null = null;
let tileGridLayer: TileGridLayer | null = null;
let hikingLayer: L.TileLayer | null = null;
let cyclingLayer: L.TileLayer | null = null;
// Tile error event shape (Leaflet fires this on tileerror but @types/leaflet may not expose it fully)
interface TileErrorEvent extends L.LeafletEvent {
  tile: HTMLElement; // <img> for TileLayers, <canvas> for HillshadeLayer
  coords: { x: number; y: number; z: number };
  error: Error;
}

// Single cooldown shared across all layers — intentional: one toast per 10 s regardless
// of which layer fired, so a Thunderforest error followed immediately by an OSM error doesn't
// show two toasts. The per-layer message is set when the cooldown first trips.
let tileWarnCooldown = false;

// Opened once on first use; reused for every subsequent tile error lookup.
// The region cache is searched before the passive OSM cache — a deliberately saved
// region should revive tiles even after passive browsing has evicted its own copies.
let osmCachePromise: Promise<Cache | null> | null = null;
let regionCachePromise: Promise<Cache | null> | null = null;

/** Wire up offline tile warnings and canvas-based lower-zoom fallback.
 *  Must be called after createMap(). Attaches tileerror handlers to the base/overlay
 *  tile layers; the Routes overlay (a LayerGroup) is intentionally excluded — a
 *  missing route overlay degrades gracefully on its own.
 *  Every provider is SW-cached now (see sw.ts), but only the OSM layer attempts the
 *  lower-zoom canvas fallback: reviving a tile means constructing its ANCESTOR's URL,
 *  and that construction is per-provider. Non-OSM layers show the warning only.
 */
export function initOfflineTileFallback(
  showToast: (msg: string, durationMs?: number) => void,
): void {
  const layers = [osmStreetsLayer, cycleLayer, bikeInfraLayer, cycleBlendLayer, outdoorsLayer, humanitarianLayer, satelliteLayer, hillshadeLayer].filter(
    (l): l is L.TileLayer | HillshadeLayer => l !== null,
  );
  if (layers.length === 0) {
    console.warn('initOfflineTileFallback: no tile layers found — call createMap() first');
    return;
  }
  if ('caches' in window) {
    // Resolve to null rather than rejecting. An unhandled rejection here is not just noise:
    // handleTileError awaits these inside a void-ed call, so a storage failure (private
    // browsing, blocked site data) would silently kill the parent-zoom fallback for the
    // passive cache too — a feature this cache has nothing to do with.
    // Null on failure rather than a rejection, and the memo is cleared so a transient
    // storage error at init does not disable the parent-zoom fallback for the rest of the
    // page session — the same retry rule matchRegionTile follows in sw.ts.
    osmCachePromise = caches.open(OSM_TILE_CACHE_NAME).catch(() => {
      osmCachePromise = null;
      return null;
    });
    regionCachePromise = caches.open(REGION_TILE_CACHE_NAME).catch(() => {
      regionCachePromise = null;
      return null;
    });
  }
  for (const layer of layers) {
    layer.on('tileerror', (e: L.LeafletEvent) => {
      void handleTileError(e as TileErrorEvent, layer === osmStreetsLayer, showToast);
    });
  }
}

async function handleTileError(
  e: TileErrorEvent,
  isOsmLayer: boolean,
  showToast: (msg: string, durationMs?: number) => void,
): Promise<void> {
  if (!navigator.onLine && !tileWarnCooldown) {
    tileWarnCooldown = true;
    // Point at coverage that actually exists: a saved region beats generic advice,
    // and the base the pre-download saves is Streets.
    // Containment, not mere existence: promising coverage the user has to discover is
    // absent — after switching layers, offline, mid-ride — is worse than generic advice.
    const coveredHere = savedRegionCoversTile('streets', e.coords.x, e.coords.y, e.coords.z);
    const savedHint = coveredHere
      ? 'switch to the Streets base in Layers \u2014 your saved region covers this area offline.'
      : hasSavedLayer('streets')
        ? 'switch to the Streets base in Layers \u2014 your saved regions are elsewhere, but it caches as you browse.'
        : 'switch to the Streets base in Layers for the best offline coverage.';
    // "Streets" (in savedHint above) has to match the label in the layers control
    // (main.ts, id 'osm-streets'), or this sends the user looking for a layer that is
    // not in the picker. It is also the right layer to name: osmStreetsLayer is the
    // only one with the lower-zoom canvas fallback below. (#308)
    const msg = isOsmLayer
      ? 'Some map tiles aren\u2019t cached for this area \u2014 zoom out for cached coverage, or save this region from the Download button while online.'
      : `Tiles unavailable offline \u2014 ${savedHint}`;
    showToast(msg, 7000);
    setTimeout(() => {
      tileWarnCooldown = false;
    }, 10000);
  }

  const tile = e.tile;
  // Deliberately not gated on osmCachePromise: a saved region can satisfy this fallback on
  // its own, and bailing when only the passive cache failed to open would make the
  // region lookup below dead code in exactly the case it exists for. tileCaches.length is
  // the real gate.
  if (!isOsmLayer || !(tile instanceof HTMLImageElement) || navigator.onLine ||
      tile.src.startsWith('data:')) return;
  const coords = e.coords;
  // A cache that failed to open resolves null (see initOfflineTileFallback) — drop it and
  // keep searching the others rather than abandoning the fallback.
  const tileCaches = (
    await Promise.all([
      regionCachePromise ?? Promise.resolve(null),
      osmCachePromise ?? Promise.resolve(null),
    ])
  ).filter((c): c is Cache => c !== null);
  if (tileCaches.length === 0) return;

  for (let dz = 1; dz <= 3; dz++) {
    const parentZ = coords.z - dz;
    if (parentZ < 1) break;
    const scale = Math.pow(2, dz);
    const parentX = Math.floor(coords.x / scale);
    const parentY = Math.floor(coords.y / scale);

    // Check all three subdomains in parallel — the parent tile sits under exactly one
    // of them — and both caches: region-tiles first, then the passive OSM cache.
    const subUrls = ['a', 'b', 'c'].map(
      sub => `https://${sub}.tile.openstreetmap.org/${parentZ}/${parentX}/${parentY}.png`,
    );
    const responses = await Promise.all(
      tileCaches.flatMap(cache => subUrls.map(url => cache.match(url))),
    );
    const response = responses.find(Boolean);
    if (response !== undefined) {
      try {

        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);

        await new Promise<void>((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            const canvas = document.createElement('canvas');
            // OSM tiles are 256×256; the layer uses tileSize:512 so Leaflet stretches
            // the img element to 512 CSS px — fallback tiles will look blurrier than
            // normal tiles, which is expected and acceptable for degraded offline UX.
            canvas.width = 256;
            canvas.height = 256;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
              URL.revokeObjectURL(objectUrl);
              reject(new Error('no 2d context'));
              return;
            }
            const subX = coords.x % scale;
            const subY = coords.y % scale;
            const srcSize = 256 / scale;
            ctx.drawImage(img, subX * srcSize, subY * srcSize, srcSize, srcSize, 0, 0, 256, 256);
            tile.src = canvas.toDataURL('image/png');
            URL.revokeObjectURL(objectUrl);
            resolve();
          };
          img.onerror = () => {
            URL.revokeObjectURL(objectUrl);
            reject(new Error('img load failed'));
          };
          img.src = objectUrl;
        });
        return; // success — stop searching
      } catch {
        // blob or canvas failed — try next zoom level
      }
    }
  }
}

/**
 * The deepest zoom the map allows, shared by the map itself and every layer on it.
 *
 * It is one level past each layer's `maxNativeZoom`, so the last level is upscaled rather than
 * fetched — deliberate, since a map that stops dead feels broken where one that goes slightly
 * soft does not.
 *
 * Exported because other defaults are defined relative to it rather than restating the number:
 * see INITIAL_FIX_ZOOM in location.ts.
 */
export const MAX_ZOOM = 19;

/** The deepest level the tile providers actually serve; past this Leaflet upscales. */
const MAX_NATIVE_ZOOM = MAX_ZOOM - 1;

/**
 * The OSM data credit, contributed by every layer whose tiles are rendered from OSM data.
 *
 * Kept as one exact string on purpose: Leaflet's attribution control refcounts by literal
 * text, so identical strings from several layers collapse to a single entry and the credit
 * disappears only when the last contributing layer is removed. Embedding the same phrase
 * inside each provider's string — "Maps © Thunderforest, Data © OpenStreetMap
 * contributors" next to "© CyclOSM, OpenStreetMap contributors" — defeated that, and the
 * default three-layer stack credited OpenStreetMap two or three times in one line.
 *
 * ODbL still requires the credit whenever OSM-derived tiles are shown; this changes how
 * many times it is printed, not whether it appears.
 *
 * The name links to the copyright page, which is where the licence and the contributor terms
 * live — the thing a reader following this credit is actually looking for. It is also what the
 * OSM attribution guidelines ask for, and the one credit here whose link is not optional.
 */
const OSM_DATA_ATTRIBUTION = `© ${sourceCredit(
  'OpenStreetMap',
  'https://www.openstreetmap.org/copyright',
  'OpenStreetMap — licence, contributors and reuse terms',
)} contributors`;

export function createMap(): L.Map {
  const map = L.map('map', {
    zoomControl: false,
    preferCanvas: true,
    // zoomSnap 1 (#291). At 0.5, half of all resting zooms give a level scale of
    // sqrt(2), and GridLayer._setZoomTransform rounds each level's translate
    // independently, so levels sit ~1px apart (Leaflet #8300); resting at x.5 also
    // renders ~2x the tiles. At 1 every scale is a power of two and levels register
    // exactly. Pinch stays continuous either way: zoomSnap only sets where a gesture
    // settles, so the cost is wheel granularity, not pinch smoothness.
    // Kept after review in #354: no complaint about pinch in production since v0.54.0,
    // and the owner signed it off. Revert to 0.5 only if pinch turns out to settle
    // jarringly on a phone.
    zoomSnap: 1,
    // zoomDelta is the step a DISCRETE control takes, and Leaflet uses
    // it for double-click (_onDoubleClick), the +/- buttons and the keyboard. At 0.5 a
    // double-tap moved half a level, which reads as "double-tap does nothing" because
    // half a level barely changes the picture. Discrete actions move a whole level, as
    // they do on every other map. (#296)
    zoomDelta: 1,
    // Past each layer's maxNativeZoom Leaflet scales the native tiles, so the
    // last levels render progressively blurrier rather than fetching new tiles.
    maxZoom: MAX_ZOOM,
    // Leaflet's tile fade ramps each tile's opacity 0→1 over 200ms on its own
    // load timestamp, and leaflet.css composites tiles with mix-blend-mode:
    // plus-lighter — so a half-faded tile is *additively* blended over the
    // retained old-zoom tile beneath it. Disabling the fade makes each tile a
    // hard swap at full opacity and prunes on arrival instead of 250ms later,
    // so the user never sees two zoom levels superimposed. See #287.
    fadeAnimation: false,
  }).fitWorld();

  // Tile loading indicator — shows spinner while tiles are fetching
  let loadingTimer: ReturnType<typeof setTimeout> | undefined;
  const createLoadingIndicator = (): HTMLElement => {
    const indicator = L.DomUtil.create('div');
    indicator.id = 'tile-loading';
    indicator.style.position = 'absolute';
    indicator.style.top = '10px';
    indicator.style.right = '10px';
    indicator.style.width = '20px';
    indicator.style.height = '20px';
    indicator.style.border = '2px solid rgba(100, 100, 100, 0.3)';
    indicator.style.borderTop = '2px solid rgba(100, 100, 100, 0.8)';
    indicator.style.borderRadius = '50%';
    indicator.style.animation = 'tile-loading-spin 1s linear infinite';
    indicator.style.zIndex = '1000';
    indicator.style.display = 'none';
    return indicator;
  };

  const loadingIndicator = createLoadingIndicator();
  // On <body>, not inside the map container: the container is an oversized, rotated square
  // in direction-up, and the spinner belongs in the corner of the screen, not of that square.
  document.body.appendChild(loadingIndicator);

  map.on('loading', () => {
    if (loadingTimer !== undefined) clearTimeout(loadingTimer);
    loadingIndicator.style.display = 'block';
  });

  map.on('load', () => {
    // Debounce the hide to avoid flashing on rapid tile loads
    if (loadingTimer !== undefined) clearTimeout(loadingTimer);
    loadingTimer = setTimeout(() => {
      loadingIndicator.style.display = 'none';
    }, 300);
  });

  L.control.scale({ position: 'bottomleft' }).addTo(map);
  L.control.zoom({ position: 'bottomleft' }).addTo(map);
  // Move the auto-added attribution into the bottom-left cluster too, and start its line with
  // the link to this project's source ahead of Leaflet's own credit.
  if (map.attributionControl) {
    map.attributionControl.setPosition('bottomleft');
    map.attributionControl.setPrefix(attributionPrefix(map.attributionControl.options.prefix));
  }
  map.setZoom(2);

  // All layers are now free, community-maintained OSM sources
  // keepBuffer: how far outside the viewport already-loaded tiles are kept rather
  // than pruned (smoother panning). It does NOT prefetch — _update's load queue is
  // the viewport range alone; keepBuffer only widens the range that stays retained.
  // updateWhenZooming: false defers tile loads during pinch-zoom animation
  // crossOrigin: an <img> with no crossorigin attribute makes a no-cors request, and
  // the service worker sees an OPAQUE response — a body no reader can touch, padded by
  // megabytes against the storage quota. That is why the canvas tile fallback could
  // only ever revive tiles written by offline-download.ts via fetch(): response.blob()
  // on an SW-cached tile returned 0 bytes. Every provider this app uses answers with
  // Access-Control-Allow-Origin: *, so requesting anonymously costs nothing and makes
  // the cached bodies real. Load-bearing for the non-OSM tile route in sw.ts.
  // No-op for the hillshade specifically — it builds canvases and calls fetch()
  // directly rather than going through TileLayer's <img>, and fetch defaults to cors
  // mode, so its Terrarium responses were already readable. (#287)
  const tilePerf = { keepBuffer: 3, updateWhenZooming: false, crossOrigin: true } as const;
  const stdConfig = {
    tileSize: 512,
    zoomOffset: -1,
    maxZoom: MAX_ZOOM,
    maxNativeZoom: MAX_NATIVE_ZOOM,
    minZoom: 2,
    minNativeZoom: 2,
    ...tilePerf,
  };

  osmStreetsLayer = L.tileLayer(
    'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    {
      attribution: OSM_DATA_ATTRIBUTION,
      ...stdConfig,
    },
  );

  // Thunderforest trail bases (free API key in VITE_THUNDERFOREST_TOKEN). Two
  // dedicated, reliable trail-styled bases: Cycle (OpenCycleMap — bike routes &
  // infrastructure) and Outdoors (hiking trails + terrain). The key is a public
  // client-side token; referrer-restrict it to the deploy origin in the
  // Thunderforest dashboard. Without a key these layers return error tiles.
  const tfKey = import.meta.env.VITE_THUNDERFOREST_TOKEN ?? '';
  if (!tfKey) {
    console.warn(
      'VITE_THUNDERFOREST_TOKEN is not set — the Cycle/Outdoors trail bases will ' +
      'return error tiles. Set it in your .env file.',
    );
  }
  // Thunderforest terms require crediting both the map style and the OSM data (ODbL).
  // The style credit is theirs alone; the ODbL credit is the shared one every
  // OSM-derived layer contributes, added separately so it is shown once rather than
  // repeated inside each provider's string (see OSM_DERIVED_LAYERS below).
  // One string for Cycle, Outdoors and the Cycle blend overlay, so it points at the style index
  // rather than any one style's key: the index page carries every Thunderforest style, including
  // OpenCycleMap's "Key and More Info". A per-style credit would print the Thunderforest name
  // twice whenever the Cycle overlay is composited over the Outdoors base.
  const tfAttribution = `Maps © ${sourceCredit(
    'Thunderforest',
    'https://www.thunderforest.com/maps/',
    'Thunderforest map styles — colour key for Cycle (OpenCycleMap) and Outdoors',
  )}`;
  cycleLayer = L.tileLayer(
    'https://{s}.tile.thunderforest.com/cycle/{z}/{x}/{y}.png?apikey=' + tfKey,
    {
      attribution: tfAttribution,
      // Same URL as cycleBlendLayer below — that overlay IS this style, and stacking it
      // over this base multiplied the tiles by themselves, which is what gave the Cycle
      // base its saturated look. .self-multiply reproduces that curve exactly from this
      // one fetch; the layers control suppresses the overlay here so the two can't
      // compound. See #305 and .self-multiply in style.css.
      className: 'self-multiply',
      ...stdConfig,
    },
  );
  outdoorsLayer = L.tileLayer(
    'https://{s}.tile.thunderforest.com/outdoors/{z}/{x}/{y}.png?apikey=' + tfKey,
    {
      attribution: tfAttribution,
      ...stdConfig,
    },
  );

  // CyclOSM-lite — transparent bike-infrastructure-only overlay (the full
  // CyclOSM base bakes shaded relief in at mid zooms, same problem as the
  // Thunderforest Cycle style). Composes over any base so the app's own
  // Hillshade overlay stays the only relief source. Free OSM-France community
  // tiles, no key.
  bikeInfraLayer = L.tileLayer(
    'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm-lite/{z}/{x}/{y}.png',
    {
      attribution: `© ${sourceCredit(
        'CyclOSM',
        'https://www.cyclosm.org/legend.html',
        'CyclOSM legend — what each colour, line and symbol means',
      )}`,
      ...stdConfig,
    },
  );

  // Cycle base tiles reused as an overlay: multiply blend turns the style's
  // light ground colors near-transparent so its route ink composites over any
  // base (e.g. bike routes over Satellite). See .multiply-blend in style.css.
  cycleBlendLayer = L.tileLayer(
    'https://{s}.tile.thunderforest.com/cycle/{z}/{x}/{y}.png?apikey=' + tfKey,
    {
      attribution: tfAttribution,
      className: 'multiply-blend',
      ...stdConfig,
    },
  );

  // Waymarked route highlights — transparent overlays that compose over any base.
  // Exposed as TWO independent toggles (Hiking routes / Cycling routes) rather
  // than one combined layer: Waymarked colors routes by network hierarchy, not by
  // activity, so the only way to see hiking-only segments is to switch cycling off.
  // Kept out of the base layer so a route-tile failure can never blank the map;
  // share stdConfig geometry so routes scale 1:1 with the base.
  // One shared credit for both overlays, so it links to the project rather than to either
  // activity map — two credits reading "© waymarkedtrails.org" side by side is the duplication
  // the single-string convention above exists to prevent. Waymarked Trails publishes no legend
  // page of its own; the hub leads to each activity map, where the network colours are shown.
  const wmtAttribution = `© ${sourceCredit(
    'waymarkedtrails.org',
    'https://waymarkedtrails.org/',
    'Waymarked Trails — route networks by activity; routes are coloured by network hierarchy',
  )}`;
  hikingLayer = L.tileLayer(
    'https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png',
    { attribution: wmtAttribution, ...stdConfig },
  );
  cyclingLayer = L.tileLayer(
    'https://tile.waymarkedtrails.org/cycling/{z}/{x}/{y}.png',
    { attribution: wmtAttribution, ...stdConfig },
  );

  humanitarianLayer = L.tileLayer(
    'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png',
    {
      attribution: OSM_DATA_ATTRIBUTION,
      ...stdConfig,
    },
  );

  // Esri World Imagery — same free ArcGIS Online host as the hillshade layer,
  // no API key required. Native 256px tiles, so it skips stdConfig's 512/offset
  // scheme. Global coverage tops out around z18; metro areas go deeper but 18
  // keeps behavior uniform.
  satelliteLayer = L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    {
      attribution: `${sourceCredit(
        'Esri',
        'https://www.arcgis.com/home/item.html?id=10df2279f9684e4a9f6a7f08febac2a9',
        'Esri World Imagery — sources, resolution and imagery dates by region',
      )}, Maxar, Earthstar Geographics`,
      tileSize: 256,
      zoomOffset: 0,
      maxZoom: MAX_ZOOM,
      maxNativeZoom: MAX_NATIVE_ZOOM,
      minZoom: 2,
      minNativeZoom: 2,
      ...tilePerf,
    },
  );

  // Client-side SE-lit hillshade (see hillshade.ts) — replaces Esri's NW-lit
  // World Hillshade so terrain shading agrees with the Satellite base's real
  // shadows.
  // overlay: flat terrain (mid-gray) passes through; sun-facing slopes lighten
  // the base, shadowed slopes darken it. See .overlay-blend in style.css.
  //
  // maxNativeZoom pins the grid to Terrarium's z15 ceiling so Leaflet scales ONE
  // level instead of building a full native grid at every zoom above it — at map
  // zoom 19 that is ~2 tiles for a phone viewport rather than ~15, each of which
  // was a canvas element, a DOM node and a promise the layer's `load` had to wait
  // on. The layer can still overzoom on its own (paintTile crops the z15 ancestor,
  // and hillshade.test.ts covers that path), so this is a clamp on what Leaflet
  // asks for, not a change to what the layer can do. Same pixels either way: both
  // routes bilinear-upsample the same z15 data at the same density. (#287)
  hillshadeLayer = createHillshadeLayer({
    // The only credit whose link text is a phrase rather than one provider name, because the
    // terrain data has two: Mapzen made it and AWS publishes it, and the registry page is the
    // one page that covers both. Deliberate — not an oversight to be tidied into the shape the
    // other five credits have.
    attribution: `Terrain: ${sourceCredit(
      'Mapzen, AWS Open Data',
      'https://registry.opendata.aws/terrain-tiles/',
      'Terrarium terrain tiles — elevation sources, coverage and licensing',
    )}`,
    maxNativeZoom: 15,
    className: 'overlay-blend',
    tileSize: 256,
    maxZoom: MAX_ZOOM,
    minZoom: 2,
    ...tilePerf,
  });

  // Applied here — after construction, before main.ts hands these to the layers
  // control — because the override has to be in place the first time Leaflet reads
  // getEvents() on add. The wireframe grid deliberately does NOT get this: it costs
  // no network, so it stays eager and snaps to the target zoom immediately.
  for (const layer of [
    osmStreetsLayer, cycleLayer, bikeInfraLayer, cycleBlendLayer, outdoorsLayer,
    humanitarianLayer, satelliteLayer, hikingLayer, cyclingLayer, hillshadeLayer,
  ].filter((l): l is L.TileLayer | HillshadeLayer => l !== null)) {
    deferTileLoadsUntilZoomEnds(layer);
  }

  // Always on the map; CSS alone decides whether it's visible, so there is no
  // add/remove churn on a gesture that is already the latency-sensitive one.
  tileGridLayer = createTileGridLayer();
  tileGridLayer.addTo(map);

  // Layers rendered from OSM data whose own attribution names only the style provider.
  // Leaflet adds each layer's own attribution on add and removes it on remove; these
  // contribute the shared ODbL credit the same way, so it shows once while any of them is
  // on and vanishes with the last. Satellite (Esri) and hillshade (Mapzen/AWS Terrarium)
  // are not OSM-derived and are deliberately absent.
  // osmStreetsLayer and humanitarianLayer are absent because their OWN attribution is
  // already this exact string — Leaflet adds it for them. Listing them here too would
  // refcount it twice per add and twice per remove: balanced, but two bookkeepers for one
  // fact is how they eventually disagree.
  const osmDerivedLayers = [
    cycleLayer, cycleBlendLayer, outdoorsLayer, bikeInfraLayer, hikingLayer, cyclingLayer,
  ].filter((l): l is L.TileLayer => l !== null);

  map.on('layeradd', (e: L.LayerEvent) => {
    if (osmDerivedLayers.includes(e.layer as L.TileLayer)) {
      map.attributionControl?.addAttribution(OSM_DATA_ATTRIBUTION);
    }
  });
  map.on('layerremove', (e: L.LayerEvent) => {
    if (osmDerivedLayers.includes(e.layer as L.TileLayer)) {
      map.attributionControl?.removeAttribution(OSM_DATA_ATTRIBUTION);
    }
  });

  const container = map.getContainer();

  // Double-tap zoom on touch, because Leaflet's does not reach iOS.
  //
  // Leaflet listens for `dblclick` and simulates one from paired `click`s when the
  // browser does not fire it — but its window is 200 ms (addDoubleTapListener,
  // leaflet-src.js), which is tighter than an ordinary thumb double-tap, and iOS does
  // not reliably fire a native dblclick on a container with touch-action: none. The
  // gesture therefore worked on desktop and did nothing on a phone.
  //
  // preventDefault on the second tap suppresses any dblclick the browser does go on to
  // synthesize, so the zoom happens once rather than twice. Capture phase for the same
  // reason the old recenter handler used it: to get there before Leaflet does.
  //
  // The pairing rules live in geo.ts and are unit-tested; what stays here is the DOM
  // plumbing that cannot be.
  {
    let touchStart: TapSample | null = null;
    let previousTap: TapSample | null = null;

    container.addEventListener('touchstart', (e: TouchEvent) => {
      // A second finger means a pinch. Drop both the in-flight touch and any earlier
      // tap, so neither finger's release can pair with something from before the pinch.
      if (e.touches.length !== 1) {
        touchStart = null;
        previousTap = null;
        return;
      }
      const touch = e.touches[0];
      touchStart = touch ? { x: touch.clientX, y: touch.clientY, t: Date.now() } : null;
    }, { capture: true, passive: true });

    container.addEventListener('touchend', (e: TouchEvent) => {
      const start = touchStart;
      touchStart = null;

      // Respect whoever turned the gesture off — custom-zones disables it for the
      // duration of a draw session, where every tap places a vertex.
      if (!map.doubleClickZoom.enabled()) return;
      if (e.touches.length !== 0 || e.changedTouches.length !== 1) return;
      if ((e.target as HTMLElement | null)?.closest('.leaflet-control')) return;

      const touch = e.changedTouches[0];
      if (!touch || start === null) return;
      const current: TapSample = { x: touch.clientX, y: touch.clientY, t: Date.now() };

      // A pan ends in a touchend too. Without this check its release point becomes half
      // of a double-tap, and the ordinary sequence "drag the map, then tap something"
      // zooms unbidden.
      if (!isTapCandidate(start, current)) {
        previousTap = null;
        return;
      }

      if (isDoubleTap(previousTap, current)) {
        e.preventDefault();
        const point = clientToContainerPoint(map, current.x, current.y);
        // ?? 1 only satisfies the optional type: zoomDelta is set explicitly above, and
        // reading it here rather than hard-coding 1 keeps this gesture tied to the same
        // step the buttons and keyboard use.
        const delta = map.options.zoomDelta ?? 1;
        // setZoomAround keeps the tapped coordinate under the finger, which is what
        // makes a double-tap feel like "zoom in HERE" rather than "zoom in somewhere".
        map.setZoomAround(map.containerPointToLatLng(point), map.getZoom() + delta);
        previousTap = null; // a third tap starts a fresh pair rather than chaining
      } else {
        previousTap = current;
      }
    }, { capture: true, passive: false });
  }

  map.on('zoomstart', () => container.classList.add('map-zooming'));
  map.on('zoomend', () => container.classList.remove('map-zooming'));

  return map;
}

/**
 * Point the zoom wireframe at the newly selected base map's tile geometry.
 * Called from main.ts on every base change — the seams move when the base does,
 * because tileSize and the native-zoom clamp differ across bases (256px cells on
 * Satellite and hillshade, 512px on the drawn bases).
 */
export function syncTileGridToBase(base: L.TileLayer): void {
  tileGridLayer?.setGeometry(geometryOf(base));
}

export function getTileLayers(): {
  osmStreetsLayer: L.TileLayer;
  cycleLayer: L.TileLayer;
  bikeInfraLayer: L.TileLayer;
  cycleBlendLayer: L.TileLayer;
  outdoorsLayer: L.TileLayer;
  humanitarianLayer: L.TileLayer;
  satelliteLayer: L.TileLayer;
  hillshadeLayer: HillshadeLayer;
  hikingLayer: L.TileLayer;
  cyclingLayer: L.TileLayer;
} {
  if (!osmStreetsLayer || !cycleLayer || !bikeInfraLayer || !cycleBlendLayer || !outdoorsLayer || !humanitarianLayer || !satelliteLayer || !hillshadeLayer || !hikingLayer || !cyclingLayer) {
    throw new Error('Tile layers not initialized — call createMap() first');
  }
  return {
    osmStreetsLayer,
    cycleLayer,
    bikeInfraLayer,
    cycleBlendLayer,
    outdoorsLayer,
    humanitarianLayer,
    satelliteLayer,
    hillshadeLayer,
    hikingLayer,
    cyclingLayer,
  };
}
