import {
  angularDifference,
  bearingBetween,
  haversineDistance,
  itemAt,
  type JunctionLookupPoint,
  type JunctionLookupResult,
  type JunctionWay,
  type LngLat,
  type OsmLaneTags,
} from "@openmapx/core";
import { parseWgs84Point, parseWgs84PointList } from "@openmapx/integration-framework";
import { hashKey, round } from "./closure-exclusions.js";

/**
 * `POST /navigation/junctions`: the OSM lane data behind the maneuver arrows. All uncached decision points of a request share one Overpass query
 * (one polyline `around` statement per point over its route trace, never a fan
 * of extrapolated circles); the merged result is handed back out per point by
 * proximity to that point's trace. Cached per point for a week.
 */

/** Bounds of the request body. */
const MAX_POINTS = 40;
const MIN_TRACE_VERTICES = 2;
const MAX_TRACE_VERTICES = 8;

/**
 * A way from the shared result belongs to a point when one of its nodes lies
 * within this of the point's trace. Wider than the `around` radius so a way
 * matched by its segment passing between two trace vertices still qualifies.
 */
const TRACE_MATCH_METERS = 60;
/** Approach ways must head the route's way and end at most this far upstream. */
const APPROACH_BEARING_TOLERANCE_DEG = 35;
const APPROACH_MAX_UPSTREAM_METERS = 450;
/** Below this the way end sits on the decision point and its side is moot. */
const END_ON_POINT_METERS = 5;
/**
 * A carriageway within this of the decision point is the road the route is
 * on. The route shape follows OSM's own centreline, so the real road passes
 * within a few metres; the neighbouring carriageway of a dual road lies
 * further out and runs the other way.
 */
const ON_CARRIAGEWAY_METERS = 10;
/** Keys carrying lane directions or branch destinations. */
const LANE_TAG = /^(destination|turn)(:|$)/;

export const JUNCTION_CACHE_TTL_SECONDS = 7 * 86_400;

/** Parse the request body; `null` means a 400. */
export function parseJunctionPoints(body: unknown): JunctionLookupPoint[] | null {
  if (!body || typeof body !== "object") return null;
  const raw = (body as { points?: unknown }).points;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_POINTS) return null;
  const points: JunctionLookupPoint[] = [];
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== "object") return null;
    const entry = candidate as { lng?: unknown; lat?: unknown; bearing?: unknown; trace?: unknown };
    const centre = parseWgs84Point(entry.lng, entry.lat);
    if (!centre) return null;
    if (
      typeof entry.bearing !== "number" ||
      !Number.isFinite(entry.bearing) ||
      entry.bearing < 0 ||
      entry.bearing >= 360
    ) {
      return null;
    }
    const trace = parseWgs84PointList(entry.trace, {
      min: MIN_TRACE_VERTICES,
      max: MAX_TRACE_VERTICES,
    });
    if (!trace) return null;
    points.push({
      lng: centre[0],
      lat: centre[1],
      bearing: entry.bearing,
      trace: trace.map(([lng, lat]) => [lng, lat] as LngLat),
    });
  }
  return points;
}

/** The per-point cache key: position to ~10 m, bearing to 10°. */
export function junctionCacheKey(point: JunctionLookupPoint): string {
  return hashKey("cache:nav:junction-ways:v4", [
    round(point.lng, 4),
    round(point.lat, 4),
    round(point.bearing / 10, 0) * 10,
  ]);
}

export { buildJunctionsQuery } from "./junctions-query.js";

export interface OverpassWayElement {
  type: string;
  id: number;
  tags?: Record<string, string>;
  nodes?: number[];
  geometry?: Array<{ lat: number; lon: number } | null>;
}

