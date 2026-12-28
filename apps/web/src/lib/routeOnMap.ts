import type { LngLat } from "@openmapx/core";

function worldOffset(lng: number, reference: number): number {
  return Math.abs(reference - lng) <= 180 ? 0 : 360 * Math.round((reference - lng) / 360);
}

/** Place a point in the copy of the map nearest its neighbour. */
export function pointNear(point: LngLat, neighbour: LngLat | undefined): LngLat {
  const offset = neighbour && worldOffset(point[0], neighbour[0]);
  return offset ? [point[0] + offset, point[1]] : point;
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
export function lineOnMap(geometry: LngLat[], start?: LngLat): LngLat[] {
  let previous = start;
  let line: LngLat[] | undefined;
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
