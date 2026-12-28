import type { LngLat, NavProgress } from "@openmapx/core";
import { cumulativeDistances, positionAt, useNavigationStore } from "@openmapx/core";
import type { Route } from "@openmapx/provider-kit/routing";
import type * as maplibregl from "maplibre-gl";
import type { CameraViewport, ResolvedPadding } from "@/lib/cameraPadding";
import { prefersReducedMotion } from "@/lib/reducedMotion";
import type { NavCameraApproach } from "./navCameraApproach";
import {
  cameraProfile,
  ENTER_EASE_MS,
  modePitch,
  NAV_ENTER_ZOOM,
  SETTLE_MS,
} from "./navCameraMath";
import type { CameraPose, PuckPose } from "./navCameraScheduler";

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
  /** Off the route: how far the traveller is from their place on it, in degrees. */
  strayOffset: LngLat;
  /** Off the route: the direction of travel, or null to keep the one shown. */
  strayHeading?: number | null;
}

export interface NavCameraFrameState {
  // The map the marker is currently attached to, so attachment happens on a map
  // change and nowhere else. Ownership is tracked here rather than read back off
  // the marker: MapLibre exposes it only privately.
  markerMap: maplibregl.Map | null;
  line: RouteLine | null;
  target: FixTarget | null;
  // null = "snap to the next fix" (route just (re)started or changed).
  displayed: number | null;
  bearing: number | null;
  // The camera's own bearing: it aims a few seconds along the route for driving,
  // so it turns into a bend before the puck does. The puck keeps the local one.
  cameraBearing: number | null;
  // The current maneuver's way in and way out, cut once per approach.
  approachLegs: ApproachLegs | null;
  lastFrame: number | null;
  settleUntil: number;
  // Last puck pose written to the marker, and last camera pose applied via
  // jumpTo. They let the per-frame loop skip a redundant marker write or camera
  // transform + repaint while the puck is stationary (e.g. at a light).
  lastPuck: PuckPose | null;
  lastCam: CameraPose | null;
  settledFrames: number;
  // How far from its place on the route the puck is drawn, in degrees. Off the
  // route it eases to where the traveller is, and back on it to nothing.
  strayOffset: LngLat;
  // The puck's applied sideways offset into a highlighted lane, in metres.
  laneOffset: number;
  // Eased follow-zoom.
  displayedZoom: number | null;
  // Eased pitch, seeded by the enter-follow ease and eased toward either the
  // mode pitch or the approach pitch.
  displayedPitch: number | null;
  // The approach predicate the frame loop reads imperatively.
  approach: NavCameraApproach | null;
  // Eased camera padding, so a chrome change slides the framing instead of
  // stepping it. null = "take whatever the map currently shows".
  displayedPadding: ResolvedPadding | null;
  // Where that ease is heading. Resolving it measures the map container, and a
  // frame has already written the puck's transform by then — reading layout
  // there would force a reflow every frame. So it is cached until one of its
  // inputs announces a change; null = "recompute on the next frame".
  paddingTarget: ResolvedPadding | null;
  // The container size that target was resolved against, measured at the same
  // moment and cached with it, for the junction framing.
  viewport: CameraViewport | null;
}

export function createNavCameraFrameState(): NavCameraFrameState {
  return {
    markerMap: null,
    line: null,
    target: null,
    displayed: null,
    bearing: null,
    cameraBearing: null,
    approachLegs: null,
    lastFrame: null,
    settleUntil: 0,
    lastPuck: null,
    lastCam: null,
    settledFrames: 0,
    strayOffset: [0, 0],
    laneOffset: 0,
    displayedZoom: null,
    displayedPitch: null,
    approach: null,
    displayedPadding: null,
    paddingTarget: null,
    viewport: null,
  };
}

