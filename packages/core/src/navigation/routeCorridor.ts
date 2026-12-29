import type { Geometry, Position } from "geojson";
import type { LngLat } from "../types/geometry";
import { itemAt } from "../utils/itemAt";
import {
  isSphericalCapPrunable,
  matcherBoundingCap,
  type PreparedRouteMatcher,
  prepareRouteMatcher,
  type SphericalBoundingCap,
  snapPreparedRoute,
  snapPreparedRouteWithin,
  sphericalCapLowerBoundMeters,
  sphericalUnitVector,
} from "./routeMatcher";

/**
 * How far beside the route the map keeps showing road conditions during navigation:
 * the route itself, the roads next to it and the junctions you might divert through,
 * but not the whole city around you.
 */
export const ROUTE_CORRIDOR_METERS = 1000;

/** Vertices checked per geometry; a geometry with more is thinned evenly. */
const MAX_VERTICES = 1000;
/** Interior points added along segments per geometry, whatever its length. */
const MAX_INTERIOR = 400;
/** Areas, and vertices per area, tested for containing the route. */
const MAX_RINGS = 32;
const MAX_RING_VERTICES = 5000;
/** Route vertices tested against an area that might enclose the route. */
const MAX_ROUTE_PROBES = 64;
const METERS_PER_DEGREE = 111_320;
/** Strict lower bound on metres per degree of latitude (Earth is ~111,195 m/deg). */
const CONSERVATIVE_METERS_PER_DEGREE = 110_000;
/** Geodesic-sag and rounding slack for route segments up to 1 degree long (~220 m). */
const BBOX_SAG_SLACK_DEG = 0.002;
/** Above this longitude padding, spherical arcsin nonlinearity can outgrow linear padding. */
const MAX_LINEAR_LNG_PAD_DEG = 20;
/** Maximum geometry span (degrees) eligible for whole-geometry bounding-box rejection. */
const MAX_FAST_REJECT_SPAN_DEG = 10;
/** Tiny epsilon to protect planar ray-casting ring bbox checks from 1-ULP rounding. */
const RING_BBOX_EPS_DEG = 1e-9;

type Parts = { points: Position[]; lines: Position[][]; rings: Position[][] };

interface RouteCorridorBounds {
  readonly allFinite: boolean;
  readonly minLng: number;
  readonly maxLng: number;
  readonly minLat: number;
  readonly maxLat: number;
  readonly maxAbsLat: number;
  readonly maxSegDeltaDeg: number;
  readonly canUseBBox: boolean;
  readonly cap: SphericalBoundingCap | null;
}

interface RouteCorridor {
  readonly route: PreparedRouteMatcher;
  readonly bounds: RouteCorridorBounds;
}

const corridors = new WeakMap<PreparedRouteMatcher, RouteCorridor>();

function computeRouteCorridorBounds(route: PreparedRouteMatcher): RouteCorridorBounds {
  const geometry = route.geometry;
  const len = geometry.length;
  let minLng = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let maxSegDeltaDeg = 0;
  let allFinite = len > 0;
  let inSafeBounds = len >= 2;
  let prevLng = 0;
  let prevLat = 0;

  for (let i = 0; i < len; i++) {
    const vertex = itemAt(geometry, i);
    const lng = vertex[0];
    const lat = vertex[1];
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
      allFinite = false;
      inSafeBounds = false;
      continue;
    }
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (Math.abs(lat) > 85 || Math.abs(lng) > 179.9) {
      inSafeBounds = false;
    }
    if (i > 0) {
      const dLng = Math.abs(lng - prevLng);
      const dLat = Math.abs(lat - prevLat);
      if (dLng > maxSegDeltaDeg) maxSegDeltaDeg = dLng;
      if (dLat > maxSegDeltaDeg) maxSegDeltaDeg = dLat;
    }
    prevLng = lng;
    prevLat = lat;
  }

  const maxAbsLat = allFinite ? Math.max(Math.abs(minLat), Math.abs(maxLat)) : 90;
  const canUseBBox = inSafeBounds && allFinite && maxLng - minLng < 180 && maxSegDeltaDeg <= 1;

  return {
    allFinite,
    minLng,
    maxLng,
    minLat,
    maxLat,
    maxAbsLat,
    maxSegDeltaDeg,
    canUseBBox,
    cap: matcherBoundingCap(route),
  };
}

