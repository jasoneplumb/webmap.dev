# CLAUDE.md

Project-specific guidance for webmap.dev. Global workflow preferences are in `~/.claude/CLAUDE.md`.

## What This Project Is

**webmap.dev** is a GPS mapping web app built with Leaflet and ESRI geocoding. Key features:

- Real-time GPS location tracking with three-state locate (off / active-following / passive)
- Turn-by-turn routed navigation via FOSSGIS Valhalla (driving / cycling / walking)
- Reverse geocoding (pin drop → address lookup) with clipboard copy
- Address search via ESRI Leaflet Geocoder
- Offline tile pre-download + Workbox passive caching (PWA)

## Tech Stack

- **Vite** + **TypeScript** (ES2020 target, strict mode, `noUncheckedIndexedAccess`)
- **Leaflet** 1.9 + **esri-leaflet** 3 + **esri-leaflet-geocoder** 3
- **vitest** for unit tests (pure-function tests; no DOM/Leaflet integration)

## Key Commands

```bash
npm run dev          # Dev server (http://localhost:5173)
npm run build        # Production build
npm run preview      # Preview production build
npm run type-check   # TypeScript check (tsc --noEmit)
npm run lint         # ESLint
npm test             # vitest run
npm run size         # size-limit (gzipped JS bundle; run `npm run build` first — measures dist/ as-is; cap lives in package.json, raised per feature wave)
npm run gate         # Pre-PR quality gate: type-check, lint, test, build, size (in that order)
```

## File Structure

```
src/
  ├── main.ts               # Entry point — wires all modules together
  ├── types.ts              # AppState interface + createInitialState()
  ├── map.ts                # Leaflet map + tile-layer config
  ├── zoom-step.ts          # One-level zoom steps: preload the target level, cross-fade it in
  ├── layers-control.ts     # Base-map / overlay popover control
  ├── controls.ts           # Bottom-left thumb cluster (locate, version, attribution)
  ├── geocoding.ts          # Address search + reverse geocoding + Navigate-here
  ├── location.ts           # GPS locationfound handler + heading ring
  ├── heading.ts            # Pure heading-source selection + shortest-arc smoothing
  ├── heading-indicator.ts  # Writes the chosen heading onto the position marker
  ├── map-rotation.ts       # Pure rotation geometry + north-up / direction-up rules
  ├── map-orientation.ts    # Turns the map for direction-up (oversized container + Leaflet patches)
  ├── guidance.ts           # Turn-by-turn navigation state machine + pill UI
  ├── routing.ts            # Valhalla client + polyline6 decoder
  ├── geo.ts                # haversineDistance, bearingDeg, normalizeDeg, shortestArcDeg, pointToSegmentMeters
  ├── timer.ts              # GPS polling refcount loop
  ├── consent.ts            # First-run privacy consent modal
  ├── keepalive.ts          # Wake Lock + silent-audio loop for background GPS
  └── style.css             # App styles
docs/adr/                    # Architecture Decision Records
```

## Architecture Pattern

**Single AppState object** (`types.ts`) threaded by reference through all modules — no event bus or state management library. Modules mutate state directly. See [ADR-001](docs/adr/ADR-001-single-mutable-state.md).

**GPS polling uses a refcount** (`updateCallback: number`) so locate, guidance, and other consumers can independently request/release the watch without stepping on each other. See [ADR-002](docs/adr/ADR-002-refcount-gps-polling.md).

**One heading indicator, two sources.** `selectHeading()` in `heading.ts` picks GPS course above 0.5 m/s and the device compass below it; `heading-indicator.ts` draws it. The compass grant rides on the first-run consent tap because iOS will not grant orientation without a user gesture. See [ADR-008](docs/adr/ADR-008-heading-source-selection.md).

**Two map orientations.** North-up is the default and leaves Leaflet untouched. Tapping the enabled compass rose switches to direction-up, where `map-orientation.ts` rotates an oversized `#map` with a CSS transform so the drawn heading points up; it steps only on a change of more than 5° and pivots about the GPS position. The choice is `state.orientationMode`, stored in `localStorage`; it is effective only with a compass grant. While turned, the rose shows the map's north, and `getBounds()` / `getBoundsZoom()` answer for the visible screen while `getSize()` reports the oversized square. Rotation math and mode rules are pure functions in `map-rotation.ts`. See [ADR-009](docs/adr/ADR-009-map-rotation-mechanism.md).

## Notes

- `esri-leaflet-geocoder.d.ts` is a local type stub — the package lacks complete TypeScript types
- Before opening a PR, run `npm run gate` (type-check, lint, test, build, then the size budget against the fresh build). It is the single pre-PR quality gate; UI changes also require manual browser testing