export function resetFrameStateForRoute(state: NavCameraFrameState, route: Route | null): void {
  if (route) {
    // The puck moves along the drawn line, which can be longer than the distance
    // the routing engine names.
    const cum = cumulativeDistances(route.geometry);
    state.line = { route, cum, lengthMeters: cum.at(-1) ?? 0 };
  } else state.line = null;
  state.displayed = null;
  state.strayOffset = [0, 0];
  state.bearing = null;
  state.cameraBearing = null;
  state.approachLegs = null;
  state.target = null;
  state.lastPuck = null;
  state.lastCam = null;
  state.displayedZoom = null;
  state.displayedPadding = null;
}

export function recordFixProgress(state: NavCameraFrameState, progress: NavProgress): void {
  const { strayed, snapped, alongMeters } = progress;
  // In degrees, the short way round where the date line lies between.
  const from = ([lng, lat]: LngLat): LngLat => [
    ((lng - snapped[0] + 540) % 360) - 180,
    lat - snapped[1],
  ];
  const strayOffset: LngLat = strayed ? from(strayed.coords) : [0, 0];
  const wasStrayed = state.target?.strayHeading !== undefined;
  state.target = {
    fixAlongMeters: alongMeters,
    // Beside the route the place on it does not move at the traveller's speed.
    speedMps: strayed ? 0 : progress.speedMps,
    fixAtMs: performance.now(),
    strayOffset,
    strayHeading: strayed?.heading,
  };
  if (state.displayed === null) {
    state.displayed = alongMeters;
    state.strayOffset = strayOffset;
    state.bearing = strayed?.heading ?? progress.bearing;
  } else if ((strayed || wasStrayed) && state.line) {
    // The nearest place on the route can be on quite another part of it, also
    // for someone who comes back to it. The puck glides on from where it is
    // drawn, not along the route to there.
    const { point } = positionAt(state.line.route.geometry, state.line.cum, state.displayed);
    const [lng, lat] = from(point);
    state.strayOffset = [state.strayOffset[0] + lng, state.strayOffset[1] + lat];
    state.displayed = alongMeters;
  }
}

export function seedFollowEntry(
  state: NavCameraFrameState,
  map: maplibregl.Map,
  mode: string,
  hasSurface: boolean,
  userZoomed: boolean,
  cameraFrame: (map: maplibregl.Map) => { padding: ResolvedPadding; viewport: CameraViewport },
  cameraPitch: (pitch: number) => number,
): maplibregl.EaseToOptions {
  const prog = useNavigationStore.getState().progress;
  if (prog && state.displayed === null) {
    state.displayed = prog.alongMeters;
    state.bearing = prog.bearing;
  }
  // Respect a user-chosen zoom on re-entry (recenter); otherwise establish the
  // default follow zoom.
  const enterZoom = userZoomed ? map.getZoom() : Math.max(map.getZoom(), NAV_ENTER_ZOOM);
  const enterFrame = cameraFrame(map);
  const enterPadding = enterFrame.padding;
  state.viewport = enterFrame.viewport;
  const enterPitch = cameraPitch(modePitch(mode, cameraProfile(mode, hasSurface)));
  // Seed the eased follow-zoom and padding so the per-frame loop continues
  // from here.
  state.displayedZoom = enterZoom;
  state.displayedPitch = enterPitch;
  state.displayedPadding = enterPadding;
  state.paddingTarget = enterPadding;
  state.settleUntil = performance.now() + SETTLE_MS;
  // Forget the published poses: a recenter or a mode change is a
  // discontinuity, and the first frame after the ease must draw it.
  state.lastPuck = null;
  state.lastCam = null;
  return {
    zoom: enterZoom,
    pitch: enterPitch,
    padding: enterPadding,
    duration: prefersReducedMotion() ? 0 : ENTER_EASE_MS,
  };
}

export function resetFrameStateOnInactive(state: NavCameraFrameState): void {
  state.markerMap = null;
  state.lastPuck = null;
  state.lastCam = null;
  state.displayedPadding = null;
  state.paddingTarget = null;
  state.displayedPitch = null;
  state.approach = null;
}
