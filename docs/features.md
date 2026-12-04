# Features

## Live GPS Tracking

**What it does.** Shows your real-time location on the map as a blue dot with an accuracy circle, plus a heading ring around the dot that shows which way you are pointing.

**How to use:**

1. Tap the **Locate button** (arrow icon) in the bottom-left thumb cluster.
2. Your location appears as a blue dot; the gray circle around it shows the GPS accuracy (wider circle = less accurate).
3. The map automatically centers on your position and follows you as you move.

**Three-state button** (all states share the same outline arrow shape, only the color changes):

- **Off** (dark outline) — Location disabled; no blue dot, no polling.
- **Active** (blue) — Following — map pans to keep you centered on each accepted GPS fix.
- **Passive** (gray) — Blue dot visible but the map stops following (auto-entered when you drag or wheel-zoom). Tap the button to re-center; or, on touch devices, **double-tap the map** to re-center.

The "Locate" text label is shown on first load for discoverability and collapses to icon-only after the first tap (persisted in `localStorage`).

**Heading ring.** A ring around the blue dot — a faint bezel with a bright arc and arrowhead — shows a single direction, and where that direction comes from depends on whether you are moving.

Above walking pace it follows your GPS course, so the arrow sits inline with your direction of travel. Below it, GPS stops reporting a course at all, and the ring switches to the device compass to show which way you are facing — blue for travel, amber for facing, so the two claims are never confused. With neither available the ring hides rather than point somewhere stale.

