import { haversineDistance, type LngLat } from "@openmapx/core";

/** Worth a word from here on: a house set back or a large car park is closer to its road. */
const MIN_GAP_METRES = 300;

/** The way left between a requested point and the route, in a straight line. */
export interface RouteGap {
  metres: number;
  line: [LngLat, LngLat];
}

function gap(from: LngLat | null | undefined, to: LngLat | null | undefined): RouteGap | null {
  if (!from || !to) return null;
  const metres = haversineDistance(from, to);
  return metres >= MIN_GAP_METRES ? { metres, line: [from, to] } : null;
}

/**
 * Where a route begins or ends away from the points it was requested for (see
 * `routeTarget`). A routing engine takes the closest suitable road, which is far
 * off where none leads to the place or where its map data ends.
 */
export function routeGaps(
  geometry: readonly LngLat[] | undefined,
  origin: LngLat | null,
  destination: LngLat | null,
): { start: RouteGap | null; end: RouteGap | null } {
  return {
    start: gap(origin, geometry?.[0]),
    end: gap(geometry?.at(-1), destination),
  };
}
