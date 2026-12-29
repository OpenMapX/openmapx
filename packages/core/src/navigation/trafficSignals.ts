import type { LngLat } from "../types/geometry";
import type { MatchResult } from "../types/routing";
import { cumulativeDistances, distanceAtVertex } from "./deadReckon";

/**
 * Dedup key for a traffic-signal coordinate, rounded to ~1m (5 decimal places).
 * Overlapping map-match windows snap the same shared node to marginally
 * different floats, so an exact-float key would draw two icons at one signal;
 * rounding merges them while keeping genuinely-distinct signals (tens of metres
 * apart) separate.
 */
export function signalCoordKey(coord: LngLat): string {
  return `${coord[0].toFixed(5)},${coord[1].toFixed(5)}`;
}

/**
 * Pull traffic-signal coordinates out of a Valhalla map-match result. A signal
 * is an edge whose END node is flagged `endNodeTrafficSignal`; its position is
 * the matched-shape point at `endShapeIndex`. Coordinates are deduped because
 * consecutive edges can share the same end node.
 */
export function extractTrafficSignals(match: MatchResult): LngLat[] {
  const out: LngLat[] = [];
  const seen = new Set<string>();
  for (const edge of match.edges ?? []) {
    if (!edge.endNodeTrafficSignal) continue;
    const coord = match.geometry[edge.endShapeIndex];
    if (!coord) continue;
    const key = signalCoordKey(coord);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push([coord[0], coord[1]]);
  }
  return out;
}

/** A signal further than this from the route is on another road. */
const SIGNAL_ON_ROUTE_M = 15;
const METRES_PER_DEG_LAT = 111_320;
const SIGNAL_GRID_THRESHOLD = 256;
/** ~22.2 m latitude cell > SIGNAL_ON_ROUTE_M (15 m), so ±1 lat cell covers all matches. */
const SIGNAL_CELL_DEG = 0.0002;
const SIGNAL_MAX_LAT = 85;
const SIGNAL_MAX_LNG = 179.9;
const SIGNAL_MAX_FINITE_COORD = 1e6;
const SIGNAL_MAX_CELLS_PER_SEGMENT = 64;
const SIGNAL_MAX_LNG_RANGE = 16;
const SIGNAL_KEY_OFFSET = 1_000_000;
const SIGNAL_KEY_STRIDE = 2_000_000;
const SIGNAL_PAD_EPS_DEG = 1e-9;
const SIGNAL_DIST_SQ_EPS = 1e-12;
const SIGNAL_REACH_EPS_M = 1e-6;

function packSignalCellKey(cx: number, cy: number): number {
  return (cx + SIGNAL_KEY_OFFSET) * SIGNAL_KEY_STRIDE + (cy + SIGNAL_KEY_OFFSET);
}

/**
 * Scalar linear scan for a single signal over segments `[start, last)`.
 * Preserves exact baseline tie-breaking (earlier segment wins on exact ties)
 * and NaN/non-finite behavior without per-segment tuple allocations.
 */
