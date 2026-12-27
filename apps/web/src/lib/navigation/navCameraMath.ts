import { NAV_CAMERA_PROFILE, type NavCameraProfileName } from "@openmapx/core";
import { COAST_START_DELAY_MS } from "@openmapx/core/navigation";
import type * as maplibregl from "maplibre-gl";
import { useNavigationSceneStore } from "@/integration-api/map/navigationScene";
import type { ResolvedPadding } from "@/lib/cameraPadding";
import { CAMERA_PADDING_EPSILON, SETTLED_FRAMES_BEFORE_SLEEP } from "./navCameraScheduler";

const PITCH: Record<string, number> = {
  driving: 55,
  cycling: 35,
  walking: 0,
  transit: 0,
  flying: 0,
};

// Zoom applied when (re)entering follow mode; afterwards the user's zoom is kept.
export const NAV_ENTER_ZOOM = 16;

// Establish zoom/pitch on enter; the per-frame loop holds off the camera until
// this short tilt-in settles so it doesn't cancel the easeTo.
export const ENTER_EASE_MS = 350;
export const SETTLE_MS = ENTER_EASE_MS + 20;

// First-order filter constants (seconds): position chase, forward-prediction
// cap, and a slightly snappier bearing so turns track without spinning. The
// prediction runs until the engine starts coasting through a fix gap, so the
// puck does not stand still in between.
export const POS_TAU = 0.45;
export const MAX_LEAD = COAST_START_DELAY_MS / 1000;
export const BEARING_TAU = 0.35;

/** Time constant (s) of the puck sliding into or out of a highlighted lane. */
export const LANE_OFFSET_TAU = 0.4;

/** Closer than this (m) the puck snaps onto the lane offset it is easing toward. */
export const LANE_OFFSET_SNAP_M = 0.02;

/** How much farther than the nearest place on the route the view reaches off the route. */
export const STRAY_FIT_MARGIN = 0.25;

// Auto-zoom eases gently toward a speed-derived zoom — until the user takes
// zoom control. While a user camera gesture is in flight the follow loop is
// suspended (it must not run jumpTo, which calls stop() and would cancel the
// gesture) until this long after the last user camera event.
export const ZOOM_TAU = 1.6;

// Chrome that moves under the map retargets the padding; the camera follows it
// briskly enough to look attached to the chrome rather than to lag behind it.
export const PADDING_TAU = 0.2;
export const USER_CAM_SUSPEND_MS = 350;

// Approach tilt: inside the maneuver approach window the follow camera leans
// toward the road ahead and closes in until the maneuver's way in and way out
// both fit on screen, so the maneuver reads as a place. Restored to the mode
// pitch once the maneuver is passed. 60° is MapLibre's default `maxPitch`;
// anything steeper is clamped by the map.
// 3D navigation (spec §6.3) swaps in a steeper, closer profile: 62°/68° pitch,
// a closer speed zoom and an approach cap of z18. A car surface stays 2D.
export const PITCH_TAU = 1.0;

export type CameraActivityEvent = maplibregl.MapMovementEvent | maplibregl.MapWheelEvent;

export function isProgrammaticCameraEvent(event: CameraActivityEvent): boolean {
  // MapLibre merges the `eventData` argument from jumpTo/easeTo onto emitted
  // events at runtime, but intentionally does not include application-owned
  // fields in its event types.
  return "programmatic" in event && event.programmatic === true;
}

// A bold navigation chevron, seated in a white disc, pointing "up" (north) at
// rotation 0. Created with rotationAlignment: "map" and rotated by the travel
// bearing, so it points along the direction of travel and turns with the map
// (course-up).
export const PUCK_PX = 48;
export const CHEVRON_SVG = `<svg width="${PUCK_PX}" height="${PUCK_PX}" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg">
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
export function easePadding(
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
export function easeAngle(current: number, target: number, alpha: number): number {
  const diff = ((target - current + 540) % 360) - 180;
  return (current + diff * alpha + 360) % 360;
}

/** Modes whose follow camera aims along the route ahead instead of at the local segment. */
export function looksAhead(mode: string): boolean {
  return mode === "driving" || mode === "motorcycle";
}

const JUNCTION_TURN_TYPES = new Set(["turn", "end of road"]);
const JUNCTION_TURN_MODIFIERS = new Set(["left", "right", "sharp left", "sharp right"]);

/** A turn at a junction, not a fork or a slight bend the road itself makes. */
export function isJunctionTurn(maneuver: { type: string; modifier?: string } | undefined): boolean {
  if (!maneuver?.modifier || !JUNCTION_TURN_TYPES.has(maneuver.type)) return false;
  return JUNCTION_TURN_MODIFIERS.has(maneuver.modifier.toLowerCase().replace(/[-_]/g, " "));
}

/** The 3D profile while 3D navigation is active on this (non-car) map, else today's 2D one. */
export function cameraProfile(mode: string, hasSurface: boolean): NavCameraProfileName {
  return !hasSurface && looksAhead(mode) && useNavigationSceneStore.getState().active ? "3d" : "2d";
}

/** The follow pitch for a mode: the 3D driving pitch, or today's per-mode 2D pitch. */
export function modePitch(mode: string, profile: NavCameraProfileName): number {
  return profile === "3d" ? NAV_CAMERA_PROFILE["3d"].drivingPitch : (PITCH[mode] ?? 0);
}