function sameVertices(current: LngLat[], snapshot: LngLat[]): boolean {
  if (current.length !== snapshot.length) return false;
  for (let i = 0; i < current.length; i++) {
    const a = itemAt(current, i);
    const b = itemAt(snapshot, i);
    if (!Object.is(a[0], b[0]) || !Object.is(a[1], b[1])) return false;
  }
  return true;
}

function getRouteCorridor(input: PreparedRouteMatcher): RouteCorridor {
  const cached = corridors.get(input);
  if (cached && sameVertices(input.geometry, cached.route.geometry)) return cached;
  // The caller can edit vertices without changing the array identity. Keep the
  // bounds and spherical index on the same private snapshot, including on first use.
  const route = prepareRouteMatcher(input.geometry.map(([lng, lat]): LngLat => [lng, lat]));
  const corridor = { route, bounds: computeRouteCorridorBounds(route) };
  corridors.set(input, corridor);
  return corridor;
}

interface GeometryScan {
  hasAnyValid: boolean;
  minLng: number;
  maxLng: number;
  minLat: number;
  maxLat: number;
}

function scanPosition(pos: Position, state: GeometryScan): void {
  const lng = pos[0];
  const lat = pos[1];
  if (
    lng !== undefined &&
    lat !== undefined &&
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    Math.abs(lng) <= 180 &&
    Math.abs(lat) <= 90
  ) {
    state.hasAnyValid = true;
    if (lng < state.minLng) state.minLng = lng;
    if (lng > state.maxLng) state.maxLng = lng;
    if (lat < state.minLat) state.minLat = lat;
    if (lat > state.maxLat) state.maxLat = lat;
  }
}

function scanPositions(positions: Position[], state: GeometryScan): void {
  for (let i = 0; i < positions.length; i++) {
    const pos = positions[i];
    if (pos) scanPosition(pos, state);
  }
}

function scanGeometry(geometry: Geometry, state: GeometryScan): void {
  switch (geometry.type) {
    case "Point":
      scanPosition(geometry.coordinates, state);
      break;
    case "MultiPoint":
    case "LineString":
      scanPositions(geometry.coordinates, state);
      break;
    case "MultiLineString":
    case "Polygon":
      for (let i = 0; i < geometry.coordinates.length; i++) {
        const line = geometry.coordinates[i];
        if (line) scanPositions(line, state);
      }
      break;
    case "MultiPolygon":
      for (let i = 0; i < geometry.coordinates.length; i++) {
        const polygon = geometry.coordinates[i];
        if (!polygon) continue;
        for (let j = 0; j < polygon.length; j++) {
          const ring = polygon[j];
          if (ring) scanPositions(ring, state);
        }
      }
      break;
    case "GeometryCollection":
      for (let i = 0; i < geometry.geometries.length; i++) {
        const child = geometry.geometries[i];
        if (child) scanGeometry(child, state);
      }
      break;
  }
}

/** Appends without spreading, so a huge coordinate array cannot overflow the call stack. */
function append<T>(into: T[], items: T[]): void {
  for (const item of items) into.push(item);
}

function collect(geometry: Geometry, parts: Parts): Parts {
  switch (geometry.type) {
    case "Point":
      parts.points.push(geometry.coordinates);
      break;
    case "MultiPoint":
      append(parts.points, geometry.coordinates);
      break;
    case "LineString":
      parts.lines.push(geometry.coordinates);
      break;
    case "MultiLineString":
      append(parts.lines, geometry.coordinates);
      break;
    case "Polygon":
      append(parts.lines, geometry.coordinates);
      append(parts.rings, geometry.coordinates);
      break;
    case "MultiPolygon":
      for (const polygon of geometry.coordinates) {
        append(parts.lines, polygon);
        append(parts.rings, polygon);
      }
      break;
    case "GeometryCollection":
      for (const child of geometry.geometries) collect(child, parts);
      break;
  }
  return parts;
}

/** The usable WGS84 positions as pairs; feed data outside these ranges is ignored, not sampled. */
function validPairs(positions: Position[]): LngLat[] {
  const pairs: LngLat[] = [];
  for (const [lng, lat] of positions) {
    if (
      lng !== undefined &&
      lat !== undefined &&
      Number.isFinite(lng) &&
      Number.isFinite(lat) &&
      Math.abs(lng) <= 180 &&
      Math.abs(lat) <= 90
    )
      pairs.push([lng, lat]);
  }
  return pairs;
}

