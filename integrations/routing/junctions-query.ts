import type { JunctionLookupPoint } from "@openmapx/core";

const AROUND_RADIUS_METERS = 20;

/**
 * One Overpass statement per point, joined into the single shared query. Ways
 * come back whether or not they carry destination tags: an untagged
 * carriageway through the split is still the evidence that the route is on a
 * motorway there.
 */
export function buildJunctionsQuery(points: JunctionLookupPoint[]): string {
  const statements = points
    .map(
      (point) =>
        `way(around:${AROUND_RADIUS_METERS},${point.trace
          .map(([lng, lat]) => `${lat},${lng}`)
          .join(",")})["highway"~"^(motorway|trunk|motorway_link|trunk_link)$"];`,
    )
    .join("");
  return `[out:json][timeout:25];(${statements});out body geom;`;
}
