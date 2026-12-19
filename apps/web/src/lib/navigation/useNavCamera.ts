import { NAV_CAMERA_PROFILE, useNavigationStore, useSettingsStore } from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { useCallback, useEffect, useRef } from "react";
import { useMapOptional } from "@/integration-api/map/MapContext";
import { useNavigationSceneStore } from "@/integration-api/map/navigationScene";
import {
  getCameraFrameTarget,
  measureCameraViewport,
  type ResolvedPadding,
  subscribeCameraPaddingTarget,
} from "@/lib/cameraPadding";
import { navCameraApproach } from "./navCameraApproach";
import { stepNavCameraFrame } from "./navCameraFrame";
import { CHEVRON_SVG, cameraProfile, PUCK_PX } from "./navCameraMath";
import {
  createNavCameraFrameState,
  recordFixProgress,
  resetFrameStateForRoute,
  resetFrameStateOnInactive,
  seedFollowEntry,
} from "./navCameraState";
import {
  createNavCameraGestureState,
  resetNavCameraGestureState,
  useNavCameraGestures,
} from "./useNavCameraGestures";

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
    const currentSurface = surfaceRef.current;
    const profile = cameraProfile(useNavigationStore.getState().mode, Boolean(currentSurface));
    return Math.min(pitch, currentSurface?.maxPitch ?? NAV_CAMERA_PROFILE[profile].maxPitch);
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
  const frameStateRef = useRef(createNavCameraFrameState());
  const gestureStateRef = useRef(createNavCameraGestureState());
  // The single outstanding animation frame and the frame body it should run.
  const rafRef = useRef(0);
  const runFrameRef = useRef<(() => void) | null>(null);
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
      frameStateRef.current.markerMap = null;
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
    resetFrameStateForRoute(frameStateRef.current, route);
    requestFrame();
  }, [route, requestFrame]);

  // Record each new fix as the dead-reckoning target, stamped with its arrival
  // time so the loop can predict forward from it.
  useEffect(() => {
    if (!progress) return;
    recordFixProgress(frameStateRef.current, progress);
    requestFrame();
  }, [progress, requestFrame]);

  // Hold approach emphasis for this maneuver through speed/GPS jitter, releasing
  // it on a new maneuver/route or a meaningful retreat. The frame loop reads it
  // imperatively; the gate only runs when a fix or route/mode changes.
  useEffect(() => {
    frameStateRef.current.approach = navCameraApproach(
      frameStateRef.current.approach,
      route,
      mode,
      progress,
    );
    requestFrame();
  }, [requestFrame, route, mode, progress]);

  useEffect(() => {
    void surface;
    frameStateRef.current.paddingTarget = null;
    requestFrame();
  }, [surface, requestFrame]);

  // (Re)entering follow: establish zoom + pitch with a short ease, then let the
  // per-frame loop take over centre/bearing once it settles.
  const enterFollow = useCallback(
    (map: maplibregl.Map) => {
      followMapRef.current = map;
      const easeOptions = seedFollowEntry(
        frameStateRef.current,
        map,
        mode,
        Boolean(surfaceRef.current),
        gestureStateRef.current.userZoomed,
        cameraFrame,
        cameraPitch,
      );
      map.easeTo(easeOptions, { programmatic: true });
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
      frameStateRef.current.paddingTarget = null;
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
      frameStateRef.current.lastFrame = null;
      frameStateRef.current.settledFrames = 0;
      return;
    }
    const runFrame = () => {
      const map = mapRef?.current;
      const keepAnimating = stepNavCameraFrame({
        state: frameStateRef.current,
        map,
        marker: markerRef.current,
        hasSurface: Boolean(surfaceRef.current),
        gestureState: gestureStateRef.current,
        cameraFrame,
        cameraPitch,
        publishCamera: (opts) => {
          map?.jumpTo(opts, { programmatic: true });
        },
      });
      if (keepAnimating) requestFrame();
    };

    runFrameRef.current = runFrame;
    requestFrame();
    return () => {
      runFrameRef.current = null;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      frameStateRef.current.lastFrame = null;
      frameStateRef.current.settledFrames = 0;
      frameStateRef.current.laneOffset = 0;
    };
  }, [active, mapRef, requestFrame, cameraFrame, cameraPitch]);

  // Hide the puck when not actively navigating, and clear user-control state so
  // the next trip starts in auto-follow. The padding is left where it is: the
  // sync component reconciles it against whatever chrome is now on screen.
  useEffect(() => {
    if (!active) {
      markerRef.current?.remove();
      resetFrameStateOnInactive(frameStateRef.current);
      resetNavCameraGestureState(gestureStateRef.current);
    }
  }, [active]);

  useNavCameraGestures({
    mapRef,
    active,
    styleVersion,
    gestureStateRef,
    requestFrame,
  });
}
