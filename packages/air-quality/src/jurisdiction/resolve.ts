import { readFileSync } from "node:fs";

import type { Feature, FeatureCollection, Geometry, Position } from "geojson";

import metadata from "../data/jurisdiction/metadata.json";
import type { AirQualityProgramId, AirQualityStandardId } from "../types";
import type { JurisdictionFeatureProperties } from "./generate";
import { resolveProgramEntry } from "./registry";

export interface JurisdictionResolution {
  countryCode: string | null;
  subdivisionCode: string | null;
  programId: AirQualityProgramId | null;
  localStandardId: AirQualityStandardId | null;
  resolution: "boundary-artifact" | "ambiguous" | "unresolved";
  resolverId: string;
  resolverRevision: string;
  requestHintMatched: boolean | null;
  requiresCommunityMatch: boolean;
}

const EPSILON = 1.1102230246251565e-16;
const SPLITTER = 134217729;
const CCW_ERR_BOUND_A = (3 + 16 * EPSILON) * EPSILON;
const Y_SLAB_MIN_EDGES = 32;
const FEATURE_GRID_MIN_POLYGONS = 16;
const GLOBAL_GRID_COLS = 180;
const GLOBAL_GRID_ROWS = 90;

interface RingSlabIndex {
  readonly xs: Float64Array;
  readonly ys: Float64Array;
  readonly slabCount: number;
  readonly invSlabHeight: number;
  readonly slabOffsets: Uint32Array;
  readonly slabEdges: Uint32Array;
}

interface IndexedRing {
  readonly coords: Position[];
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  slabIndex: RingSlabIndex | null;
}

interface IndexedPolygon {
  readonly rings: IndexedRing[];
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly countryCode: string | null;
}

interface PolygonSpatialGrid {
  readonly minX: number;
  readonly minY: number;
  readonly cols: number;
  readonly rows: number;
  readonly invCellWidth: number;
  readonly invCellHeight: number;
  readonly offsets: Uint32Array;
  readonly indices: Uint32Array;
}

interface IndexedFeature {
  readonly countryCode: string | null;
  readonly subdivisionCode: string | null;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly polygons: IndexedPolygon[];
  grid: PolygonSpatialGrid | null;
}

interface JurisdictionSpatialIndex {
  readonly ambiguousPolygons: IndexedPolygon[];
  readonly ambiguousGrid: PolygonSpatialGrid;
  readonly countryPolygons: IndexedPolygon[];
  readonly countryGrid: PolygonSpatialGrid;
  readonly subdivisionsByCountry: Map<string, IndexedFeature[]>;
}

let cachedIndex: JurisdictionSpatialIndex | undefined;

/**
 * Exact equivalent of robust-predicates `orient2d(ax, ay, bx, by, 0, 0)`.
 * Because the third point is fixed at the origin, the adaptive tail terms
 * vanish identically and the fallback reduces to a four-term Shewchuk expansion.
 */
function orient2dZero(ax: number, ay: number, bx: number, by: number): number {
  const detleft = ay * bx;
  const detright = ax * by;
  const det = detleft - detright;
  const detsum = Math.abs(detleft + detright);
  if (Math.abs(det) >= CCW_ERR_BOUND_A * detsum) return det;

  const s1 = ax * by;
  let c = SPLITTER * ax;
  let ahi = c - (c - ax);
  let alo = ax - ahi;
  c = SPLITTER * by;
  let bhi = c - (c - by);
  let blo = by - bhi;
  const s0 = alo * blo - (s1 - ahi * bhi - alo * bhi - ahi * blo);

  const t1 = ay * bx;
  c = SPLITTER * ay;
  ahi = c - (c - ay);
  alo = ay - ahi;
  c = SPLITTER * bx;
  bhi = c - (c - bx);
  blo = bx - bhi;
  const t0 = alo * blo - (t1 - ahi * bhi - alo * bhi - ahi * blo);

  let i = s0 - t0;
  let bvirt = s0 - i;
  const b0 = s0 - (i + bvirt) + (bvirt - t0);
  const j = s1 + i;
  bvirt = j - s1;
  const zero = s1 - (j - bvirt) + (i - bvirt);
  i = zero - t1;
  bvirt = zero - i;
  const b1 = zero - (i + bvirt) + (bvirt - t1);
  const u3 = j + i;
  bvirt = u3 - j;
  const b2 = j - (u3 - bvirt) + (i - bvirt);
  const b3 = u3;

  return -(b0 + b1 + b2 + b3);
}

