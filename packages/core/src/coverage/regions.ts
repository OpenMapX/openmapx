import type { IsochroneGeometry } from "../types/routing";
import { pointInIsochroneGeometry } from "../utils/pointInPolygon";
import type { RegionKey, RegionRelation, StreamRegionEvidence, Wgs84Bounds } from "./types";

export interface RegionDescriptor {
  key: RegionKey;
  aliases?: readonly string[];
  bounds?: Wgs84Bounds;
}

export interface RegionRelationResult {
  relation: RegionRelation;
  reason: "key" | "bounds" | "unknown" | "invalid";
}

function validLatitude(value: number): boolean {
  return Number.isFinite(value) && value >= -90 && value <= 90;
}

function validLongitude(value: number): boolean {
  return Number.isFinite(value) && value >= -180 && value <= 180;
}

/**
 * Validate a WGS84 box. A west value greater than east is a valid dateline
 * crossing and is intentionally represented as two longitude intervals.
 */
export function isValidWgs84Bounds(bounds: readonly number[]): bounds is Wgs84Bounds {
  if (bounds.length !== 4) return false;
  const [west = Number.NaN, south = Number.NaN, east = Number.NaN, north = Number.NaN] = bounds;
  return (
    validLongitude(west) &&
    validLongitude(east) &&
    validLatitude(south) &&
    validLatitude(north) &&
    south < north &&
    west !== east
  );
}

function longitudeIntervals(bounds: Wgs84Bounds): Array<[number, number]> {
  const [west, , east] = bounds;
  return west < east
    ? [[west, east]]
    : [
        [west, 180],
        [-180, east],
      ];
}

function intervalOverlap(a: [number, number], b: [number, number]): boolean {
  return a[0] < b[1] && b[0] < a[1];
}

function containsLongitude(outer: Wgs84Bounds, inner: Wgs84Bounds): boolean {
  return longitudeIntervals(inner).every((innerInterval) =>
    longitudeIntervals(outer).some(
      (outerInterval) =>
        outerInterval[0] <= innerInterval[0] && outerInterval[1] >= innerInterval[1],
    ),
  );
}

function overlapsBounds(a: Wgs84Bounds, b: Wgs84Bounds): boolean {
  const [, southA, , northA] = a;
  const [, southB, , northB] = b;
  if (northA <= southB || northB <= southA) return false;
  return longitudeIntervals(a).some((aInterval) =>
    longitudeIntervals(b).some((bInterval) => intervalOverlap(aInterval, bInterval)),
  );
}

function sameBounds(a: Wgs84Bounds, b: Wgs84Bounds): boolean {
  return a.every((value, index) => value === b[index]);
}

function normalizedKeys(region: RegionDescriptor): Set<string> {
  return new Set([region.key, ...(region.aliases ?? [])]);
}

/**
 * Relate source evidence to a selected region. Exact named associations win;
 * geometry is only used when both boxes are valid and never implies a full
 * political-region claim from a provider's country or source id.
 */
export function relateRegions(
  selected: RegionDescriptor,
  source: Pick<StreamRegionEvidence, "keys" | "bounds">,
): RegionRelationResult {
  const selectedKeys = normalizedKeys(selected);
  if (source.keys.some((key) => selectedKeys.has(key))) {
    return { relation: "exact", reason: "key" };
  }

  // Different IDs alone do not imply disjointness: extracts and declared
  // scopes can overlap or nest. Use geometry when both sides supply it.
  if (selected.bounds && !isValidWgs84Bounds(selected.bounds)) {
    return { relation: "unknown", reason: "invalid" };
  }
  if (source.bounds && !isValidWgs84Bounds(source.bounds)) {
    return { relation: "unknown", reason: "invalid" };
  }
  if (!selected.bounds || !source.bounds) return { relation: "unknown", reason: "unknown" };
  if (!overlapsBounds(selected.bounds, source.bounds)) {
    return { relation: "disjoint", reason: "bounds" };
  }
  if (sameBounds(selected.bounds, source.bounds)) return { relation: "exact", reason: "bounds" };
  if (containsBounds(source.bounds, selected.bounds)) {
    return { relation: "contains", reason: "bounds" };
  }
  return { relation: "intersects", reason: "bounds" };
}

function containsBounds(outer: Wgs84Bounds, inner: Wgs84Bounds): boolean {
  const [, southOuter, , northOuter] = outer;
  const [, southInner, , northInner] = inner;
  return southOuter <= southInner && northOuter >= northInner && containsLongitude(outer, inner);
}

