import { useNavigationStore } from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { type RefObject, useRef } from "react";
import { type MapStyleTarget, useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import {
  type CameraActivityEvent,
  isProgrammaticCameraEvent,
  USER_CAM_SUSPEND_MS,
} from "./navCameraMath";

interface NavCameraGestureState {
  // Whether the user has taken manual zoom control (then the loop follows at
  // their zoom instead of auto-zooming).
  userZoomed: boolean;
  // Time until which a recent user camera gesture suspends the follow loop.
  userCamActivityUntil: number;
  // True while a finger/mouse button is down on the map. The follow loop yields
  // for the whole interaction so its per-frame jumpTo can't reset MapLibre's
  // in-progress gesture before it crosses the pan/zoom threshold — the reason a
  // pinch or drag wouldn't take hold while the puck (and camera) were moving.
  userInteracting: boolean;
}

export function createNavCameraGestureState(): NavCameraGestureState {
  return {
    userZoomed: false,
    userCamActivityUntil: 0,
    userInteracting: false,
  };
}

export function resetNavCameraGestureState(state: NavCameraGestureState): void {
  state.userZoomed = false;
  state.userCamActivityUntil = 0;
  state.userInteracting = false;
}

/**
 * Honour user camera gestures during navigation. A pan/rotate/pitch releases
 * follow (the recenter control resumes it); a zoom keeps following but hands
 * zoom control to the user. While any gesture is in flight the follow loop is
 * suspended so it can't fight it. Our own programmatic moves pass
 * `{ programmatic: true }` and are ignored. `styleVersion` announces a
 * replacement map, which the listeners must move to.
 */
export function useNavCameraGestures({
  mapTarget,
  active,
  gestureStateRef,
  requestFrame,
}: {
  mapTarget: MapStyleTarget;
  active: boolean;
  gestureStateRef: RefObject<NavCameraGestureState>;
  requestFrame: () => void;
}): void {
  // The map the gesture listeners are on: a pointer held down on a map being
  // left cannot be released on its replacement, but a style reload keeps it.
  const gestureMapRef = useRef<maplibregl.Map | null>(null);

  useMapStyleEffect(
    mapTarget,
    (map) => {
      const gesture = gestureStateRef.current;
      if (gestureMapRef.current !== map) {
        gestureMapRef.current = map;
        gesture.userInteracting = false;
      }
      const suspend = () => {
        gesture.userCamActivityUntil = performance.now() + USER_CAM_SUSPEND_MS;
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
        gesture.userZoomed = true;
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
        gesture.userInteracting = true;
        suspend();
      };
      const releasePointer = () => {
        if (!gesture.userInteracting) return;
        gesture.userInteracting = false;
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
    },
    { enabled: active, requireMapReady: false },
  );
}