function clampBucket(value: number, min: number, invStep: number, count: number): number {
  const bucket = Math.floor((value - min) * invStep);
  if (bucket < 0) return 0;
  if (bucket >= count) return count - 1;
  return bucket;
}

function buildRingSlabIndex(ring: IndexedRing): RingSlabIndex {
  const { coords, minY, maxY } = ring;
  const vertexCount = coords.length;
  const edgeCount = vertexCount - 1;
  const xs = new Float64Array(vertexCount);
  const ys = new Float64Array(vertexCount);
  for (let i = 0; i < vertexCount; i += 1) {
    const point = coords[i];
    xs[i] = point?.[0] ?? 0;
    ys[i] = point?.[1] ?? 0;
  }

  const span = maxY - minY;
  const slabCount = span > 0 ? Math.min(512, Math.max(8, Math.ceil(edgeCount / 8))) : 1;
  const invSlabHeight = span > 0 ? slabCount / span : 0;
  const counts = new Uint32Array(slabCount);

  for (let e = 0; e < edgeCount; e += 1) {
    const y1 = ys[e] ?? 0;
    const y2 = ys[e + 1] ?? 0;
    const eyMin = Math.min(y1, y2);
    const eyMax = Math.max(y1, y2);
    const s0 = clampBucket(eyMin, minY, invSlabHeight, slabCount);
    const s1 = clampBucket(eyMax, minY, invSlabHeight, slabCount);
    for (let s = s0; s <= s1; s += 1) {
      counts[s] = (counts[s] ?? 0) + 1;
    }
  }

  const slabOffsets = new Uint32Array(slabCount + 1);
  let total = 0;
  for (let s = 0; s < slabCount; s += 1) {
    slabOffsets[s] = total;
    total += counts[s] ?? 0;
  }
  slabOffsets[slabCount] = total;

  const cursor = new Uint32Array(slabOffsets.subarray(0, slabCount));
  const slabEdges = new Uint32Array(total);
  for (let e = 0; e < edgeCount; e += 1) {
    const y1 = ys[e] ?? 0;
    const y2 = ys[e + 1] ?? 0;
    const eyMin = Math.min(y1, y2);
    const eyMax = Math.max(y1, y2);
    const s0 = clampBucket(eyMin, minY, invSlabHeight, slabCount);
    const s1 = clampBucket(eyMax, minY, invSlabHeight, slabCount);
    for (let s = s0; s <= s1; s += 1) {
      const pos = cursor[s] ?? 0;
      slabEdges[pos] = e;
      cursor[s] = pos + 1;
    }
  }

  return { xs, ys, slabCount, invSlabHeight, slabOffsets, slabEdges };
}

/**
 * Matches point-in-polygon-hao contour winding and boundary classification.
 * Returns -1 when the point lies on the ring boundary (hao result `0`),
 * otherwise returns the crossing count contribution for this ring.
 */
