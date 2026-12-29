import { degreesToRadians, earthRadius, lineString, point, radiansToLength } from "@turf/helpers";
import nearestPointOnLine from "@turf/nearest-point-on-line";
import { coreLog } from "../diagnostics/coreLog";
import type { LngLat } from "../types/geometry";
import { indexAt } from "../utils/indexAt";
import { numberAt } from "../utils/numberAt";
import { positionAt } from "./deadReckon";
import type { SnapResult } from "./types";

/**
 * A route polyline with an immutable spherical index over its edges, so a fix
 * can be projected without scanning the whole line. Prepare once per route
 * geometry identity and reuse it for every query against that route; the index
 * is only valid for the exact array it was built from.
 *
 * The result of {@link snapPreparedRoute} is identical (coordinates, index and
 * both distances, to the last bit) to the Turf reference that scans
 * the whole line on the same geometry. Edges are only skipped when a conservative spherical lower bound
 * proves they cannot beat the best exact result found so far, and the survivors
 * are evaluated with the same Turf primitive.
 */
export interface PreparedRouteMatcher {
  /** The geometry this index describes. Identity doubles as the cache key. */
  readonly geometry: LngLat[];
}

/** Diagnostic operation counts, off by default. Never logged. */
export interface RouteMatcherCounters {
  /** Indexes actually built (cache hits and reused matchers do not count). */
  preparations: number;
  /** Calls to {@link snapPreparedRoute}. */
  snaps: number;
  /** Edges handed to the exact Turf evaluation. */
  evaluatedEdges: number;
  /** Hierarchy nodes whose bound was tested. */
  visitedNodes: number;
}

const METERS = { units: "meters" } as const;

/**
 * Edges per leaf. Large enough that the bound test pays for itself, small
 * enough that a near-route fix evaluates a handful of edges rather than a block.
 */
const LEAF_EDGES = 8;

/**
 * Slack (radians) added to every cap so that an edge is never excluded by
 * rounding alone. It also covers the exact-vertex cases, where the projection
 * returns one of the endpoints.
 */
const CAP_FLOOR_RADIANS = 1e-8;

/**
 * The projection of a query onto a segment is computed from `A × B`, whose
 * direction loses roughly `eps / sin(theta)` radians of accuracy on a short
 * edge. Widening each cap by that much keeps the bound conservative for the
 * point Turf actually returns rather than the point it ideally would; on a
 * genuinely degenerate edge it grows until the edge is effectively always
 * evaluated, which is the correct outcome.
 */
const CAP_DIRECTION_SLACK = 32 * Number.EPSILON;

/**
 * Caps wider than this contribute nothing (they cover a large part of every
 * query's neighbourhood) and would poison their ancestors, so such edges are
 * evaluated unconditionally instead. ~318 km of angular radius.
 */
const MAX_CAP_RADIANS = 0.05;

/** Beyond this an edge spans close to half the globe and the cap is unreliable. */
const MAX_EDGE_RADIANS = Math.PI - 1e-6;

/** A node whose children point in opposing directions cannot be bounded usefully. */
const MIN_CENTRE_MAGNITUDE = 1e-9;

/** Absolute slack (m) on every prune comparison. */
const PRUNE_ABS_METERS = 1e-6;
/** Relative slack on every prune comparison, far above the ~1e-16 of a double. */
const PRUNE_REL = 1e-9;

/**
 * Turf reports "no segment matched" with these values, and reaches them
 * whenever every distance is NaN. Reproduced so a poisoned geometry behaves
 * identically here.
 */
const NO_MATCH_SNAPPED: LngLat = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];

interface MatcherIndex {
  readonly coords: LngLat[];
  /** Edge count, `coords.length - 1` (never negative). */
  readonly edges: number;
  /**
   * Arc-length from the route start to each vertex, accumulated in ascending
   * edge order with Turf's own haversine so route-global `alongMeters` matches
   * bit for bit.
   */
  readonly prefix: Float64Array;
  /** Per-edge cap centre (unit sphere) and angular radius, radians. */
  readonly capX: Float64Array;
  readonly capY: Float64Array;
  readonly capZ: Float64Array;
  readonly capR: Float64Array;
  /** Edges with no usable cap. Always evaluated. */
  readonly always: Int32Array;
  /** Edges carried by the hierarchy, ascending. Leaves index into this. */
  readonly indexed: Int32Array;
  readonly nodeX: Float64Array;
  readonly nodeY: Float64Array;
  readonly nodeZ: Float64Array;
  readonly nodeR: Float64Array;
  readonly nodeLo: Int32Array;
  readonly nodeHi: Int32Array;
  readonly nodeLeft: Int32Array;
  readonly nodeRight: Int32Array;
  /** Root node, or -1 when nothing could be indexed. */
  readonly root: number;
  /** Geometry with a non-finite coordinate: skip the index, scan everything. */
  readonly exhaustive: boolean;
}

interface IndexedMatcher extends PreparedRouteMatcher {
  readonly [INTERNALS]: MatcherIndex;
}

const INTERNALS = Symbol("openmapx.routeMatcher");

const counters: RouteMatcherCounters = {
  preparations: 0,
  snaps: 0,
  evaluatedEdges: 0,
  visitedNodes: 0,
};
let counting = false;

/** Turn the diagnostic counters on or off. Off in normal operation. */
export function setRouteMatcherCounting(enabled: boolean): void {
  counting = enabled;
}