/** Tags the route reads off an approach or ramp way. */
function laneTags(tags: Record<string, string>): OsmLaneTags {
  const lanes = Number(tags.lanes);
  // On two-way trunk roads `lanes` counts both directions. A travel-direction
  // count needs separate tags, which this lookup does not currently resolve.
  const oneWay =
    ["yes", "1", "true", "-1"].includes(tags.oneway ?? "") ||
    (tags.oneway === undefined && ["motorway", "motorway_link"].includes(tags.highway ?? ""));
  return {
    ...(oneWay && Number.isInteger(lanes) && lanes > 0 ? { lanes } : {}),
    ...(tags["turn:lanes"] ? { turnLanes: tags["turn:lanes"] } : {}),
    ...(tags["destination:lanes"] ? { destinationLanes: tags["destination:lanes"] } : {}),
    ...(tags["destination:ref:lanes"]
      ? { destinationRefLanes: tags["destination:ref:lanes"] }
      : {}),
    ...(tags["destination:symbol:lanes"]
      ? { destinationSymbolLanes: tags["destination:symbol:lanes"] }
      : {}),
    ...(tags["destination:colour:lanes"]
      ? { destinationColourLanes: tags["destination:colour:lanes"] }
      : {}),
    ...(tags.destination ? { destination: tags.destination } : {}),
    ...(tags["destination:ref"] ? { destinationRef: tags["destination:ref"] } : {}),
    ...(tags["destination:symbol"] ? { destinationSymbol: tags["destination:symbol"] } : {}),
    ...(tags["destination:int_ref"] ? { destinationInt: tags["destination:int_ref"] } : {}),
    ...(tags["junction:ref"] ? { junctionRef: tags["junction:ref"] } : {}),
  };
}

const GRID_CELL_DEG = 0.005;
const GRID_OFFSET = 65_536;
const GRID_STRIDE = 131_072;
const MAX_INDEXED_WAY_CELLS = 64;
const MAX_QUERY_CELLS = 256;
const TRACE_LAT_PAD_DEG = TRACE_MATCH_METERS / 110_000 + 1e-4;

function packGridCell(cx: number, cy: number): number {
  return (cx + GRID_OFFSET) * GRID_STRIDE + (cy + GRID_OFFSET);
}

interface PreparedJunctionWay {
  readonly element: OverpassWayElement;
  readonly geometry: readonly { lat: number; lon: number }[];
  readonly tagged: boolean;
  readonly minLng: number;
  readonly minLat: number;
  readonly maxLng: number;
  readonly maxLat: number;
  readonly inSafeBounds: boolean;
}

interface PreparedJunctionElements {
  readonly length: number;
  readonly first: OverpassWayElement | undefined;
  readonly mid: OverpassWayElement | undefined;
  readonly last: OverpassWayElement | undefined;
  readonly ways: readonly PreparedJunctionWay[];
  readonly grid: Map<number, number[]>;
  readonly overflow: readonly number[];
  readonly seen: Int32Array;
  stamp: number;
}

const PREPARED_JUNCTION_CACHE = new WeakMap<OverpassWayElement[], PreparedJunctionElements>();

function prepareJunctionElements(elements: OverpassWayElement[]): PreparedJunctionElements {
  const ways: PreparedJunctionWay[] = [];
  const grid = new Map<number, number[]>();
  const overflow: number[] = [];

  for (let i = 0; i < elements.length; i++) {
    const element = elements[i];
    if (element?.type !== "way" || !element.geometry || element.geometry.length < 2) {
      continue;
    }
    const rawGeometry = element.geometry;
    let hasNull = false;
    let minLng = Number.POSITIVE_INFINITY;
    let minLat = Number.POSITIVE_INFINITY;
    let maxLng = Number.NEGATIVE_INFINITY;
    let maxLat = Number.NEGATIVE_INFINITY;
    let inSafeBounds = true;

    for (let j = 0; j < rawGeometry.length; j++) {
      const node = rawGeometry[j];
      if (node === null || node === undefined) {
        hasNull = true;
        break;
      }
      const lon = node.lon;
      const lat = node.lat;
      if (
        !Number.isFinite(lon) ||
        !Number.isFinite(lat) ||
        Math.abs(lat) > 85 ||
        Math.abs(lon) > 179.9
      ) {
        inSafeBounds = false;
      }
      if (lon < minLng) minLng = lon;
      if (lon > maxLng) maxLng = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    if (hasNull) continue;

    const tags = element.tags;
    let tagged = false;
    if (tags) {
      for (const key of Object.keys(tags)) {
        if (LANE_TAG.test(key)) {
          tagged = true;
          break;
        }
      }
    }

    const wayIdx = ways.length;
    ways.push({
      element,
      geometry: rawGeometry as readonly { lat: number; lon: number }[],
      tagged,
      minLng,
      minLat,
      maxLng,
      maxLat,
      inSafeBounds,
    });

    if (!inSafeBounds) {
      overflow.push(wayIdx);
      continue;
    }
    const x0 = Math.floor(minLng / GRID_CELL_DEG);
    const x1 = Math.floor(maxLng / GRID_CELL_DEG);
    const y0 = Math.floor(minLat / GRID_CELL_DEG);
    const y1 = Math.floor(maxLat / GRID_CELL_DEG);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_INDEXED_WAY_CELLS) {
      overflow.push(wayIdx);
      continue;
    }
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = packGridCell(x, y);
        const bucket = grid.get(key);
        if (bucket) bucket.push(wayIdx);
        else grid.set(key, [wayIdx]);
      }
    }
  }

  return {
    length: elements.length,
    first: elements[0],
    mid: elements[elements.length >> 1],
    last: elements[elements.length - 1],
    ways,
    grid,
    overflow,
    seen: new Int32Array(ways.length),
    stamp: 0,
  };
}