function projectSignalLinear(
  sigLng: number,
  sigLat: number,
  geometry: LngLat[],
  cum: number[],
  start: number,
  last: number,
): number | null {
  const metresPerDegLon = METRES_PER_DEG_LAT * Math.cos((sigLat * Math.PI) / 180);
  const finiteSignal =
    Number.isFinite(sigLng) && Number.isFinite(sigLat) && Number.isFinite(metresPerDegLon);
  let hasBest = false;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestLimit = SIGNAL_ON_ROUTE_M;
  let bestLimitSq =
    SIGNAL_ON_ROUTE_M * SIGNAL_ON_ROUTE_M * (1 + SIGNAL_DIST_SQ_EPS) + SIGNAL_DIST_SQ_EPS;
  let bestSegIndex = -1;
  let bestT = 0;

  for (let i = start; i < last; i++) {
    const a = geometry[i];
    const b = geometry[i + 1];
    if (!a || !b) continue;
    const ax = (a[0] - sigLng) * metresPerDegLon;
    const ay = (a[1] - sigLat) * METRES_PER_DEG_LAT;
    const bx = (b[0] - sigLng) * metresPerDegLon;
    const by = (b[1] - sigLat) * METRES_PER_DEG_LAT;
    if (
      finiteSignal &&
      Number.isFinite(ax) &&
      Number.isFinite(ay) &&
      Number.isFinite(bx) &&
      Number.isFinite(by) &&
      Number.isFinite(bestLimit)
    ) {
      const reach = bestLimit + SIGNAL_REACH_EPS_M;
      if (
        (ay > reach && by > reach) ||
        (ay < -reach && by < -reach) ||
        (ax > reach && bx > reach) ||
        (ax < -reach && bx < -reach)
      ) {
        continue;
      }
    }
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq));
    const px = ax + t * dx;
    const py = ay + t * dy;
    if (Number.isFinite(bestLimit)) {
      const distSq = px * px + py * py;
      if (distSq > bestLimitSq) continue;
    }
    const distance = Math.hypot(px, py);
    if (hasBest && distance >= bestDist) continue;
    hasBest = true;
    bestDist = distance;
    bestSegIndex = i;
    bestT = t;
    if (Number.isNaN(distance)) {
      bestLimit = Number.NaN;
    } else {
      const nextLimit = Math.min(distance, SIGNAL_ON_ROUTE_M);
      if (!Number.isFinite(bestLimit) || nextLimit < bestLimit) {
        bestLimit = nextLimit;
        bestLimitSq = nextLimit * nextLimit * (1 + SIGNAL_DIST_SQ_EPS) + SIGNAL_DIST_SQ_EPS;
      }
    }
  }

  if (!hasBest || !(bestDist <= SIGNAL_ON_ROUTE_M)) return null;
  const segStart = distanceAtVertex(cum, bestSegIndex);
  return segStart + bestT * (distanceAtVertex(cum, bestSegIndex + 1) - segStart);
}

/**
 * Along-route distances of the signals one match window found, for voice
 * references ("At the second traffic light"). Each signal is projected onto the
 * nearest route segment between vertices `fromIndex` and `toIndex` and dropped
 * when more than 15 m off. Sorted in route order.
 */
