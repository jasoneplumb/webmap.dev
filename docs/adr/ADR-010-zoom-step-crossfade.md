# ADR-010: Preload and cross-fade the target level on one-level zoom steps

**Status:** Accepted

## Context

A zoom in Leaflet scales the level already on screen to the target with a 250 ms CSS transition, then loads the new level. #287 traced the app's mixed-zoom artifacts to several layers loading and fading mid-animation, and settled on two things:

- **`fadeAnimation: false`.** Leaflet's per-tile fade drew a half-transparent tile with `leaflet.css`'s `mix-blend-mode: plus-lighter`, which adds it to what is beneath and gives a doubled, too-bright frame.
- **Defer every load until the zoom settles.** An instance patch on each raster layer's `GridLayer._animateZoom` forced `noUpdate`, so nothing was fetched mid-animation, and a wireframe of the target grid (`tile-grid.ts`) gave the gesture structure instead.

For pinch and the wheel, that is the right trade: their target is not known until they settle. A one-level step is different. Double-tap/double-click, the +/- buttons and the keyboard each name their target up front (`zoomDelta` is 1), yet they still showed the stretched level blur for 250 ms and then swap in hard, tile by tile. #400 asked for those steps to preload the target and cross-fade it in. The decisions behind it (every one-level step, fetch on the action, cross-fade, every visible layer, late tiles fade in on arrival, 250 ms, reduced motion snaps) are recorded on the issue.

## Decision

`src/zoom-step.ts` gives every raster layer two zoom paths, chosen per zoom.

**Recognising a step.** `createZoomSteps()` marks intent from the controls that take one discrete step: the map's `dblclick`, the zoom control's clicks (capture phase, because `Control.Zoom` stops propagation), Leaflet's keyboard zoom codes, and the app's touch double-tap. The `zoomanim` that follows confirms it: a live intent, a change of exactly one level, and no `noUpdate` (pinch and `flyTo` set it). An intent lives for two animation frames, because the zoom it belongs to always starts on the next one. Its listener is registered before any raster layer joins the map, so it runs before theirs.

**Held path** (pinch, wheel, `flyTo`, shift-zoom's three levels): unchanged from #287. `_setView` runs with `noUpdate`, so the current level scales and the new one loads once the zoom settles.

**Step path.**
- `_setView` runs its update with `noPrune`. `_updateLevels` creates the target level at the current view's transform and forces a reflow, so it scales in step with the old level, and its tiles are requested as the animation starts.
- `_getTiledPixelBounds` is evaluated at the target zoom. Leaflet uses max(target, current) while animating, which on a zoom out is the smaller view being left.
- Each tile that loads gets `tile-step-fade-in`: 250 ms on Leaflet's zoom curve, with `mix-blend-mode: normal` while it fades, so the #287 additive blend cannot recur.
- `_pruneTiles` is held until the newest tile's fade has ended, with a 4 s cap counted from the latest step. With `fadeAnimation` off, `_tileReady` would otherwise prune on each arrival and remove the old level from under a tile that is still transparent.
- The wireframe is hidden for steps. Under `prefers-reduced-motion` a step snaps and its tiles swap in unfaded.

## Alternatives Considered

- **Turn Leaflet's `fadeAnimation` back on.** It fades every tile on every path, pinch included, and fades through `plus-lighter`. That is the configuration #287 removed.
- **Prefetch the next level while the map is idle.** A double-tap would find the level ready, but it spends mobile data on zooms that never happen, and only near the centre. Rejected on #400.
- **Hold the zoom until the target tiles arrive.** Smooth every time, but the zoom starts late on a slow network. Rejected on #400.
- **Fade each level container rather than each tile.** One opacity per layer is simpler, but a tile that arrives after the container has finished fading would swap in hard, which #400 rules out.
- **Detect steps from `zoomanim` alone** (one level, no `noUpdate`). Under `zoomSnap: 1` a wheel notch looks exactly like a step at that point, so intent has to come from the control.

## Consequences

- More private Leaflet internals are patched: `_animateZoom`, `_getTiledPixelBounds` and `_pruneTiles` on each raster layer, and `_map` / `_tileZoom` are read. `GridLayerZoomInternals` in `zoom-step.ts` lists them. `leaflet` stays pinned at 1.9.4, and a bump must re-read `GridLayer._setView`, `_update`, `_getTiledPixelBounds`, `_tileReady`, `_pruneTiles`, and `Map._animateZoom` / `_onZoomTransitionEnd` first. This is the same class of risk ADR-009 accepted for rotation.
- A step now loads tiles during the animation, which #287 had removed for every zoom. Measured with the #354 script, main-thread time over a zoom sequence did not regress (Satellite 1.16 s against 1.05–1.10 s; with Hillshade and Cycle-blend 8.3 s against 11–15 s), and tiles settle sooner.
- The old level stays on screen for up to a fade after the last tile arrives, and up to 4 s after the latest step if a request stalls.
- The pure parts (step test, fade timing, target-view tile range, key codes) have unit tests. The rest is checked in a browser, per the repo's test policy.
