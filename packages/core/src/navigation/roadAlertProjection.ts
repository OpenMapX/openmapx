import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import type { RawRoadAlert, RoadAlertRoad } from "../api/roadAlerts";
import type { LngLat } from "../types/geometry";
import { haversineDistance } from "../utils/coordinates";
import { isRoadAlertType, type RoadAlert } from "./alerts";
import { distanceAtVertex } from "./deadReckon";

/**
 * Attaching approach alerts (stop signs, level crossings, speed bumps, speed
 * cameras) to the route by the roads they sit on.
 *
 * Being near the route is not enough: a stop sign on a side street stands a
 * few metres from the priority road, and a speed bump on a parallel street or
 * one passing below a bridge can be just as close. An alert belongs to the
 * route only when the route *arrives along* one of the alert's roads — it
 * passes the alert's position, and the road behind that position, in the
 * direction of travel, lies on the route just before it — and the road says the
 * alert applies to traffic travelling that way.
 *
 * Route geometry from the routing engines is made of the same OpenStreetMap
 * node coordinates as the roads, so the match can be tight; the tolerance
 * covers coordinate rounding and small edits between the routing graph's and
 * the alert source's OSM snapshots.
 */

/** Largest gap between a road (or alert position) and the route, metres. */
export const ROAD_ALERT_ON_ROUTE_M = 3;
/**
 * Distances behind the alert, along its road, that must lie on the route
 * before the alert. The far one rejects a road converging on the route at a
 * shallow angle; the server sends a little more road than this.
 */
const APPROACH_SAMPLES_M = [5, 15, 30] as const;
/** Less road than this behind the alert is no evidence of arriving along it. */
const MIN_APPROACH_M = 2;
/** Positions closer than this along the route are one pass of the route. */
const SAME_PASS_M = 10;

/** The part of the route, in along-route metres, whose alerts are wanted. */
export interface AlongRange {
  fromMeters: number;
  toMeters: number;
}

const METERS_PER_DEGREE_LAT = 110_574;
const METERS_PER_DEGREE_LNG_EQUATOR = 111_320;
const MIN_GRID_CELL_DEG = 0.001;
const MAX_GRID_CELL_DEG = 0.05;
const MAX_CELLS_PER_SEGMENT = 64;
const MAX_QUERY_CELLS = 64;
const CELL_KEY_OFFSET = 2_000_000;
const CELL_KEY_STRIDE = 4_000_000;
const MIN_SEGMENTS_FOR_GRID = 32;
const MIN_ANCHORS_FOR_GRID = 4;
const MIN_ABS_KX_FOR_GRID = 1e-3;
const GRID_PAD_EPS_DEG = 1e-9;

interface Frame {
  origin: LngLat;
  kx: number;
}

interface RouteSegmentGrid {
  readonly cellDeg: number;
  readonly cells: Map<number, number[]>;
  readonly overflow: number[];
  readonly seenStamp: Int32Array;
  stamp: number;
  readonly firstSeg: number;
  readonly from: number;
  readonly to: number;
}

function frameAt(origin: LngLat): Frame {
  return { origin, kx: Math.cos((origin[1] * Math.PI) / 180) * METERS_PER_DEGREE_LNG_EQUATOR };
}

function toLocal(frame: Frame, point: LngLat): [number, number] {
  return [
    (point[0] - frame.origin[0]) * frame.kx,
    (point[1] - frame.origin[1]) * METERS_PER_DEGREE_LAT,
  ];
}

function packCellKey(cx: number, cy: number): number | null {
  if (
    cx <= -CELL_KEY_OFFSET ||
    cx >= CELL_KEY_OFFSET ||
    cy <= -CELL_KEY_OFFSET ||
    cy >= CELL_KEY_OFFSET
  ) {
    return null;
  }
  return (cx + CELL_KEY_OFFSET) * CELL_KEY_STRIDE + (cy + CELL_KEY_OFFSET);
}

