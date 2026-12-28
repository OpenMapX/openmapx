// SERVER-ONLY, loaded when hours with a public-holiday rule need it.
import { decodePolyline } from "@openmapx/mobility-core/polyline";
import { HOLIDAY_STATES } from "./holidayStates.generated";

/** How far off the simplified outlines a place still counts to a state, in degrees. */
const MAX_DISTANCE = 1;

interface Outline {
  state: string;
  rings: [number, number][][];
  west: number;
  south: number;
  east: number;
  north: number;
}

const outlines = new Map<string, Outline[]>();

function outlinesOf(country: string): Outline[] {
  let states = outlines.get(country);
  if (!states) {
    states = Object.entries(HOLIDAY_STATES[country] ?? {}).map(([state, encoded]) => {
      const rings = encoded.map((ring) => decodePolyline(ring, 2));
      const lons = rings.flat().map(([lon]) => lon);
      const lats = rings.flat().map(([, lat]) => lat);
      return {
        state,
        rings,
        west: Math.min(...lons),
        south: Math.min(...lats),
        east: Math.max(...lons),
        north: Math.max(...lats),
      };
    });
    outlines.set(country, states);
  }
  return states;
}

function contains({ rings }: Outline, lon: number, lat: number): boolean {
  let inside = false;
  for (const ring of rings) {
    let [ax, ay] = ring.at(-1) as [number, number];
    for (const [bx, by] of ring) {
      if (ay > lat !== by > lat && lon < ((bx - ax) * (lat - ay)) / (by - ay) + ax) {
        inside = !inside;
      }
      [ax, ay] = [bx, by];
    }
  }
  return inside;
}

/** The square of the distance to an outline, in degrees of latitude. */
function squaredDistance({ rings }: Outline, lon: number, lat: number): number {
  const scale = Math.cos((lat * Math.PI) / 180);
  let nearest = Number.POSITIVE_INFINITY;
  for (const ring of rings) {
    let [ax, ay] = ring.at(-1) as [number, number];
    for (const [bx, by] of ring) {
      const dx = (bx - ax) * scale;
      const dy = by - ay;
      const px = (lon - ax) * scale;
      const py = lat - ay;
      const along = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy || 1)));
      nearest = Math.min(nearest, (px - along * dx) ** 2 + (py - along * dy) ** 2);
      [ax, ay] = [bx, by];
    }
  }
  return nearest;
}

/**
 * The ISO 3166-2 code of the state a point is in, for the countries where public
 * holidays differ from state to state. The outlines are simplified, so a point
 * off the coast or on a small island counts to the nearest state.
 */
export function holidayStateAt(country: string, lon: number, lat: number): string | undefined {
  const nearby = outlinesOf(country).filter(
    ({ west, south, east, north }) =>
      lon > west - MAX_DISTANCE &&
      lon < east + MAX_DISTANCE &&
      lat > south - MAX_DISTANCE &&
      lat < north + MAX_DISTANCE,
  );
  let found = nearby.find((outline) => contains(outline, lon, lat));
  if (!found) {
    let nearest = MAX_DISTANCE ** 2;
    for (const outline of nearby) {
      const distance = squaredDistance(outline, lon, lat);
      if (distance < nearest) [found, nearest] = [outline, distance];
    }
  }
  return found?.state || undefined;
}