/** Read the diagnostic counters. Zeroes unless counting is enabled. */
export function readRouteMatcherCounters(): RouteMatcherCounters {
  return { ...counters };
}

/** Zero the diagnostic counters. */
export function resetRouteMatcherCounters(): void {
  counters.preparations = 0;
  counters.snaps = 0;
  counters.evaluatedEdges = 0;
  counters.visitedNodes = 0;
}

/**
 * Great-circle distance in metres, mirroring `@turf/distance` exactly,
 * including the `% 360` in `degreesToRadians` and the operation order, because
 * the cumulative distances it feeds must reproduce Turf's running total to the
 * last bit. (Turf writes the squares as `Math.pow(x, 2)`; `x ** 2` is the same
 * operation, and the tests compare the result against Turf's own output.)
 */
function turfDistanceMeters(from: LngLat, to: LngLat): number {
  const dLat = degreesToRadians(to[1] - from[1]);
  const dLon = degreesToRadians(to[0] - from[0]);
  const lat1 = degreesToRadians(from[1]);
  const lat2 = degreesToRadians(to[1]);
  const a = Math.sin(dLat / 2) ** 2 + Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return radiansToLength(2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)), "meters");
}

/**
 * Unit vector for a lng/lat, matching the conversion inside
 * `nearestPointOnLine` so the degenerate-segment test below lands on exactly
 * the same branch Turf takes.
 */
function unitVector(p: LngLat, out: Float64Array, at: number): void {
  const lat = degreesToRadians(p[1]);
  const lng = degreesToRadians(p[0]);
  const cosLat = Math.cos(lat);
  out[at] = cosLat * Math.cos(lng);
  out[at + 1] = cosLat * Math.sin(lng);
  out[at + 2] = Math.sin(lat);
}

/** Angle (radians) between two unit vectors, stable at both ends of the range. */
function angleBetween(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
): number {
  const cx = ay * bz - az * by;
  const cy = az * bx - ax * bz;
  const cz = ax * by - ay * bx;
  return Math.atan2(Math.sqrt(cx * cx + cy * cy + cz * cz), ax * bx + ay * by + az * bz);
}

/**
 * Distance (m) below which no point of the cap can lie. `angle(q, centre)`
 * minus the cap radius is a lower bound on the angle to every point inside the
 * cap, and Turf's distance is exactly that angle times the sphere radius.
 */
function capLowerBound(
  qx: number,
  qy: number,
  qz: number,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
): number {
  const remaining = angleBetween(qx, qy, qz, cx, cy, cz) - radius;
  return remaining > 0 ? remaining * earthRadius : 0;
}

/** Whether a bound proves a whole subtree is worse than the best exact result. */
function prunable(lowerBound: number, best: number): boolean {
  const slack = PRUNE_ABS_METERS + PRUNE_REL * (Math.abs(lowerBound) + Math.abs(best));
  return lowerBound - slack > best;
}