export function signalAlongDistances(
  signals: LngLat[],
  geometry: LngLat[],
  cum: number[],
  fromIndex: number,
  toIndex: number,
): number[] {
  const start = Math.max(0, fromIndex);
  const last = Math.min(toIndex, geometry.length - 1);
  if (signals.length === 0 || !(last > start)) return [];

  const segCount = last - start;
  const along: number[] = [];

  if (
    !Number.isInteger(start) ||
    !Number.isInteger(last) ||
    signals.length * segCount <= SIGNAL_GRID_THRESHOLD
  ) {
    for (const signal of signals) {
      const projected = projectSignalLinear(signal[0], signal[1], geometry, cum, start, last);
      if (projected !== null) along.push(projected);
    }
    return along.sort((x, y) => x - y);
  }

  const cells = new Map<number, number[]>();
  const overflowSegments: number[] = [];
  let hasUnsafeSegment = false;

  for (let i = start; i < last; i++) {
    const a = geometry[i];
    const b = geometry[i + 1];
    if (!a || !b) continue;
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    if (
      !Number.isFinite(ax) ||
      !Number.isFinite(ay) ||
      !Number.isFinite(bx) ||
      !Number.isFinite(by) ||
      Math.abs(ax) > SIGNAL_MAX_FINITE_COORD ||
      Math.abs(ay) > SIGNAL_MAX_FINITE_COORD ||
      Math.abs(bx) > SIGNAL_MAX_FINITE_COORD ||
      Math.abs(by) > SIGNAL_MAX_FINITE_COORD
    ) {
      hasUnsafeSegment = true;
      break;
    }
    if (
      Math.abs(ay) > SIGNAL_MAX_LAT ||
      Math.abs(by) > SIGNAL_MAX_LAT ||
      Math.abs(ax) > SIGNAL_MAX_LNG ||
      Math.abs(bx) > SIGNAL_MAX_LNG
    ) {
      overflowSegments.push(i);
      continue;
    }
    const minCx = Math.floor(Math.min(ax, bx) / SIGNAL_CELL_DEG);
    const maxCx = Math.floor(Math.max(ax, bx) / SIGNAL_CELL_DEG);
    const minCy = Math.floor(Math.min(ay, by) / SIGNAL_CELL_DEG);
    const maxCy = Math.floor(Math.max(ay, by) / SIGNAL_CELL_DEG);
    const span = (maxCx - minCx + 1) * (maxCy - minCy + 1);
    if (span > SIGNAL_MAX_CELLS_PER_SEGMENT) {
      overflowSegments.push(i);
      continue;
    }
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = packSignalCellKey(cx, cy);
        const bucket = cells.get(key);
        if (bucket) bucket.push(i);
        else cells.set(key, [i]);
      }
    }
  }

  if (hasUnsafeSegment) {
    for (const signal of signals) {
      const projected = projectSignalLinear(signal[0], signal[1], geometry, cum, start, last);
      if (projected !== null) along.push(projected);
    }
    return along.sort((x, y) => x - y);
  }

  const seenStamp = new Int32Array(segCount);
  let stamp = 0;
  const padLat = SIGNAL_ON_ROUTE_M / METRES_PER_DEG_LAT + SIGNAL_PAD_EPS_DEG;
  const initialLimitSq =
    SIGNAL_ON_ROUTE_M * SIGNAL_ON_ROUTE_M * (1 + SIGNAL_DIST_SQ_EPS) + SIGNAL_DIST_SQ_EPS;

  for (const signal of signals) {
    const sigLng = signal[0];
    const sigLat = signal[1];
    if (
      !Number.isFinite(sigLng) ||
      !Number.isFinite(sigLat) ||
      Math.abs(sigLat) > SIGNAL_MAX_LAT ||
      Math.abs(sigLng) > SIGNAL_MAX_LNG
    ) {
      const projected = projectSignalLinear(sigLng, sigLat, geometry, cum, start, last);
      if (projected !== null) along.push(projected);
      continue;
    }

    const metresPerDegLon = METRES_PER_DEG_LAT * Math.cos((sigLat * Math.PI) / 180);
    const padLng = SIGNAL_ON_ROUTE_M / Math.abs(metresPerDegLon) + SIGNAL_PAD_EPS_DEG;
    const lngRange = Math.ceil(padLng / SIGNAL_CELL_DEG);
    if (!Number.isFinite(lngRange) || lngRange > SIGNAL_MAX_LNG_RANGE) {
      const projected = projectSignalLinear(sigLng, sigLat, geometry, cum, start, last);
      if (projected !== null) along.push(projected);
      continue;
    }

    let bestDist = Number.POSITIVE_INFINITY;
    let bestLimit = SIGNAL_ON_ROUTE_M;
    let bestLimitSq = initialLimitSq;
    let bestSegIndex = -1;
    let bestT = 0;

    for (const i of overflowSegments) {
      const a = geometry[i];
      const b = geometry[i + 1];
      if (!a || !b) continue;
      const reach = bestLimit + SIGNAL_REACH_EPS_M;
      const ay = (a[1] - sigLat) * METRES_PER_DEG_LAT;
      const by = (b[1] - sigLat) * METRES_PER_DEG_LAT;
      if ((ay > reach && by > reach) || (ay < -reach && by < -reach)) continue;
      const ax = (a[0] - sigLng) * metresPerDegLon;
      const bx = (b[0] - sigLng) * metresPerDegLon;
      if ((ax > reach && bx > reach) || (ax < -reach && bx < -reach)) continue;
      const dx = bx - ax;
      const dy = by - ay;
      const lengthSq = dx * dx + dy * dy;
      const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq));
      const px = ax + t * dx;
      const py = ay + t * dy;
      const distSq = px * px + py * py;
      if (distSq > bestLimitSq) continue;
      const distance = Math.hypot(px, py);
      if (distance > SIGNAL_ON_ROUTE_M) continue;
      if (distance < bestDist || (distance === bestDist && i < bestSegIndex)) {
        bestDist = distance;
        bestSegIndex = i;
        bestT = t;
        bestLimit = distance;
        bestLimitSq = distance * distance * (1 + SIGNAL_DIST_SQ_EPS) + SIGNAL_DIST_SQ_EPS;
      }
    }

    stamp += 1;
    if (stamp === 0x7fffffff) {
      seenStamp.fill(0);
      stamp = 1;
    }

    const minCx = Math.floor((sigLng - padLng) / SIGNAL_CELL_DEG);
    const maxCx = Math.floor((sigLng + padLng) / SIGNAL_CELL_DEG);
    const minCy = Math.floor((sigLat - padLat) / SIGNAL_CELL_DEG);
    const maxCy = Math.floor((sigLat + padLat) / SIGNAL_CELL_DEG);

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = cells.get(packSignalCellKey(cx, cy));
        if (!bucket) continue;
        for (const i of bucket) {
          const localIdx = i - start;
          if (seenStamp[localIdx] === stamp) continue;
          seenStamp[localIdx] = stamp;

          const a = geometry[i];
          const b = geometry[i + 1];
          if (!a || !b) continue;
          const reach = bestLimit + SIGNAL_REACH_EPS_M;
          const ay = (a[1] - sigLat) * METRES_PER_DEG_LAT;
          const by = (b[1] - sigLat) * METRES_PER_DEG_LAT;
          if ((ay > reach && by > reach) || (ay < -reach && by < -reach)) continue;
          const ax = (a[0] - sigLng) * metresPerDegLon;
          const bx = (b[0] - sigLng) * metresPerDegLon;
          if ((ax > reach && bx > reach) || (ax < -reach && bx < -reach)) continue;
          const dx = bx - ax;
          const dy = by - ay;
          const lengthSq = dx * dx + dy * dy;
          const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq));
          const px = ax + t * dx;
          const py = ay + t * dy;
          const distSq = px * px + py * py;
          if (distSq > bestLimitSq) continue;
          const distance = Math.hypot(px, py);
          if (distance > SIGNAL_ON_ROUTE_M) continue;
          if (distance < bestDist || (distance === bestDist && i < bestSegIndex)) {
            bestDist = distance;
            bestSegIndex = i;
            bestT = t;
            bestLimit = distance;
            bestLimitSq = distance * distance * (1 + SIGNAL_DIST_SQ_EPS) + SIGNAL_DIST_SQ_EPS;
          }
        }
      }
    }

    if (bestSegIndex >= 0) {
      const segStart = distanceAtVertex(cum, bestSegIndex);
      along.push(segStart + bestT * (distanceAtVertex(cum, bestSegIndex + 1) - segStart));
    }
  }

  return along.sort((x, y) => x - y);
}

