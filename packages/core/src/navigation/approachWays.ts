import type { LngLat } from "../types/geometry";
import { haversineDistance } from "../utils/coordinates";

/** How close a matched edge must end to the maneuver point to be its approach. */
const APPROACH_END_M = 5;
const APPROACH_GRID_THRESHOLD = 256;
/** ~11.1 m latitude cell > APPROACH_END_M (5 m), so ±1 lat cell covers all matches. */
const APPROACH_CELL_DEG = 0.0001;
const APPROACH_METRES_PER_DEG_LOWER = 111_000;
const APPROACH_MAX_LAT = 85;
const APPROACH_MAX_LNG = 179.9;
const APPROACH_MAX_LNG_RANGE = 16;
const APPROACH_KEY_OFFSET = 2_000_000;
const APPROACH_KEY_STRIDE = 4_000_000;
const APPROACH_PAD_EPS_DEG = 1e-9;

function packApproachCellKey(cx: number, cy: number): number {
  return (cx + APPROACH_KEY_OFFSET) * APPROACH_KEY_STRIDE + (cy + APPROACH_KEY_OFFSET);
}

function findApproachEdgeIndexLinear(
  point: LngLat,
  geometry: readonly LngLat[],
  edges: readonly { wayId: number; endShapeIndex: number }[],
): number {
  const pointLat = point[1];
  const validPointLat = Math.abs(pointLat) <= 90;
  let nearest = APPROACH_END_M;
  let bestEdgeIndex = -1;
  for (let edgeIndex = 0; edgeIndex < edges.length; edgeIndex++) {
    const edge = edges[edgeIndex];
    if (!edge) continue;
    const end = geometry[edge.endShapeIndex];
    if (!end) continue;
    if (
      validPointLat &&
      Math.abs(end[1] - pointLat) > APPROACH_CELL_DEG &&
      Math.abs(end[1]) <= 90
    ) {
      continue;
    }
    const distance = haversineDistance(end, point);
    if (distance <= nearest) {
      nearest = distance;
      bestEdgeIndex = edgeIndex;
    }
  }
  return bestEdgeIndex;
}

/**
 * The OSM way the car arrives on at each maneuver (immersive navigation spec
 * §4.2, §9.2): the matched edge whose end lies nearest the maneuver point,
 * within 5 m; on a tie the later one in route order. Nearest rather than last,
 * because an outgoing way split a few metres past the junction also ends
 * within 5 m. Maneuvers without such an edge get no entry, so the lane
 * highlight draws nothing there.
 */
