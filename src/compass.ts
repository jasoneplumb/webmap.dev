// Compass widget — bottom-left SVG rose that rotates by -deviceHeading so N points at true north.
//
// Once the compass is enabled, a tap on the rose switches the map between north-up and
// direction-up (#366, ADR-009). While the map is turned the rose shows the MAP's north, so the
// two cannot disagree when the map follows GPS course and the device points elsewhere (#370);
// otherwise it shows where north is relative to the device. map-orientation.ts owns turning
// the map.
//
// The rose is no longer the only consumer of the heading: every reading is low-passed into
// state.compassHeadingDeg, which heading-indicator.ts uses to give a standing user a direction
// at all. Before this, the heading was read and then spent entirely on a 38 px glyph.
import L from 'leaflet';
import type { AppState } from './types';
import { requestOrientationPermission, subscribeOrientation, type OrientationPermission } from './orientation';
import {
  HEADING_EASE_PER_SEC,
  HEADING_MAX_FRAME_S,
  easeUnwrappedDeg,
  smoothHeadingDeg,
  unwrapHeadingDeg,
} from './heading';
import { scheduleHeadingIndicatorUpdate } from './heading-indicator';
import { isPointerDeviceNow } from './device';
import {
  onMapBearingChange,
  toggleOrientationMode,
  turnedMapBearing,
  updateMapOrientation,
} from './map-orientation';
import { roseAngleDeg } from './map-rotation';

const COMPASS_HTML = `<svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <circle cx="20" cy="20" r="18" fill="rgba(255,255,255,0.92)" stroke="#444" stroke-width="1.5"/>
  <polygon points="20,4 24,18 16,18" fill="#d33"/>
  <polygon points="20,36 24,22 16,22" fill="#666"/>
  <text x="20" y="14" font-size="9" font-weight="700" text-anchor="middle" fill="#222" font-family="sans-serif">N</text>
</svg>`;

/**
 * Fraction of the remaining arc closed per orientation event. A raw magnetometer wanders
 * several degrees at rest, and both the rose and the position ring read that as a shiver.
 * Applied per event rather than per second because orientation delivery rate is what it is.
 */
const COMPASS_SMOOTH_FACTOR = 0.25;

export interface CompassControl {
  /**
   * Adopt a permission decided somewhere else — in practice the first-run consent grant —
   * and start streaming without waiting for a tap on the rose.
   */
  applyPermission(permission: OrientationPermission): void;
}