export interface GeometryWindow {
  /** The slice to map-match (≤ maxPoints points, bounded by distance when supplied). */
  trace: LngLat[];
  /** Start index for the next window (overlaps this window's last point). */
  nextStart: number;
  /** True when this window reaches the end of the geometry. */
  done: boolean;
  /** Absolute along-route distance (metres) at the window's far edge. */
  endMeters: number;
}

/**
 * Slice `geometry` into a map-matchable window of at most `maxPoints` points
 * and `maxMeters` along-route metres, starting at `startIndex`. Always retain
 * two points to advance even if one sparse segment exceeds the distance budget.
 * Windows overlap by one point so a signal on a cut isn't dropped. `endMeters`
 * is the cumulative distance from the route start to the window's last point:
 * the hook fetches the next window once the driver nears it. Pass `cum` (a
 * pre-computed `cumulativeDistances(geometry)`) to avoid the O(N) recompute on
 * repeated window advances.
 */
export function windowGeometry(
  geometry: LngLat[],
  startIndex: number,
  maxPoints: number,
  cum?: number[],
  maxMeters = Number.POSITIVE_INFINITY,
): GeometryWindow {
  if (geometry.length < 2 || startIndex >= geometry.length - 1) {
    return { trace: [], nextStart: geometry.length, done: true, endMeters: 0 };
  }
  const distances = cum ?? cumulativeDistances(geometry);
  let end = Math.min(startIndex + maxPoints, geometry.length);
  const startMeters = distanceAtVertex(distances, startIndex);
  while (end > startIndex + 2 && distanceAtVertex(distances, end - 1) - startMeters > maxMeters) {
    end--;
  }
  const trace = geometry.slice(startIndex, end);
  const done = end >= geometry.length;
  // Overlap by one point unless we've reached the end.
  const nextStart = done ? geometry.length : end - 1;
  const endMeters = distanceAtVertex(distances, end - 1);
  return { trace, nextStart, done, endMeters };
}