/** First segment index whose end is at or past `along`. */
function segmentAt(cum: number[], along: number): number {
  let lo = 0;
  let hi = cum.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (distanceAtVertex(cum, mid + 1) < along) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function evaluateSegment(
  geometry: LngLat[],
  cum: number[],
  from: number,
  to: number,
  frame: Frame,
  i: number,
  visit: (distance: number, along: number) => void,
): void {
  const start = geometry[i];
  const end = geometry[i + 1];
  if (!start || !end) return;
  const startAlong = distanceAtVertex(cum, i);
  const length = distanceAtVertex(cum, i + 1) - startAlong;
  const [ax, ay] = toLocal(frame, start);
  const [bx, by] = toLocal(frame, end);
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const tMin = length > 0 ? Math.max(0, (from - startAlong) / length) : 0;
  const tMax = length > 0 ? Math.min(1, (to - startAlong) / length) : 0;
  const t =
    lengthSquared > 0 ? Math.min(tMax, Math.max(tMin, -(ax * dx + ay * dy) / lengthSquared)) : tMin;
  visit(Math.hypot(ax + t * dx, ay + t * dy), startAlong + t * length);
}

/**
 * Closest approach of the route, restricted to along-route metres
 * `[lo, hi]`, to `frame.origin`; calls `visit` once per segment.
 */
function scanRoute(
  geometry: LngLat[],
  cum: number[],
  lo: number,
  hi: number,
  frame: Frame,
  visit: (distance: number, along: number) => void,
): void {
  if (geometry.length < 2 || hi < lo) return;
  const total = distanceAtVertex(cum, cum.length - 1);
  const from = Math.max(0, lo);
  const to = Math.min(total, hi);
  if (to < from) return;
  for (
    let i = segmentAt(cum, from);
    i < geometry.length - 1 && distanceAtVertex(cum, i) <= to;
    i++
  ) {
    evaluateSegment(geometry, cum, from, to, frame, i, visit);
  }
}

function buildSegmentGrid(
  geometry: LngLat[],
  cum: number[],
  from: number,
  to: number,
): RouteSegmentGrid | null {
  const firstSeg = segmentAt(cum, from);
  let lastSeg = firstSeg;
  while (lastSeg < geometry.length - 1 && distanceAtVertex(cum, lastSeg) <= to) {
    lastSeg++;
  }
  const activeCount = lastSeg - firstSeg;
  if (activeCount <= MIN_SEGMENTS_FOR_GRID) return null;

  // Choose cell size adaptively from typical segment extent so coarser routes
  // (e.g. ~1 km highway edges) do not spill every segment into `overflow`.
  const sampleStep = Math.max(1, Math.floor(activeCount / 64));
  let spanSum = 0;
  let spanCount = 0;
  for (let i = firstSeg; i < lastSeg; i += sampleStep) {
    const start = geometry[i];
    const end = geometry[i + 1];
    if (!start || !end) continue;
    const dx = Math.abs(end[0] - start[0]);
    const dy = Math.abs(end[1] - start[1]);
    if (Number.isFinite(dx) && Number.isFinite(dy) && dx < 1 && dy < 1) {
      spanSum += Math.max(dx, dy);
      spanCount++;
    }
  }
  const avgSpan = spanCount > 0 ? spanSum / spanCount : MIN_GRID_CELL_DEG;
  const cellDeg = Math.min(MAX_GRID_CELL_DEG, Math.max(MIN_GRID_CELL_DEG, avgSpan * 1.5));

  const cells = new Map<number, number[]>();
  const overflow: number[] = [];

  for (let i = firstSeg; i < lastSeg; i++) {
    const start = geometry[i];
    const end = geometry[i + 1];
    if (!start || !end) continue;
    const [x0, y0] = start;
    const [x1, y1] = end;
    if (
      !Number.isFinite(x0) ||
      !Number.isFinite(y0) ||
      !Number.isFinite(x1) ||
      !Number.isFinite(y1)
    ) {
      overflow.push(i);
      continue;
    }
    const minCx = Math.floor(Math.min(x0, x1) / cellDeg);
    const maxCx = Math.floor(Math.max(x0, x1) / cellDeg);
    const minCy = Math.floor(Math.min(y0, y1) / cellDeg);
    const maxCy = Math.floor(Math.max(y0, y1) / cellDeg);
    const span = (maxCx - minCx + 1) * (maxCy - minCy + 1);
    if (
      span > MAX_CELLS_PER_SEGMENT ||
      packCellKey(minCx, minCy) === null ||
      packCellKey(maxCx, maxCy) === null
    ) {
      overflow.push(i);
      continue;
    }
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = packCellKey(cx, cy);
        if (key === null) continue;
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = [];
          cells.set(key, bucket);
        }
        bucket.push(i);
      }
    }
  }

  return {
    cellDeg,
    cells,
    overflow,
    seenStamp: new Int32Array(activeCount),
    stamp: 0,
    firstSeg,
    from,
    to,
  };
}

function collapsePasses(near: { along: number; distance: number; segIndex: number }[]): number[] {
  if (near.length === 0) return [];
  near.sort((a, b) => a.along - b.along || a.segIndex - b.segIndex);
  const passes: { along: number; distance: number }[] = [];
  for (const candidate of near) {
    const last = passes[passes.length - 1];
    if (last && candidate.along - last.along <= SAME_PASS_M) {
      if (candidate.distance < last.distance) passes[passes.length - 1] = candidate;
    } else {
      passes.push(candidate);
    }
  }
  return passes.map((pass) => pass.along);
}

