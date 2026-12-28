import type { LngLat } from "@openmapx/core";
import {
  approachTargetZoom,
  junctionFitZoom,
  laneOffsetAt,
  lookAheadBearing,
  lookAheadMeters,
  maneuverArrowLine,
  maneuverArrowSpans,
  maneuverStartMeters,
  NAV_CAMERA_PROFILE,
  offsetLngLat,
  positionAt,
  speedZoom,
  stepDeadReckon,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { highlightLanePath, useNavigationSceneStore } from "@/integration-api/map/navigationScene";
import type { CameraViewport, ResolvedPadding } from "@/lib/cameraPadding";
import { prefersReducedMotion } from "@/lib/reducedMotion";
import {
  BEARING_TAU,
  cameraProfile,
  easeAngle,
  easePadding,
  isJunctionTurn,
  LANE_OFFSET_SNAP_M,
  LANE_OFFSET_TAU,
  looksAhead,
  MAX_LEAD,
  modePitch,
  PADDING_TAU,
  PITCH_TAU,
  POS_TAU,
  STRAY_FIT_MARGIN,
  ZOOM_TAU,
} from "./navCameraMath";
import {
  CAMERA_PITCH_SETTLED_DEG,
  CAMERA_ZOOM_SETTLED,
  type CameraPose,
  cameraPoseChanged,
  type PuckPose,
  puckPoseChanged,
  settleScalar,
  shouldKeepAnimating,
} from "./navCameraScheduler";
import type { NavCameraFrameState } from "./navCameraState";

interface StepNavCameraFrameParams {
  state: NavCameraFrameState;
  map: maplibregl.Map | null | undefined;
  marker: maplibregl.Marker | null;
  hasSurface: boolean;
  gestureState: {
    readonly userZoomed: boolean;
    readonly userCamActivityUntil: number;
    readonly userInteracting: boolean;
  };
  cameraFrame: (map: maplibregl.Map) => { padding: ResolvedPadding; viewport: CameraViewport };
  cameraPitch: (pitch: number) => number;
  publishCamera: (opts: maplibregl.JumpToOptions) => void;
}

/**
 * Advance one animation frame of the navigation puck and follow camera.
 * Returns true while the loop should schedule another frame, or false when the
 * pose has settled and the loop can sleep until the next input wakes it.
 */
export function stepNavCameraFrame({
  state,
  map,
  marker,
  hasSurface,
  gestureState,
  cameraFrame,
  cameraPitch,
  publishCamera,
}: StepNavCameraFrameParams): boolean {
  const now = performance.now();
  // Set by anything this frame actually sent to MapLibre. A frame that sends
  // nothing is a frame the user could not have seen.
  let published = false;
  // Set while the eased pitch or zoom is still short of its target.
  let easing = false;
  const line = state.line;
  const target = state.target;

  // Resolve and cache the padding target and its viewport (one measurement).
  const resolveFrameTarget = (currentMap: maplibregl.Map) => {
    const frame = cameraFrame(currentMap);
    state.paddingTarget = frame.padding;
    state.viewport = frame.viewport;
    return frame;
  };

  if (map && marker && line && target && state.displayed !== null) {
    // A marker lives on one map at a time, and MapLibre's addTo() removes
    // and rebinds the element and its listeners — so it runs on attachment
    // only. A new map invalidates both published poses.
    const attaching = state.markerMap !== map;
    if (attaching) {
      state.lastPuck = null;
      state.lastCam = null;
      // A different container, so its measurements are not this map's.
      state.paddingTarget = null;
    }

    const dt = state.lastFrame === null ? 0 : (now - state.lastFrame) / 1000;
    state.lastFrame = now;

    state.displayed = stepDeadReckon(
      state.displayed,
      {
        fixAlongMeters: target.fixAlongMeters,
        speedMps: target.speedMps,
        ageSeconds: (now - target.fixAtMs) / 1000,
      },
      dt,
      { tauSeconds: POS_TAU, maxLeadSeconds: MAX_LEAD, routeLengthMeters: line.lengthMeters },
    );

    const onRoute = positionAt(line.route.geometry, line.cum, state.displayed);
    const [lng, lat] = state.strayOffset;
    const strayAlpha = 1 - Math.exp(-Math.max(dt, 0) / POS_TAU);
    state.strayOffset = [
      lng + (target.strayOffset[0] - lng) * strayAlpha,
      lat + (target.strayOffset[1] - lat) * strayAlpha,
    ];
    const point: LngLat = [
      onRoute.point[0] + state.strayOffset[0],
      onRoute.point[1] + state.strayOffset[1],
    ];
    // The route says nothing about the direction of someone beside it.
    const strayed = target.strayHeading !== undefined;
    const bearing = strayed
      ? (target.strayHeading ?? state.bearing ?? onRoute.bearing)
      : onRoute.bearing;
    const bearingAlpha = 1 - Math.exp(-Math.max(dt, 0) / BEARING_TAU);
    state.bearing = easeAngle(state.bearing ?? bearing, bearing, bearingAlpha);
    const brg = state.bearing;
    const navState = useNavigationStore.getState();
    const turnApproach = state.approach;
    // Before a junction turn the camera keeps to the street and turns as the
    // puck crosses the junction: aiming into the new road early swings the
    // pitched camera behind the corner buildings, which then hide the puck.
    const limitAlong =
      turnApproach &&
      turnApproach.route === line.route &&
      isJunctionTurn(turnApproach.route.steps[turnApproach.maneuverIndex]?.maneuver)
        ? maneuverStartMeters(turnApproach.route, turnApproach.maneuverIndex)
        : undefined;
    const cameraTarget =
      !strayed && looksAhead(navState.mode)
        ? (lookAheadBearing(
            line.route.geometry,
            line.cum,
            state.displayed,
            lookAheadMeters(navState.progress?.speedMps ?? 0),
            limitAlong,
          ) ?? bearing)
        : bearing;
    state.cameraBearing = easeAngle(
      state.cameraBearing ?? cameraTarget,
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
    const laneTarget = lanePath && !strayed ? laneOffsetAt(state.displayed, lanePath) : 0;
    const laneAlpha = 1 - Math.exp(-Math.max(dt, 0) / LANE_OFFSET_TAU);
    let laneOffset = state.laneOffset + (laneTarget - state.laneOffset) * laneAlpha;
    if (Math.abs(laneTarget - laneOffset) < LANE_OFFSET_SNAP_M) laneOffset = laneTarget;
    state.laneOffset = laneOffset;
    const puckPoint = laneOffset !== 0 ? offsetLngLat(point, brg, laneOffset) : point;
    const puckPose: PuckPose = { lng: puckPoint[0], lat: puckPoint[1], bearing: brg };
    if (puckPoseChanged(state.lastPuck, puckPose)) {
      marker.setLngLat(puckPoint as LngLat).setRotation(brg);
      state.lastPuck = puckPose;
      published = true;
    }
    if (attaching) {
      marker.addTo(map);
      state.markerMap = map;
    }

    const camMode = useNavigationStore.getState().cameraMode;
    if (
      camMode !== "follow" ||
      now < state.settleUntil ||
      now < gestureState.userCamActivityUntil ||
      gestureState.userInteracting
    ) {
      // Released, still settling the enter-ease, or the user is actively
      // touching/panning/zooming: do NOT run jumpTo — it calls stop() and would
      // cancel the user's gesture or zoom animation. Re-center on a free frame.
      state.lastCam = null;
    } else {
      // Follow center + bearing. Auto-zoom toward the speed-derived target
      // (pushed in to frame the junction inside the maneuver approach
      // window), unless the user has taken zoom control — then leave zoom
      // untouched so navigation continues at their chosen zoom.
      const commandZoom = !gestureState.userZoomed;
      const approach = state.approach;
      const approaching = approach !== null;
      const speed = navState.progress?.speedMps ?? 0;
      const profileName = cameraProfile(navState.mode, hasSurface);
      const profile = NAV_CAMERA_PROFILE[profileName];
      // North-up keeps the map oriented north (the puck still rotates to the
      // travel bearing); the default course-up rotates the map to it.
      const cameraBearing = useSettingsStore.getState().mapNorthUp ? 0 : state.cameraBearing;
      let zoom = map.getZoom();
      if (commandZoom) {
        const base = state.displayedZoom ?? zoom;
        const zAlpha = 1 - Math.exp(-Math.max(dt, 0) / ZOOM_TAU);
        const plain = speedZoom(speed, profileName);
        const fitZoom = (legs: LngLat[], pitch: number, maxZoom: number) => {
          const frame = state.paddingTarget
            ? { padding: state.paddingTarget, viewport: state.viewport }
            : resolveFrameTarget(map);
          return frame.viewport
            ? junctionFitZoom({
                legs,
                center: point,
                bearing: cameraBearing,
                pitch: state.displayedPitch ?? cameraPitch(pitch),
                viewport: frame.viewport,
                padding: state.displayedPadding ?? frame.padding,
                maxZoom,
              })
            : plain;
        };
        let zoomTarget = plain;
        if (strayed) {
          // Whoever left the route sees the way back to it: its nearest place
          // stays in view, a little inside the edge.
          const [lng, lat] = state.strayOffset;
          const behindRoute: LngLat = [
            onRoute.point[0] - lng * STRAY_FIT_MARGIN,
            onRoute.point[1] - lat * STRAY_FIT_MARGIN,
          ];
          zoomTarget = fitZoom([behindRoute], modePitch(navState.mode, profileName), plain);
        } else if (approach) {
          let cached = state.approachLegs;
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
            state.approachLegs = cached;
          }
          const fit = cached.legs
            ? fitZoom(cached.legs, profile.approachPitch, profile.approachZoomCap)
            : plain;
          zoomTarget = approachTargetZoom(plain, fit, profile.approachZoomCap);
        }
        state.displayedZoom = settleScalar(
          base + (zoomTarget - base) * zAlpha,
          zoomTarget,
          CAMERA_ZOOM_SETTLED,
        );
        zoom = state.displayedZoom;
        if (zoom !== zoomTarget) easing = true;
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
      const pitchBase = state.displayedPitch ?? pitchTarget;
      state.displayedPitch = settleScalar(
        pitchBase + (pitchTarget - pitchBase) * tAlpha,
        pitchTarget,
        CAMERA_PITCH_SETTLED_DEG,
      );
      if (state.displayedPitch !== pitchTarget) easing = true;
      // The follow loop owns padding for as long as it owns the camera, so
      // the sync component stays out and the two can't ease against each
      // other.
      const targetPadding = state.paddingTarget ?? resolveFrameTarget(map).padding;
      const pAlpha = 1 - Math.exp(-Math.max(dt, 0) / PADDING_TAU);
      const padding = easePadding(
        state.displayedPadding ?? map.getPadding(),
        targetPadding,
        pAlpha,
      );
      state.displayedPadding = padding;
      const camPose: CameraPose = {
        lng: point[0],
        lat: point[1],
        bearing: cameraBearing,
        zoom,
        pitch: state.displayedPitch,
        padding,
      };
      if (cameraPoseChanged(state.lastCam, camPose, commandZoom)) {
        const camOpts: maplibregl.JumpToOptions = {
          center: point as LngLat,
          bearing: cameraBearing,
          pitch: state.displayedPitch,
          padding,
        };
        if (commandZoom) camOpts.zoom = zoom;
        publishCamera(camOpts);
        state.lastCam = camPose;
        published = true;
      }
    }
  }

  state.settledFrames = published ? 0 : state.settledFrames + 1;
  // The enter-follow ease and the post-gesture grace window both end in a
  // camera hand-back that no input would otherwise announce, so the loop
  // runs through them whatever the pose is doing.
  const holdUntilMs = Math.max(state.settleUntil, gestureState.userCamActivityUntil);
  if (
    shouldKeepAnimating({
      publishedThisFrame: published,
      easing,
      settledFrames: state.settledFrames,
      holdUntilMs,
      nowMs: now,
    })
  ) {
    return true;
  }

  // Going to sleep: drop the frame timestamp, or the first frame after the
  // wake would integrate a dt spanning the whole idle period and jump the
  // dead-reckoned pose forward. That first frame therefore runs at dt = 0
  // and cannot move anything, so the settled count starts over too —
  // otherwise the wake frame would immediately put the loop back to sleep.
  state.lastFrame = null;
  state.settledFrames = 0;
  return false;
}