function buildIndex(geometry: LngLat[]): MatcherIndex {
  const n = geometry.length;
  const edges = Math.max(0, n - 1);

  const finite = geometry.every(([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat));

  const prefix = new Float64Array(n);
  let travelled = 0;
  let previous: LngLat | undefined;
  for (const [i, vertex] of geometry.entries()) {
    if (previous) {
      travelled += turfDistanceMeters(previous, vertex);
      prefix[i] = travelled;
    }
    previous = vertex;
  }

  const empty = new Int32Array(0);
  const emptyF = new Float64Array(0);
  if (!finite || edges === 0) {
    return {
      coords: geometry,
      edges,
      prefix,
      capX: emptyF,
      capY: emptyF,
      capZ: emptyF,
      capR: emptyF,
      always: empty,
      indexed: empty,
      nodeX: emptyF,
      nodeY: emptyF,
      nodeZ: emptyF,
      nodeR: emptyF,
      nodeLo: empty,
      nodeHi: empty,
      nodeLeft: empty,
      nodeRight: empty,
      root: -1,
      exhaustive: true,
    };
  }

  // Vertex unit vectors, shared by the two edges that meet at each vertex.
  const vec = new Float64Array(n * 3);
  for (const [i, vertex] of geometry.entries()) unitVector(vertex, vec, i * 3);

  const capX = new Float64Array(edges);
  const capY = new Float64Array(edges);
  const capZ = new Float64Array(edges);
  const capR = new Float64Array(edges);
  const indexedList: number[] = [];
  const alwaysList: number[] = [];

  for (let i = 0; i < edges; i++) {
    const a = i * 3;
    const b = a + 3;
    const ax = numberAt(vec, a);
    const ay = numberAt(vec, a + 1);
    const az = numberAt(vec, a + 2);
    const bx = numberAt(vec, b);
    const by = numberAt(vec, b + 1);
    const bz = numberAt(vec, b + 2);

    const crx = ay * bz - az * by;
    const cry = az * bx - ax * bz;
    const crz = ax * by - ay * bx;
    const dot = ax * bx + ay * by + az * bz;
    const crossMag = Math.sqrt(crx * crx + cry * cry + crz * crz);

    let cx: number;
    let cy: number;
    let cz: number;
    let radius: number;

    if (crx === 0 && cry === 0 && crz === 0) {
      // Turf's own degenerate branch: with a zero segment axis it returns the
      // segment's end point for a same-direction pair, and the query itself for
      // an antipodal one: the latter has no bounding cap at all.
      if (!(dot > 0)) {
        alwaysList.push(i);
        continue;
      }
      cx = bx;
      cy = by;
      cz = bz;
      radius = angleBetween(bx, by, bz, ax, ay, az) + CAP_FLOOR_RADIANS;
    } else {
      const theta = Math.atan2(crossMag, dot);
      if (!(theta < MAX_EDGE_RADIANS)) {
        alwaysList.push(i);
        continue;
      }
      const mx = ax + bx;
      const my = ay + by;
      const mz = az + bz;
      const mag = Math.sqrt(mx * mx + my * my + mz * mz);
      if (!(mag > MIN_CENTRE_MAGNITUDE)) {
        alwaysList.push(i);
        continue;
      }
      cx = mx / mag;
      cy = my / mag;
      cz = mz / mag;
      // The minor arc is centred on the normalised midpoint direction, so half
      // the edge's own angle encloses it. Measure both ends rather than assume
      // the symmetry survives rounding.
      const rA = angleBetween(cx, cy, cz, ax, ay, az);
      const rB = angleBetween(cx, cy, cz, bx, by, bz);
      radius =
        Math.max(rA, rB) + CAP_FLOOR_RADIANS + CAP_DIRECTION_SLACK / Math.max(crossMag, 1e-300);
    }

    if (!(radius < MAX_CAP_RADIANS)) {
      alwaysList.push(i);
      continue;
    }
    capX[i] = cx;
    capY[i] = cy;
    capZ[i] = cz;
    capR[i] = radius;
    indexedList.push(i);
  }

  const indexed = Int32Array.from(indexedList);
  const always = Int32Array.from(alwaysList);

  // A balanced tree over contiguous runs of the indexed edges. Route vertices
  // arrive in travel order, so neighbouring edges are already spatially close
  // and no separate spatial sort is needed to get tight node bounds.
  // Halving stops at `LEAF_EDGES`, so the smallest leaf a split can produce
  // holds half of `LEAF_EDGES + 1` rounded down.
  const minLeaf = (LEAF_EDGES + 1) >> 1;
  const capacity = 2 * Math.ceil(Math.max(1, indexed.length) / minLeaf) + 2;
  const nodeX = new Float64Array(capacity);
  const nodeY = new Float64Array(capacity);
  const nodeZ = new Float64Array(capacity);
  const nodeR = new Float64Array(capacity);
  const nodeLo = new Int32Array(capacity);
  const nodeHi = new Int32Array(capacity);
  const nodeLeft = new Int32Array(capacity).fill(-1);
  const nodeRight = new Int32Array(capacity).fill(-1);
  let nodeCount = 0;

  const combine = (node: number, ax: number, ay: number, az: number, ar: number, other: number) => {
    const bx = numberAt(nodeX, other);
    const by = numberAt(nodeY, other);
    const bz = numberAt(nodeZ, other);
    const br = numberAt(nodeR, other);
    const mx = ax + bx;
    const my = ay + by;
    const mz = az + bz;
    const mag = Math.sqrt(mx * mx + my * my + mz * mz);
    if (!(mag > MIN_CENTRE_MAGNITUDE)) {
      // Children on opposite sides of the globe: keep a centre but let the
      // radius cover everything, so the node never prunes.
      nodeX[node] = ax;
      nodeY[node] = ay;
      nodeZ[node] = az;
      nodeR[node] = Math.PI;
      return;
    }
    const cx = mx / mag;
    const cy = my / mag;
    const cz = mz / mag;
    const ra = angleBetween(cx, cy, cz, ax, ay, az) + ar;
    const rb = angleBetween(cx, cy, cz, bx, by, bz) + br;
    nodeX[node] = cx;
    nodeY[node] = cy;
    nodeZ[node] = cz;
    nodeR[node] = Math.min(Math.PI, Math.max(ra, rb) + CAP_FLOOR_RADIANS);
  };

  const build = (lo: number, hi: number): number => {
    const node = nodeCount++;
    nodeLo[node] = lo;
    nodeHi[node] = hi;
    if (hi - lo <= LEAF_EDGES) {
      // Union of the member caps, grown one member at a time.
      const first = indexAt(indexed, lo);
      let cx = numberAt(capX, first);
      let cy = numberAt(capY, first);
      let cz = numberAt(capZ, first);
      let r = numberAt(capR, first);
      for (let p = lo + 1; p < hi; p++) {
        const e = indexAt(indexed, p);
        const ex = numberAt(capX, e);
        const ey = numberAt(capY, e);
        const ez = numberAt(capZ, e);
        const mx = cx + ex;
        const my = cy + ey;
        const mz = cz + ez;
        const mag = Math.sqrt(mx * mx + my * my + mz * mz);
        if (!(mag > MIN_CENTRE_MAGNITUDE)) {
          r = Math.PI;
          break;
        }
        const nx = mx / mag;
        const ny = my / mag;
        const nz = mz / mag;
        const ra = angleBetween(nx, ny, nz, cx, cy, cz) + r;
        const rb = angleBetween(nx, ny, nz, ex, ey, ez) + numberAt(capR, e);
        cx = nx;
        cy = ny;
        cz = nz;
        r = Math.max(ra, rb) + CAP_FLOOR_RADIANS;
      }
      nodeX[node] = cx;
      nodeY[node] = cy;
      nodeZ[node] = cz;
      nodeR[node] = Math.min(Math.PI, r);
      return node;
    }
    const mid = (lo + hi) >> 1;
    const left = build(lo, mid);
    const right = build(mid, hi);
    nodeLeft[node] = left;
    nodeRight[node] = right;
    combine(
      node,
      numberAt(nodeX, left),
      numberAt(nodeY, left),
      numberAt(nodeZ, left),
      numberAt(nodeR, left),
      right,
    );
    return node;
  };

  const root = indexed.length > 0 ? build(0, indexed.length) : -1;

  return {
    coords: geometry,
    edges,
    prefix,
    capX,
    capY,
    capZ,
    capR,
    always,
    indexed,
    nodeX,
    nodeY,
    nodeZ,
    nodeR,
    nodeLo,
    nodeHi,
    nodeLeft,
    nodeRight,
    root,
    exhaustive: false,
  };
}

const CACHE = new WeakMap<LngLat[], PreparedRouteMatcher>();

const isDevelopmentLike = (): boolean => {
  const env = typeof process === "undefined" ? undefined : process.env?.NODE_ENV;
  return env !== "production";
};

/**
 * Build (or reuse) the spherical index for a route geometry. Cached on the
 * array's identity, so re-preparing the same geometry is free and a replaced
 * route drops its index with the array it belonged to.
 */
export function prepareRouteMatcher(geometry: LngLat[]): PreparedRouteMatcher {
  const cached = CACHE.get(geometry);
  if (cached) return cached;
  if (counting) counters.preparations++;
  const prepared: IndexedMatcher = { geometry, [INTERNALS]: buildIndex(geometry) };
  if (isDevelopmentLike()) Object.freeze(prepared);
  CACHE.set(geometry, prepared);
  return prepared;
}

/** Route geometry, or an already-prepared matcher for it. */
export type RouteMatcherInput = LngLat[] | PreparedRouteMatcher;

/**
 * Resolve a geometry-or-matcher argument. Preparing here is the compatibility
 * path for one-shot callers; batch callers should prepare once at their own
 * identity boundary and pass the matcher down.
 */
export function asRouteMatcher(input: RouteMatcherInput): PreparedRouteMatcher {
  return Array.isArray(input) ? prepareRouteMatcher(input) : input;
}

/**
 * Signal that a caller handed over a prepared object built for something other
 * than what it is being used with. Its owner let the two drift apart, so the
 * prepared object is discarded either way; under test that is a hard failure,
 * in development a warning, and in production a silent rebuild.
 */
export function reportPreparedMismatch(what: string): void {
  const message = `${what} does not belong to the input it was used with`;
  if (typeof process !== "undefined" && process.env?.NODE_ENV === "test") {
    throw new Error(message);
  }
  if (isDevelopmentLike()) coreLog.warn(`[navigation] ${message}`);
}

/**
 * The matcher to use for `geometry`, given one a caller supplied. A matcher
 * built for a different geometry is never used: that means the caller's route
 * was replaced without its matcher being replaced.
 */
export function routeMatcherFor(
  geometry: LngLat[],
  supplied?: PreparedRouteMatcher | null,
): PreparedRouteMatcher {
  if (supplied) {
    if (supplied.geometry === geometry) return supplied;
    reportPreparedMismatch("route matcher");
  }
  return prepareRouteMatcher(geometry);
}

/** The closest point of one edge, by the Turf primitive every exact result comes from. */
function projectOntoEdge(
  idx: MatcherIndex,
  edge: number,
  inputPoint: ReturnType<typeof point>,
): SnapResult | null {
  if (counting) counters.evaluatedEdges++;
  const start = idx.coords[edge];
  const end = idx.coords[edge + 1];
  if (!start || !end) return null;
  const local = nearestPointOnLine(lineString([start, end]), inputPoint, METERS);
  return {
    snapped: local.geometry.coordinates as LngLat,
    alongMeters: numberAt(idx.prefix, edge) + (local.properties.location as number),
    deviationMeters: local.properties.dist as number,
    segmentIndex: edge + (local.properties.index as number),
  };
}

/**
 * Project a raw fix onto a prepared route. Identical in every field to
 * the Turf reference that scans the whole line on the same geometry.
 *
 * `seedSegmentIndex` may name an edge to evaluate first, typically the
 * previous result's `segmentIndex`, which tightens the bound early. It only
 * ever changes the order edges are considered in, never which ones qualify.
 */
export function snapPreparedRoute(
  prepared: PreparedRouteMatcher,
  raw: LngLat,
  seedSegmentIndex?: number,
): SnapResult {
  return snapWithProgress(prepared, raw, undefined, seedSegmentIndex);
}

/**
 * Project a raw fix onto a prepared route, optionally pruning any edge whose
 * conservative lower bound exceeds `maxDistanceMeters`. When every edge is
 * proven farther than `maxDistanceMeters`, returns `deviationMeters = Infinity`.
 * Used internally by step road-name matching to avoid evaluating distant edges
 * inside a neighbouring step whose root cap overlaps the query.
 */
export function snapPreparedRouteWithin(
  prepared: PreparedRouteMatcher,
  raw: LngLat,
  maxDistanceMeters: number,
): SnapResult {
  return snapWithProgress(prepared, raw, undefined, undefined, maxDistanceMeters);
}

/**
 * Live navigation can disambiguate equally close visits by their distance from
 * the previous progress. The ordinary Turf-compatible snap has no such history.
 */
export function snapWithProgress(
  prepared: PreparedRouteMatcher,
  raw: LngLat,
  progressDistance:
    | ((alongMeters: number, segmentIndex: number, otherAlongMeters: number) => number)
    | undefined,
  seedSegmentIndex?: number,
  maxDistanceMeters?: number,
): SnapResult {
  const idx = (prepared as IndexedMatcher)[INTERNALS];
  if (!idx) throw new Error("not a prepared route matcher");
  if (counting) counters.snaps++;

  const coords = idx.coords;
  // Turf builds the line before the point, so a route too short to be a line
  // must fail with the line's error even when the fix is unusable too.
  if (idx.edges === 0) lineString(coords);
  const inputPoint = point(raw);

  let bestDist = Number.POSITIVE_INFINITY;
  let bestEdge = -1;
  let bestSnapped: LngLat = NO_MATCH_SNAPPED;
  let bestAlong = -1;
  let bestIndex = -1;
  const maxDist =
    maxDistanceMeters !== undefined && Number.isFinite(maxDistanceMeters)
      ? maxDistanceMeters
      : Number.POSITIVE_INFINITY;
  const pruneLimit = (): number => Math.min(bestDist, maxDist);

  const evaluate = (edge: number): void => {
    const projection = projectOntoEdge(idx, edge, inputPoint);
    if (!projection) return;
    const { deviationMeters: dist, alongMeters: along, segmentIndex: index } = projection;
    // Turf's strict comparison in route order keeps the earliest edge on a tie.
    let better = dist < bestDist || (bestEdge >= 0 && dist === bestDist && edge < bestEdge);
    if (progressDistance && Math.abs(dist - bestDist) <= PRUNE_ABS_METERS) {
      const difference =
        progressDistance(along, index, bestAlong) - progressDistance(bestAlong, bestIndex, along);
      // At the exact turnaround, both visits can be equally far from the last
      // fix in opposite directions. Prefer continuing forward in route order.
      better = Math.abs(difference) <= PRUNE_ABS_METERS ? along > bestAlong : difference < 0;
    }
    if (better) {
      bestDist = dist;
      bestEdge = edge;
      bestSnapped = projection.snapped;
      bestIndex = index;
      bestAlong = along;
    }
  };

  if (idx.exhaustive) {
    for (let i = 0; i < idx.edges; i++) evaluate(i);
    return {
      snapped: bestSnapped,
      alongMeters: bestAlong,
      deviationMeters: bestDist,
      segmentIndex: bestIndex,
    };
  }

  for (const edge of idx.always) evaluate(edge);

  if (seedSegmentIndex !== undefined && idx.indexed.length > 0) {
    const seed = Math.max(0, Math.min(idx.edges - 1, Math.trunc(seedSegmentIndex)));
    if (Number.isFinite(seed) && numberAt(idx.capR, seed) > 0) evaluate(seed);
  }

  if (idx.root >= 0) {
    const vq = new Float64Array(3);
    unitVector(raw, vq, 0);
    const qx = numberAt(vq, 0);
    const qy = numberAt(vq, 1);
    const qz = numberAt(vq, 2);

    const visit = (node: number): void => {
      if (counting) counters.visitedNodes++;
      const left = indexAt(idx.nodeLeft, node);
      if (left < 0) {
        const hi = indexAt(idx.nodeHi, node);
        for (let p = indexAt(idx.nodeLo, node); p < hi; p++) {
          const e = indexAt(idx.indexed, p);
          const bound = capLowerBound(
            qx,
            qy,
            qz,
            numberAt(idx.capX, e),
            numberAt(idx.capY, e),
            numberAt(idx.capZ, e),
            numberAt(idx.capR, e),
          );
          if (prunable(bound, pruneLimit())) continue;
          evaluate(e);
        }
        return;
      }
      const right = indexAt(idx.nodeRight, node);
      const boundL = capLowerBound(
        qx,
        qy,
        qz,
        numberAt(idx.nodeX, left),
        numberAt(idx.nodeY, left),
        numberAt(idx.nodeZ, left),
        numberAt(idx.nodeR, left),
      );
      const boundR = capLowerBound(
        qx,
        qy,
        qz,
        numberAt(idx.nodeX, right),
        numberAt(idx.nodeY, right),
        numberAt(idx.nodeZ, right),
        numberAt(idx.nodeR, right),
      );
      // Descend into the more promising child first so its exact result can
      // prune the other one.
      const firstNode = boundL <= boundR ? left : right;
      const secondNode = boundL <= boundR ? right : left;
      const firstBound = boundL <= boundR ? boundL : boundR;
      const secondBound = boundL <= boundR ? boundR : boundL;
      if (!prunable(firstBound, pruneLimit())) visit(firstNode);
      if (!prunable(secondBound, pruneLimit())) visit(secondNode);
    };

    const rootBound = capLowerBound(
      qx,
      qy,
      qz,
      numberAt(idx.nodeX, idx.root),
      numberAt(idx.nodeY, idx.root),
      numberAt(idx.nodeZ, idx.root),
      numberAt(idx.nodeR, idx.root),
    );
    if (!prunable(rootBound, pruneLimit())) visit(idx.root);
  }

  return {
    snapped: bestSnapped,
    alongMeters: bestAlong,
    deviationMeters: bestDist,
    segmentIndex: bestIndex,
  };
}

/** Length of the route in the metric of every `alongMeters` measured on it. */
export function routeLengthMeters(prepared: PreparedRouteMatcher): number {
  return (prepared as IndexedMatcher)[INTERNALS].prefix.at(-1) ?? 0;
}

/** The place on the route at a distance along it. */
export function routePointAt(prepared: PreparedRouteMatcher, alongMeters: number): LngLat {
  const { prefix } = (prepared as IndexedMatcher)[INTERNALS];
  return positionAt(prepared.geometry, prefix, alongMeters).point;
}

/**
 * How much closer (m) than an earlier one a point has to be for each metre of the
 * route between them, to be the place where a trip begins.
 */
const LATER_PASS_RATIO = 1 / 4;

/**
 * The closest projection on the first pass of the route by a place, or null when
 * the route stays more than `limitMeters` away. A pass ends where the route has
 * gone on for more than that. A point behind it counts only if it is much closer
 * for its distance, as after a sharp bend, and not when the route comes back to
 * the place later.
 */
export function snapOntoFirstPass(
  prepared: PreparedRouteMatcher,
  raw: LngLat,
  limitMeters: number,
): SnapResult | null {
  const idx = (prepared as IndexedMatcher)[INTERNALS];
  if (!idx) throw new Error("not a prepared route matcher");
  const inputPoint = point(raw);
  const maxGap = limitMeters / LATER_PASS_RATIO;

  if (
    idx.exhaustive ||
    idx.edges === 0 ||
    !Number.isFinite(limitMeters) ||
    limitMeters < 0 ||
    !Number.isFinite(raw[0]) ||
    !Number.isFinite(raw[1])
  ) {
    let best: SnapResult | null = null;
    for (let edge = 0; edge < idx.edges; edge++) {
      // Nothing is closer by more than the limit.
      if (best && numberAt(idx.prefix, edge) - best.alongMeters > maxGap) {
        break;
      }
      const projection = projectOntoEdge(idx, edge, inputPoint);
      if (!projection || projection.deviationMeters > limitMeters) continue;
      const gap: number = best ? projection.alongMeters - best.alongMeters : 0;
      const advantage = gap > limitMeters ? gap * LATER_PASS_RATIO : 0;
      if (!best || projection.deviationMeters < best.deviationMeters - advantage) best = projection;
    }
    return best;
  }

  const qLat = degreesToRadians(raw[1]);
  const qLng = degreesToRadians(raw[0]);
  const cosQLat = Math.cos(qLat);
  const qx = cosQLat * Math.cos(qLng);
  const qy = cosQLat * Math.sin(qLng);
  const qz = Math.sin(qLat);

  let best: SnapResult | null = null;
  let stopped = false;
  let alwaysPos = 0;
  const always = idx.always;
  const alwaysLen = always.length;

  const evaluateEdge = (edge: number): void => {
    if (stopped) return;
    if (best && numberAt(idx.prefix, edge) - best.alongMeters > maxGap) {
      stopped = true;
      return;
    }
    const projection = projectOntoEdge(idx, edge, inputPoint);
    if (!projection || projection.deviationMeters > limitMeters) return;
    const gap: number = best ? projection.alongMeters - best.alongMeters : 0;
    const advantage = gap > limitMeters ? gap * LATER_PASS_RATIO : 0;
    if (!best || projection.deviationMeters < best.deviationMeters - advantage) best = projection;
  };

  const drainAlwaysBefore = (edgeLimit: number): void => {
    while (alwaysPos < alwaysLen && !stopped) {
      const alwaysEdge = indexAt(always, alwaysPos);
      if (alwaysEdge >= edgeLimit) break;
      alwaysPos++;
      evaluateEdge(alwaysEdge);
    }
  };

  // `idx.indexed` is strictly ascending and every BVH node covers a contiguous
  // slice `[nodeLo, nodeHi)`, so left-then-right traversal visits indexed edges
  // in exact ascending route order.
  const visit = (node: number): void => {
    if (stopped) return;
    const lo = indexAt(idx.nodeLo, node);
    const firstEdge = indexAt(idx.indexed, lo);
    if (best && numberAt(idx.prefix, firstEdge) - best.alongMeters > maxGap) {
      drainAlwaysBefore(firstEdge);
      if (stopped) return;
      if (best && numberAt(idx.prefix, firstEdge) - best.alongMeters > maxGap) {
        stopped = true;
        return;
      }
    }
    if (counting) counters.visitedNodes++;
    // `best.deviationMeters` is monotonically non-increasing and <= `limitMeters`,
    // so no future edge with deviation > activeLimit can ever beat `best`.
    const activeLimit = best ? best.deviationMeters : limitMeters;
    const bound = capLowerBound(
      qx,
      qy,
      qz,
      numberAt(idx.nodeX, node),
      numberAt(idx.nodeY, node),
      numberAt(idx.nodeZ, node),
      numberAt(idx.nodeR, node),
    );
    if (prunable(bound, activeLimit)) return;
    const left = indexAt(idx.nodeLeft, node);
    if (left < 0) {
      const hi = indexAt(idx.nodeHi, node);
      for (let p = lo; p < hi; p++) {
        if (stopped) return;
        const e = indexAt(idx.indexed, p);
        if (best && numberAt(idx.prefix, e) - best.alongMeters > maxGap) {
          drainAlwaysBefore(e);
          if (stopped) return;
          if (best && numberAt(idx.prefix, e) - best.alongMeters > maxGap) {
            stopped = true;
            return;
          }
        }
        const edgeBound = capLowerBound(
          qx,
          qy,
          qz,
          numberAt(idx.capX, e),
          numberAt(idx.capY, e),
          numberAt(idx.capZ, e),
          numberAt(idx.capR, e),
        );
        const edgeLimit = best ? best.deviationMeters : limitMeters;
        if (prunable(edgeBound, edgeLimit)) continue;
        drainAlwaysBefore(e);
        if (stopped) return;
        evaluateEdge(e);
      }
      return;
    }
    visit(left);
    if (!stopped) visit(indexAt(idx.nodeRight, node));
  };

  if (idx.root >= 0) visit(idx.root);
  drainAlwaysBefore(idx.edges);
  return best;
}

/**
 * The closest projection whose distance along the route lies between
 * `fromMeters` and `toMeters`, or null when that stretch has none. Looks only at
 * the edges of the stretch.
 */
export function snapWithinStretch(
  prepared: PreparedRouteMatcher,
  raw: LngLat,
  fromMeters: number,
  toMeters: number,
): SnapResult | null {
  const idx = (prepared as IndexedMatcher)[INTERNALS];
  if (!idx) throw new Error("not a prepared route matcher");
  const inputPoint = point(raw);
  // The last edge that starts before the stretch, which can end inside it.
  let first = 0;
  let end = idx.edges;
  while (first + 1 < end) {
    const mid = (first + end) >> 1;
    if (numberAt(idx.prefix, mid) < fromMeters) first = mid;
    else end = mid;
  }

  if (
    idx.exhaustive ||
    idx.edges === 0 ||
    !Number.isFinite(raw[0]) ||
    !Number.isFinite(raw[1]) ||
    Number.isNaN(fromMeters) ||
    Number.isNaN(toMeters)
  ) {
    let best: SnapResult | null = null;
    for (let edge = first; edge < idx.edges && numberAt(idx.prefix, edge) <= toMeters; edge++) {
      const projection = projectOntoEdge(idx, edge, inputPoint);
      if (
        projection &&
        projection.alongMeters >= fromMeters &&
        projection.alongMeters <= toMeters &&
        (!best || projection.deviationMeters < best.deviationMeters)
      ) {
        best = projection;
      }
    }
    return best;
  }

  if (numberAt(idx.prefix, first) > toMeters) return null;

  let lo = first;
  let hi = idx.edges - 1;
  if (numberAt(idx.prefix, hi) <= toMeters) {
    lo = hi;
  } else {
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (numberAt(idx.prefix, mid) <= toMeters) lo = mid;
      else hi = mid - 1;
    }
  }
  const last = lo;

  if (last - first < LEAF_EDGES || idx.root < 0) {
    let best: SnapResult | null = null;
    for (let edge = first; edge <= last; edge++) {
      const projection = projectOntoEdge(idx, edge, inputPoint);
      if (
        projection &&
        projection.alongMeters >= fromMeters &&
        projection.alongMeters <= toMeters &&
        (!best || projection.deviationMeters < best.deviationMeters)
      ) {
        best = projection;
      }
    }
    return best;
  }

  let best: SnapResult | null = null;
  let bestEdge = -1;
  let bestDist = Number.POSITIVE_INFINITY;

  const evaluate = (edge: number): void => {
    const projection = projectOntoEdge(idx, edge, inputPoint);
    if (
      !projection ||
      !(projection.alongMeters >= fromMeters && projection.alongMeters <= toMeters)
    ) {
      return;
    }
    if (
      !best ||
      projection.deviationMeters < bestDist ||
      (projection.deviationMeters === bestDist && edge < bestEdge)
    ) {
      best = projection;
      bestEdge = edge;
      bestDist = projection.deviationMeters;
    }
  };

  const always = idx.always;
  if (always.length > 0) {
    let aLo = 0;
    let aHi = always.length;
    while (aLo < aHi) {
      const mid = (aLo + aHi) >> 1;
      if (indexAt(always, mid) < first) aLo = mid + 1;
      else aHi = mid;
    }
    for (let a = aLo; a < always.length; a++) {
      const edge = indexAt(always, a);
      if (edge > last) break;
      evaluate(edge);
    }
  }

  const qLat = degreesToRadians(raw[1]);
  const qLng = degreesToRadians(raw[0]);
  const cosQLat = Math.cos(qLat);
  const qx = cosQLat * Math.cos(qLng);
  const qy = cosQLat * Math.sin(qLng);
  const qz = Math.sin(qLat);

  const overlaps = (node: number): boolean =>
    indexAt(idx.indexed, indexAt(idx.nodeLo, node)) <= last &&
    indexAt(idx.indexed, indexAt(idx.nodeHi, node) - 1) >= first;

  const visit = (node: number): void => {
    if (counting) counters.visitedNodes++;
    const left = indexAt(idx.nodeLeft, node);
    if (left < 0) {
      const nodeHi = indexAt(idx.nodeHi, node);
      for (let p = indexAt(idx.nodeLo, node); p < nodeHi; p++) {
        const e = indexAt(idx.indexed, p);
        if (e < first) continue;
        if (e > last) break;
        const bound = capLowerBound(
          qx,
          qy,
          qz,
          numberAt(idx.capX, e),
          numberAt(idx.capY, e),
          numberAt(idx.capZ, e),
          numberAt(idx.capR, e),
        );
        if (prunable(bound, bestDist)) continue;
        evaluate(e);
      }
      return;
    }
    const right = indexAt(idx.nodeRight, node);
    const leftOverlaps = overlaps(left);
    const rightOverlaps = overlaps(right);
    if (leftOverlaps && rightOverlaps) {
      const boundL = capLowerBound(
        qx,
        qy,
        qz,
        numberAt(idx.nodeX, left),
        numberAt(idx.nodeY, left),
        numberAt(idx.nodeZ, left),
        numberAt(idx.nodeR, left),
      );
      const boundR = capLowerBound(
        qx,
        qy,
        qz,
        numberAt(idx.nodeX, right),
        numberAt(idx.nodeY, right),
        numberAt(idx.nodeZ, right),
        numberAt(idx.nodeR, right),
      );
      const firstNode = boundL <= boundR ? left : right;
      const secondNode = boundL <= boundR ? right : left;
      const firstBound = Math.min(boundL, boundR);
      const secondBound = Math.max(boundL, boundR);
      if (!prunable(firstBound, bestDist)) visit(firstNode);
      if (!prunable(secondBound, bestDist)) visit(secondNode);
    } else if (leftOverlaps) {
      const boundL = capLowerBound(
        qx,
        qy,
        qz,
        numberAt(idx.nodeX, left),
        numberAt(idx.nodeY, left),
        numberAt(idx.nodeZ, left),
        numberAt(idx.nodeR, left),
      );
      if (!prunable(boundL, bestDist)) visit(left);
    } else if (rightOverlaps) {
      const boundR = capLowerBound(
        qx,
        qy,
        qz,
        numberAt(idx.nodeX, right),
        numberAt(idx.nodeY, right),
        numberAt(idx.nodeZ, right),
        numberAt(idx.nodeR, right),
      );
      if (!prunable(boundR, bestDist)) visit(right);
    }
  };

  if (overlaps(idx.root)) {
    const rootBound = capLowerBound(
      qx,
      qy,
      qz,
      numberAt(idx.nodeX, idx.root),
      numberAt(idx.nodeY, idx.root),
      numberAt(idx.nodeZ, idx.root),
      numberAt(idx.nodeR, idx.root),
    );
    if (!prunable(rootBound, bestDist)) visit(idx.root);
  }

  return best;
}