function testRing(ring: IndexedRing, x: number, y: number): number {
  if (x < ring.minX || x > ring.maxX || y < ring.minY || y > ring.maxY) return 0;

  const edgeCount = ring.coords.length - 1;
  if (edgeCount <= 0) return 0;

  if (edgeCount > Y_SLAB_MIN_EDGES) {
    let index = ring.slabIndex;
    if (index === null) {
      index = buildRingSlabIndex(ring);
      ring.slabIndex = index;
    }
    const slab = clampBucket(y, ring.minY, index.invSlabHeight, index.slabCount);
    const start = index.slabOffsets[slab] ?? 0;
    const end = index.slabOffsets[slab + 1] ?? 0;
    const { xs, ys, slabEdges } = index;
    let crossings = 0;
    for (let i = start; i < end; i += 1) {
      const e = slabEdges[i] ?? 0;
      const v1 = (ys[e] ?? 0) - y;
      const v2 = (ys[e + 1] ?? 0) - y;
      if (v1 === 0 && v2 === 0) {
        const u1 = (xs[e] ?? 0) - x;
        const u2 = (xs[e + 1] ?? 0) - x;
        if ((u2 <= 0 && u1 >= 0) || (u1 <= 0 && u2 >= 0)) return -1;
      } else if ((v2 >= 0 && v1 <= 0) || (v2 <= 0 && v1 >= 0)) {
        const u1 = (xs[e] ?? 0) - x;
        const u2 = (xs[e + 1] ?? 0) - x;
        const f = orient2dZero(u1, u2, v1, v2);
        if (f === 0) return -1;
        if ((f > 0 && v2 > 0 && v1 <= 0) || (f < 0 && v2 <= 0 && v1 > 0)) crossings += 1;
      }
    }
    return crossings;
  }

  const coords = ring.coords;
  const first = coords[0];
  let u1 = (first?.[0] ?? 0) - x;
  let v1 = (first?.[1] ?? 0) - y;
  let crossings = 0;
  for (let i = 0; i < edgeCount; i += 1) {
    const next = coords[i + 1];
    const u2 = (next?.[0] ?? 0) - x;
    const v2 = (next?.[1] ?? 0) - y;
    if (v1 === 0 && v2 === 0) {
      if ((u2 <= 0 && u1 >= 0) || (u1 <= 0 && u2 >= 0)) return -1;
    } else if ((v2 >= 0 && v1 <= 0) || (v2 <= 0 && v1 >= 0)) {
      const f = orient2dZero(u1, u2, v1, v2);
      if (f === 0) return -1;
      if ((f > 0 && v2 > 0 && v1 <= 0) || (f < 0 && v2 <= 0 && v1 > 0)) crossings += 1;
    }
    u1 = u2;
    v1 = v2;
  }
  return crossings;
}

function pointInIndexedPolygon(poly: IndexedPolygon, x: number, y: number): boolean {
  if (x < poly.minX || x > poly.maxX || y < poly.minY || y > poly.maxY) return false;
  let crossings = 0;
  const rings = poly.rings;
  for (let i = 0; i < rings.length; i += 1) {
    const ring = rings[i];
    if (ring === undefined) continue;
    const result = testRing(ring, x, y);
    if (result === -1) return true;
    crossings += result;
  }
  return (crossings & 1) !== 0;
}

function buildPolygonGrid(
  polygons: readonly IndexedPolygon[],
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  cols: number,
  rows: number,
): PolygonSpatialGrid {
  const width = maxX - minX;
  const height = maxY - minY;
  const invCellWidth = width > 0 ? cols / width : 0;
  const invCellHeight = height > 0 ? rows / height : 0;
  const cellCount = cols * rows;
  const counts = new Uint32Array(cellCount);

  for (let p = 0; p < polygons.length; p += 1) {
    const poly = polygons[p];
    if (poly === undefined || poly.minX > poly.maxX || poly.minY > poly.maxY) continue;
    const c0 = clampBucket(poly.minX, minX, invCellWidth, cols);
    const c1 = clampBucket(poly.maxX, minX, invCellWidth, cols);
    const r0 = clampBucket(poly.minY, minY, invCellHeight, rows);
    const r1 = clampBucket(poly.maxY, minY, invCellHeight, rows);
    for (let r = r0; r <= r1; r += 1) {
      const rowOffset = r * cols;
      for (let c = c0; c <= c1; c += 1) {
        counts[rowOffset + c] = (counts[rowOffset + c] ?? 0) + 1;
      }
    }
  }

  const offsets = new Uint32Array(cellCount + 1);
  let total = 0;
  for (let cell = 0; cell < cellCount; cell += 1) {
    offsets[cell] = total;
    total += counts[cell] ?? 0;
  }
  offsets[cellCount] = total;

  const cursor = new Uint32Array(offsets.subarray(0, cellCount));
  const indices = new Uint32Array(total);
  for (let p = 0; p < polygons.length; p += 1) {
    const poly = polygons[p];
    if (poly === undefined || poly.minX > poly.maxX || poly.minY > poly.maxY) continue;
    const c0 = clampBucket(poly.minX, minX, invCellWidth, cols);
    const c1 = clampBucket(poly.maxX, minX, invCellWidth, cols);
    const r0 = clampBucket(poly.minY, minY, invCellHeight, rows);
    const r1 = clampBucket(poly.maxY, minY, invCellHeight, rows);
    for (let r = r0; r <= r1; r += 1) {
      const rowOffset = r * cols;
      for (let c = c0; c <= c1; c += 1) {
        const cell = rowOffset + c;
        const pos = cursor[cell] ?? 0;
        indices[pos] = p;
        cursor[cell] = pos + 1;
      }
    }
  }

  return { minX, minY, cols, rows, invCellWidth, invCellHeight, offsets, indices };
}

