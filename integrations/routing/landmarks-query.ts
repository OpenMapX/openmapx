export interface LandmarkPoint {
  lat: number;
  lon: number;
}

const AROUND_RADIUS_METERS = 150;

/**
 * One query for all points. Nodes come with their position, ways with their
 * outline (the distance rule measures to the nearest edge of a building), and
 * relations with their centre only, since member geometry can be large.
 */
export function buildLandmarksQuery(points: LandmarkPoint[]): string {
  const filters = [
    '["amenity"~"^(fuel|place_of_worship|pharmacy|fast_food)$"]',
    '["shop"="supermarket"]',
  ];
  const statements = points
    .flatMap((point) =>
      filters.map(
        (filter) => `nwr(around:${AROUND_RADIUS_METERS},${point.lat},${point.lon})${filter};`,
      ),
    )
    .join("");
  return `[out:json][timeout:25];(${statements})->.l;node.l->.ln;way.l->.lw;rel.l->.lr;.ln out body;.lw out tags geom;.lr out center tags;`;
}
