/**
 * Intent: ESRI geocoding — throttled autocomplete search and reverse geocode via right-click / long-press
 * Context: geosearch provides the search UI widget; geocodeService powers reverse geocode; both authenticate via VITE_ESRI_API_KEY
 * Pattern: User input → debounced ESRI API call → results rendered into floating dropdown (search) or compact geocode-bar (reverse)
 * Future: No offline fallback for search or reverse geocode; both silently fail without internet
 */
import L from 'leaflet';
import { geosearch, arcgisOnlineProvider, geocodeService } from 'esri-leaflet-geocoder';
import type { AppState } from './types';
import {
  onGuidanceRender,
  setGuidanceCosting,
  setGuidanceLowTraffic,
  startGuidance,
  stopGuidance,
} from './guidance';
import { loadLowTraffic, lowTrafficApplies, saveLowTraffic, type Costing } from './routing';
import { escapeHtml } from './html';
import { isPointerDeviceNow } from './device';
import { clientToContainerPoint } from './map-orientation';

function createNumberedIcon(n: number): L.DivIcon {
  return L.divIcon({
    html: `<div>${n}</div>`,
    className: 'numbered-marker',
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });
}

function createActiveNumberedIcon(n: number): L.DivIcon {
  return L.divIcon({
    html: `<div>${n}</div>`,
    className: 'numbered-marker numbered-marker--active',
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

// Apply a zoom-level CSS class to the map container so markers can
// respond to zoom via CSS without per-marker JS icon swaps.
// far  (zoom  < 7):  dot only — numbers unreadable at world scale
// mid  (zoom  7–11): medium circle — readable but compact
// close (zoom >= 12): full-size — default styles apply
function applyMapZoomClass(map: L.Map): void {
  const z = map.getZoom();
  const el = map.getContainer();
  el.classList.toggle('map-zoom-far',   z < 7);
  el.classList.toggle('map-zoom-mid',   z >= 7 && z < 12);
  el.classList.toggle('map-zoom-close', z >= 12);
}

/** Shape of the error esri-leaflet hands back; every field is best-effort. */
export interface SearchProviderError {
  code?: number;
  message?: string;
}

/**
 * Explain a search failure in terms the user can act on. The causes need
 * genuinely different responses — an unauthorised key is a config problem
 * nobody browsing can fix, while a 429 just needs a moment — so a single
 * "search failed" string would be worse than useless.
 *
 * Pure so it can be unit-tested: the widget itself is not reachable under jsdom.
 */
export function describeSearchFailure(
  error: SearchProviderError | null,
  opts: { hasApiKey: boolean; online: boolean },
): string {
  if (!opts.online) {
    return 'Address search needs a connection — you appear to be offline.';
  }
  if (!opts.hasApiKey) {
    return 'Address search isn\u2019t available: this build has no ArcGIS API key configured.';
  }

  const code = error?.code;
  // ArcGIS returns 403 for a referrer/origin the key doesn't allow, and
  // 498/499 for an invalid or missing token. All three are key configuration,
  // not anything the person searching did.
  if (code === 403 || code === 498 || code === 499) {
    return 'Address search was refused by ArcGIS \u2014 the API key doesn\u2019t allow this site.';
  }
  if (code === 429) {
    return 'Address search is rate-limited right now \u2014 try again in a moment.';
  }
  if (typeof code === 'number' && code >= 500) {
    return `Address search is temporarily down \u2014 ArcGIS returned ${code}.`;
  }
  // A rejected fetch (DNS, CORS, blocked request) arrives with no status code.
  if (code === undefined) {
    return 'Address search couldn\u2019t reach ArcGIS \u2014 the request was blocked or timed out.';
  }
  return `Address search failed \u2014 ArcGIS returned ${code}.`;
}

function zoomForAddrType(addrType: string): number {
  switch (addrType) {
    case 'PointAddress': case 'StreetAddress': case 'SubAddress': case 'StreetInt': return 17;
    case 'Locality': case 'Neighborhood': case 'Sublocality': return 14;
    case 'City': case 'Municipal': return 12;
    case 'Region': case 'State': case 'Province': return 8;
    case 'Country': return 5;
    default: return 15;
  }
}

/** The slice of an esri-leaflet-geocoder result that a list row reads. */
export interface SearchResultLike {
  text: string;
  latlng: { lat: number; lng: number };
  bounds?: { getSouth(): number; getWest(): number; getNorth(): number; getEast(): number } | null;
  properties?: Record<string, unknown> | null;
}

/**
 * Markup for one search-result row. Pure so the escaping can be unit-tested.
 *
 * Every value is held RAW and escaped exactly once, at the point it is
 * interpolated into the HTML. Attribute values (data-*, title) are decoded by the
 * browser once, so `li.dataset.name` round-trips to the raw place name that
 * selectResultLi() uses for the geocode-bar label and the Copy text.
 */
export function renderResultRow(r: SearchResultLike, i: number): string {
  const strProp = (v: unknown): string => (typeof v === 'string' ? v : '');
  const name = r.text;
  const lat = r.latlng.lat.toFixed(6);
  const lng = r.latlng.lng.toFixed(6);
  const boundsJson = r.bounds
    ? JSON.stringify([[r.bounds.getSouth(), r.bounds.getWest()],
                      [r.bounds.getNorth(), r.bounds.getEast()]])
    : '';
  const addrType = strProp(r.properties?.['Addr_type']);
  const subtitle = ['City', 'Region', 'Postal']
    .map((k) => strProp(r.properties?.[k]))
    .filter(Boolean)
    .join(', ');
  // The list rows and the map markers are one numbering: row N carries the
  // same disc as marker N, so a result can be found in either direction.
  // Both are built from this same index — nothing to keep in sync by hand.
  const number = i + 1;
  const tooltip = [`#${number}`, name, subtitle, addrType, `${lat}, ${lng}`].filter(Boolean).join(' · ');
  return (
    `<li class="sheet-result" data-index="${i}" data-lat="${lat}" data-lng="${lng}"` +
    ` data-name="${escapeHtml(name)}" data-bounds="${escapeHtml(boundsJson)}" data-addr-type="${escapeHtml(addrType)}" title="${escapeHtml(tooltip)}">` +
    `  <div class="sheet-result__summary">` +
    `    <span class="sheet-result__index">${number}</span>` +
    `    <div class="sheet-result__main">` +
    `      <span class="sheet-result__name">${escapeHtml(name)}</span>` +
    (subtitle ? `      <span class="sheet-result__subtitle">${escapeHtml(subtitle)}</span>` : '') +
    `    </div>` +
    (addrType ? `    <span class="sheet-result__badge">${escapeHtml(addrType)}</span>` : '') +
    `    <span class="sheet-result__arrow">&#x203A;</span>` +
    `  </div>` +
    `</li>`
  );
}

// Shared references so addSearchControl can clear the drop pin / geocode bar on marker click.
let _pinLayer: L.LayerGroup | null = null;
let _clearSearchSelection: (() => void) | null = null;
let _showGeocodeBar: ((label: string, copyText: string, latlng: L.LatLng) => void) | null = null;
const SEARCH_PLACEHOLDER = '';

export function addSearchControl(map: L.Map, state: AppState, showMessage: (message: string, durationMs?: number) => void): void {
  // state is read in the results callback (for future extensibility)
  void state;

  const apikey = import.meta.env.VITE_ESRI_API_KEY;

  if (!apikey) {
    console.warn(
      'VITE_ESRI_API_KEY is not configured — address search and reverse geocoding ' +
      '(pin drop) will fail, since ArcGIS requires authentication. ' +
      'Set VITE_ESRI_API_KEY in your .env file.'
    );
  }
  // Most recent provider failure, or null after any success. The results handler
  // reads this to tell an outage apart from a genuine zero-match search — the
  // two need opposite advice, and previously both rendered as "no results".
  // Written only by results(), never by suggest(). The two are unserialised, so
  // a shared field would let a slow autocomplete reply land after a submitted
  // search and flip what the results handler reads — reporting an outage for a
  // search that succeeded, or blaming the query for a submit that failed.
  let lastResultsError: SearchProviderError | null = null;

  // suggest() runs per keystroke, so an outage would otherwise toast on every
  // letter typed. One notice per window is enough to explain what's happening.
  // This throttle covers autocomplete ONLY — a submitted search is reported by
  // the results handler, which knows whether anything actually matched.
  const FAILURE_NOTICE_INTERVAL_MS = 15000;
  let lastNoticeAt = 0;

  function failureMessage(error: SearchProviderError | null): string {
    return describeSearchFailure(error, {
      hasApiKey: Boolean(apikey),
      online: navigator.onLine,
    });
  }

  function noticeSuggestFailure(error: SearchProviderError | null): void {
    const now = Date.now();
    if (now - lastNoticeAt < FAILURE_NOTICE_INTERVAL_MS) return;
    lastNoticeAt = now;
    // Console and toast share the window. suggest() fires per keystroke, so an
    // outage would otherwise flood the console even while the toast stayed quiet.
    console.warn('Search provider error (autocomplete):', error);
    showMessage(failureMessage(error), 6000);
  }

  // Wrap a provider so that errors in results() and suggest() are logged and
  // silenced rather than propagated. Wrapping before construction avoids
  // accessing private internals of GeosearchCore after the fact.
  // Both methods must be wrapped: suggest() drives the autocomplete spinner on
  // each keystroke; results() drives the Enter/select path.
  function wrapProvider(provider: unknown): unknown {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p = provider as any;
    for (const method of ['results', 'suggest'] as const) {
      if (typeof p[method] !== 'function') continue;
      const orig = p[method].bind(p) as (
        text: unknown, key: unknown, bounds: unknown,
        cb: (err: null, results: unknown[]) => void,
      ) => unknown;
      p[method] = function (
        text: unknown, key: unknown, bounds: unknown,
        cb: (err: null, results: unknown[]) => void,
      ): unknown {
        return orig(text, key, bounds, (error: unknown, results: unknown[]) => {
          // Keep converting errors to empty results so the widget stays happy,
          // but remember the failure — discarding it here is what made outages
          // indistinguishable from a search that simply matched nothing.
          const failure = error ? (error as SearchProviderError) : null;
          if (method === 'results') lastResultsError = failure;
          if (error) {
            if (method === 'suggest') {
              // Throttled (console included) — see noticeSuggestFailure.
              noticeSuggestFailure(failure);
            } else {
              // Submits are user-initiated and rare, so every one is logged.
              // Unconditionally, unlike before: a keyless build is exactly when
              // every request fails, and the old gate stayed silent for it.
              // The toast for this case comes from the results handler.
              console.warn('Search provider error:', error);
            }
          }
          cb(null, error ? [] : results);
        });
      };
    }
    return provider;
  }

  // useMapBounds accepts a zoom threshold: below this zoom level bounds are not
  // sent (avoiding the "entire world" bbox that returns no results at initial
  // view); at or above it, results are constrained to the visible map area.
  //
  // collapseAfterResult: false — prevents clear() from collapsing the control
  // immediately when Enter is pressed (before results arrive). We handle collapse
  // ourselves in the results handler and on blur.
  const MIN_CHARS = 3;
  /**
   * Two load-time decisions hang off this one answer, for the same reason: on a phone the map
   * is what the user opened the app to see, so the search box neither takes the width nor
   * raises the keyboard until it is tapped.
   *
   *   - `expanded` below: a search icon on touch, full width on mouse/trackpad. Tapping the
   *     icon expands it — the library's own behaviour, which collapseSearch() already uses.
   *   - the autofocus at the end of this function: the caret lands in the box on pointer
   *     devices only. Focusing an input on touch raises the on-screen keyboard over the map on
   *     every load, which is the opposite of useful.
   *
   * That autofocus moves focus without user action, which usually warrants care (WCAG
   * 3.2.1-adjacent) — a desktop screen-reader user lands in the search box before hearing the
   * map's context. Kept deliberately: this is a search-first entry point and the behaviour was
   * asked for explicitly. Recorded here so it reads as a decision rather than an oversight.
   */
  const pointerDevice = isPointerDeviceNow();
  const searchControl = geosearch({
    placeholder: SEARCH_PLACEHOLDER,
    title: 'Search for places or addresses',
    position: 'bottomleft',
    expanded: pointerDevice,
    useMapBounds: 7,
    zoomToResult: false,
    collapseAfterResult: false,
    minCharacters: MIN_CHARS,
    debounceDelay: 250,
    providers: [wrapProvider(arcgisOnlineProvider({ maxResults: 15, apikey, outFields: 'Addr_type,City,Region,Postal,LongLabel,Match_addr' }))],
  });
  searchControl.addTo(map);

  // Resolve DOM refs via the public getContainer() API (created in onAdd, so
  // must come after addTo). Guard against future library changes that might
  // restructure the DOM. Re-bind to non-nullable types after the guard so
  // closures below do not require non-null assertions.
  const container = searchControl.getContainer();
  const inputEl = container?.querySelector('input') as HTMLInputElement | null;
  if (!container || !inputEl) {
    console.warn('Search control DOM not found — search disabled.');
    return;
  }
  const input: HTMLInputElement = inputEl;
  const wrapper: HTMLElement = container;

  // Floating search results dropdown — appended to document.body so it can
  // overflow the Leaflet map container without being clipped. Positioned via
  // showDropdown() using the control's bounding rect at the time results arrive.
  const dropdownEl = document.createElement('div');
  dropdownEl.className = 'search-dropdown';
  dropdownEl.style.display = 'none';
  document.body.appendChild(dropdownEl);

  // Toggle button for the results list, mounted below the search bar. Only
  // meaningful once a search has produced results, so it stays hidden until then.
  let resultsToggleEl: HTMLElement | null = null;

  /** Results survive hiding — innerHTML is preserved — so they can be revealed. */
  function hasResults(): boolean {
    return dropdownEl.innerHTML !== '';
  }

  function isDropdownOpen(): boolean {
    return dropdownEl.style.display === 'block';
  }

  function syncResultsToggle(): void {
    if (resultsToggleEl === null) return;
    resultsToggleEl.style.display = hasResults() ? '' : 'none';
    const open = isDropdownOpen();
    resultsToggleEl.setAttribute('aria-pressed', open ? 'true' : 'false');
    resultsToggleEl.title = open ? 'Hide search results' : 'Show search results';
  }

  function hideDropdown(): void {
    dropdownEl.style.display = 'none';
    // Preserve innerHTML so it can be restored when clicking a marker.
    syncResultsToggle();
  }

  function showDropdown(): void {
    const rect = wrapper.getBoundingClientRect();
    const margin = 4;
    // Display first: offsetHeight/offsetWidth are 0 while hidden, and both the
    // flip decision and the left clamp depend on measuring real content.
    dropdownEl.style.display = 'block';

    // The search bar lives in the bottom-left cluster, so there is normally no
    // room beneath it — open upward unless below genuinely fits.
    const roomBelow = window.innerHeight - rect.bottom - margin;
    const height = dropdownEl.offsetHeight;
    const top = height <= roomBelow
      ? rect.bottom + 2
      : Math.max(margin, rect.top - height - 2);
    dropdownEl.style.top = `${top}px`;

    // Clamp left so the dropdown never overflows the right viewport edge on
    // narrow phones — otherwise its content (e.g. the "POI" badge) gets clipped.
    const maxLeft = window.innerWidth - dropdownEl.offsetWidth - margin;
    dropdownEl.style.left = `${Math.max(margin, Math.min(rect.left, maxLeft))}px`;
    syncResultsToggle();
  }

  function toggleDropdown(): void {
    if (!hasResults()) return;
    if (isDropdownOpen()) hideDropdown();
    else showDropdown();
  }

  // Position is bottomleft like everything else; its place in the column comes
  // from the explicit CSS `order`, not from registration order.
  const ResultsToggleControl = L.Control.extend({
    onAdd(): HTMLElement {
      const container = L.DomUtil.create('div', 'leaflet-control-toggle ctrl-results') as HTMLDivElement;
      container.setAttribute('role', 'button');
      container.setAttribute('tabindex', '0');
      const icon = L.DomUtil.create('span', 'leaflet-control-toggle__icon') as HTMLSpanElement;
      icon.textContent = '\u2630'; // ☰ — plain text glyph, no emoji presentation
      container.appendChild(icon);
      L.DomEvent.disableClickPropagation(container);
      L.DomEvent.on(container, 'click', (e: Event) => {
        toggleDropdown();
        e.stopImmediatePropagation();
      });
      L.DomEvent.on(container, 'keydown', (e: Event) => {
        const key = (e as KeyboardEvent).key;
        if (key !== 'Enter' && key !== ' ') return;
        e.preventDefault();
        toggleDropdown();
      });
      resultsToggleEl = container;
      syncResultsToggle(); // starts hidden: no results yet
      return container;
    },
  });
  new (ResultsToggleControl as new (opts: L.ControlOptions) => L.Control)({ position: 'bottomleft' }).addTo(map);

  // Dropdown is dismissed only via the close button inside it.
  dropdownEl.addEventListener('click', (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('.search-dropdown__close')) hideDropdown();
  });

  // Collapse the search control and clear the input — called after results arrive
  // or when the input loses focus. Does not close the dropdown (results stay visible).
  function collapseSearch(): void {
    input.value = '';
    input.placeholder = SEARCH_PLACEHOLDER;
    input.dispatchEvent(new Event('input'));
    L.DomUtil.removeClass(wrapper, 'geocoder-control-expanded');
  }

  // Track whether a search is in flight so blur does not collapse the control
  // before results arrive.
  let pendingSearch = false;

  input.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      if (input.value.length >= MIN_CHARS) pendingSearch = true;
    } else if (e.key === 'Escape') {
      pendingSearch = false;
      collapseSearch();
      hideDropdown();
    }
  });

  input.addEventListener('blur', () => {
    if (pendingSearch) return;
    // iOS keyboard accessory "Done" button fires blur without a keydown Enter.
    // If there is enough text to search, treat the blur as a submit by firing a
    // synthetic Enter so the library's own geocode path runs.
    if (input.value.length >= MIN_CHARS) {
      pendingSearch = true;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
      return;
    }
    setTimeout(collapseSearch, 150);
  });

  const results = L.featureGroup().addTo(map);
  const markerRefs: L.Marker[] = [];

  /**
   * Drop the result list and its markers together. They have to stay in
   * lockstep: the toggle's visibility is derived from the list, so a list that
   * outlives its markers can be revealed to offer rows that fly the map to
   * coordinates nothing is pinned at any more.
   */
  function clearResults(): void {
    results.clearLayers();
    markerRefs.length = 0;
    dropdownEl.innerHTML = '';
    hideDropdown(); // also re-syncs the toggle, which is now empty
  }

  // When the search icon is clicked to expand the control, dismiss the old
  // dropdown and clear previous result pins so the user starts fresh.
  let _wasExpanded = false;
  new MutationObserver(() => {
    const isExpanded = wrapper.classList.contains('geocoder-control-expanded');
    if (isExpanded && !_wasExpanded) {
      clearResults();
    }
    _wasExpanded = isExpanded;
  }).observe(wrapper, { attributes: true, attributeFilter: ['class'] });

  function clearSelection(): void {
    dropdownEl.querySelectorAll<HTMLElement>('.sheet-result--active').forEach(el => {
      el.classList.remove('sheet-result--active');
    });
    markerRefs.forEach((marker, idx) => {
      marker.setIcon(createNumberedIcon(idx + 1));
    });
  }
  _clearSearchSelection = clearSelection;

  function activateSelection(index: number): void {
    const marker = markerRefs[index];
    if (marker) marker.setIcon(createActiveNumberedIcon(index + 1));
  }

  // Selecting a result — via a list-row tap or a numbered-marker tap — flies the
  // map to it and opens the shared geocode-bar bottom sheet (Drive/Bike/Walk +
  // Start): the SAME sheet a dropped pin uses, so search and pin-drop share one
  // obvious "Navigate" flow. Guidance starts from the sheet's Start button, not
  // on selection, mirroring the pin-drop interaction.
  function selectResultLi(li: HTMLElement): void {
    const lat = parseFloat(li.dataset['lat'] ?? '');
    const lng = parseFloat(li.dataset['lng'] ?? '');
    if (isNaN(lat) || isNaN(lng)) return;

    const resultName = li.dataset['name'] ?? '';
    const coordText = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    const label = resultName !== '' ? resultName : coordText;
    const copyText = resultName !== '' ? `${resultName}\n${coordText}` : coordText;

    // A dropped pin and a selected search result are mutually exclusive.
    _pinLayer?.clearLayers();
    clearSelection();
    li.classList.add('sheet-result--active');
    li.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const idx = parseInt(li.dataset['index'] ?? '', 10);
    if (!isNaN(idx)) activateSelection(idx);

    // Fly to the result: prefer its ESRI extent, else a type-appropriate zoom.
    const boundsRaw = li.dataset['bounds'] ?? '';
    let flown = false;
    if (boundsRaw !== '') {
      try {
        const parsed = JSON.parse(boundsRaw) as unknown;
        if (Array.isArray(parsed) && parsed.length === 2 &&
            Array.isArray(parsed[0]) && Array.isArray(parsed[1])) {
          map.flyToBounds(L.latLngBounds(parsed as [[number, number], [number, number]]), {
            paddingTopLeft:     [50, 50],
            paddingBottomRight: [50, 50],
            maxZoom: 17,
          });
          flown = true;
        }
      } catch { /* fall through to point zoom */ }
    }
    if (!flown) {
      map.flyTo(L.latLng(lat, lng), zoomForAddrType(li.dataset['addrType'] ?? ''));
    }

    _showGeocodeBar?.(label, copyText, L.latLng(lat, lng));
  }

  // Event delegation on dropdown — a tap anywhere on a result row selects it.
  // The close button is handled by the dedicated listener registered earlier.
  dropdownEl.addEventListener('click', (e: MouseEvent) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('.sheet-result');
    if (li) selectResultLi(li);
  });

  // Keep marker size in sync with map zoom level via CSS classes.
  map.on('zoomend', () => applyMapZoomClass(map));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  searchControl.on('results', (data: any) => {
    pendingSearch = false;
    L.DomUtil.removeClass(wrapper, 'geocoder-control-loading');
    collapseSearch();
    // Clears the previous list too, so a zero-result search can't leave the
    // toggle offering the last search's rows with no markers behind them.
    clearResults();
    if (data.results.length) {
      // Add numbered markers in reverse order so marker #1 renders on top.
      for (let i = data.results.length - 1; i >= 0; i--) {
        const result = data.results[i];
        if (result) {
          const marker = L.marker(result.latlng, { icon: createNumberedIcon(i + 1) });
          markerRefs[i] = marker;
          results.addLayer(marker);
          marker.on('click', (e: L.LeafletMouseEvent) => {
            // Stop propagation so the map click handler doesn't immediately re-hide the dropdown.
            L.DomEvent.stopPropagation(e);
            // Restore the results list if it had been dismissed, then select.
            // Tapping a marker behaves identically to tapping its list row.
            if (dropdownEl.innerHTML !== '') showDropdown();
            const li = dropdownEl.querySelector<HTMLElement>(`.sheet-result[data-index="${i}"]`);
            if (li) selectResultLi(li);
          });
        }
      }

      // Build results list HTML
      const itemsHtml = data.results
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((r: any, i: number) => (r ? renderResultRow(r as SearchResultLike, i) : ''))
        .join('');

      // Populate the dropdown (replaces showSheet for search results).
      const count = data.results.length;
      const countLabel = count === 1 ? '1 result' : `${count} results`;
      dropdownEl.innerHTML =
        `<div class="search-dropdown__header">` +
        `  <span>${escapeHtml(data.text)} &mdash; ${countLabel}</span>` +
        `  <button class="search-dropdown__close" aria-label="Close">\u00d7</button>` +
        `</div>` +
        `<ul class="sheet-results">${itemsHtml}</ul>`;
      showDropdown();

      applyMapZoomClass(map);

      // Fit map to results. Single result uses its ESRI extent for geographic
      // scale; multiple results use the marker group bounds.
      const singleResult = data.results.length === 1 ? data.results[0] : null;
      const boundsToFly: L.LatLngBounds =
        (singleResult?.bounds as L.LatLngBounds | undefined) ?? results.getBounds();
      map.flyToBounds(boundsToFly, {
        paddingTopLeft:     [50, 50] as [number, number],
        paddingBottomRight: [50, 50] as [number, number],
        maxZoom: 16,
        animate: true,
        duration: 1.5,
        easeLinearity: 0.25,
      });
    } else {
      // Only blame the query when the service actually answered. Telling someone
      // to reword their search during an outage is worse than saying nothing.
      if (lastResultsError !== null) {
        showMessage(failureMessage(lastResultsError), 6000);
      } else {
        showMessage('No results found. Try zooming out or rewording your search.');
      }
    }
  });

  // Land with the caret in the search box, so a keyboard user can type a place
  // and press Enter without reaching for the pointer. Touch devices start
  // collapsed instead (see the `expanded` option above).
  if (pointerDevice) {
    input.focus({ preventScroll: true });
  }
}