function indexFeature(feature: Feature<Geometry, JurisdictionFeatureProperties>): IndexedFeature {
  const { geometry, bbox, properties } = feature;
  const rawPolygons: Position[][][] =
    geometry.type === "Polygon"
      ? [geometry.coordinates]
      : geometry.type === "MultiPolygon"
        ? geometry.coordinates
        : [];
  const fMinX = bbox ? bbox[0] : Number.NEGATIVE_INFINITY;
  const fMinY = bbox ? bbox[1] : Number.NEGATIVE_INFINITY;
  const fMaxX = bbox ? bbox[2] : Number.POSITIVE_INFINITY;
  const fMaxY = bbox ? bbox[3] : Number.POSITIVE_INFINITY;

  const polygons: IndexedPolygon[] = [];
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (let p = 0; p < rawPolygons.length; p += 1) {
    const rawRings = rawPolygons[p];
    if (rawRings === undefined || rawRings.length === 0) continue;
    const rings: IndexedRing[] = [];
    let pMinX = Number.POSITIVE_INFINITY;
    let pMinY = Number.POSITIVE_INFINITY;
    let pMaxX = Number.NEGATIVE_INFINITY;
    let pMaxY = Number.NEGATIVE_INFINITY;

    for (let r = 0; r < rawRings.length; r += 1) {
      const coords = rawRings[r];
      if (coords === undefined || coords.length === 0) continue;
      const first = coords[0];
      const last = coords[coords.length - 1];
      if (first && last && first[0] !== last[0] && first[1] !== last[1]) {
        throw new Error("First and last coordinates in a ring must be the same");
      }
      let rMinX = Number.POSITIVE_INFINITY;
      let rMinY = Number.POSITIVE_INFINITY;
      let rMaxX = Number.NEGATIVE_INFINITY;
      let rMaxY = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < coords.length; i += 1) {
        const pt = coords[i];
        if (pt === undefined) continue;
        const x = pt[0] ?? 0;
        const y = pt[1] ?? 0;
        if (x < rMinX) rMinX = x;
        if (x > rMaxX) rMaxX = x;
        if (y < rMinY) rMinY = y;
        if (y > rMaxY) rMaxY = y;
      }
      rings.push({ coords, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, slabIndex: null });
      if (rMinX < pMinX) pMinX = rMinX;
      if (rMaxX > pMaxX) pMaxX = rMaxX;
      if (rMinY < pMinY) pMinY = rMinY;
      if (rMaxY > pMaxY) pMaxY = rMaxY;
    }

    const clampedMinX = Math.max(pMinX, fMinX);
    const clampedMinY = Math.max(pMinY, fMinY);
    const clampedMaxX = Math.min(pMaxX, fMaxX);
    const clampedMaxY = Math.min(pMaxY, fMaxY);
    if (clampedMinX <= clampedMaxX && clampedMinY <= clampedMaxY) {
      polygons.push({
        rings,
        minX: clampedMinX,
        minY: clampedMinY,
        maxX: clampedMaxX,
        maxY: clampedMaxY,
        countryCode: properties.countryCode,
      });
      if (clampedMinX < minX) minX = clampedMinX;
      if (clampedMaxX > maxX) maxX = clampedMaxX;
      if (clampedMinY < minY) minY = clampedMinY;
      if (clampedMaxY > maxY) maxY = clampedMaxY;
    }
  }

  return {
    countryCode: properties.countryCode,
    subdivisionCode: properties.subdivisionCode,
    minX,
    minY,
    maxX,
    maxY,
    polygons,
    grid: null,
  };
}