/** Read-only spherical bounding cap on the unit sphere (radius in radians). */
export interface SphericalBoundingCap {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly r: number;
}

/**
 * Conservative spherical cap enclosing every edge of `prepared`, or `null` when
 * the geometry has non-finite or unbounded edges and cannot be pruned by a cap.
 */
export function matcherBoundingCap(prepared: PreparedRouteMatcher): SphericalBoundingCap | null {
  const idx = (prepared as IndexedMatcher)[INTERNALS];
  if (!idx || idx.exhaustive || idx.always.length > 0 || idx.root < 0) return null;
  return {
    x: numberAt(idx.nodeX, idx.root),
    y: numberAt(idx.nodeY, idx.root),
    z: numberAt(idx.nodeZ, idx.root),
    r: numberAt(idx.nodeR, idx.root),
  };
}

/** Unit-sphere direction for a `[lng, lat]` coordinate, matching Turf's conversion. */
export function sphericalUnitVector(p: LngLat): [number, number, number] {
  const lat = degreesToRadians(p[1]);
  const lng = degreesToRadians(p[0]);
  const cosLat = Math.cos(lat);
  return [cosLat * Math.cos(lng), cosLat * Math.sin(lng), Math.sin(lat)];
}

/** Angle (radians) between two unit vectors. */
export const sphericalAngleBetween = angleBetween;