export function approachWayIdsFromWindow(
  maneuverPoints: readonly { stepIndex: number; point: LngLat }[],
  matched: {
    geometry: readonly LngLat[];
    edges: readonly { wayId: number; endShapeIndex: number }[];
  },
): Record<number, number> {
  const ids: Record<number, number> = {};
  const { geometry, edges } = matched;
  if (maneuverPoints.length === 0 || edges.length === 0 || geometry.length === 0) return ids;

  if (maneuverPoints.length * edges.length <= APPROACH_GRID_THRESHOLD) {
    for (const { stepIndex, point } of maneuverPoints) {
      const bestEdgeIndex = findApproachEdgeIndexLinear(point, geometry, edges);
      if (bestEdgeIndex >= 0) {
        const bestEdge = edges[bestEdgeIndex];
        if (bestEdge) ids[stepIndex] = bestEdge.wayId;
      }
    }
    return ids;
  }

  const cells = new Map<number, number[]>();
  const overflowEdges: number[] = [];

  for (let edgeIndex = 0; edgeIndex < edges.length; edgeIndex++) {
    const edge = edges[edgeIndex];
    if (!edge) continue;
    const end = geometry[edge.endShapeIndex];
    if (!end) continue;
    const lng = end[0];
    const lat = end[1];
    if (
      !Number.isFinite(lng) ||
      !Number.isFinite(lat) ||
      Math.abs(lat) > APPROACH_MAX_LAT ||
      Math.abs(lng) > APPROACH_MAX_LNG
    ) {
      overflowEdges.push(edgeIndex);
      continue;
    }
    const key = packApproachCellKey(
      Math.floor(lng / APPROACH_CELL_DEG),
      Math.floor(lat / APPROACH_CELL_DEG),
    );
    const bucket = cells.get(key);
    if (bucket) bucket.push(edgeIndex);
    else cells.set(key, [edgeIndex]);
  }

  const padLat = APPROACH_END_M / APPROACH_METRES_PER_DEG_LOWER + APPROACH_PAD_EPS_DEG;

  for (const { stepIndex, point } of maneuverPoints) {
    const lng = point[0];
    const lat = point[1];
    if (
      !Number.isFinite(lng) ||
      !Number.isFinite(lat) ||
      Math.abs(lat) > APPROACH_MAX_LAT ||
      Math.abs(lng) > APPROACH_MAX_LNG
    ) {
      const bestEdgeIndex = findApproachEdgeIndexLinear(point, geometry, edges);
      if (bestEdgeIndex >= 0) {
        const bestEdge = edges[bestEdgeIndex];
        if (bestEdge) ids[stepIndex] = bestEdge.wayId;
      }
      continue;
    }

    const cosLat = Math.cos(
      (Math.min(APPROACH_MAX_LAT, Math.abs(lat) + APPROACH_CELL_DEG) * Math.PI) / 180,
    );
    const padLng = APPROACH_END_M / (APPROACH_METRES_PER_DEG_LOWER * cosLat) + APPROACH_PAD_EPS_DEG;
    const lngRange = Math.ceil(padLng / APPROACH_CELL_DEG);
    if (!Number.isFinite(lngRange) || lngRange > APPROACH_MAX_LNG_RANGE) {
      const bestEdgeIndex = findApproachEdgeIndexLinear(point, geometry, edges);
      if (bestEdgeIndex >= 0) {
        const bestEdge = edges[bestEdgeIndex];
        if (bestEdge) ids[stepIndex] = bestEdge.wayId;
      }
      continue;
    }

    let nearest = APPROACH_END_M;
    let bestEdgeIndex = -1;

    for (const edgeIndex of overflowEdges) {
      const edge = edges[edgeIndex];
      if (!edge) continue;
      const end = geometry[edge.endShapeIndex];
      if (!end) continue;
      if (Math.abs(end[1] - lat) > APPROACH_CELL_DEG && Math.abs(end[1]) <= 90) continue;
      const distance = haversineDistance(end, point);
      if (distance < nearest || (distance === nearest && edgeIndex > bestEdgeIndex)) {
        nearest = distance;
        bestEdgeIndex = edgeIndex;
      }
    }

    const minCx = Math.floor((lng - padLng) / APPROACH_CELL_DEG);
    const maxCx = Math.floor((lng + padLng) / APPROACH_CELL_DEG);
    const minCy = Math.floor((lat - padLat) / APPROACH_CELL_DEG);
    const maxCy = Math.floor((lat + padLat) / APPROACH_CELL_DEG);

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = cells.get(packApproachCellKey(cx, cy));
        if (!bucket) continue;
        for (const edgeIndex of bucket) {
          const edge = edges[edgeIndex];
          if (!edge) continue;
          const end = geometry[edge.endShapeIndex];
          if (!end) continue;
          const distance = haversineDistance(end, point);
          if (distance < nearest || (distance === nearest && edgeIndex > bestEdgeIndex)) {
            nearest = distance;
            bestEdgeIndex = edgeIndex;
          }
        }
      }
    }

    if (bestEdgeIndex >= 0) {
      const bestEdge = edges[bestEdgeIndex];
      if (bestEdge) ids[stepIndex] = bestEdge.wayId;
    }
  }

  return ids;
}