function thin<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const step = items.length / max;
  return Array.from({ length: max }, (_, i) => itemAt(items, Math.floor(i * step)));
}

/** Planar metres between two positions; enough to space samples along a segment. */
function metres(a: LngLat, b: LngLat): number {
  const kx = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180));
  return Math.hypot((b[0] - a[0]) * kx, b[1] - a[1]) * METERS_PER_DEGREE;
}

/**
 * Sample points: the vertices plus interior points along each segment, spaced at most
 * one corridor apart so a line crossing the route has a sample within it. The spacing
 * widens for very long geometry so the total stays bounded before any is generated.
 */
function samples(parts: Parts, corridorMeters: number): LngLat[] {
  // Each line keeps its share of the vertex budget (at least its two ends); a geometry
  // of countless short lines is thinned to as many lines as that budget allows.
  const kept = thin(parts.lines, MAX_VERTICES / 2);
  const total = kept.reduce((n, line) => n + line.length, 0);
  const lines = kept.map((line) =>
    thin(validPairs(line), Math.max(2, Math.floor((MAX_VERTICES * line.length) / total))),
  );
  const out: LngLat[] = thin(validPairs(parts.points), MAX_VERTICES);
  let length = 0;
  for (const line of lines)
    for (let i = 1; i < line.length; i++) length += metres(itemAt(line, i - 1), itemAt(line, i));
  const spacing = Math.max(corridorMeters, length / MAX_INTERIOR);
  for (const line of lines) {
    for (const [i, a] of line.entries()) {
      out.push(a);
      const b = line[i + 1];
      if (!b) continue;
      const steps = Math.min(MAX_INTERIOR, Math.floor(metres(a, b) / spacing));
      for (let k = 1; k <= steps; k++) {
        const t = k / (steps + 1);
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
  }
  return out;
}

function inRing(point: LngLat, ring: LngLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = itemAt(ring, i);
    const [xj, yj] = itemAt(ring, j);
    if (
      yi > point[1] !== yj > point[1] &&
      point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi
    )
      inside = !inside;
  }
  return inside;
}

interface BoundedRing {
  readonly ring: LngLat[];
  readonly minLng: number;
  readonly maxLng: number;
  readonly minLat: number;
  readonly maxLat: number;
}

/**
 * Whether any part of a geometry lies within `corridorMeters` of the route: a point or
 * line beside it, a line crossing it, or an area containing it. Used to keep the
 * road-conditions overlay to what matters for the trip while navigating, on the phone
 * and the Android Auto car map alike.
 */
export function isNearRoute(
  geometry: Geometry | null | undefined,
  input: PreparedRouteMatcher,
  corridorMeters: number = ROUTE_CORRIDOR_METERS,
): boolean {
  if (!geometry) return false;
  const scan: GeometryScan = {
    hasAnyValid: false,
    minLng: Number.POSITIVE_INFINITY,
    maxLng: Number.NEGATIVE_INFINITY,
    minLat: Number.POSITIVE_INFINITY,
    maxLat: Number.NEGATIVE_INFINITY,
  };
  scanGeometry(geometry, scan);
  if (!scan.hasAnyValid) return false;

  const { route, bounds } = getRouteCorridor(input);
  const finiteNonNegCorridor = Number.isFinite(corridorMeters) && corridorMeters >= 0;
  let useLatBBox = false;
  let useLngBBox = false;
  let routeMinLat = 0;
  let routeMaxLat = 0;
  let routeMinLng = 0;
  let routeMaxLng = 0;

  if (finiteNonNegCorridor && bounds.canUseBBox) {
    const latPad = corridorMeters / CONSERVATIVE_METERS_PER_DEGREE + BBOX_SAG_SLACK_DEG;
    useLatBBox = true;
    routeMinLat = bounds.minLat - latPad;
    routeMaxLat = bounds.maxLat + latPad;

    const maxLatBound = bounds.maxAbsLat + latPad;
    if (bounds.maxLat + latPad < 89 && maxLatBound < 89) {
      const lngPad =
        corridorMeters /
          (CONSERVATIVE_METERS_PER_DEGREE * Math.cos((maxLatBound * Math.PI) / 180)) +
        BBOX_SAG_SLACK_DEG;
      if (
        lngPad <= MAX_LINEAR_LNG_PAD_DEG &&
        bounds.minLng - lngPad > -180 &&
        bounds.maxLng + lngPad < 180
      ) {
        useLngBBox = true;
        routeMinLng = bounds.minLng - lngPad;
        routeMaxLng = bounds.maxLng + lngPad;
      }
    }

    if (
      scan.maxLat - scan.minLat <= MAX_FAST_REJECT_SPAN_DEG &&
      scan.maxLng - scan.minLng <= MAX_FAST_REJECT_SPAN_DEG
    ) {
      if (scan.maxLat < routeMinLat || scan.minLat > routeMaxLat) return false;
      if (useLngBBox && (scan.maxLng < routeMinLng || scan.minLng > routeMaxLng)) return false;
    }
  }

  const parts = collect(geometry, { points: [], lines: [], rings: [] });
  const sampleList = samples(parts, corridorMeters);
  const cap = !useLatBBox && finiteNonNegCorridor ? bounds.cap : null;

  for (let i = 0; i < sampleList.length; i++) {
    const p = itemAt(sampleList, i);
    if (useLatBBox) {
      if (p[1] < routeMinLat || p[1] > routeMaxLat) continue;
      if (useLngBBox && (p[0] < routeMinLng || p[0] > routeMaxLng)) continue;
    } else if (cap !== null) {
      const [qx, qy, qz] = sphericalUnitVector(p);
      if (
        isSphericalCapPrunable(
          sphericalCapLowerBoundMeters(qx, qy, qz, cap.x, cap.y, cap.z, cap.r),
          corridorMeters,
        )
      ) {
        continue;
      }
    }
    const snap = finiteNonNegCorridor
      ? snapPreparedRouteWithin(route, p, corridorMeters)
      : snapPreparedRoute(route, p);
    if (snap.segmentIndex >= 0 && snap.deviationMeters <= corridorMeters) return true;
  }

  // An area the route runs through, with every edge far from it.
  if (parts.rings.length === 0) return false;
  const outer: BoundedRing[] = [];
  let validRingCount = 0;
  for (let i = 0; i < parts.rings.length && validRingCount < MAX_RINGS; i++) {
    const ring = itemAt(parts.rings, i);
    if (ring.length < 4 || ring.length > MAX_RING_VERTICES) continue;
    const pairs = validPairs(ring);
    if (pairs.length !== ring.length) continue;
    validRingCount++;
    let rMinLng = Number.POSITIVE_INFINITY;
    let rMaxLng = Number.NEGATIVE_INFINITY;
    let rMinLat = Number.POSITIVE_INFINITY;
    let rMaxLat = Number.NEGATIVE_INFINITY;
    for (let j = 0; j < pairs.length; j++) {
      const pair = itemAt(pairs, j);
      if (pair[0] < rMinLng) rMinLng = pair[0];
      if (pair[0] > rMaxLng) rMaxLng = pair[0];
      if (pair[1] < rMinLat) rMinLat = pair[1];
      if (pair[1] > rMaxLat) rMaxLat = pair[1];
    }
    if (
      bounds.allFinite &&
      (rMaxLat < bounds.minLat ||
        rMinLat > bounds.maxLat ||
        rMaxLng < bounds.minLng - RING_BBOX_EPS_DEG ||
        rMinLng > bounds.maxLng + RING_BBOX_EPS_DEG)
    ) {
      continue;
    }
    outer.push({ ring: pairs, minLng: rMinLng, maxLng: rMaxLng, minLat: rMinLat, maxLat: rMaxLat });
  }
  if (outer.length === 0) return false;

  const step = Math.max(1, Math.ceil(route.geometry.length / MAX_ROUTE_PROBES));
  for (let i = 0; i < route.geometry.length; i += step) {
    const vertex = route.geometry[i];
    if (!vertex) continue;
    const vx = vertex[0];
    const vy = vertex[1];
    for (let r = 0; r < outer.length; r++) {
      const bounded = itemAt(outer, r);
      if (
        vy < bounded.minLat ||
        vy > bounded.maxLat ||
        vx < bounded.minLng - RING_BBOX_EPS_DEG ||
        vx > bounded.maxLng + RING_BBOX_EPS_DEG
      ) {
        continue;
      }
      if (inRing(vertex, bounded.ring)) return true;
    }
  }
  return false;
}