function getPreparedJunctionElements(elements: OverpassWayElement[]): PreparedJunctionElements {
  const cached = PREPARED_JUNCTION_CACHE.get(elements);
  if (
    cached &&
    cached.length === elements.length &&
    cached.first === elements[0] &&
    cached.mid === elements[elements.length >> 1] &&
    cached.last === elements[elements.length - 1]
  ) {
    return cached;
  }
  const prepared = prepareJunctionElements(elements);
  PREPARED_JUNCTION_CACHE.set(elements, prepared);
  return prepared;
}

/** Metres from `(nodeLng, nodeLat)` to the nearest point on the polyline, in a local planar frame. */
function distanceToPolylineScalar(
  nodeLng: number,
  nodeLat: number,
  polyline: readonly LngLat[],
): number {
  const metresPerDegLng = 111_320 * Math.cos((nodeLat * Math.PI) / 180);
  let best = Number.POSITIVE_INFINITY;
  for (let i = 1; i < polyline.length; i++) {
    const a = itemAt(polyline, i - 1);
    const b = itemAt(polyline, i);
    const ax = (a[0] - nodeLng) * metresPerDegLng;
    const ay = (a[1] - nodeLat) * 111_320;
    const bx = (b[0] - nodeLng) * metresPerDegLng;
    const by = (b[1] - nodeLat) * 111_320;
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    // The node is the local origin, so the projection parameter is of (0, 0).
    const t = lengthSq === 0 ? 0 : Math.min(Math.max(-(ax * dx + ay * dy) / lengthSq, 0), 1);
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

/** Map one prepared Overpass way and its travel-order nodes to a `JunctionWay` and point distance. */
function mapWayFromNodes(
  element: OverpassWayElement,
  nodes: LngLat[],
  centre: LngLat,
): { way: JunctionWay; pointDistance: number } {
  const tags = element.tags ?? {};

  // The bearing is read at the node nearest the decision point, from the
  // segment leaving it (or arriving at it, at the way's end): a ramp curves
  // away within a few nodes, so its far end says nothing about the split.
  let nearest = 0;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < nodes.length; i++) {
    const node = itemAt(nodes, i);
    const distance = haversineDistance(node, centre);
    if (distance < nearestDistance) {
      nearest = i;
      nearestDistance = distance;
    }
  }
  const wayNode = `node of way ${element.id}`;
  const bearing =
    nearest === nodes.length - 1
      ? bearingBetween(itemAt(nodes, nearest - 1, wayNode), itemAt(nodes, nearest, wayNode))
      : bearingBetween(itemAt(nodes, nearest, wayNode), itemAt(nodes, nearest + 1, wayNode));

  // Signed distance of the way's travel end: positive when the way leads into
  // the point (its end lies upstream of it), negative when it runs away from it.
  const end = itemAt(nodes, nodes.length - 1, wayNode);
  const endDistance = haversineDistance(end, centre);
  const endBearing = bearingBetween(itemAt(nodes, nodes.length - 2, wayNode), end);
  const leadsIn =
    endDistance < END_ON_POINT_METERS ||
    angularDifference(bearingBetween(end, centre), endBearing) <= 90;

  const centreLng = centre[0];
  const centreLat = centre[1];
  const metresPerDegLng = 111_320 * Math.cos((centreLat * Math.PI) / 180);
  let first = -1;
  let last = -1;
  let pointDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i + 1 < nodes.length; i++) {
    const a = itemAt(nodes, i, wayNode);
    const b = itemAt(nodes, i + 1, wayNode);
    const ax = (a[0] - centreLng) * metresPerDegLng;
    const ay = (a[1] - centreLat) * 111_320;
    const bx = (b[0] - centreLng) * metresPerDegLng;
    const by = (b[1] - centreLat) * 111_320;
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    const t = lengthSq === 0 ? 0 : Math.min(Math.max(-(ax * dx + ay * dy) / lengthSq, 0), 1);
    const dist = Math.hypot(ax + t * dx, ay + t * dy);
    pointDistance = Math.min(pointDistance, dist);
    if (dist <= 500) {
      if (first === -1) first = i;
      last = i + 1;
    }
  }
  if (first === -1) {
    first = 0;
    last = nodes.length - 1;
  }

  const local = nodes.slice(first, last + 1);
  const geometry =
    local.length <= 128
      ? local
      : Array.from({ length: 128 }, (_, i) =>
          itemAt(nodes, first + Math.round((i * (local.length - 1)) / 127), wayNode),
        );
  return {
    way: {
      wayId: element.id,
      highway: tags.highway ?? "",
      ...(tags.ref ? { ref: tags.ref } : {}),
      ...(tags.name ? { name: tags.name } : {}),
      bearing,
      endDistanceMeters: leadsIn ? endDistance : -endDistance,
      startDistanceMeters: haversineDistance(itemAt(nodes, 0, wayNode), centre),
      tags: laneTags(tags),
      geometry,
    },
    pointDistance,
  };
}

