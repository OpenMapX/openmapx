import { cumulativeDistances, type LngLat, routeFingerprint } from "@openmapx/core/navigation";

/** What is derived from the line of a route. */
export interface RouteLine {
  /** The distance from the start to each point. */
  cumulative: number[];
  lengthMeters: number;
  /** Names the line in the ids of its cues. */
  fingerprint: string;
}

const lines = new WeakMap<object, RouteLine>();

/**
 * What is derived from a route's line, worked out once. A committed session
 * never changes, and a trip gets another line only with another `routeId`, when
 * it starts or its route is replaced. So the same array is the same line, as it
 * is for the index the engine keeps (`prepareRouteMatcher`).
 */
export function routeLine(geometry: readonly (readonly number[])[]): RouteLine {
  const known = lines.get(geometry);
  if (known) return known;
  const points = geometry as LngLat[];
  const cumulative = cumulativeDistances(points);
  const line = {
    cumulative,
    lengthMeters: cumulative.at(-1) ?? 0,
    fingerprint: routeFingerprint(points),
  };
  lines.set(geometry, line);
  return line;
}