**Map orientation.** North is up by default. With the compass enabled, tapping the compass rose switches to **direction up**, where the map turns so the direction on the heading ring points up the screen; tap again for north up. See [Device-Orientation Compass](#device-orientation-compass).

**Accuracy circle.**

- Larger circle = GPS is less accurate (typical: 10–50 m).
- Smaller circle = GPS is precise (typical: 5–10 m, often degraded indoors / in tunnels).
- Fill opacity scales with accuracy: more transparent when precise, more opaque when imprecise.

**GPS weak-signal badge.** When fixes are coarser than 30 m for 2 consecutive samples, a weak-signal badge appears. It hides again after 2 consecutive samples better than 25 m. The 25–30 m deadband prevents flicker.

**Adaptive accuracy.** After 5 consecutive stationary fixes (`speed < 0.5 m/s`) the watch downgrades to coarse GPS to save battery. On movement it restores high-accuracy. There's a brief gap during the switch — acceptable trade-off.

**Permission denial debouncing.** iOS Safari sometimes fires a transient `PERMISSION_DENIED` error before the first valid fix arrives. The locate flow waits 3 seconds for a fix to override the error before showing the "Location access is denied" sticky toast.

**Known limitations:**

- GPS requires a clear view of the sky; accuracy degrades indoors and in dense urban canyons.
- Below ~0.5 m/s the GPS course is unavailable, so the ring shows device facing instead of direction of travel. Without the compass enabled it holds the last course for ~10 seconds and then hides.

---

## Turn-by-Turn Routed Navigation

**What it does.** Fetches a driving / cycling / walking route from the [FOSSGIS Valhalla](https://valhalla1.openstreetmap.de/) public service and guides you with a maneuver pill, ETA, off-route recalculation, and arrival detection.

**How to use:**

1. Search for a destination, or long-press / right-click to drop a pin.
2. Tap **Navigate here** in the search dropdown row, or in the geocode-bar that appears at the bottom of the screen.
3. The bottom-left guidance pill enters **routing** state with a spinner, then transitions to **guiding** when the route arrives.
4. Follow the maneuver instructions; the pill updates on every accepted GPS fix with the current step, distance to maneuver, total remaining, and ETA.
5. Tap **Stop** at any time to cancel.

**Travel modes.**

- **auto** (driving) — default
- **pedestrian** (walking)
- **bicycle** (cycling)

The mode chip in the pill shows the active profile.

**State machine.** `idle → routing → guiding ↔ off-route → arrived → idle`. The full flow is documented in [docs/architecture.md §5](architecture.md#5-routed-guidance-state-machine-guidancets--routingts).

**Off-route recalculation.** A 3-fix streak farther than the profile threshold (driving 30 m / cycling 20 m / walking 15 m) from the route polyline triggers a recalc — throttled to once per 15 seconds. The pill displays "Off route — recalculating…" while the new route is being fetched. Recovery within tolerance returns the pill to the guiding state without recalculating.

**Arrival.** Triggered when straight-line distance to destination is within the profile radius (driving 25 m / cycling 15 m / walking 10 m). The pill displays "Arrived" for 3 seconds, then collapses.

**ETA.** Computed by scaling Valhalla's predicted leg duration by the share of distance still remaining — degrades gracefully if you stop or detour.

**Privacy disclosure.** Each route request sends start + destination to FOSSGIS. This is the only outbound traffic that depends on user-controlled coordinates beyond explicit search. The consent modal lists this explicitly; current `CONSENT_VERSION` is `2.2`.

**Known limitations:**

- The FOSSGIS public Valhalla server has no SLA — failures show a "Routing failed: …" toast and require a manual retry.
- Off-route detection uses point-to-segment distance, not on-route projection — it can confuse parallel paths (e.g., divided highways) by a few meters.
- ETA assumes Valhalla's posted-speed model and ignores live traffic.

---

## Device-Orientation Compass

**What it does.** Bottom-left compass rose that rotates so true north stays at the top, regardless of how the device is physically held. While the map is turned in direction up, it points to the map's north instead. It also feeds the heading ring, which is what gives you a direction while standing still.

**How to use:** on a phone, nothing — the first-run consent screen offers the compass already ticked, and accepting turns it on. iOS only grants sensor access from a deliberate tap, and that accept tap is it, so there is no second prompt and nothing to find.

If you unticked it, or your install predates the option, tap the compass rose and allow the prompt.

**North up and direction up.** Once the compass is enabled, tapping the rose switches the map between two orientations:

- **North up** (default) — the map does not turn. This is how the app behaved before the choice existed.
- **Direction up** — the map turns so your direction points up the screen. It uses the same direction as the heading ring: travel direction while moving, the way you are facing while stopped. The map re-turns only when that direction has moved more than 5° from what is on screen, and it turns about your GPS position, so the blue dot stays where it is. If you have panned your position off the screen, it turns about the centre of the screen instead. While you are dragging the map, a pin or a region handle, the map does not re-turn; it catches up when you let go.

Popups, tooltips and pins stay upright while the map is turned, and the arrow keys pan along the screen's axes. The compass rose points to the map's north, which differs from where your device points when the map is following your direction of travel. The hillshade overlay is lit from a fixed direction on the map, so its light source turns with the map.

The rose's ring is blue and thicker in direction up. The choice is remembered across reloads. Without the compass enabled the map is always north up, and the tap that enables the compass does not also switch the orientation. On a desktop or laptop, where there is no rose, the map is always north up.

**One direction, two sources.** There is a single indicator, not two competing ones. Moving, it shows GPS course; stopped, it shows device facing. While moving, the compass is ignored even when available — your phone can be in a bar bag or pocket, pointing nowhere near your direction of travel, and travel is the useful answer then.

**Heading source.** Prefers iOS's `webkitCompassHeading` (true-north calibrated, clockwise). Falls back to the W3C `alpha` (anti-clockwise, flipped to clockwise) and the `deviceorientationabsolute` event when available.

**Known limitations:**

- Desktop platforms with no `DeviceOrientationEvent` hide the rose entirely.
- iOS-13+ permission must be requested from a user gesture; the prompt is silently suppressed if you call from a timer.
- Magnetic interference (cars, cases with magnets, indoor steel) can throw the heading off — a calibration figure-8 helps.
- Direction up draws a larger map than the screen so the corners stay filled while it is turned — about 2.6× the tile area on a phone in portrait, with matching data and memory use.
- In direction up the map turns in steps, not as a smooth animation, and does not turn before the first GPS fix.
- In direction up, hover labels on overlay features are tilted with the map, a popup tilts briefly while zooming, and hillshade lighting turns with the map.

---

## Address Search & Autocomplete

**What it does.** Find places, addresses, and intersections via ESRI ArcGIS geocoding; results appear in a floating dropdown.

**How to use:**

1. Tap the **Search box** (top-left).
2. Type at least 3 characters (e.g., "Golden Gate", "market street").
3. The control debounces 250 ms between keystrokes; suggestions update as you type.
4. Tap a result to fly the map to that location and drop a numbered marker.
5. Each result row has two actions: **Go to location** (fly + show geocode bar) and **Navigate here** (start turn-by-turn guidance).

**Search behavior:**

- **3-character minimum** — shorter queries don't fire.
- Results are biased toward the current map center when zoomed in to level 7+; below that, the bbox is omitted (avoids the world-bbox returning no results at low zoom).
- Up to 15 results.
- Numbered markers (1–15) show on the map; the active result is highlighted.
- iOS keyboard "Done" button is honored as a synthetic Enter so search fires on blur.

**Error handling.** Search and suggest errors are logged to the console and presented as empty result sets — no broken UI, no error toasts on every keystroke.

**Known limitations:**

- Search requires internet; it silently returns nothing offline.
- ESRI coverage is worldwide but small / very local places may be missing.
- Spelling matters: "Sn Frsiscco" won't find "San Francisco".
- Without `VITE_ESRI_API_KEY` configured, the search control is skipped entirely at startup.

---

## Reverse Geocoding (Pin Drop)

**What it does.** Drop a pin anywhere on the map and look up the address at that location.

**How to use:**

- **Desktop:** double-click on any location.
- **Mobile:** long-press (~700 ms) on any location.

A pin drops at the tapped position and a **geocode bar** slides up at the bottom of the screen with:

- **Address** — human-readable (street, city, region, postal code), or the coordinates as a fallback when geocoding has nothing usable.
- **Copy** — copies the address + coordinates to the clipboard.
- **Navigate** — starts turn-by-turn guidance to the pin.
- **Close** — dismisses the bar (the pin stays).

The pin can be dragged to refine the location; the geocode bar updates with the new address.

**Known limitations:**

- Reverse geocoding requires internet; offline drops show coordinates only.
- Some remote locations (oceans, mountains) have no usable address.

---

## Layer Switching

**What it does.** Switch between four base maps and toggle the hillshade overlay.

**Base maps:**

- **CyclOSM Trails** — emphasizes hiking and cycling routes (default)
- **OSM Streets** — general-purpose street map with labels
- **OpenTopo** — contour lines and topographic relief
- **Humanitarian (Parks & POIs)** — highlights amenities and features

**Overlay:**

- **Hillshade** (Esri World Hillshade) — multiplied with the base map for contrast on slopes; near-white pixels pass through, only shaded slopes darken.

**How to use:**

1. Tap the **Layers button** (top-right).
2. The popover opens with radio buttons (base maps) and checkboxes (overlays).
3. Tap a base map to switch immediately; toggle the hillshade checkbox to overlay relief.
4. Close the popover by tapping outside, the close button, or pressing Escape.

**Persistence.** Both selections are saved to `localStorage` and restored on next visit. The "Layers" text label collapses to icon-only after the first tap.

---

## Offline Region Download

**What it does.** Save a region — bounds, zoom range, and chosen layers — so it works offline exactly as it does online. Saved tiles live in a protected cache that everyday browsing can never evict ([ADR-007](adr/ADR-007-region-tile-cache.md)).

**How to use:**

1. Tap the **Download button** (top-right).
2. A draggable selection rectangle with corner handles appears on the map.
3. Drag the corners to define the region.
4. Adjust the **min zoom** and **max zoom** sliders.
5. Check the **layers to save** — Streets (OSM) and Hillshade terrain, each with its own size estimate.
6. Tap **Download**; a progress bar shows completion. Already-cached tiles are skipped, and the app requests persistent storage so the browser won't evict the region under pressure.

The "Download" text label collapses to icon-only after the first tap.

**Saved regions.** The panel lists every saved region with its layers, zoom range, and size. **Delete** removes a region's tiles and frees quota. The Layers popover badges each layer with its offline coverage — "N saved regions" for downloadable layers, "browsed areas" for the rest.

**Mobile.** The panel anchors to the bottom of the screen so it doesn't block the selection handles. Tap the header to collapse / expand the panel while dragging; this also works on a short screen such as a phone in landscape.

**Limits:**

- Safari has a ~50 MB cache quota; a warning surfaces if your estimate exceeds it, and the panel shows current usage against the browser's quota.
- Only providers whose terms allow bulk download can be saved: OSM Streets and Terrarium elevation (Hillshade). Every other layer (Cycle, Outdoors, Parks & POIs, Satellite, route overlays) still caches passively as you browse it — their providers prohibit bulk fetching (see [ADR-007](adr/ADR-007-region-tile-cache.md)).
- Hillshade saves at up to z15 (Terrarium's native ceiling); higher zooms render from the z15 data, slightly softened.
- Download requires internet. Overlapping regions share tiles, so deleting one may thin an overlapping region — re-download to restore.

---

## Background-GPS Keepalive

**What it does.** Keeps GPS fixes flowing while navigation is active, even with the screen off.

**How it works.** When guidance enters the **guiding** state, the app:

1. Requests a screen wake lock (`navigator.wakeLock.request('screen')`) — keeps the display on where supported.
2. Starts a silent `AudioBufferSourceNode` looped at 1 Hz — iOS Safari treats audio playback as a foreground activity, so the JS event loop keeps running and the geolocation watch keeps dispatching fixes.

The audio is silent (zero-amplitude buffer); no sound plays. Both mechanisms are released cleanly when guidance stops.

**Why both?** Wake Lock isn't supported on iOS Safari; silent audio is. Wake Lock works on Chrome / Firefox; silent audio also keeps Chrome from throttling background timers as aggressively. Belt and suspenders.

---

## Consent Dialog

**What it does.** First-run modal that blocks app initialization until the user accepts the privacy policy and terms of use.

**Layout.** Three zones — sticky title, scrollable body (Privacy Policy first, then Terms of Use), sticky button row. The action buttons remain visible on small screens where the legal text needs scrolling.

**Storage on accept.** `webmap-consent-version`, `webmap-consent-accepted-at` (ISO timestamp), and `webmap-consent-install-id` (anonymous UUID generated once via `crypto.randomUUID()`) are written to `localStorage`.

**Re-acceptance.** `CONSENT_VERSION` is the gate. Bumping it forces every existing user to re-accept on the next visit. Current value is `2.2` (bumped when turn-by-turn guidance landed because routing introduced a new third-party egress — FOSSGIS Valhalla).

**Disclosed third-party services:**

- **OpenStreetMap** (and its derivative tile servers) — every map tile request
- **Esri ArcGIS** — every search query and pin-drop reverse geocode
- **FOSSGIS Valhalla** — only when the user explicitly taps "Navigate here"

---

## Changelog

**What it does.** Read the full release history without leaving the app.

**How to use:**

1. Tap the **version badge** (e.g., `v0.31.4-beta`) in the bottom-left thumb cluster.
2. A dialog opens in the middle of the screen listing every release with its changes, newest first. It is nearly full width on a phone, scrolls, and stays upright whichever way the map is turned.
3. Dismiss with the **✕** button, a tap outside the dialog, or Escape.

The changelog content is bundled at build time from `CHANGELOG.md` — it reflects the version of the app you have installed.

---

## Offline Mode

**What works offline:**

- Saved regions — Streets and Hillshade render exactly as online inside a downloaded region, protected from cache eviction ([ADR-007](adr/ADR-007-region-tile-cache.md))
- Passively cached tiles from every layer you've browsed (all providers are service-worker cached once viewed)
- Pan and zoom the map
- The live blue dot, accuracy circle, and heading ring (GPS and the compass both work without internet on most phones)
- All UI controls (locate, layers, compass, consent, changelog); the Layers popover badges each layer's offline coverage
- Tile-error fallback: when a Streets tile is missing, the app crops a parent-zoom tile from the saved-region or passive cache onto a canvas — degraded but visible

**What requires internet:**

- Address search (ESRI; a toast explains you're offline)
- Reverse geocoding (ESRI; the geocode bar shows coordinates only)
- Turn-by-turn navigation (FOSSGIS Valhalla; routing fails with a clear toast)
- Tile cache refresh (cached tiles still serve; expired entries fall through to error fallback)

**How to populate the cache:**

1. **Passive** — use the app normally with internet; tiles you've viewed are cached automatically.
2. **Proactive** — use the Download button to save a region, zoom range, and layer set.

Passively cached tiles stay for 30 days (`StaleWhileRevalidate` for OSM, `CacheFirst` for the rest); saved regions never expire — only their manager's Delete removes them.

**Offline banner.** The app watches `navigator.onLine` and shows a banner at the top when it goes false. The banner clears automatically when connectivity returns. The banner does not disable any UI — controls remain visible and offline-capable features keep working.

**Known limitations:**

- Offline depends on browser PWA / service worker support — works on all modern browsers and the installed PWA.
- Tiles cache per device; a fresh device must fetch tiles before they're available offline.
- Very old cached tiles can be stale if the map data has changed significantly since they were fetched.