/**
 * Where a request asks about: a point `[lon, lat]`, or a box
 * `[west, south, east, north]`. A polygon or line is asked about by its box.
 */
export type CoverageArea = readonly [number, number] | Wgs84Bounds;

/**
 * Whether a provider's data covers a request's area. `partial` is an area
 * that only partly overlaps the coverage; `unknown` is a provider without a
 * known coverage, or an area that is not valid.
 */
export type CoverageAnswer = "covered" | "partial" | "not-covered" | "unknown";

/**
 * A region's boundary: closed outer rings of `[lon, lat]`, with exclusion
 * rings that cut holes into any of them, as an Osmosis `.poly` holds it.
 */
export interface CoveragePolygon {
  outer: readonly (readonly (readonly [number, number])[])[];
  exclusions: readonly (readonly (readonly [number, number])[])[];
}

const polygonGeometries = new WeakMap<CoveragePolygon, IsochroneGeometry>();

/** The boundary as a MultiPolygon for the shared point-in-polygon test. */
function geometryOf(polygon: CoveragePolygon): IsochroneGeometry {
  let geometry = polygonGeometries.get(polygon);
  if (!geometry) {
    // The shared test only reads the rings.
    const holes = polygon.exclusions as unknown as number[][][];
    geometry = {
      type: "MultiPolygon",
      coordinates: (polygon.outer as unknown as number[][][]).map((ring) => [ring, ...holes]),
    } as IsochroneGeometry;
    polygonGeometries.set(polygon, geometry);
  }
  return geometry;
}

type Point = readonly [number, number];

/** Split a straight leg at every ring crossing. Membership is constant
 * between crossings, including for a narrow inlet or an exclusion ring. */
function legCovered(polygon: CoveragePolygon, from: Point, to: Point): boolean {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const cuts = [0, 1];
  for (const ring of [...polygon.outer, ...polygon.exclusions]) {
    let a = ring.at(-1);
    for (const b of ring) {
      if (a) {
        const ex = b[0] - a[0],
          ey = b[1] - a[1];
        const denominator = dx * ey - dy * ex;
        if (denominator !== 0) {
          const x = a[0] - from[0],
            y = a[1] - from[1];
          const t = (x * ey - y * ex) / denominator;
          const u = (x * dy - y * dx) / denominator;
          if (t > 0 && t < 1 && u >= 0 && u <= 1) cuts.push(t);
        }
      }
      a = b;
    }
  }
  cuts.sort((a, b) => a - b);
  return cuts.every((end, i) => {
    const start = cuts[i - 1];
    if (start === undefined || start === end) return true;
    const t = (start + end) / 2;
    return pointInIsochroneGeometry([from[0] + t * dx, from[1] + t * dy], geometryOf(polygon));
  });
}

/** As for boxes, split the short way across the dateline at the seam.
 * Do not interpret a Pacific crossing as a trip through Greenwich. */
function routeLegCovered(polygon: CoveragePolygon, from: Point, to: Point): boolean {
  if (Math.abs(to[0] - from[0]) <= 180) return legCovered(polygon, from, to);
  const [east, west] = from[0] > to[0] ? [from, to] : [to, from];
  const span = 360 + west[0] - east[0];
  const latitude = span ? east[1] + ((180 - east[0]) / span) * (west[1] - east[1]) : east[1];
  return legCovered(polygon, east, [180, latitude]) && legCovered(polygon, [-180, latitude], west);
}

/** All consecutive legs must fit in one extract. Unknown keeps the engine in order. */
export function relateRouteCoverage(
  coverage: readonly CoveragePolygon[] | undefined,
  points: readonly Point[],
): CoverageAnswer {
  if (!coverage?.length || !points.length) return "unknown";
  let anyInside = false;
  for (const polygon of coverage) {
    const inside = points.map((p) => relatePolygon(polygon, p) === "covered");
    anyInside ||= inside.some(Boolean);
    if (
      inside.every(Boolean) &&
      points.every((point, i) => {
        const previous = points[i - 1];
        return !previous || routeLegCovered(polygon, previous, point);
      })
    )
      return "covered";
  }
  return anyInside ? "partial" : "not-covered";
}

