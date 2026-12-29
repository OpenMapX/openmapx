import type { LngLat } from "../types/geometry";
import { bearingBetween } from "./bearing";
import { distanceAtVertex, positionAt } from "./deadReckon";

/**
 * Pure follow-camera framing for turn-by-turn navigation (immersive navigation
 * spec §6): where the camera looks, how close it sits at a given speed, and the
 * zoom at which an upcoming junction fits on screen. Map-free and unit-tested;
 * `useNavCamera` applies the results through its filters.
 */

export type NavCameraProfileName = "2d" | "3d";

export interface NavCameraProfile {
  drivingPitch: number;
  approachPitch: number;
  approachZoomCap: number;
  maxPitch: number;
}

/** The 2D values are today's; the 3D values apply only while 3D navigation is active. */
export const NAV_CAMERA_PROFILE: Readonly<Record<NavCameraProfileName, NavCameraProfile>> = {
  "2d": { drivingPitch: 55, approachPitch: 60, approachZoomCap: 17.5, maxPitch: 60 },
  "3d": { drivingPitch: 62, approachPitch: 68, approachZoomCap: 18, maxPitch: 70 },
};

const LOOK_AHEAD_SECONDS = 3;
const LOOK_AHEAD_MIN_M = 25;
const LOOK_AHEAD_MAX_M = 150;
const LOOK_AHEAD_END_M = 5;
const LOOK_AHEAD_LIMIT_MIN_M = 2;

/** How far along the route the camera aims: three seconds of travel, 25–150 m. */
export function lookAheadMeters(speedMps: number): number {
  const speed = Math.max(speedMps, 0);
  return Math.min(Math.max(speed * LOOK_AHEAD_SECONDS, LOOK_AHEAD_MIN_M), LOOK_AHEAD_MAX_M);
}

/**
 * Bearing from the route position at `alongMeters` to the point `aheadMeters`
 * further along the route, so the camera turns into a bend before the puck
 * does. Past the end of the route it aims at the final point; on the last 5 m
 * it returns null and the caller keeps the local bearing.
 *
 * `limitAlong` stops the target there when it lies ahead: before a junction
 * turn the camera keeps to the street, where buildings do not stand between it
 * and the puck, and turns as the puck crosses the junction. Within 2 m of the
 * limit there is nothing to aim at and it returns null.
 */
export function lookAheadBearing(
  geometry: LngLat[],
  cum: number[],
  alongMeters: number,
  aheadMeters: number,
  limitAlong?: number,
): number | null {
  if (geometry.length < 2) return null;
  const total = distanceAtVertex(cum, geometry.length - 1);
  const along = Math.min(Math.max(alongMeters, 0), total);
  if (total - along < LOOK_AHEAD_END_M) return null;
  let target = Math.min(along + Math.max(aheadMeters, 0), total);
  if (limitAlong !== undefined && limitAlong > along) {
    if (limitAlong - along < LOOK_AHEAD_LIMIT_MIN_M) return null;
    target = Math.min(target, limitAlong);
  }
  const from = positionAt(geometry, cum, along).point;
  const to = positionAt(geometry, cum, target).point;
  return bearingBetween(from, to);
}

/** Today's 2D curve (z17 standing still → z14 at motorway speed) and the closer 3D curve. */
export function speedZoom(speedMps: number, profile: NavCameraProfileName): number {
  const v = Math.max(speedMps, 0) / 33;
  if (profile === "3d") return Math.min(17.8, Math.max(15, 17.8 - v * 2.8));
  return Math.min(17, Math.max(14, 17 - v * 3));
}

/** Framing only ever pushes in from the speed zoom, and never past the cap. */
export function approachTargetZoom(speedZoomValue: number, fitZoom: number, cap: number): number {
  return Math.min(cap, Math.max(speedZoomValue, fitZoom));
}

export interface JunctionFitInput {
  legs: LngLat[];
  center: LngLat;
  bearing: number;
  pitch: number;
  viewport: { width: number; height: number };
  padding: { top: number; bottom: number; left: number; right: number };
  maxZoom: number;
  tileSize?: number;
}

/** MapLibre's vertical field of view. */
const FOV_RAD = 0.6435011087932844;
const TAN_HALF_FOV = Math.tan(FOV_RAD / 2);
const FIT_STEP = 0.05;
const FOUR_PI = 4 * Math.PI;

let scratchDx = new Float64Array(256);
let scratchDy = new Float64Array(256);

function ensureScratchCapacity(count: number): void {
  if (count <= scratchDx.length) return;
  let next = scratchDx.length;
  while (next < count) next *= 2;
  scratchDx = new Float64Array(next);
  scratchDy = new Float64Array(next);
}