function featureContainsPoint(feature: IndexedFeature, x: number, y: number): boolean {
  if (x < feature.minX || x > feature.maxX || y < feature.minY || y > feature.maxY) return false;
  const { polygons } = feature;
  if (polygons.length > FEATURE_GRID_MIN_POLYGONS) {
    let grid = feature.grid;
    if (grid === null) {
      const dim = Math.min(32, Math.max(8, Math.ceil(Math.sqrt(polygons.length))));
      grid = buildPolygonGrid(
        polygons,
        feature.minX,
        feature.minY,
        feature.maxX,
        feature.maxY,
        dim,
        dim,
      );
      feature.grid = grid;
    }
    const c = clampBucket(x, grid.minX, grid.invCellWidth, grid.cols);
    const r = clampBucket(y, grid.minY, grid.invCellHeight, grid.rows);
    const cell = r * grid.cols + c;
    const start = grid.offsets[cell] ?? 0;
    const end = grid.offsets[cell + 1] ?? 0;
    for (let i = start; i < end; i += 1) {
      const poly = polygons[grid.indices[i] ?? 0];
      if (poly !== undefined && pointInIndexedPolygon(poly, x, y)) return true;
    }
    return false;
  }

  for (let i = 0; i < polygons.length; i += 1) {
    const poly = polygons[i];
    if (poly !== undefined && pointInIndexedPolygon(poly, x, y)) return true;
  }
  return false;
}

function getSpatialIndex(): JurisdictionSpatialIndex {
  if (cachedIndex === undefined) {
    const artifact = JSON.parse(
      readFileSync(new URL("../data/jurisdiction/supported.geojson", import.meta.url), "utf8"),
    ) as FeatureCollection<Geometry, JurisdictionFeatureProperties>;

    const ambiguousPolygons: IndexedPolygon[] = [];
    const countryPolygons: IndexedPolygon[] = [];
    const subdivisionsByCountry = new Map<string, IndexedFeature[]>();

    for (let i = 0; i < artifact.features.length; i += 1) {
      const feature = artifact.features[i];
      if (feature === undefined) continue;
      const indexed = indexFeature(feature);
      const { kind, countryCode } = feature.properties;
      if (kind === "ambiguous") {
        for (let p = 0; p < indexed.polygons.length; p += 1) {
          const poly = indexed.polygons[p];
          if (poly !== undefined) ambiguousPolygons.push(poly);
        }
      } else if (kind === "country") {
        for (let p = 0; p < indexed.polygons.length; p += 1) {
          const poly = indexed.polygons[p];
          if (poly !== undefined) countryPolygons.push(poly);
        }
      } else if (kind === "subdivision" && countryCode !== null) {
        let list = subdivisionsByCountry.get(countryCode);
        if (list === undefined) {
          list = [];
          subdivisionsByCountry.set(countryCode, list);
        }
        list.push(indexed);
      }
    }

    cachedIndex = {
      ambiguousPolygons,
      ambiguousGrid: buildPolygonGrid(
        ambiguousPolygons,
        -180,
        -90,
        180,
        90,
        GLOBAL_GRID_COLS,
        GLOBAL_GRID_ROWS,
      ),
      countryPolygons,
      countryGrid: buildPolygonGrid(
        countryPolygons,
        -180,
        -90,
        180,
        90,
        GLOBAL_GRID_COLS,
        GLOBAL_GRID_ROWS,
      ),
      subdivisionsByCountry,
    };
  }
  return cachedIndex;
}

