import type { LngLat } from "@openmapx/core";

export function worldOffset(lng: number, reference: number): number {
  return Math.abs(reference - lng) <= 180 ? 0 : 360 * Math.round((reference - lng) / 360);
}

/** Place a point in the copy of the map nearest its neighbour. */
export function pointNear<T extends GeoJSON.Position>(
  point: T,
  neighbour: GeoJSON.Position | undefined,
): T {
  const lng = point[0];
  const reference = neighbour?.[0];
  if (lng === undefined || reference === undefined) return point;
  const offset = worldOffset(lng, reference);
  // Keep the position's tuple shape, including any imported height.
  return offset ? (point.with(0, lng + offset) as T) : point;
}

/** MapLibre repeats the line, but project() needs the visible copy for the duration label. */
export function lineInView(line: LngLat[], center: number): LngLat[] {
  const offset = line[0] && worldOffset(line[0][0], center);
  return offset ? line.map(([lng, lat]) => [lng + offset, lat]) : line;
}

/**
 * Keep each segment short across the date line. Preserve vertex indices for
 * progress and attribution, leaving the original route for requests and sharing.
 */
export function lineOnMap<T extends GeoJSON.Position>(
  geometry: T[],
  start?: GeoJSON.Position,
): T[] {
  let previous = start;
  let line: T[] | undefined;
  for (const [index, point] of geometry.entries()) {
    const local = pointNear(point, previous);
    if (local !== point) {
      line ??= geometry.slice();
      line[index] = local;
    }
    previous = local;
  }
  return line ?? geometry;
}

export function routeOnMap<T extends { geometry: LngLat[] }>(route: T): T {
  const geometry = lineOnMap(route.geometry);
  return geometry === route.geometry ? route : { ...route, geometry };
}