/** Along-route positions where the route passes within tolerance of `point`. */
function passesBy(geometry: LngLat[], cum: number[], range: AlongRange, point: LngLat): number[] {
  const near: { along: number; distance: number; segIndex: number }[] = [];
  let index = 0;
  scanRoute(geometry, cum, range.fromMeters, range.toMeters, frameAt(point), (distance, along) => {
    if (distance <= ROAD_ALERT_ON_ROUTE_M) near.push({ along, distance, segIndex: index });
    index++;
  });
  return collapsePasses(near);
}

function testGridSegment(
  grid: RouteSegmentGrid,
  stamp: number,
  geometry: LngLat[],
  cum: number[],
  frame: Frame,
  segIndex: number,
  near: { along: number; distance: number; segIndex: number }[],
): void {
  const localIdx = segIndex - grid.firstSeg;
  if (grid.seenStamp[localIdx] === stamp) return;
  grid.seenStamp[localIdx] = stamp;
  const start = geometry[segIndex];
  const end = geometry[segIndex + 1];
  if (!start || !end) return;
  const startAlong = distanceAtVertex(cum, segIndex);
  const length = distanceAtVertex(cum, segIndex + 1) - startAlong;
  const ax = (start[0] - frame.origin[0]) * frame.kx;
  const ay = (start[1] - frame.origin[1]) * METERS_PER_DEGREE_LAT;
  const bx = (end[0] - frame.origin[0]) * frame.kx;
  const by = (end[1] - frame.origin[1]) * METERS_PER_DEGREE_LAT;
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const tMin = length > 0 ? Math.max(0, (grid.from - startAlong) / length) : 0;
  const tMax = length > 0 ? Math.min(1, (grid.to - startAlong) / length) : 0;
  const t =
    lengthSquared > 0 ? Math.min(tMax, Math.max(tMin, -(ax * dx + ay * dy) / lengthSquared)) : tMin;
  const distance = Math.hypot(ax + t * dx, ay + t * dy);
  if (distance <= ROAD_ALERT_ON_ROUTE_M) {
    near.push({ along: startAlong + t * length, distance, segIndex });
  }
}

function passesByGrid(
  grid: RouteSegmentGrid,
  geometry: LngLat[],
  cum: number[],
  range: AlongRange,
  point: LngLat,
): number[] {
  const [ox, oy] = point;
  const frame = frameAt(point);
  const absKx = Math.abs(frame.kx);
  if (
    !Number.isFinite(ox) ||
    !Number.isFinite(oy) ||
    !Number.isFinite(absKx) ||
    absKx < MIN_ABS_KX_FOR_GRID
  ) {
    return passesBy(geometry, cum, range, point);
  }
  const { cellDeg } = grid;
  const padLat = ROAD_ALERT_ON_ROUTE_M / METERS_PER_DEGREE_LAT + GRID_PAD_EPS_DEG;
  const padLng = ROAD_ALERT_ON_ROUTE_M / absKx + GRID_PAD_EPS_DEG;
  const minCx = Math.floor((ox - padLng) / cellDeg);
  const maxCx = Math.floor((ox + padLng) / cellDeg);
  const minCy = Math.floor((oy - padLat) / cellDeg);
  const maxCy = Math.floor((oy + padLat) / cellDeg);
  const cellCount = (maxCx - minCx + 1) * (maxCy - minCy + 1);
  if (
    cellCount > MAX_QUERY_CELLS ||
    packCellKey(minCx, minCy) === null ||
    packCellKey(maxCx, maxCy) === null
  ) {
    return passesBy(geometry, cum, range, point);
  }

  let stamp = grid.stamp + 1;
  if (stamp >= 0x7fffffff) {
    grid.seenStamp.fill(0);
    stamp = 1;
  }
  grid.stamp = stamp;

  const near: { along: number; distance: number; segIndex: number }[] = [];
  for (const segIndex of grid.overflow) {
    testGridSegment(grid, stamp, geometry, cum, frame, segIndex, near);
  }
  for (let cx = minCx; cx <= maxCx; cx++) {
    for (let cy = minCy; cy <= maxCy; cy++) {
      const key = packCellKey(cx, cy);
      if (key === null) continue;
      const bucket = grid.cells.get(key);
      if (!bucket) continue;
      for (const segIndex of bucket) {
        testGridSegment(grid, stamp, geometry, cum, frame, segIndex, near);
      }
    }
  }

  return collapsePasses(near);
}

/**
 * The point `distance` metres from the anchor along `road.line`, walking
 * toward lower indices (`step` -1) or higher ones (+1); null past the slice.
 */