function mercatorY(lat: number): number {
  const clamped = Math.max(Math.min(lat, 85.0511), -85.0511);
  const s = Math.sin((clamped * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / FOUR_PI;
}

/**
 * The largest zoom <= `maxZoom` at which every leg point lies inside the padded
 * viewport. The answer is at most 0.05 below the exact fit and never above it.
 */
export function junctionFitZoom(input: JunctionFitInput): number {
  const { legs, viewport, padding } = input;
  const count = legs.length;
  const maxSteps = Math.ceil(input.maxZoom / FIT_STEP);
  if (count === 0) return input.maxZoom;

  ensureScratchCapacity(count);
  const cx = (input.center[0] + 180) / 360;
  const cy = mercatorY(input.center[1]);
  const bearing = (input.bearing * Math.PI) / 180;
  const pitch = (input.pitch * Math.PI) / 180;
  const distance = viewport.height / 2 / TAN_HALF_FOV;
  const screenCx = padding.left + (viewport.width - padding.left - padding.right) / 2;
  const screenCy = padding.top + (viewport.height - padding.top - padding.bottom) / 2;
  const minX = padding.left - 1e-6;
  const maxX = viewport.width - padding.right + 1e-6;
  const minY = padding.top - 1e-6;
  const maxY = viewport.height - padding.bottom + 1e-6;
  const cosB = Math.cos(bearing);
  const sinB = Math.sin(bearing);
  const sinP = Math.sin(pitch);
  const cosP = Math.cos(pitch);
  const tileSize = input.tileSize ?? 512;

  const hxMax = maxX - screenCx;
  const hxMin = screenCx - minX;
  const hyMin = screenCy - minY;
  const hyMax = maxY - screenCy;
  const monotoneSafe =
    maxSteps > 0 &&
    distance > 1e-6 &&
    hxMax >= 0 &&
    hxMin >= 0 &&
    hyMin >= 0 &&
    hyMax >= 0 &&
    Number.isFinite(cx) &&
    Number.isFinite(cy) &&
    Number.isFinite(cosB) &&
    Number.isFinite(sinB) &&
    Number.isFinite(sinP) &&
    Number.isFinite(cosP) &&
    tileSize > 0 &&
    Number.isFinite(tileSize);

  let maxW = Number.POSITIVE_INFINITY;
  let bindingIndex = 0;
  const topSlope = cosP * distance - hyMin * sinP;
  const botSlope = -cosP * distance - hyMax * sinP;

  for (let i = 0; i < count; i++) {
    const leg = legs[i] as LngLat;
    const dx0 = (leg[0] + 180) / 360 - cx;
    const dy0 = mercatorY(leg[1]) - cy;
    scratchDx[i] = dx0;
    scratchDy[i] = dy0;
    if (monotoneSafe) {
      const u = dx0 * cosB + dy0 * sinB;
      const v = dx0 * sinB - dy0 * cosB;
      let bound = Number.POSITIVE_INFINITY;
      const vSinP = v * sinP;
      if (vSinP < 0) {
        const w = (distance - 1e-6) / -vSinP;
        if (w < bound) bound = w;
      }
      const cRight = u * distance - hxMax * vSinP;
      if (cRight > 0) {
        const w = (hxMax * distance) / cRight;
        if (w < bound) bound = w;
      }
      const cLeft = -u * distance - hxMin * vSinP;
      if (cLeft > 0) {
        const w = (hxMin * distance) / cLeft;
        if (w < bound) bound = w;
      }
      const cTop = v * topSlope;
      if (cTop > 0) {
        const w = (hyMin * distance) / cTop;
        if (w < bound) bound = w;
      }
      const cBot = v * botSlope;
      if (cBot > 0) {
        const w = (hyMax * distance) / cBot;
        if (w < bound) bound = w;
      }
      if (bound < maxW) {
        maxW = bound;
        bindingIndex = i;
      }
    }
  }

  const pointFits = (idx: number, worldSize: number): boolean => {
    const dx = (scratchDx[idx] as number) * worldSize;
    const dy = (scratchDy[idx] as number) * worldSize;
    // Rotate so the camera bearing points up the screen.
    const x = dx * cosB + dy * sinB;
    const y = -dx * sinB + dy * cosB;
    const ahead = -y;
    const depth = distance + ahead * sinP;
    if (depth <= 1e-6) return false;
    const scale = distance / depth;
    const sx = screenCx + x * scale;
    const sy = screenCy - ahead * cosP * scale;
    if (sx < minX || sx > maxX) return false;
    if (sy < minY || sy > maxY) return false;
    return true;
  };

  const fitsAtStep = (step: number): boolean => {
    const worldSize = tileSize * 2 ** (input.maxZoom - step * FIT_STEP);
    if (!pointFits(bindingIndex, worldSize)) return false;
    for (let i = 0; i < count; i++) {
      if (i !== bindingIndex && !pointFits(i, worldSize)) return false;
    }
    return true;
  };

  const zoomAt = (step: number) => input.maxZoom - step * FIT_STEP;

  if (monotoneSafe) {
    let candidate: number;
    if (maxW === Number.POSITIVE_INFINITY) {
      candidate = 0;
    } else if (maxW <= 0) {
      candidate = maxSteps;
    } else {
      const approxZoom = Math.log2(maxW / tileSize);
      const rawStep = Math.ceil((input.maxZoom - approxZoom) / FIT_STEP);
      candidate = rawStep <= 0 ? 0 : rawStep >= maxSteps ? maxSteps : rawStep;
    }

    if (candidate === 0) {
      if (fitsAtStep(0)) return zoomAt(0);
    } else if (candidate === maxSteps) {
      if (!fitsAtStep(maxSteps - 1)) return zoomAt(maxSteps);
    } else if (fitsAtStep(candidate)) {
      if (!fitsAtStep(candidate - 1)) return zoomAt(candidate);
      if (candidate - 1 === 0 || !fitsAtStep(candidate - 2)) return zoomAt(candidate - 1);
    } else if (candidate + 1 === maxSteps || fitsAtStep(candidate + 1)) {
      return zoomAt(candidate + 1);
    }
  }

  // Exact binary search fallback for degenerate viewports or boundary rounding.
  let steps = 0;
  let fits = maxSteps;
  while (steps < fits) {
    const middle = Math.floor((steps + fits) / 2);
    if (fitsAtStep(middle)) fits = middle;
    else steps = middle + 1;
  }
  return zoomAt(steps);
}