export function addCompassControl(map: L.Map, state: AppState): CompassControl {
  // The rose answers "which way is north", and both that and direction-up need a magnetometer.
  // A desktop or laptop has none, so the control was a permanently-north glyph occupying a slot
  // in the bottom-left column. Not mounted there at all, rather than hidden: the existing
  // `compass-rose--unavailable` rule is visibility:hidden, which keeps the box and would leave
  // a 38 px gap in the column on every desktop.
  //
  // The platform guard in onAdd below stays as the narrower case it always was — a browser with
  // no DeviceOrientationEvent constructor. Desktop Chrome and Safari both define it and then
  // never fire a reading with a heading, which is why that guard never covered this.
  if (isPointerDeviceNow()) {
    state.compassPermission = 'unsupported';
    // No button, no subscription: a grant arriving from the consent modal has nothing to drive,
    // and heading-indicator.ts reads 'unsupported' as "no compass heading" on its own.
    return { applyPermission: () => { /* intentionally inert — see above */ } };
  }

  let unsubscribe: (() => void) | null = null;
  let unsubscribeBearing: (() => void) | null = null;
  let button: HTMLButtonElement | null = null;
  /**
   * The angle actually written to CSS, kept unwrapped rather than normalized. See
   * unwrapHeadingDeg: the rose's `transition: transform` interpolates whatever number it is
   * given, so a normalized heading turns every pass through north into a full spin the wrong
   * way. Null until the first reading, which lands without easing.
   */
  let roseDeg: number | null = null;
  /** Latest angle the rose is easing toward (see roseAngleDeg), unwrapped like roseDeg. */
  let roseTargetDeg: number | null = null;
  let roseRaf: number | null = null;
  let roseLastMs: number | null = null;

  /**
   * Second filtering stage for the rose, on a frame clock rather than the event clock.
   *
   * compass.ts low-passes the raw magnetometer into state.compassHeadingDeg (stage 1) and
   * the position marker then eases the angle it DRAWS toward that value (stage 2) — noise
   * rejection and animation being separate jobs. The rose only ever had stage 1, so on a
   * handset delivering orientation at 60 Hz its fixed per-event fraction converged within
   * a frame or two and it rendered the noise directly. That is the shiver (#323).
   *
   * It cannot simply reuse the marker's eased value: above walking pace the marker draws
   * GPS course, and a north indicator that swung to travel direction would be answering a
   * different question. So the rose eases its own angle — device-facing, or the map's bearing
   * while the map is turned — with the marker's rate and formula so the two settle alike.
   */
  function stepRose(nowMs: number): void {
    roseRaf = null;
    if (button === null || roseTargetDeg === null) return;
    if (roseDeg === null || roseLastMs === null) {
      // First reading lands directly — easing in from zero would spin the rose from north.
      roseDeg = roseTargetDeg;
    } else {
      const dtS = Math.min(HEADING_MAX_FRAME_S, Math.max(0, (nowMs - roseLastMs) / 1000));
      roseDeg = easeUnwrappedDeg(roseDeg, roseTargetDeg, dtS * HEADING_EASE_PER_SEC);
    }
    roseLastMs = nowMs;
    button.style.setProperty('--heading-deg', `${roseDeg}deg`);
    // Keep stepping until the drawn angle has caught up, then idle: a rose that has
    // settled should not hold a rAF open behind a stationary phone.
    if (Math.abs(roseTargetDeg - roseDeg) > 0.05) scheduleRose();
  }

  function scheduleRose(): void {
    if (roseRaf !== null) return;
    roseRaf = requestAnimationFrame(stepRose);
  }

  /** Point the rose at whatever it should currently show and ease there. */
  function retargetRose(): void {
    // With nothing to show, a rose that has already been turned goes back to upright: the map
    // can be turned by GPS course before the compass has ever reported.
    const target = roseAngleDeg(turnedMapBearing(), state.compassHeadingDeg)
      ?? (roseTargetDeg === null ? null : 0);
    if (target === null) return;
    roseTargetDeg = roseTargetDeg === null ? target : unwrapHeadingDeg(roseTargetDeg, target);
    scheduleRose();
  }

  /** Button presentation only — the caller owns state.compassPermission. */
  function markUnavailable(title: string): void {
    if (button === null) return;
    button.classList.remove('compass-rose--active');
    button.classList.add('compass-rose--unavailable');
    button.title = title;
    button.setAttribute('aria-label', title);
  }

  /** Show which orientation a tap on the enabled rose has selected, and what the next tap does. */
  function reflectOrientationMode(): void {
    if (button === null) return;
    const directionUp = state.orientationMode === 'direction-up';
    button.classList.toggle('compass-rose--direction-up', directionUp);
    const label = directionUp
      ? 'Compass: direction up. Tap for north up'
      : 'Compass: north up. Tap for direction up';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(directionUp));
  }

  function startStreaming(): void {
    if (unsubscribe !== null) return;
    if (button !== null) {
      button.classList.remove('compass-rose--unavailable');
      button.classList.add('compass-rose--active');
      reflectOrientationMode();
    }
    unsubscribe = subscribeOrientation((heading) => {
      // First reading lands directly; easing from a null start would sweep in from north.
      state.compassHeadingDeg = state.compassHeadingDeg === null
        ? heading
        : smoothHeadingDeg(state.compassHeadingDeg, heading, COMPASS_SMOOTH_FACTOR);
      retargetRose();
      scheduleHeadingIndicatorUpdate(state);
    });
  }

  function applyPermission(permission: OrientationPermission): void {
    state.compassPermission = permission;
    if (permission === 'granted') {
      startStreaming();
    } else {
      markUnavailable(permission === 'denied' ? 'Compass permission denied' : 'Compass not supported');
    }
    // A stored direction-up takes effect with the grant and lapses without one. With no
    // heading drawn yet this changes nothing; the first reading turns the map.
    updateMapOrientation(state);
  }

  const Control = L.Control.extend({
    onAdd() {
      button = L.DomUtil.create('button', 'compass-rose') as HTMLButtonElement;
      button.type = 'button';
      button.title = 'Compass — tap to enable';
      button.setAttribute('aria-label', 'Compass — tap to enable');
      button.innerHTML = COMPASS_HTML;

      L.DomEvent.disableClickPropagation(button);
      L.DomEvent.disableScrollPropagation(button);

      // Hide entirely if the platform doesn't expose orientation events at all (desktop).
      if (typeof DeviceOrientationEvent === 'undefined') {
        button.classList.add('compass-rose--unavailable');
        state.compassPermission = 'unsupported';
        return button;
      }

      // Still tappable, and still the whole story for anyone who declined the opt-in or
      // whose install predates it.
      L.DomEvent.on(button, 'click', () => {
        // Enabled: the tap switches north-up / direction-up. Not enabled: the tap asks for
        // the compass and nothing else — the granting tap never also flips the mode.
        if (state.compassPermission === 'granted') {
          toggleOrientationMode(state);
          reflectOrientationMode();
          return;
        }
        void requestOrientationPermission().then(applyPermission);
      });

      // A tap that switches orientation, or a step driven by GPS course, moves the map's north
      // without any compass reading.
      unsubscribeBearing = onMapBearingChange(retargetRose);

      // A grant that arrived before the control existed (consent resolves first on a fresh
      // install) still has to start the stream.
      if (state.compassPermission === 'granted') startStreaming();

      return button;
    },
    onRemove() {
      if (unsubscribe !== null) {
        unsubscribe();
        unsubscribe = null;
      }
      unsubscribeBearing?.();
      unsubscribeBearing = null;
      // Drop the accumulators with the button they were driving, so a later remount starts
      // from the first reading instead of unwinding from a stale angle.
      if (roseRaf !== null) {
        cancelAnimationFrame(roseRaf);
        roseRaf = null;
      }
      roseDeg = null;
      roseTargetDeg = null;
      roseLastMs = null;
      button = null;
    },
  });

  new Control({ position: 'bottomleft' }).addTo(map);

  return { applyPermission };
}