/** Conservative lower bound (metres) from unit vector `q` to any point in a spherical cap. */
export const sphericalCapLowerBoundMeters = capLowerBound;

/** Whether a conservative cap lower bound proves no point inside can beat `limit`. */
export function isSphericalCapPrunable(lowerBound: number, limit: number): boolean {
  if (!Number.isFinite(limit)) return false;
  return prunable(lowerBound, limit);
}

/**
 * Read-only view of the prepared index, for structural tests that have to prove
 * every cap encloses what it claims to.
 */
export interface RouteMatcherShape {
  readonly edges: number;
  readonly indexed: readonly number[];
  readonly always: readonly number[];
  readonly exhaustive: boolean;
  readonly prefix: readonly number[];
  edgeCap(edge: number): { x: number; y: number; z: number; r: number } | null;
  /** Nodes from the root down to (and including) the leaf holding `edge`. */
  ancestorCaps(edge: number): { x: number; y: number; z: number; r: number }[];
}

/** Expose the index's shape. Intended for tests and diagnostics only. */
export function inspectRouteMatcher(prepared: PreparedRouteMatcher): RouteMatcherShape {
  const idx = (prepared as IndexedMatcher)[INTERNALS];
  if (!idx) throw new Error("not a prepared route matcher");
  const indexed = Array.from(idx.indexed);
  return {
    edges: idx.edges,
    indexed,
    always: Array.from(idx.always),
    exhaustive: idx.exhaustive,
    prefix: Array.from(idx.prefix),
    edgeCap(edge) {
      if (!indexed.includes(edge)) return null;
      return {
        x: numberAt(idx.capX, edge),
        y: numberAt(idx.capY, edge),
        z: numberAt(idx.capZ, edge),
        r: numberAt(idx.capR, edge),
      };
    },
    ancestorCaps(edge) {
      const position = indexed.indexOf(edge);
      const chain: { x: number; y: number; z: number; r: number }[] = [];
      if (position < 0 || idx.root < 0) return chain;
      let node = idx.root;
      for (;;) {
        chain.push({
          x: numberAt(idx.nodeX, node),
          y: numberAt(idx.nodeY, node),
          z: numberAt(idx.nodeZ, node),
          r: numberAt(idx.nodeR, node),
        });
        const left = indexAt(idx.nodeLeft, node);
        if (left < 0) return chain;
        node = position < indexAt(idx.nodeHi, left) ? left : indexAt(idx.nodeRight, node);
      }
    },
  };
}