/**
 * The approach ways and ramps of one point from the shared Overpass result.
 * Ways matched by another point's statement are dropped by their distance to
 * this point's trace; the bearing filter then tells the parallel carriageway
 * from the searched one where the 20 m spatial window cannot.
 */
export function mapJunctionWays(
  elements: OverpassWayElement[],
  point: JunctionLookupPoint,
): Omit<JunctionLookupResult, "index"> {
  const prepared = getPreparedJunctionElements(elements);
  if (prepared.ways.length === 0 || point.trace.length < 2) {
    return { approach: [], ramps: [], onMotorway: false };
  }

  let tMinLng = Number.POSITIVE_INFINITY;
  let tMinLat = Number.POSITIVE_INFINITY;
  let tMaxLng = Number.NEGATIVE_INFINITY;
  let tMaxLat = Number.NEGATIVE_INFINITY;
  let traceSafe = Number.isFinite(point.lat) && Number.isFinite(point.lng);
  for (let i = 0; i < point.trace.length; i++) {
    const v = itemAt(point.trace, i);
    const lng = v[0];
    const lat = v[1];
    if (
      !Number.isFinite(lng) ||
      !Number.isFinite(lat) ||
      Math.abs(lat) > 85 ||
      Math.abs(lng) > 179.9
    ) {
      traceSafe = false;
    }
    if (lng < tMinLng) tMinLng = lng;
    if (lng > tMaxLng) tMaxLng = lng;
    if (lat < tMinLat) tMinLat = lat;
    if (lat > tMaxLat) tMaxLat = lat;
  }

  const maxAbsLat = Math.max(Math.abs(tMinLat), Math.abs(tMaxLat), Math.abs(point.lat));
  const lngPad =
    TRACE_LAT_PAD_DEG /
    Math.max(Math.cos((Math.min(89, maxAbsLat + TRACE_LAT_PAD_DEG) * Math.PI) / 180), 0.01);
  const qMinLat = tMinLat - TRACE_LAT_PAD_DEG;
  const qMaxLat = tMaxLat + TRACE_LAT_PAD_DEG;
  const qMinLng = tMinLng - lngPad;
  const qMaxLng = tMaxLng + lngPad;

  let canUseGrid =
    traceSafe &&
    maxAbsLat + TRACE_LAT_PAD_DEG < 89 &&
    tMaxLng - tMinLng < 180 &&
    qMinLng > -179.9 &&
    qMaxLng < 179.9;

  let candidateIndices: number[] | null = null;
  if (canUseGrid) {
    const x0 = Math.floor(qMinLng / GRID_CELL_DEG);
    const x1 = Math.floor(qMaxLng / GRID_CELL_DEG);
    const y0 = Math.floor(qMinLat / GRID_CELL_DEG);
    const y1 = Math.floor(qMaxLat / GRID_CELL_DEG);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_QUERY_CELLS) {
      canUseGrid = false;
    } else {
      let stamp = prepared.stamp + 1;
      if (stamp >= 0x7fff_ffff) {
        prepared.seen.fill(0);
        stamp = 1;
      }
      prepared.stamp = stamp;
      const seen = prepared.seen;
      const collected: number[] = [];
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          const bucket = prepared.grid.get(packGridCell(x, y));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const idx = itemAt(bucket, k);
            if (seen[idx] !== stamp) {
              seen[idx] = stamp;
              collected.push(idx);
            }
          }
        }
      }
      for (let k = 0; k < prepared.overflow.length; k++) {
        const idx = itemAt(prepared.overflow, k);
        if (seen[idx] !== stamp) {
          seen[idx] = stamp;
          collected.push(idx);
        }
      }
      if (collected.length > 1) collected.sort((a, b) => a - b);
      candidateIndices = collected;
    }
  }

  const centre: LngLat = [point.lng, point.lat];
  const matched: { way: JunctionWay; tagged: boolean; nodeIds: number[]; pointDistance: number }[] =
    [];

  const count = candidateIndices ? candidateIndices.length : prepared.ways.length;
  for (let c = 0; c < count; c++) {
    const idx = candidateIndices ? itemAt(candidateIndices, c) : c;
    const entry = itemAt(prepared.ways, idx);
    if (
      canUseGrid &&
      entry.inSafeBounds &&
      (entry.maxLat < qMinLat ||
        entry.minLat > qMaxLat ||
        entry.maxLng < qMinLng ||
        entry.minLng > qMaxLng)
    ) {
      continue;
    }

    const rawGeom = entry.geometry;
    let nearTrace = false;
    for (let j = 0; j < rawGeom.length; j++) {
      const node = itemAt(rawGeom, j);
      if (distanceToPolylineScalar(node.lon, node.lat, point.trace) <= TRACE_MATCH_METERS) {
        nearTrace = true;
        break;
      }
    }
    if (!nearTrace) continue;

    const element = entry.element;
    const reverse = element.tags?.oneway === "-1";
    const nodes: LngLat[] = new Array(rawGeom.length);
    if (reverse) {
      for (let j = 0; j < rawGeom.length; j++) {
        const node = itemAt(rawGeom, rawGeom.length - 1 - j);
        nodes[j] = [node.lon, node.lat];
      }
    } else {
      for (let j = 0; j < rawGeom.length; j++) {
        const node = itemAt(rawGeom, j);
        nodes[j] = [node.lon, node.lat];
      }
    }

    const { way, pointDistance } = mapWayFromNodes(element, nodes, centre);
    let nodeIds: number[] = [];
    if (
      Array.isArray(element.nodes) &&
      element.nodes.length === nodes.length &&
      element.nodes.every((id) => Number.isSafeInteger(id) && id > 0)
    ) {
      nodeIds = [...element.nodes];
      if (reverse) nodeIds.reverse();
    }
    matched.push({ way, tagged: entry.tagged, nodeIds, pointDistance });
  }
  const carriageways = matched.filter(
    ({ way, pointDistance }) =>
      !way.highway.includes("_link") &&
      pointDistance <= ON_CARRIAGEWAY_METERS &&
      angularDifference(way.bearing, point.bearing) <= APPROACH_BEARING_TOLERANCE_DEG,
  );
  const onMotorway = carriageways.length > 0;
  const laneWays = matched
    .filter(
      ({ way, tagged }) =>
        tagged || (!way.highway.includes("_link") && way.tags.lanes !== undefined),
    )
    .map((entry) => entry.way);
  const approach = laneWays.filter(
    (way) =>
      !way.highway.includes("_link") &&
      angularDifference(way.bearing, point.bearing) <= APPROACH_BEARING_TOLERANCE_DEG &&
      way.endDistanceMeters >= 0 &&
      way.endDistanceMeters <= APPROACH_MAX_UPSTREAM_METERS,
  );
  const ramps = laneWays.filter((way) => way.highway.includes("_link"));
  const nearestApproach = [...approach].sort(
    (a, b) => a.endDistanceMeters - b.endDistanceMeters,
  )[0];
  const splitNode = matched.find(({ way }) => way.wayId === nearestApproach?.wayId)?.nodeIds.at(-1);
  const outgoing =
    splitNode === undefined
      ? []
      : matched
          .filter(
            ({ way, nodeIds }) => nodeIds[0] === splitNode && way.wayId !== nearestApproach?.wayId,
          )
          .map(({ way }) => way);
  return {
    approach,
    ramps,
    onMotorway,
    ...(outgoing.length > 0 ? { outgoing, outgoingApproachWayId: nearestApproach?.wayId } : {}),
  };
}