export function resolveJurisdiction(input: {
  latitude: number;
  longitude: number;
  at: string;
  countryHint?: string;
  subdivisionHint?: string;
}): JurisdictionResolution {
  if (
    !Number.isFinite(input.latitude) ||
    input.latitude < -90 ||
    input.latitude > 90 ||
    !Number.isFinite(input.longitude) ||
    input.longitude < -180 ||
    input.longitude > 180
  )
    throw new RangeError("Coordinates are outside WGS84 bounds");

  const x = input.longitude;
  const y = input.latitude;
  const index = getSpatialIndex();
  const base = { resolverId: metadata.resolverId, resolverRevision: metadata.resolverRevision };

  const { ambiguousGrid, ambiguousPolygons } = index;
  const globalCol = clampBucket(
    x,
    ambiguousGrid.minX,
    ambiguousGrid.invCellWidth,
    ambiguousGrid.cols,
  );
  const globalRow = clampBucket(
    y,
    ambiguousGrid.minY,
    ambiguousGrid.invCellHeight,
    ambiguousGrid.rows,
  );
  const globalCell = globalRow * ambiguousGrid.cols + globalCol;

  const ambStart = ambiguousGrid.offsets[globalCell] ?? 0;
  const ambEnd = ambiguousGrid.offsets[globalCell + 1] ?? 0;
  for (let i = ambStart; i < ambEnd; i += 1) {
    const poly = ambiguousPolygons[ambiguousGrid.indices[i] ?? 0];
    if (poly !== undefined && pointInIndexedPolygon(poly, x, y)) {
      return {
        ...base,
        countryCode: null,
        subdivisionCode: null,
        programId: null,
        localStandardId: null,
        resolution: "ambiguous",
        requestHintMatched: null,
        requiresCommunityMatch: false,
      };
    }
  }

  const { countryGrid, countryPolygons } = index;
  const countryStart = countryGrid.offsets[globalCell] ?? 0;
  const countryEnd = countryGrid.offsets[globalCell + 1] ?? 0;
  let countryCode: string | null = null;
  for (let i = countryStart; i < countryEnd; i += 1) {
    const poly = countryPolygons[countryGrid.indices[i] ?? 0];
    if (poly === undefined || poly.countryCode === null || poly.countryCode === countryCode) {
      continue;
    }
    if (pointInIndexedPolygon(poly, x, y)) {
      if (countryCode !== null) {
        return {
          ...base,
          countryCode: null,
          subdivisionCode: null,
          programId: null,
          localStandardId: null,
          resolution: "ambiguous",
          requestHintMatched: null,
          requiresCommunityMatch: false,
        };
      }
      countryCode = poly.countryCode;
    }
  }

  if (countryCode === null)
    return {
      ...base,
      countryCode: null,
      subdivisionCode: null,
      programId: null,
      localStandardId: null,
      resolution: "unresolved",
      requestHintMatched: input.countryHint ? false : null,
      requiresCommunityMatch: false,
    };

  let subdivisionCode: string | null = null;
  const subdivisions = index.subdivisionsByCountry.get(countryCode);
  if (subdivisions !== undefined) {
    for (let i = 0; i < subdivisions.length; i += 1) {
      const subdivision = subdivisions[i];
      if (subdivision !== undefined && featureContainsPoint(subdivision, x, y)) {
        subdivisionCode = subdivision.subdivisionCode;
        break;
      }
    }
  }

  const hintMatched =
    input.countryHint === undefined && input.subdivisionHint === undefined
      ? null
      : (input.countryHint === undefined || input.countryHint.toUpperCase() === countryCode) &&
        (input.subdivisionHint === undefined ||
          input.subdivisionHint.toUpperCase() === subdivisionCode);
  const entry =
    hintMatched === false ? null : resolveProgramEntry(countryCode, subdivisionCode, input.at);
  return {
    ...base,
    countryCode,
    subdivisionCode,
    programId: entry?.programId ?? null,
    localStandardId: entry?.standardId ?? null,
    resolution: "boundary-artifact",
    requestHintMatched: hintMatched,
    requiresCommunityMatch: entry?.requiresCommunityMatch ?? false,
  };
}