/** One box `[west, south, east, north]` that does not cross the antimeridian. */
function relateBox(polygon: CoveragePolygon, box: Wgs84Bounds): CoverageAnswer {
  const [west, south, east, north] = box;
  const corners: [number, number][] = [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
  ];
  const inside = corners.map((corner) => pointInIsochroneGeometry(corner, geometryOf(polygon)));
  // The boundary reaches into the box whenever one of its vertices does.
  const boundaryInBox = [...polygon.outer, ...polygon.exclusions].some((ring) =>
    ring.some(([lon, lat]) => lon > west && lon < east && lat > south && lat < north),
  );
  if (!boundaryInBox && inside.every(Boolean)) {
    // A diamond-shaped hole can touch all four sides without a vertex strictly inside.
    if (
      polygon.exclusions.some(
        (ring) =>
          ring.length > 0 &&
          ring.every(([x, y]) => x >= west && x <= east && y >= south && y <= north),
      )
    )
      return "partial";
    return corners.every((corner, i) => {
      const previous = corners.at(i - 1);
      return previous && legCovered(polygon, previous, corner);
    })
      ? "covered"
      : "partial";
  }
  if (boundaryInBox || inside.some(Boolean)) return "partial";
  // A thin strip can still cross the box between its corners. Clip each
  // segment to the open interior so mere contact does not imply overlap.
  for (const ring of [...polygon.outer, ...polygon.exclusions]) {
    let a = ring.at(-1);
    for (const b of ring) {
      if (a && crossesInterior(a, b, box)) return "partial";
      a = b;
    }
  }
  return "not-covered";
}

function crossesInterior([x, y]: Point, [u, v]: Point, [west, south, east, north]: Wgs84Bounds) {
  if (
    Math.max(x, u) <= west ||
    Math.min(x, u) >= east ||
    Math.max(y, v) <= south ||
    Math.min(y, v) >= north
  )
    return false;
  if (x === u || y === v) return true;
  const left = (west - x) / (u - x),
    right = (east - x) / (u - x);
  const bottom = (south - y) / (v - y),
    top = (north - y) / (v - y);
  return (
    Math.max(0, Math.min(left, right), Math.min(bottom, top)) <
    Math.min(1, Math.max(left, right), Math.max(bottom, top))
  );
}

function relatePolygon(polygon: CoveragePolygon, area: CoverageArea): CoverageAnswer {
  if (area.length === 2)
    return pointInIsochroneGeometry([area[0], area[1]], geometryOf(polygon))
      ? "covered"
      : "not-covered";
  const [west, south, east, north] = area;
  if (west < east) return relateBox(polygon, area);
  // A box across the antimeridian is two boxes, each just short of the seam
  // that a boundary split there shares.
  const seam = 180 - 1e-9;
  const left = relateBox(polygon, [west, south, seam, north]);
  const right = relateBox(polygon, [-seam, south, east, north]);
  return left === right ? left : "partial";
}

/**
 * Relate a request's area to a provider's coverage: one or more region
 * boundaries. The area is covered when one boundary holds all of it, not
 * covered when it reaches none, and otherwise partial. A box is judged by its
 * corners and by whether a boundary reaches into its interior. A box with
 * all corners inside must also have all four edges inside.
 */
export function relateCoverage(
  coverage: readonly CoveragePolygon[] | undefined,
  area: CoverageArea | undefined,
): CoverageAnswer {
  if (!coverage?.length || !area) return "unknown";
  if (area.length === 2) {
    if (!validLongitude(area[0]) || !validLatitude(area[1])) return "unknown";
  } else if (!isValidWgs84Bounds(area)) return "unknown";
  const answers = coverage.map((polygon) => relatePolygon(polygon, area));
  if (answers.includes("covered")) return "covered";
  return answers.every((answer) => answer === "not-covered") ? "not-covered" : "partial";
}

/** The area of a request about several points `[lon, lat]`: their box, or the one point. */
export function coverageAreaOfPoints(
  points: readonly (readonly [number, number])[],
): CoverageArea | undefined {
  const [first] = points;
  if (!first) return undefined;
  let [west, south] = first;
  let [east, north] = first;
  for (const [lon, lat] of points) {
    west = Math.min(west, lon);
    east = Math.max(east, lon);
    south = Math.min(south, lat);
    north = Math.max(north, lat);
  }
  if (west === east && south === north) return first;
  // A box needs extent on both axes: points along one meridian or parallel.
  const pad = 1e-6;
  return west === east
    ? [west - pad, south, east + pad, north]
    : south === north
      ? [west, south - pad, east, north + pad]
      : [west, south, east, north];
}

export function regionKeyForExtract(id: string): RegionKey {
  return `extract:${id}`;
}

export function regionKeyForCountry(code: string): RegionKey {
  return `country:${code.trim().toUpperCase()}`;
}

export function isCountryRegionKey(key: string): boolean {
  return /^country:[A-Z]{2,3}$/.test(key);
}

export function isExtractRegionKey(key: string): boolean {
  return key.startsWith("extract:") && key.length > "extract:".length;
}