// ── Bottom-sheet drag-settle thresholds (module scope, unit-tested) ──────────
// The in-drag clamp must allow travel past the minimized position so the clear
// gesture (DISMISS_BELOW_MIN_PX past min) has real room even on devices with
// no safe-area inset — the min offset sits only ~a handle-height above the
// clamp floor, so the old +20 clamp left a ~2px window.
export const DRAG_PAST_BOTTOM_PX = 80;

/**
 * Sheet snap animation duration (ms). Published to CSS as --sheet-anim so the
 * control cluster's `transition: bottom` uses this exact value rather than a
 * second hardcoded copy that could silently drift.
 */
export const SHEET_ANIM_MS = 300;

/** Structural latlng so callers (and tests) don't need a Leaflet instance. */
interface LatLngLike { lat: number; lng: number }

/**
 * True when a geocoder reply still describes the pin the sheet points at.
 * Exported for testing: a late reply for a pin the user has moved on from must
 * not overwrite a newer address.
 */
export function isReplyForPin(current: LatLngLike | null, reply: LatLngLike): boolean {
  if (current === null) return false;
  return current.lat === reply.lat && current.lng === reply.lng;
}
export const DISMISS_BELOW_MIN_PX = 40;
export const MIN_BELOW_PEEK_PX = 80;