function pointBehind(road: RoadAlertRoad, step: 1 | -1, distance: number): LngLat | null {
  let travelled = 0;
  for (let i = road.anchorIndex; i + step >= 0 && i + step < road.line.length; i += step) {
    const a = road.line[i];
    const b = road.line[i + step];
    if (!a || !b) return null;
    const length = haversineDistance(a, b);
    if (travelled + length >= distance) {
      const t = length > 0 ? (distance - travelled) / length : 0;
      return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    }
    travelled += length;
  }
  return null;
}

/** Length of `road.line` from the anchor to its end in the `step` direction. */
function lengthBehind(road: RoadAlertRoad, step: 1 | -1): number {
  let length = 0;
  for (let i = road.anchorIndex; i + step >= 0 && i + step < road.line.length; i += step) {
    const a = road.line[i];
    const b = road.line[i + step];
    if (a && b) length += haversineDistance(a, b);
  }
  return length;
}

/**
 * Whether the route, passing the anchor at `along`, arrives there along
 * `road`: forward traffic comes from the slice's lower indices, backward from
 * its higher ones. Road behind the route's start cannot be checked and does
 * not count against it.
 */
function arrivesAlong(
  road: RoadAlertRoad,
  forward: boolean,
  along: number,
  geometry: LngLat[],
  cum: number[],
): boolean {
  const step = forward ? -1 : 1;
  const available = lengthBehind(road, step);
  if (available < MIN_APPROACH_M || along < MIN_APPROACH_M) return false;
  const distances = [...new Set(APPROACH_SAMPLES_M.map((d) => Math.min(d, available)))];
  for (const distance of distances) {
    if (distance > along + ROAD_ALERT_ON_ROUTE_M) break;
    const sample = pointBehind(road, step, distance);
    if (!sample) return false;
    let closest = Number.POSITIVE_INFINITY;
    scanRoute(geometry, cum, along - 1.5 * distance - 5, along, frameAt(sample), (gap) => {
      if (gap < closest) closest = gap;
    });
    if (closest > ROAD_ALERT_ON_ROUTE_M) return false;
  }
  return true;
}

/**
 * Attach approach alerts to the route where it arrives at them along one of
 * their roads in a direction they apply to. Only route passes inside `range`
 * count; `cum` is `cumulativeDistances(geometry)`. An alert met on several
 * passes of the route (a loop, an out-and-back) yields one alert per pass: the
 * first keeps the alert's id, later ones get `#1`, `#2`, ….
 */
export function projectRoadAlertsOntoRoute(
  alerts: readonly RawRoadAlert[],
  geometry: LngLat[],
  cum: number[],
  range: AlongRange,
): RoadAlert[] {
  if (alerts.length === 0 || geometry.length < 2 || range.toMeters < range.fromMeters) return [];
  const total = distanceAtVertex(cum, cum.length - 1);
  const from = Math.max(0, range.fromMeters);
  const to = Math.min(total, range.toMeters);
  if (to < from) return [];

  let anchorCount = 0;
  for (const alert of alerts) {
    anchorCount += alert.roads.length;
    if (anchorCount > MIN_ANCHORS_FOR_GRID) break;
  }
  const grid =
    anchorCount > MIN_ANCHORS_FOR_GRID ? buildSegmentGrid(geometry, cum, from, to) : null;

  const out: RoadAlert[] = [];
  for (const alert of alerts) {
    // Nothing is known about how to warn of any other.
    if (!isRoadAlertType(alert.type)) continue;
    const accepted: { along: number; coord: LngLat }[] = [];
    for (const road of alert.roads) {
      const anchor = road.line[road.anchorIndex];
      if (!anchor) continue;
      const passes = grid
        ? passesByGrid(grid, geometry, cum, range, anchor)
        : passesBy(geometry, cum, range, anchor);
      for (const along of passes) {
        const applies =
          (road.forward && arrivesAlong(road, true, along, geometry, cum)) ||
          (road.backward && arrivesAlong(road, false, along, geometry, cum));
        if (applies) accepted.push({ along, coord: anchor });
      }
    }
    accepted.sort((a, b) => a.along - b.along);
    let previous = Number.NEGATIVE_INFINITY;
    let pass = 0;
    for (const { along, coord } of accepted) {
      if (along - previous <= SAME_PASS_M) continue;
      previous = along;
      out.push({
        id: pass === 0 ? alert.id : `${alert.id}#${pass}`,
        ...(alert.contributors === undefined
          ? {}
          : { contributors: snapshotContributors(alert.contributors) }),
        type: alert.type,
        coord,
        alongMeters: along,
        ...(alert.speedLimitKmh !== undefined ? { speedLimitKmh: alert.speedLimitKmh } : {}),
      });
      pass++;
    }
  }
  return out;
}
