import type { LngLat } from "@openmapx/core";
import {
  approachTargetZoom,
  cumulativeDistances,
  junctionFitZoom,
  laneOffsetAt,
  lookAheadBearing,
  lookAheadMeters,
  maneuverArrowLine,
  maneuverArrowSpans,
  maneuverStartMeters,
  NAV_CAMERA_PROFILE,
  type NavCameraProfileName,
  offsetLngLat,
  positionAt,
  speedZoom,
  stepDeadReckon,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { COAST_START_DELAY_MS } from "@openmapx/core/navigation";
import type { Route } from "@openmapx/provider-kit/routing";
import type * as maplibregl from "maplibre-gl";
import { useCallback, useEffect, useRef } from "react";
import { useMapOptional } from "@/integration-api/map/MapContext";
import { highlightLanePath, useNavigationSceneStore } from "@/integration-api/map/navigationScene";
import {
  type CameraViewport,
  getCameraFrameTarget,
  measureCameraViewport,
  type ResolvedPadding,
  subscribeCameraPaddingTarget,
} from "@/lib/cameraPadding";
import { prefersReducedMotion } from "@/lib/reducedMotion";
import { type NavCameraApproach, navCameraApproach } from "./navCameraApproach";
import {
  CAMERA_PADDING_EPSILON,
  CAMERA_PITCH_SETTLED_DEG,
  CAMERA_ZOOM_SETTLED,
  type CameraPose,
  cameraPoseChanged,
  type PuckPose,
  puckPoseChanged,
  SETTLED_FRAMES_BEFORE_SLEEP,
  settleScalar,
  shouldKeepAnimating,
} from "./navCameraScheduler";

const PITCH: Record<string, number> = {
  driving: 55,
  cycling: 35,
  walking: 0,
  transit: 0,
  flying: 0,
};
// Zoom applied when (re)entering follow mode; afterwards the user's zoom is kept.
const NAV_ENTER_ZOOM = 16;
// Establish zoom/pitch on enter; the per-frame loop holds off the camera until
// this short tilt-in settles so it doesn't cancel the easeTo.
const ENTER_EASE_MS = 350;
const SETTLE_MS = ENTER_EASE_MS + 20;
// First-order filter constants (seconds): position chase, forward-prediction
// cap, and a slightly snappier bearing so turns track without spinning. The
// prediction runs until the engine starts coasting through a fix gap, so the
// puck does not stand still in between.
const POS_TAU = 0.45;
const MAX_LEAD = COAST_START_DELAY_MS / 1000;
const BEARING_TAU = 0.35;
/** Time constant (s) of the puck sliding into or out of a highlighted lane. */
const LANE_OFFSET_TAU = 0.4;
/** Closer than this (m) the puck snaps onto the lane offset it is easing toward. */
const LANE_OFFSET_SNAP_M = 0.02;
// Auto-zoom eases gently toward a speed-derived zoom — until the user takes
// zoom control. While a user camera gesture is in flight the follow loop is
// suspended (it must not run jumpTo, which calls stop() and would cancel the
// gesture) until this long after the last user camera event.
const ZOOM_TAU = 1.6;
// Chrome that moves under the map retargets the padding; the camera follows it
// briskly enough to look attached to the chrome rather than to lag behind it.
const PADDING_TAU = 0.2;
const USER_CAM_SUSPEND_MS = 350;
// Approach tilt: inside the maneuver approach window the follow camera leans
// toward the road ahead and closes in until the maneuver's way in and way out
// both fit on screen, so the maneuver reads as a place. Restored to the mode
// pitch once the maneuver is passed. 60° is MapLibre's default `maxPitch`;
// anything steeper is clamped by the map.
// 3D navigation (spec §6.3) swaps in a steeper, closer profile: 62°/68° pitch,
// a closer speed zoom and an approach cap of z18. A car surface stays 2D.
const PITCH_TAU = 1.0;

type CameraActivityEvent = maplibregl.MapMovementEvent | maplibregl.MapWheelEvent;

function isProgrammaticCameraEvent(event: CameraActivityEvent): boolean {
  // MapLibre merges the `eventData` argument from jumpTo/easeTo onto emitted
  // events at runtime, but intentionally does not include application-owned
  // fields in its event types.
  return "programmatic" in event && event.programmatic === true;
}

// A bold navigation chevron, seated in a white disc, pointing "up" (north) at
// rotation 0. Created with rotationAlignment: "map" and rotated by the travel
// bearing, so it points along the direction of travel and turns with the map
// (course-up).
const PUCK_PX = 48;
const CHEVRON_SVG = `<svg width="${PUCK_PX}" height="${PUCK_PX}" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg">
  <circle cx="24" cy="24" r="20" fill="#ffffff"/>
  <path d="M24 11 L34 36 L24 30 L14 36 Z" fill="#1a73e8" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round"/>
</svg>`;

/**
 * Ease every edge toward the target, snapping to it once the tail of the ease
 * has become too fine for the loop to publish.
 *
 * The frames the loop still has before it sleeps cover
 * `1 - (1 - alpha) ** SETTLED_FRAMES_BEFORE_SLEEP` of whatever distance is
 * left. Once that fraction of it falls under the publication threshold, every
 * one of those frames sends nothing, the loop sleeps part-way through the ease,
 * and the framing stays permanently short of the chrome that asked for it. So
 * the snap is tied to the sleep rule rather than to a frame count of its own:
 * it spends the remainder in one step the loop will publish. On the dt = 0
 * frame after a wake nothing has moved yet, so only an ease that has genuinely
 * arrived may snap.
 */
function easePadding(
  from: maplibregl.PaddingOptions,
  to: ResolvedPadding,
  alpha: number,
): ResolvedPadding {
  const step = (a: number, b: number) => a + (b - a) * alpha;
  const eased = {
    top: step(from.top ?? 0, to.top),
    bottom: step(from.bottom ?? 0, to.bottom),
    left: step(from.left ?? 0, to.left),
    right: step(from.right ?? 0, to.right),
  };
  const beforeSleep = 1 - (1 - alpha) ** SETTLED_FRAMES_BEFORE_SLEEP;
  const snapWithin = alpha > 0 ? CAMERA_PADDING_EPSILON / beforeSleep : CAMERA_PADDING_EPSILON;
  const settled =
    Math.abs(eased.top - to.top) < snapWithin &&
    Math.abs(eased.bottom - to.bottom) < snapWithin &&
    Math.abs(eased.left - to.left) < snapWithin &&
    Math.abs(eased.right - to.right) < snapWithin;
  return settled ? { ...to } : eased;
}

/** Ease an angle (deg) toward a target along the shortest arc. */
function easeAngle(current: number, target: number, alpha: number): number {
  const diff = ((target - current + 540) % 360) - 180;
  return (current + diff * alpha + 360) % 360;
}

/** Modes whose follow camera aims along the route ahead instead of at the local segment. */
function looksAhead(mode: string): boolean {
  return mode === "driving" || mode === "motorcycle";
}

const JUNCTION_TURN_TYPES = new Set(["turn", "end of road"]);
const JUNCTION_TURN_MODIFIERS = new Set(["left", "right", "sharp left", "sharp right"]);

/** A turn at a junction, not a fork or a slight bend the road itself makes. */
function isJunctionTurn(maneuver: { type: string; modifier?: string } | undefined): boolean {
  if (!maneuver?.modifier || !JUNCTION_TURN_TYPES.has(maneuver.type)) return false;
  return JUNCTION_TURN_MODIFIERS.has(maneuver.modifier.toLowerCase().replace(/[-_]/g, " "));
}

/** The 3D profile while 3D navigation is active on this (non-car) map, else today's 2D one. */
function cameraProfile(mode: string, hasSurface: boolean): NavCameraProfileName {
  return !hasSurface && looksAhead(mode) && useNavigationSceneStore.getState().active ? "3d" : "2d";
}

/** The follow pitch for a mode: the 3D driving pitch, or today's per-mode 2D pitch. */
function modePitch(mode: string, profile: NavCameraProfileName): number {
  return profile === "3d" ? NAV_CAMERA_PROFILE["3d"].drivingPitch : (PITCH[mode] ?? 0);
}

interface ApproachLegs {
  route: Route;
  maneuverIndex: number;
  legs: LngLat[] | null;
}

interface RouteLine {
  route: Route;
  cum: number[];
  lengthMeters: number;
}

interface FixTarget {
  fixAlongMeters: number;
  speedMps: number;
  fixAtMs: number;
}

/**
 * Drive the heading puck and the follow camera from one shared, dead-reckoned
 * pose. A `requestAnimationFrame` loop advances an along-route distance toward
 * where the traveller actually is (predicting forward at the fix speed between
 * GPS fixes), then places the puck there and — in follow mode — keeps the camera
 * centred and course-up. Because puck and camera read the same smoothed pose
 * they stay locked; because the motion is continuous the marker glides instead
 * of snapping each fix.
 *
 * A user pan/rotate gesture drops to "free" mode (camera released, puck keeps
 * moving); the recenter control flips back to "follow".
 *
 * The loop only runs while something can visibly move. Attachment, pose
 * integration and publication to MapLibre are three separate jobs: the marker is
 * attached once per map (MapLibre's `addTo` is a teardown/rebind, not a move),
 * setters and `jumpTo` run only for poses that changed enough to see, and a
 * frame that publishes nothing twice over stops asking for frames until an input
 * wakes it again.
 */
export function useNavCamera(surface?: { padding: ResolvedPadding; maxPitch: number }): void {
  const surfaceRef = useRef(surface);
  surfaceRef.current = surface;
  // One container measurement gives both the padding and the viewport the
  // junction framing fits into; a car surface brings its own padding.
  const cameraFrame = useCallback((map: maplibregl.Map) => {
    const surfacePadding = surfaceRef.current?.padding;
    if (surfacePadding) return { padding: surfacePadding, viewport: measureCameraViewport(map) };
    return getCameraFrameTarget(map);
  }, []);
  const cameraPitch = useCallback((pitch: number) => {
    const surface = surfaceRef.current;
    const profile = cameraProfile(useNavigationStore.getState().mode, Boolean(surface));
    return Math.min(pitch, surface?.maxPitch ?? NAV_CAMERA_PROFILE[profile].maxPitch);
  }, []);
  const ctx = useMapOptional();
  const mapRef = ctx?.mapRef ?? null;
  const mapReady = ctx?.mapReady ?? false;
  const styleVersion = ctx?.styleVersion ?? 0;

  const status = useNavigationStore((s) => s.status);
  const cameraMode = useNavigationStore((s) => s.cameraMode);
  const coasting = useNavigationStore((s) => s.coasting);
  const mode = useNavigationStore((s) => s.mode);
  const route = useNavigationStore((s) => s.route);
  const progress = useNavigationStore((s) => s.progress);
  // Subscribed rather than read imperatively: flipping north-up must re-orient a
  // camera that has already come to rest.
  const mapNorthUp = useSettingsStore((s) => s.mapNorthUp);

  const markerRef = useRef<maplibregl.Marker | null>(null);
  // The map the marker is currently attached to, so attachment happens on a map
  // change and nowhere else. Ownership is tracked here rather than read back off
  // the marker: MapLibre exposes it only privately.
  const markerMapRef = useRef<maplibregl.Map | null>(null);
  const lineRef = useRef<RouteLine | null>(null);
  const targetRef = useRef<FixTarget | null>(null);
  // null = "snap to the next fix" (route just (re)started or changed).
  const displayedRef = useRef<number | null>(null);
  const bearingRef = useRef<number | null>(null);
  // The camera's own bearing: it aims a few seconds along the route for driving,
  // so it turns into a bend before the puck does. The puck keeps the local one.
  const cameraBearingRef = useRef<number | null>(null);
  // The current maneuver's way in and way out, cut once per approach.
  const approachLegsRef = useRef<ApproachLegs | null>(null);
  const lastFrameRef = useRef<number | null>(null);
  const settleUntilRef = useRef(0);
  // Last puck pose written to the marker, and last camera pose applied via
  // jumpTo. They let the per-frame loop skip a redundant marker write or camera
  // transform + repaint while the puck is stationary (e.g. at a light).
  const lastPuckRef = useRef<PuckPose | null>(null);
  const lastCamRef = useRef<CameraPose | null>(null);
  // The single outstanding animation frame, the frame body it should run, and
  // how many frames in a row have published nothing.
  const rafRef = useRef(0);
  const runFrameRef = useRef<(() => void) | null>(null);
  const settledFramesRef = useRef(0);
  // The puck's applied sideways offset into a highlighted lane, in metres.
  const laneOffsetRef = useRef(0);
  // Eased follow-zoom; whether the user has taken manual zoom control (then the
  // loop follows at their zoom instead of auto-zooming); and the time until
  // which a recent user camera gesture suspends the follow loop.
  const displayedZoomRef = useRef<number | null>(null);
  // Eased pitch, seeded by the enter-follow ease and eased toward either the
  // mode pitch or the approach pitch.
  const displayedPitchRef = useRef<number | null>(null);
  // The approach predicate the frame loop reads imperatively.
  const approachRef = useRef<NavCameraApproach | null>(null);
  // Eased camera padding, so a chrome change slides the framing instead of
  // stepping it. null = "take whatever the map currently shows".
  const displayedPaddingRef = useRef<ResolvedPadding | null>(null);
  // Where that ease is heading. Resolving it measures the map container, and a
  // frame has already written the puck's transform by then — reading layout
  // there would force a reflow every frame. So it is cached until one of its
  // inputs announces a change; null = "recompute on the next frame".
  const paddingTargetRef = useRef<ResolvedPadding | null>(null);
  // The container size that target was resolved against, measured at the same
  // moment and cached with it, for the junction framing.
  const viewportRef = useRef<CameraViewport | null>(null);
  const userZoomedRef = useRef(false);
  const userCamActivityUntilRef = useRef(0);
  // True while a finger/mouse button is down on the map. The follow loop yields
  // for the whole interaction so its per-frame jumpTo can't reset MapLibre's
  // in-progress gesture before it crosses the pan/zoom threshold — the reason a
  // pinch or drag wouldn't take hold while the puck (and camera) were moving.
  const userInteractingRef = useRef(false);
  // The map the gesture listeners are on: a pointer held down on a map being
  // left cannot be released on its replacement, but a style reload keeps it.
  const gestureMapRef = useRef<maplibregl.Map | null>(null);
  // The map follow was last entered on.
  const followMapRef = useRef<maplibregl.Map | null>(null);

  const active = status === "navigating" || status === "rerouting";

  // Ask for one animation frame, if one isn't already booked and the loop is
  // mounted. Every input that can change the visible pose calls this, which is
  // what lets a frame that found nothing to do simply stop.
  const requestFrame = useCallback(() => {
    if (rafRef.current || !runFrameRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      // Clear the handle before the work so the frame can book its successor.
      rafRef.current = 0;
      runFrameRef.current?.();
    });
  }, []);

  // Create the heading-puck marker once; remove on unmount. It does not need a
  // map: the frame loop attaches it to whichever map is current, so a trip that
  // starts while the map is being replaced still gets its puck.
  useEffect(() => {
    if (markerRef.current) return;
    let destroyed = false;
    void import("maplibre-gl")
      .then((maplibregl) => {
        if (destroyed || markerRef.current) return;
        const el = document.createElement("div");
        el.style.cssText = `width:${PUCK_PX}px;height:${PUCK_PX}px;display:flex;align-items:center;justify-content:center;filter:drop-shadow(0 1px 3px rgba(0,0,0,.45));`;
        el.innerHTML = CHEVRON_SVG;
        markerRef.current = new maplibregl.Marker({
          element: el,
          anchor: "center",
          rotationAlignment: "map",
          // The follow camera centres the puck, often on a half pixel. MapLibre's
          // default whole-pixel rounding would flip it between neighbouring pixels
          // on every sub-pixel GPS drift, so it would tremble even at a standstill.
          subpixelPositioning: true,
        }).setLngLat([0, 0]);
        // The puck can arrive long after the loop started (or after it went back
        // to sleep waiting for one): wake the frame that will attach it.
        requestFrame();
      })
      .catch(() => undefined);
    return () => {
      destroyed = true;
    };
  }, [requestFrame]);

  useEffect(() => {
    return () => {
      markerRef.current?.remove();
      markerRef.current = null;
      markerMapRef.current = null;
    };
  }, []);

  // Fade the puck while coasting so an extrapolated position reads as an estimate
  // rather than a live fix.
  useEffect(() => {
    const el = markerRef.current?.getElement();
    if (el) el.style.opacity = coasting ? "0.5" : "1";
  }, [coasting]);

  // Cache cumulative distances per route; reset the displayed position so the
  // puck snaps onto a fresh route (e.g. after a reroute) rather than gliding
  // across unrelated geometry.
  useEffect(() => {
    lineRef.current = route
      ? { route, cum: cumulativeDistances(route.geometry), lengthMeters: route.distance }
      : null;
    displayedRef.current = null;
    bearingRef.current = null;
    cameraBearingRef.current = null;
    approachLegsRef.current = null;
    targetRef.current = null;
    lastPuckRef.current = null;
    lastCamRef.current = null;
    displayedZoomRef.current = null;
    displayedPaddingRef.current = null;
    requestFrame();
  }, [route, requestFrame]);

  // Record each new fix as the dead-reckoning target, stamped with its arrival
  // time so the loop can predict forward from it.
  useEffect(() => {
    if (!progress) return;
    targetRef.current = {
      fixAlongMeters: progress.alongMeters,
      speedMps: progress.speedMps,
      fixAtMs: performance.now(),
    };
    if (displayedRef.current === null) {
      displayedRef.current = progress.alongMeters;
      bearingRef.current = progress.bearing;
    }
    requestFrame();
  }, [progress, requestFrame]);

  // Hold approach emphasis for this maneuver through speed/GPS jitter, releasing
  // it on a new maneuver/route or a meaningful retreat. The frame loop reads it
  // imperatively; the gate only runs when a fix or route/mode changes.
  useEffect(() => {
    approachRef.current = navCameraApproach(approachRef.current, route, mode, progress);
    requestFrame();
  }, [requestFrame, route, mode, progress]);

  useEffect(() => {
    void surface;
    paddingTargetRef.current = null;
    requestFrame();
  }, [surface, requestFrame]);

  // (Re)entering follow: establish zoom + pitch with a short ease, then let the
  // per-frame loop take over centre/bearing once it settles.
  const enterFollow = useCallback(
    (map: maplibregl.Map) => {
      followMapRef.current = map;
      const prog = useNavigationStore.getState().progress;
      if (prog && displayedRef.current === null) {
        displayedRef.current = prog.alongMeters;
        bearingRef.current = prog.bearing;
      }
      // Respect a user-chosen zoom on re-entry (recenter); otherwise establish the
      // default follow zoom.
      const enterZoom = userZoomedRef.current
        ? map.getZoom()
        : Math.max(map.getZoom(), NAV_ENTER_ZOOM);
      const enterFrame = cameraFrame(map);
      const enterPadding = enterFrame.padding;
      viewportRef.current = enterFrame.viewport;
      map.easeTo(
        {
          zoom: enterZoom,
          pitch: cameraPitch(modePitch(mode, cameraProfile(mode, Boolean(surfaceRef.current)))),
          padding: enterPadding,
          duration: prefersReducedMotion() ? 0 : ENTER_EASE_MS,
        },
        { programmatic: true },
      );
      // Seed the eased follow-zoom and padding so the per-frame loop continues
      // from here.
      displayedZoomRef.current = enterZoom;
      displayedPitchRef.current = cameraPitch(
        modePitch(mode, cameraProfile(mode, Boolean(surfaceRef.current))),
      );
      displayedPaddingRef.current = enterPadding;
      paddingTargetRef.current = enterPadding;
      settleUntilRef.current = performance.now() + SETTLE_MS;
      // Forget the published poses: a recenter or a mode change is a
      // discontinuity, and the first frame after the ease must draw it.
      lastPuckRef.current = null;
      lastCamRef.current = null;
      requestFrame();
    },
    [mode, requestFrame, cameraFrame, cameraPitch],
  );

  useEffect(() => {
    const map = mapRef?.current;
    if (!map || !active || cameraMode !== "follow") return;
    enterFollow(map);
  }, [mapRef, active, cameraMode, enterFollow]);

  // A replacement map arrives without `mapReady` changing, and starts from its
  // own default camera, so follow is entered again on it. `styleVersion` is what
  // announces it; a style reload on the same map keeps the camera as it is.
  // biome-ignore lint/correctness/useExhaustiveDependencies: styleVersion and mapReady are the triggers; the body reads the current map and store.
  useEffect(() => {
    const map = mapRef?.current;
    if (!map || !active || cameraMode !== "follow" || followMapRef.current === map) return;
    enterFollow(map);
  }, [styleVersion, mapReady]);

  // Chrome moving under the map (a sheet detent, a rewrapped banner) changes
  // the padding target; the next frame resolves it once and eases toward it.
  // This subscription covers every input of that target, which is what lets the
  // loop treat the cached one as good until told otherwise — so failing to bind
  // it does not merely drop a wake, it freezes the framing for the whole trip.
  // `styleVersion` is what announces a map: `mapRef` is a stable object, and a
  // rebuilt map neither clears `mapReady` nor re-runs anything else here.
  // biome-ignore lint/correctness/useExhaustiveDependencies: styleVersion is the trigger for re-binding, not a value the body reads.
  useEffect(() => {
    const map = mapRef?.current;
    if (!map || !active) return;
    return subscribeCameraPaddingTarget(map, () => {
      paddingTargetRef.current = null;
      requestFrame();
    });
  }, [mapRef, active, requestFrame, styleVersion]);

  // Inputs the loop reads imperatively rather than through a dependency: they
  // change what the next frame would draw, so each needs an explicit wake.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the values are the trigger, not an input to the body — the frame that runs re-reads them from the map and the stores.
  useEffect(() => {
    requestFrame();
  }, [requestFrame, cameraMode, coasting, mapReady, mapNorthUp, styleVersion]);

  // 3D navigation starting or ending changes the camera profile the next frame
  // eases toward.
  useEffect(() => useNavigationSceneStore.subscribe(() => requestFrame()), [requestFrame]);

  // Coming back from a hidden tab: frames were throttled or stopped entirely
  // while the pose kept ageing.
  useEffect(() => {
    if (!active) return;
    const onVisibilityChange = () => requestFrame();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [active, requestFrame]);

  // The animation loop: glide the puck and (in follow) the camera, for as long
  // as either of them still has somewhere to go.
  useEffect(() => {
    if (!active) {
      lastFrameRef.current = null;
      settledFramesRef.current = 0;
      return;
    }
    // Resolve and cache the padding target and its viewport (one measurement).
    const resolveFrameTarget = (map: maplibregl.Map) => {
      const frame = cameraFrame(map);
      paddingTargetRef.current = frame.padding;
      viewportRef.current = frame.viewport;
      return frame;
    };
    const runFrame = () => {
      const now = performance.now();
      // Set by anything this frame actually sent to MapLibre. A frame that sends
      // nothing is a frame the user could not have seen.
      let published = false;
      // Set while the eased pitch or zoom is still short of its target.
      let easing = false;
      const map = mapRef?.current;
      const marker = markerRef.current;
      const line = lineRef.current;
      const target = targetRef.current;

      if (map && marker && line && target && displayedRef.current !== null) {
        // A marker lives on one map at a time, and MapLibre's addTo() removes
        // and rebinds the element and its listeners — so it runs on attachment
        // only. A new map invalidates both published poses.
        const attaching = markerMapRef.current !== map;
        if (attaching) {
          lastPuckRef.current = null;
          lastCamRef.current = null;
          // A different container, so its measurements are not this map's.
          paddingTargetRef.current = null;
        }

        const dt = lastFrameRef.current === null ? 0 : (now - lastFrameRef.current) / 1000;
        lastFrameRef.current = now;

        displayedRef.current = stepDeadReckon(
          displayedRef.current,
          {
            fixAlongMeters: target.fixAlongMeters,
            speedMps: target.speedMps,
            ageSeconds: (now - target.fixAtMs) / 1000,
          },
          dt,
          { tauSeconds: POS_TAU, maxLeadSeconds: MAX_LEAD, routeLengthMeters: line.lengthMeters },
        );

        const { point, bearing } = positionAt(line.route.geometry, line.cum, displayedRef.current);
        const bearingAlpha = 1 - Math.exp(-Math.max(dt, 0) / BEARING_TAU);
        bearingRef.current = easeAngle(bearingRef.current ?? bearing, bearing, bearingAlpha);
        const brg = bearingRef.current;
        const navState = useNavigationStore.getState();
        const turnApproach = approachRef.current;
        // Before a junction turn the camera keeps to the street and turns as the
        // puck crosses the junction: aiming into the new road early swings the
        // pitched camera behind the corner buildings, which then hide the puck.
        const limitAlong =
          turnApproach &&
          turnApproach.route === line.route &&
          isJunctionTurn(turnApproach.route.steps[turnApproach.maneuverIndex]?.maneuver)
            ? maneuverStartMeters(turnApproach.route, turnApproach.maneuverIndex)
            : undefined;
        const cameraTarget = looksAhead(navState.mode)
          ? (lookAheadBearing(
              line.route.geometry,
              line.cum,
              displayedRef.current,
              lookAheadMeters(navState.progress?.speedMps ?? 0),
              limitAlong,
            ) ?? bearing)
          : bearing;
        cameraBearingRef.current = easeAngle(
          cameraBearingRef.current ?? cameraTarget,
          cameraTarget,
          bearingAlpha,
        );

        // Before a lane-guided turn the puck is drawn in the highlighted lane,
        // like the arrow; the route position itself stays on the route line.
        // The applied offset eases toward the lane path's, so a highlight that
        // arrives late or ends at the manoeuvre slides the puck rather than
        // jumping it; the eased puck bearing keeps vertices inside the span
        // from kinking it sideways.
        const lanePath = highlightLanePath(
          useNavigationSceneStore.getState().highlightSpan,
          line.route,
        );
        const laneTarget = lanePath ? laneOffsetAt(displayedRef.current, lanePath) : 0;
        const laneAlpha = 1 - Math.exp(-Math.max(dt, 0) / LANE_OFFSET_TAU);
        let laneOffset = laneOffsetRef.current + (laneTarget - laneOffsetRef.current) * laneAlpha;
        if (Math.abs(laneTarget - laneOffset) < LANE_OFFSET_SNAP_M) laneOffset = laneTarget;
        laneOffsetRef.current = laneOffset;
        const puckPoint = laneOffset !== 0 ? offsetLngLat(point, brg, laneOffset) : point;
        const puckPose: PuckPose = { lng: puckPoint[0], lat: puckPoint[1], bearing: brg };
        if (puckPoseChanged(lastPuckRef.current, puckPose)) {
          marker.setLngLat(puckPoint as LngLat).setRotation(brg);
          lastPuckRef.current = puckPose;
          published = true;
        }
        if (attaching) {
          marker.addTo(map);
          markerMapRef.current = map;
        }

        const camMode = useNavigationStore.getState().cameraMode;
        if (
          camMode !== "follow" ||
          now < settleUntilRef.current ||
          now < userCamActivityUntilRef.current ||
          userInteractingRef.current
        ) {
          // Released, still settling the enter-ease, or the user is actively
          // touching/panning/zooming: do NOT run jumpTo — it calls stop() and would
          // cancel the user's gesture or zoom animation. Re-center on a free frame.
          lastCamRef.current = null;
        } else {
          // Follow center + bearing. Auto-zoom toward the speed-derived target
          // (pushed in to frame the junction inside the maneuver approach
          // window), unless the user has taken zoom control — then leave zoom
          // untouched so navigation continues at their chosen zoom.
          const commandZoom = !userZoomedRef.current;
          const approach = approachRef.current;
          const approaching = approach !== null;
          const speed = navState.progress?.speedMps ?? 0;
          const profileName = cameraProfile(navState.mode, Boolean(surfaceRef.current));
          const profile = NAV_CAMERA_PROFILE[profileName];
          // North-up keeps the map oriented north (the puck still rotates to the
          // travel bearing); the default course-up rotates the map to it.
          const cameraBearing = useSettingsStore.getState().mapNorthUp
            ? 0
            : cameraBearingRef.current;
          let zoom = map.getZoom();
          if (commandZoom) {
            const base = displayedZoomRef.current ?? zoom;
            const zAlpha = 1 - Math.exp(-Math.max(dt, 0) / ZOOM_TAU);
            const plain = speedZoom(speed, profileName);
            let target = plain;
            if (approach) {
              let cached = approachLegsRef.current;
              if (
                !cached ||
                cached.route !== approach.route ||
                cached.maneuverIndex !== approach.maneuverIndex
              ) {
                cached = {
                  route: approach.route,
                  maneuverIndex: approach.maneuverIndex,
                  legs: maneuverArrowLine(
                    line.route.geometry,
                    line.cum,
                    maneuverStartMeters(approach.route, approach.maneuverIndex),
                    maneuverArrowSpans(navState.mode),
                  ),
                };
                approachLegsRef.current = cached;
              }
              const frame = paddingTargetRef.current
                ? { padding: paddingTargetRef.current, viewport: viewportRef.current }
                : resolveFrameTarget(map);
              const fit =
                cached.legs && frame.viewport
                  ? junctionFitZoom({
                      legs: cached.legs,
                      center: point,
                      bearing: cameraBearing,
                      pitch: displayedPitchRef.current ?? cameraPitch(profile.approachPitch),
                      viewport: frame.viewport,
                      padding: displayedPaddingRef.current ?? frame.padding,
                      maxZoom: profile.approachZoomCap,
                    })
                  : plain;
              target = approachTargetZoom(plain, fit, profile.approachZoomCap);
            }
            displayedZoomRef.current = settleScalar(
              base + (target - base) * zAlpha,
              target,
              CAMERA_ZOOM_SETTLED,
            );
            zoom = displayedZoomRef.current;
            if (zoom !== target) easing = true;
          }
          // Pitch eases toward the approach tilt inside the window and back to
          // the mode pitch outside it. Under reduced motion the target applies
          // in one step instead of easing. Mode is read imperatively, like the
          // other store values the frame consumes.
          const travelMode = useNavigationStore.getState().mode;
          const pitchTarget = cameraPitch(
            approaching ? profile.approachPitch : modePitch(travelMode, profileName),
          );
          const tAlpha = prefersReducedMotion() ? 1 : 1 - Math.exp(-Math.max(dt, 0) / PITCH_TAU);
          const pitchBase = displayedPitchRef.current ?? pitchTarget;
          displayedPitchRef.current = settleScalar(
            pitchBase + (pitchTarget - pitchBase) * tAlpha,
            pitchTarget,
            CAMERA_PITCH_SETTLED_DEG,
          );
          if (displayedPitchRef.current !== pitchTarget) easing = true;
          // The follow loop owns padding for as long as it owns the camera, so
          // the sync component stays out and the two can't ease against each
          // other.
          const targetPadding = paddingTargetRef.current ?? resolveFrameTarget(map).padding;
          const pAlpha = 1 - Math.exp(-Math.max(dt, 0) / PADDING_TAU);
          const padding = easePadding(
            displayedPaddingRef.current ?? map.getPadding(),
            targetPadding,
            pAlpha,
          );
          displayedPaddingRef.current = padding;
          const camPose: CameraPose = {
            lng: point[0],
            lat: point[1],
            bearing: cameraBearing,
            zoom,
            pitch: displayedPitchRef.current,
            padding,
          };
          if (cameraPoseChanged(lastCamRef.current, camPose, commandZoom)) {
            const camOpts: maplibregl.JumpToOptions = {
              center: point as LngLat,
              bearing: cameraBearing,
              pitch: displayedPitchRef.current,
              padding,
            };
            if (commandZoom) camOpts.zoom = zoom;
            map.jumpTo(camOpts, { programmatic: true });
            lastCamRef.current = camPose;
            published = true;
          }
        }
      }

      settledFramesRef.current = published ? 0 : settledFramesRef.current + 1;
      // The enter-follow ease and the post-gesture grace window both end in a
      // camera hand-back that no input would otherwise announce, so the loop
      // runs through them whatever the pose is doing.
      const holdUntilMs = Math.max(settleUntilRef.current, userCamActivityUntilRef.current);
      if (
        shouldKeepAnimating({
          publishedThisFrame: published,
          easing,
          settledFrames: settledFramesRef.current,
          holdUntilMs,
          nowMs: now,
        })
      ) {
        requestFrame();
      } else {
        // Going to sleep: drop the frame timestamp, or the first frame after the
        // wake would integrate a dt spanning the whole idle period and jump the
        // dead-reckoned pose forward. That first frame therefore runs at dt = 0
        // and cannot move anything, so the settled count starts over too —
        // otherwise the wake frame would immediately put the loop back to sleep.
        lastFrameRef.current = null;
        settledFramesRef.current = 0;
      }
    };

    runFrameRef.current = runFrame;
    requestFrame();
    return () => {
      runFrameRef.current = null;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      lastFrameRef.current = null;
      settledFramesRef.current = 0;
      laneOffsetRef.current = 0;
    };
  }, [active, mapRef, requestFrame, cameraFrame, cameraPitch]);

  // Hide the puck when not actively navigating, and clear user-control state so
  // the next trip starts in auto-follow. The padding is left where it is: the
  // sync component reconciles it against whatever chrome is now on screen.
  useEffect(() => {
    if (!active) {
      markerRef.current?.remove();
      markerMapRef.current = null;
      lastPuckRef.current = null;
      lastCamRef.current = null;
      displayedPaddingRef.current = null;
      paddingTargetRef.current = null;
      displayedPitchRef.current = null;
      approachRef.current = null;
      userZoomedRef.current = false;
      userCamActivityUntilRef.current = 0;
      userInteractingRef.current = false;
    }
  }, [active]);

  // Honour user camera gestures during navigation. A pan/rotate/pitch releases
  // follow (the recenter control resumes it); a zoom keeps following but hands
  // zoom control to the user. While any gesture is in flight the follow loop is
  // suspended so it can't fight it. Our own programmatic moves pass
  // `{ programmatic: true }` and are ignored. `styleVersion` announces a
  // replacement map, which the listeners must move to.
  // biome-ignore lint/correctness/useExhaustiveDependencies: styleVersion is the trigger for re-binding, not a value the body reads.
  useEffect(() => {
    const map = mapRef?.current;
    if (!map || !active) return;
    if (gestureMapRef.current !== map) {
      gestureMapRef.current = map;
      userInteractingRef.current = false;
    }
    const suspend = () => {
      userCamActivityUntilRef.current = performance.now() + USER_CAM_SUSPEND_MS;
      // Stay awake across the whole suspension window: its expiry is what hands
      // the camera back, and nothing else would announce it.
      requestFrame();
    };
    const onPanRotatePitch = (event: maplibregl.MapMovementEvent) => {
      if (isProgrammaticCameraEvent(event)) return;
      suspend();
      useNavigationStore.getState().setCameraMode("free");
    };
    const onZoomStart = (event: maplibregl.MapMovementEvent) => {
      if (isProgrammaticCameraEvent(event)) return;
      userZoomedRef.current = true;
      suspend();
    };
    // Continuous events keep the loop suspended for the whole gesture.
    const onUserMove = (event: CameraActivityEvent) => {
      if (isProgrammaticCameraEvent(event)) return;
      suspend();
    };
    // Yield the moment a pointer goes down — before MapLibre has classified the
    // gesture as a pan or zoom — and for the whole time it stays down. Without
    // this the moving follow loop keeps calling jumpTo and the nascent gesture
    // never crosses its threshold (dragstart/zoomstart never fire).
    const onPointerDown = () => {
      userInteractingRef.current = true;
      suspend();
    };
    const releasePointer = () => {
      if (!userInteractingRef.current) return;
      userInteractingRef.current = false;
      requestFrame();
    };
    const onPointerUp = (event: maplibregl.MapMouseEvent | maplibregl.MapTouchEvent) => {
      // A multi-touch gesture fires touchend as each finger lifts; only release
      // once none remain.
      if ("touches" in event.originalEvent && event.originalEvent.touches.length > 0) return;
      releasePointer();
    };
    // MapLibre only emits map mouseup for releases on its canvas. A drag may
    // finish elsewhere, or lose focus before any release event arrives.
    document.addEventListener("mouseup", releasePointer);
    window.addEventListener("blur", releasePointer);
    map.on("dragstart", onPanRotatePitch);
    map.on("rotatestart", onPanRotatePitch);
    map.on("pitchstart", onPanRotatePitch);
    map.on("zoomstart", onZoomStart);
    map.on("zoom", onUserMove);
    map.on("move", onUserMove);
    map.on("touchstart", onPointerDown);
    map.on("mousedown", onPointerDown);
    map.on("touchend", onPointerUp);
    map.on("touchcancel", onPointerUp);
    map.on("mouseup", onPointerUp);
    map.on("wheel", onUserMove);
    return () => {
      document.removeEventListener("mouseup", releasePointer);
      window.removeEventListener("blur", releasePointer);
      map.off("dragstart", onPanRotatePitch);
      map.off("rotatestart", onPanRotatePitch);
      map.off("pitchstart", onPanRotatePitch);
      map.off("zoomstart", onZoomStart);
      map.off("zoom", onUserMove);
      map.off("move", onUserMove);
      map.off("touchstart", onPointerDown);
      map.off("mousedown", onPointerDown);
      map.off("touchend", onPointerUp);
      map.off("touchcancel", onPointerUp);
      map.off("mouseup", onPointerUp);
      map.off("wheel", onUserMove);
    };
  }, [mapRef, active, requestFrame, styleVersion]);
}