/**
 * Transform for the geocode-bar at a given vertical offset. Carries ONLY the
 * vertical offset: the sheet is centred by CSS (left/right + margin auto, see
 * .geocode-bar in style.css) precisely so no horizontal component is needed
 * here. Adding one would fight that centring and push the sheet off-screen.
 * Centralized because four call sites write this (snap, open, touch-drag,
 * mouse-drag) and one missed edit is invisible until the user drags.
 */
export function sheetTransform(offsetPx: number): string {
  return `translateY(${offsetPx}px)`;
}

/** Pure end-of-drag snap decision for the geocode-bar bottom sheet. */
export function sheetSettleTarget(
  currentOffset: number,
  peekOffset: number,
  minOffset: number,
): 'dismiss' | 'min' | 'peek' {
  if (currentOffset > minOffset + DISMISS_BELOW_MIN_PX) return 'dismiss';
  if (currentOffset > peekOffset + MIN_BELOW_PEEK_PX) return 'min';
  return 'peek';
}

export function addReverseGeocoding(
  map: L.Map,
  state: AppState,
  showToast: (msg: string, durationMs?: number) => void,
): void {
  const apikey = import.meta.env.VITE_ESRI_API_KEY;
  const geocoder = geocodeService({ apikey });
  const pinLayer = L.layerGroup().addTo(map);
  _pinLayer = pinLayer;

  // Bottom sheet shown below the map when a pin is dropped.
  // Two snap points (min / peek). Dismissing (× or drag-down) minimizes to
  // just the drag handle so the destination stays available; a further drag
  // down from minimized clears the pin and hides fully.
  const geocodeBar = document.createElement('div');
  geocodeBar.className = 'geocode-bar';
  geocodeBar.style.display = 'none';
  geocodeBar.innerHTML =
    '<div class="geocode-bar__handle" role="button" aria-label="Drag to resize sheet" tabindex="0">' +
    '  <div class="geocode-bar__handle-pill"></div>' +
    '</div>' +
    '<div class="geocode-bar__body">' +
    '  <div class="geocode-bar__profile" role="group" aria-label="Navigation type">' +
    '    <button type="button" class="geocode-bar__profile-btn" data-costing="auto" aria-pressed="false">Drive</button>' +
    '    <button type="button" class="geocode-bar__profile-btn geocode-bar__profile-btn--active" data-costing="bicycle" aria-pressed="true">Bike</button>' +
    '    <button type="button" class="geocode-bar__profile-btn" data-costing="pedestrian" aria-pressed="false">Walk</button>' +
    '  </div>' +
    '  <button type="button" class="geocode-bar__low-traffic" aria-pressed="false" title="Prefer paths and low-traffic streets over the fastest route (bike only). A soft preference, not a speed limit.">Low traffic</button>' +
    '  <button class="geocode-bar__nav" aria-label="Start navigation">Start</button>' +
    '  <button class="geocode-bar__copy" aria-label="Copy address">Copy</button>' +
    '  <span class="geocode-bar__addr"></span>' +
    '  <button class="geocode-bar__close" aria-label="Dismiss">\u00d7</button>' +
    '</div>';
  document.body.appendChild(geocodeBar);

  const barAddrEl  = geocodeBar.querySelector<HTMLElement>('.geocode-bar__addr')!;
  const barCopyBtn = geocodeBar.querySelector<HTMLButtonElement>('.geocode-bar__copy')!;
  const barNavBtn  = geocodeBar.querySelector<HTMLButtonElement>('.geocode-bar__nav')!;
  const barHandle  = geocodeBar.querySelector<HTMLElement>('.geocode-bar__handle')!;
  const barProfile = geocodeBar.querySelector<HTMLElement>('.geocode-bar__profile')!;
  const profileButtons = Array.from(
    barProfile.querySelectorAll<HTMLButtonElement>('.geocode-bar__profile-btn'),
  );

  const lowTrafficBtn = geocodeBar.querySelector<HTMLButtonElement>('.geocode-bar__low-traffic')!;
  state.guidance.lowTraffic = loadLowTraffic();

  function renderCosting(costing: Costing): void {
    for (const btn of profileButtons) {
      const isActive = btn.dataset['costing'] === costing;
      btn.classList.toggle('geocode-bar__profile-btn--active', isActive);
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    }
    // Low traffic only means something off the driving profile; keep the saved choice but grey it out.
    const applies = lowTrafficApplies(costing);
    lowTrafficBtn.disabled = !applies;
    const pressed = applies && state.guidance.lowTraffic;
    lowTrafficBtn.classList.toggle('geocode-bar__low-traffic--active', pressed);
    lowTrafficBtn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
  }

  function setCosting(costing: Costing): void {
    renderCosting(costing);
    void setGuidanceCosting(state, map, costing, showToast).then((updated) => {
      if (!updated) renderCosting(state.guidance.costing);
    });
  }

  lowTrafficBtn.addEventListener('click', () => {
    const next = !state.guidance.lowTraffic;
    void setGuidanceLowTraffic(state, map, next, showToast).then((updated) => {
      if (updated) saveLowTraffic(next);
      renderCosting(state.guidance.costing);
    });
    renderCosting(state.guidance.costing);
  });
  renderCosting(state.guidance.costing);

  barProfile.addEventListener('click', (e: MouseEvent) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.geocode-bar__profile-btn');
    const costing = btn?.dataset['costing'];
    if (costing === 'auto' || costing === 'bicycle' || costing === 'pedestrian') {
      setCosting(costing);
    }
  });

  function isNavigating(): boolean {
    return state.guidance.status !== 'idle';
  }

  function renderNavigationTray(): void {
    barNavBtn.textContent = isNavigating() ? 'Stop' : 'Start';
    barNavBtn.setAttribute('aria-label', isNavigating() ? 'Stop navigation' : 'Start navigation');
    barNavBtn.classList.toggle('geocode-bar__nav--stop', isNavigating());
    renderCosting(state.guidance.costing);
  }

  onGuidanceRender(renderNavigationTray);

  // "Navigate" button on the geocode-bar — start guidance to the destination
  // associated with the currently-shown bar. showGeocodeBar() is the single
  // setter so search-results, long-press, and pin-drag all stay in sync.
  let currentPinLatLng: L.LatLng | null = null;
  let currentPinLabel = '';
  barNavBtn.addEventListener('click', () => {
    if (isNavigating()) {
      stopGuidance(state, map);
      renderNavigationTray();
      return;
    }
    if (currentPinLatLng === null) {
      showToast('No destination set');
      return;
    }
    // Minimize the sheet so the map (and the followed position) is unobstructed.
    // Only when guidance can actually start (it needs a fix); otherwise keep the pin card visible.
    if (state.youAreHereLocation !== null) snapTo('min');
    void startGuidance(
      state,
      map,
      { lat: currentPinLatLng.lat, lng: currentPinLatLng.lng, label: currentPinLabel },
      showToast,
    );
    renderNavigationTray();
  });

  // Tap-to-expand: tapping a truncated address shows the full text for 3s
  // (or until a second tap). This makes long addresses readable on mobile
  // where title-attr tooltips don't render.
  let addrCollapseTimer: ReturnType<typeof setTimeout> | undefined;

  function collapseAddr(): void {
    barAddrEl.classList.remove('geocode-bar__addr--expanded');
    if (addrCollapseTimer !== undefined) {
      clearTimeout(addrCollapseTimer);
      addrCollapseTimer = undefined;
    }
  }

  barAddrEl.addEventListener('click', (e: MouseEvent) => {
    // Don't interfere with the copy button or close button
    if ((e.target as HTMLElement).closest('.geocode-bar__copy, .geocode-bar__close')) return;

    if (barAddrEl.classList.contains('geocode-bar__addr--expanded')) {
      collapseAddr();
      return;
    }

    barAddrEl.classList.add('geocode-bar__addr--expanded');
    if (addrCollapseTimer !== undefined) clearTimeout(addrCollapseTimer);
    addrCollapseTimer = setTimeout(collapseAddr, 3000);
  });

  // Height of the sheet visible in peek state (px), augmented by safe-area-inset-bottom
  // so the handle + action row remain fully above the home-indicator on notched phones.
  const PEEK_HEIGHT_BASE = 130;

  function getSafeAreaBottom(): number {
    // Read env(safe-area-inset-bottom) via a CSS custom property set in :root.
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue('--sai-bottom').trim();
    return parseInt(raw, 10) || 0;
  }

  function getPeekHeight(): number {
    return PEEK_HEIGHT_BASE + getSafeAreaBottom();
  }

  type SheetState = 'hidden' | 'min' | 'peek';
  let sheetState: SheetState = 'hidden';

  function getPeekOffset(): number {
    return geocodeBar.offsetHeight - getPeekHeight();
  }

  // Minimized: only the drag handle (plus safe area) stays above the bottom edge.
  function getMinOffset(): number {
    return geocodeBar.offsetHeight - (barHandle.offsetHeight + getSafeAreaBottom());
  }

  // Read the current rendered translateY so drag-start is always correct even
  // if the user grabs the handle mid-transition (sheetState is set to the
  // target before the CSS animation completes, so reading state would jump).
  function getCurrentOffset(): number {
    const matrix = new DOMMatrix(getComputedStyle(geocodeBar).transform);
    return matrix.m42; // translateY component
  }

  // Animate to offsetPx with a CSS transition. willChange is enabled for the
  // duration of the animation only, then cleared to avoid pinning a GPU layer.
  /**
   * Run `done` once the sheet's own snap has settled — on transitionend, or on a
   * timer if that never arrives. Both are needed: transitionend BUBBLES, so a
   * child's transition (the handle pill's hover) would fire it early, and it does
   * not fire at all when the transition never starts — setting transition and
   * transform in one frame straight out of transition:none, which every drag
   * settle does — nor when a re-open cancels it (transitioncancel replaces it).
   */
  function onSheetSettled(done: () => void): void {
    let finished = false;
    const handler = (e: TransitionEvent): void => {
      if (e.target !== geocodeBar) return; // a child's transition, not the sheet's
      finish();
    };
    function finish(): void {
      if (finished) return;
      finished = true;
      geocodeBar.removeEventListener('transitionend', handler);
      clearTimeout(timer);
      done();
    }
    geocodeBar.addEventListener('transitionend', handler);
    // Declared last but read inside finish() — only ever reached asynchronously.
    const timer = setTimeout(finish, SHEET_ANIM_MS + 50);
  }

  function animateTo(offsetPx: number): void {
    geocodeBar.style.willChange = 'transform';
    geocodeBar.style.transition = `transform ${SHEET_ANIM_MS}ms cubic-bezier(0.4, 0, 0.2, 1)`;
    geocodeBar.style.transform = sheetTransform(offsetPx);
    onSheetSettled(() => { geocodeBar.style.willChange = ''; });
  }

  /**
   * Publish how much of the bottom edge the sheet occupies, so the control
   * cluster can sit above it. Horizontal separation can't work: the attribution
   * runs ~330px with a base map plus Hillshade, which is most of a phone's
   * width, so the sheet and the cluster have to be stacked, not side by side.
   * Set on snap only — `bottom` is a layout property, so writing it on every
   * pointermove would reflow the cluster each frame.
   */
  // Publish the snap duration once so style.css can't hold a second copy.
  document.documentElement.style.setProperty('--sheet-anim', `${SHEET_ANIM_MS}ms`);

  function publishSheetHeight(target: SheetState): void {
    const occupied =
      target === 'hidden' ? 0 :
      target === 'min' ? barHandle.offsetHeight + getSafeAreaBottom() :
      getPeekHeight();
    document.documentElement.style.setProperty('--sheet-h', `${occupied}px`);
  }

  function snapTo(target: SheetState): void {
    publishSheetHeight(target);
    if (target === 'hidden') {
      // Update sheetState immediately so any concurrent showGeocodeBar call
      // takes the correct 'hidden' branch rather than calling snapTo('peek')
      // during the outgoing transition and having this transitionend listener
      // fire at the end of the NEW transition, hiding the freshly-opened sheet.
      sheetState = 'hidden';
      animateTo(geocodeBar.offsetHeight + 20);
      onSheetSettled(() => {
        if (sheetState !== 'hidden') return; // re-opened before the snap settled
        geocodeBar.style.display = 'none';
        geocodeBar.style.transform = '';
      });
      geocodeBar.classList.remove('geocode-bar--peek', 'geocode-bar--min');
      barHandle.setAttribute('aria-expanded', 'false');
    } else {
      sheetState = target;
      animateTo(target === 'peek' ? getPeekOffset() : getMinOffset());
      // In both states the sheet overlay is pointer-events:none so map
      // interactions pass through; only handle (and, in peek, buttons) stay interactive.
      geocodeBar.classList.toggle('geocode-bar--peek', target === 'peek');
      geocodeBar.classList.toggle('geocode-bar--min', target === 'min');
      barHandle.setAttribute('aria-expanded', target === 'peek' ? 'true' : 'false');
      // Distinct AT semantics for min: the sheet is parked, not resizable-in-place.
      barHandle.setAttribute(
        'aria-label',
        target === 'min' ? 'Restore navigation sheet' : 'Minimize navigation sheet',
      );
    }
  }

  function showGeocodeBar(label: string, copyText: string, latlng: L.LatLng): void {
    collapseAddr();
    barAddrEl.textContent = label;
    barAddrEl.title = label;
    barCopyBtn.dataset['copy'] = copyText;
    barCopyBtn.textContent = 'Copy';
    barCopyBtn.classList.remove('geocode-bar__copy--copied');
    currentPinLabel = label;
    currentPinLatLng = latlng;
    renderNavigationTray();

    if (sheetState === 'hidden') {
      // Render off-screen first so offsetHeight is available, then use double-rAF
      // to guarantee the browser renders the initial off-screen position before
      // starting the transition (single-rAF can batch both into one paint frame).
      geocodeBar.style.display = 'flex';
      geocodeBar.style.transition = 'none';
      geocodeBar.style.transform = sheetTransform(geocodeBar.offsetHeight);
      barHandle.setAttribute('aria-expanded', 'false');
      requestAnimationFrame(() => {
        requestAnimationFrame(() => { snapTo('peek'); });
      });
    } else {
      // Already visible — just refresh content and snap back to peek.
      snapTo('peek');
    }
  }

  function hideGeocodeBar(): void {
    snapTo('hidden');
  }

  _showGeocodeBar = showGeocodeBar;

  // ── Drag-to-snap on handle ───────────────────────────────────────────────
  let dragStartY = 0;
  let dragStartOffset = 0;
  let isDragging = false;
  let dragMoved = false; // suppresses click-toggle after a mouse drag

  barHandle.addEventListener('touchstart', (e: TouchEvent) => {
    const touch = e.touches[0];
    if (!touch) return;
    isDragging = true;
    dragStartY = touch.clientY;
    // Read the actual rendered position so drag start is correct even if the
    // user grabs mid-transition (sheetState already reflects the target).
    dragStartOffset = getCurrentOffset();
    geocodeBar.style.willChange = 'transform';
    geocodeBar.style.transition = 'none';
  }, { passive: true });

  barHandle.addEventListener('touchmove', (e: TouchEvent) => {
    if (!isDragging) return;
    const touch = e.touches[0];
    if (!touch) return;
    const delta = touch.clientY - dragStartY;
    // Upward travel stops just past peek — there is no larger state to reach
    const clamped = Math.max(getPeekOffset() - 20, Math.min(geocodeBar.offsetHeight + DRAG_PAST_BOTTOM_PX, dragStartOffset + delta));
    geocodeBar.style.transform = sheetTransform(clamped);
  }, { passive: true });

  // Shared end-of-drag settle: full dismiss only from below the minimized
  // position (clears the pin); a drag below peek minimizes but keeps the
  // destination; otherwise back to peek.
  function settleDrag(currentOffset: number): void {
    const target = sheetSettleTarget(currentOffset, getPeekOffset(), getMinOffset());
    if (target === 'dismiss') {
      hideGeocodeBar();
      pinLayer.clearLayers();
      return;
    }
    snapTo(target);
  }

  barHandle.addEventListener('touchend', (e: TouchEvent) => {
    if (!isDragging) return;
    isDragging = false;
    geocodeBar.style.willChange = ''; // animateTo will re-enable for transition duration
    const touch = e.changedTouches[0];
    if (!touch) return;
    settleDrag(dragStartOffset + (touch.clientY - dragStartY));
  }, { passive: true });

  // ── Mouse drag-to-snap on handle (mirrors touch handlers for desktop) ──
  barHandle.addEventListener('mousedown', (e: MouseEvent) => {
    if (e.button !== 0) return; // only primary button
    isDragging = true;
    dragMoved = false;
    dragStartY = e.clientY;
    dragStartOffset = getCurrentOffset();
    geocodeBar.style.willChange = 'transform';
    geocodeBar.style.transition = 'none';
    e.preventDefault(); // prevent text selection during drag
  });

  document.addEventListener('mousemove', (e: MouseEvent) => {
    if (!isDragging) return;
    if (e.buttons !== 1) {
      // Button was released outside the window — end drag gracefully
      isDragging = false;
      dragMoved = false;
      geocodeBar.style.willChange = '';
      settleDrag(getCurrentOffset());
      return;
    }
    const delta = e.clientY - dragStartY;
    if (Math.abs(delta) > 3) dragMoved = true;
    // Upward travel stops just past peek — there is no larger state to reach
    const clamped = Math.max(getPeekOffset() - 20, Math.min(geocodeBar.offsetHeight + DRAG_PAST_BOTTOM_PX, dragStartOffset + delta));
    geocodeBar.style.transform = sheetTransform(clamped);
  });

  document.addEventListener('mouseup', () => {
    if (!isDragging) return;
    isDragging = false;
    geocodeBar.style.willChange = '';
    setTimeout(() => { dragMoved = false; }, 0); // let click fire first, then reset
    settleDrag(getCurrentOffset());
  });

  // Click and keyboard (Enter / Space) on handle bar toggle peek ↔ min.
  // Both listeners are required: click fires from pointer devices; keydown
  // covers keyboard and AT users (role="button" + tabindex="0").
  function handleToggle(): void {
    snapTo(sheetState === 'peek' ? 'min' : 'peek');
  }

  barHandle.addEventListener('click', () => {
    if (dragMoved) return; // mouseup's setTimeout resets the flag
    handleToggle();
  });
  barHandle.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleToggle();
    }
  });

  geocodeBar.addEventListener('click', (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest('.geocode-bar__close')) {
      // Minimize rather than dismiss — the destination stays available via the
      // handle. Fully clearing is the drag-below-minimized gesture.
      snapTo('min');
      return;
    }
    const copyBtn = t.closest<HTMLButtonElement>('.geocode-bar__copy');
    if (copyBtn) {
      // Haptic feedback on supported devices (Android Chrome)
      if ('vibrate' in navigator) navigator.vibrate(50);
      const text = copyBtn.dataset['copy'] ?? '';
      navigator.clipboard.writeText(text).then(() => {
        copyBtn.textContent = '✓ Copied';
        copyBtn.classList.add('geocode-bar__copy--copied');
        setTimeout(() => {
          copyBtn.textContent = 'Copy';
          copyBtn.classList.remove('geocode-bar__copy--copied');
        }, 1500);
      }).catch((err: unknown) => {
        console.warn('Clipboard write failed:', err);
      });
    }
  });

  // Double-click zoom stays ENABLED: zooming in on the double-tapped point is what
  // every other map does, and overriding it cost more than the shortcut was worth.
  // Pin drop keeps its two unambiguous gestures — right-click on desktop, long-press
  // on touch — both handled below.

  /** Human-readable coordinates — shown immediately, and kept if the geocoder
   *  has nothing better to offer. */
  function coordLabel(latlng: L.LatLng): string {
    const { lat, lng } = latlng;
    const latStr = `${Math.abs(lat).toFixed(5)}\u00b0\u00a0${lat >= 0 ? 'N' : 'S'}`;
    const lngStr = `${Math.abs(lng).toFixed(5)}\u00b0\u00a0${lng >= 0 ? 'E' : 'W'}`;
    return `${latStr},  ${lngStr}`;
  }

  /**
   * Upgrade the address of an already-open sheet. Deliberately does not snap:
   * a slow response must not yank a sheet the user has since minimized back up
   * to peek. Ignored when the pin has moved on, so a late reply for an old
   * location can't overwrite a newer one.
   */
  function updateGeocodeBarAddress(label: string, copyText: string, latlng: L.LatLng): void {
    if (!isReplyForPin(currentPinLatLng, latlng)) return;
    barAddrEl.textContent = label;
    barAddrEl.title = label;
    barCopyBtn.dataset['copy'] = copyText;
    currentPinLabel = label;
  }

  function reverseGeocode(latlng: L.LatLng): void {
    geocoder
      .reverse()
      .latlng(latlng)
      .run((error, result) => {
        // No fallback needed: the sheet is already open showing coordinates.
        if (error || !result) return;
        const addr = result.address.Match_addr;
        if (addr) updateGeocodeBarAddress(addr, addr, latlng);
      });
  }

  const redIcon = new L.Icon({
    iconUrl:       'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
    iconRetinaUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
    shadowUrl:     'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
    iconSize:    [25, 41],
    iconAnchor:  [12, 41],
    popupAnchor: [1, -34],
    shadowSize:  [41, 41],
    className:   'marker-red',
  });

  function dropPin(latlng: L.LatLng): void {
    pinLayer.clearLayers();
    _clearSearchSelection?.();
    const pin = L.marker(latlng, { draggable: true, icon: redIcon });
    pinLayer.addLayer(pin);

    // Open the sheet synchronously. Previously the only calls to showGeocodeBar
    // were inside the geocoder callback, so a request that never came back left
    // no sheet at all — and the ESRI key is referrer-restricted, which fails
    // silently on an origin that isn't allowlisted. The pin is the user's
    // action; the sheet should not depend on a third party answering.
    const label = coordLabel(latlng);
    showGeocodeBar(label, label, latlng);
    reverseGeocode(latlng);

    // Debounced reverse geocode as pin is dragged to a new location
    let dragDebounce: ReturnType<typeof setTimeout> | undefined;
    pin.on('dragend', () => {
      const moved = pin.getLatLng();
      // Move the sheet's destination with the pin, synchronously. currentPinLatLng
      // is what Start routes to, and it also gates the stale-reply guard in
      // updateGeocodeBarAddress — leaving it at the drop point would both freeze
      // the address label and silently route to where the pin used to be.
      currentPinLatLng = moved;
      const label = coordLabel(moved);
      currentPinLabel = label;
      barAddrEl.textContent = label;
      barAddrEl.title = label;
      barCopyBtn.dataset['copy'] = label;

      if (dragDebounce !== undefined) clearTimeout(dragDebounce);
      dragDebounce = setTimeout(() => {
        reverseGeocode(moved);
      }, 300);
    });
  }

  // Right-click (desktop) and long-press (mobile) both fire contextmenu.
  // A second contextmenu handler below sets contextmenuFired=true so the iOS
  // touch-fallback doesn't double-drop on browsers that do fire contextmenu.
  map.on('contextmenu', (e: L.LeafletMouseEvent) => {
    dropPin(e.latlng);
  });

  // iOS Safari long-press fallback: contextmenu fires inconsistently on iOS,
  // so we implement our own long-press via touch events. If the touch holds for
  // LONG_PRESS_MS without moving more than ~10px and contextmenu has not already
  // fired (to avoid double-drop on browsers that do support it), drop a pin.
  const LONG_PRESS_MS = 250;
  let longPressTimer: ReturnType<typeof setTimeout> | undefined;
  let longPressStartX = 0;
  let longPressStartY = 0;
  let contextmenuFired = false;

  // Guard: if contextmenu fired natively, cancel the touch fallback timer
  // so browsers that do support long-press contextmenu don't double-drop.
  map.on('contextmenu', () => {
    contextmenuFired = true;
    if (longPressTimer !== undefined) {
      clearTimeout(longPressTimer);
      longPressTimer = undefined;
    }
  });

  const mapContainer = map.getContainer();
  mapContainer.addEventListener('touchstart', (e: TouchEvent) => {
    if (e.touches.length !== 1) {
      cancelLongPress(); // second finger joined mid-hold — cancel timer
      return;
    }
    contextmenuFired = false;
    const touch = e.touches[0];
    if (!touch) return;
    longPressStartX = touch.clientX;
    longPressStartY = touch.clientY;
    longPressTimer = setTimeout(() => {
      longPressTimer = undefined;
      if (contextmenuFired) return;
      const point = clientToContainerPoint(map, longPressStartX, longPressStartY);
      const latlng = map.containerPointToLatLng(point);
      dropPin(latlng);
    }, LONG_PRESS_MS);
  }, { passive: true });

  function cancelLongPress(): void {
    if (longPressTimer !== undefined) {
      clearTimeout(longPressTimer);
      longPressTimer = undefined;
    }
  }

  mapContainer.addEventListener('touchend', cancelLongPress, { passive: true });
  // touchcancel fires when the OS interrupts a touch (e.g. incoming call);
  // clear the timer to prevent a spurious pin drop after the interruption.
  mapContainer.addEventListener('touchcancel', cancelLongPress, { passive: true });

  mapContainer.addEventListener('touchmove', (e: TouchEvent) => {
    if (longPressTimer === undefined) return;
    const touch = e.touches[0];
    if (!touch) return;
    const dx = touch.clientX - longPressStartX;
    const dy = touch.clientY - longPressStartY;
    if (dx * dx + dy * dy > 100) { // moved more than ~10px
      clearTimeout(longPressTimer);
      longPressTimer = undefined;
    }
  }, { passive: true });
}
