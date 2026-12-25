import type { LngLat, Waypoint } from "@openmapx/core";

/** Keep the selected point in the trip. Only the routing request uses the
 * associated entrance supplied by a place selection or projected by the API. */
export function routeTarget(stop: Pick<Waypoint, "coords" | "place"> | undefined): LngLat | null {
  if (!stop?.coords) return null;
  return stop.place?.placeId && stop.place.routingEntrance
    ? stop.place.routingEntrance
    : stop.coords;
}
