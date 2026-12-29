import { haversineDistance, itemAt, type LandmarkCandidate } from "@openmapx/core";
import { type ContributingRecord, parseWgs84Point } from "@openmapx/integration-framework";
import { hashKey, round } from "./closure-exclusions.js";
import type { LandmarkPoint } from "./landmarks-query.js";

/**
 * `POST /navigation/landmarks`: fuel stations, places of worship, pharmacies,
 * supermarkets and branded fast food near manoeuvre points, for voice prompts
 * such as "At the Aral petrol station, turn left". All uncached points of a
 * request share one Overpass query; each point's answer is cached for a week.
 */

export type { LandmarkPoint } from "./landmarks-query.js";

/**
 * One point's landmarks as cached and sent. `contributors` credits the
 * Overpass instance that answered; an answer cached before it was recorded
 * has none (unknown).
 */
export interface LandmarkPointResult extends ContributingRecord {
  candidates: LandmarkCandidate[];
  unavailable?: true;
}

const MAX_POINTS = 40;
/**
 * A candidate from the shared answer belongs to a point when its node, centre
 * or an outline vertex lies within this. A little wider than the `around`
 * radius, because Overpass matches a way by any part of its outline.
 */
const POINT_MATCH_METERS = 175;
const MAX_BRAND = 40;
/** Outlines beyond this many vertices are dropped; the centre still counts. */
const MAX_OUTLINE_VERTICES = 200;
const RELIGIONS = new Set(["christian", "muslim", "jewish"]);

export const LANDMARK_CACHE_TTL_SECONDS = 7 * 86_400;

/** Parse the request body; `null` means a 400. */
export function parseLandmarkPoints(body: unknown): LandmarkPoint[] | null {
  if (!body || typeof body !== "object") return null;
  const raw = (body as { points?: unknown }).points;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_POINTS) return null;
  const points: LandmarkPoint[] = [];
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== "object") return null;
    const entry = candidate as { lat?: unknown; lon?: unknown };
    const parsed = parseWgs84Point(entry.lon, entry.lat);
    if (!parsed) return null;
    points.push({ lat: round(parsed[1], 4), lon: round(parsed[0], 4) });
  }
  return points;
}

/** The per-point cache key; points arrive rounded to ~10 m. */
export function landmarkCacheKey(point: LandmarkPoint): string {
  return hashKey("cache:nav:landmarks:v1", [point.lon, point.lat]);
}

export { buildLandmarksQuery } from "./landmarks-query.js";

export interface OverpassLandmarkElement {
  type: string;
  id: number;
  tags?: Record<string, string>;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  geometry?: { lat: number; lon: number }[];
}

function brandOf(tags: Record<string, string>): string | undefined {
  const brand = tags.brand?.trim();
  return brand && brand.length <= MAX_BRAND ? brand : undefined;
}

/** The candidate's category and spoken attributes, or null when it does not qualify. */
function classify(
  tags: Record<string, string>,
): Pick<LandmarkCandidate, "category" | "brand" | "religion"> | null {
  const brand = brandOf(tags);
  const withBrand = brand ? { brand } : {};
  switch (tags.amenity) {
    case "fuel":
      return { category: "fuel", ...withBrand };
    case "pharmacy":
      return { category: "pharmacy", ...withBrand };
    case "fast_food":
      // Only a brand singles out a fast-food place for a spoken prompt.
      return brand ? { category: "fast_food", brand } : null;
    case "place_of_worship": {
      const religion = tags.religion;
      // A visible building, of a religion the prompts have a word for.
      const isBuilding = tags.building !== undefined && tags.building !== "no";
      return isBuilding && religion && RELIGIONS.has(religion)
        ? { category: "place_of_worship", religion }
        : null;
    }
  }
  if (tags.shop === "supermarket") return { category: "supermarket", ...withBrand };
  return null;
}

const GRID_CELL_DEG = 0.005;
const GRID_OFFSET = 65_536;
const GRID_STRIDE = 131_072;
const MAX_INDEXED_ITEM_CELLS = 64;
const MAX_QUERY_CELLS = 256;
const POINT_LAT_PAD_DEG = POINT_MATCH_METERS / 110_000 + 1e-4;

function packGridCell(cx: number, cy: number): number {
  return (cx + GRID_OFFSET) * GRID_STRIDE + (cy + GRID_OFFSET);
}

interface PreparedLandmarkItem {
  readonly kind: Pick<LandmarkCandidate, "category" | "brand" | "religion">;
  readonly lat: number;
  readonly lon: number;
  readonly outline?: readonly [number, number][];
  readonly minLng: number;
  readonly minLat: number;
  readonly maxLng: number;
  readonly maxLat: number;
  readonly inSafeBounds: boolean;
}

interface PreparedLandmarkElements {
  readonly length: number;
  readonly first: OverpassLandmarkElement | undefined;
  readonly mid: OverpassLandmarkElement | undefined;
  readonly last: OverpassLandmarkElement | undefined;
  readonly items: readonly PreparedLandmarkItem[];
  readonly grid: Map<number, number[]>;
  readonly overflow: readonly number[];
  readonly seen: Int32Array;
  stamp: number;
}

const PREPARED_LANDMARK_CACHE = new WeakMap<OverpassLandmarkElement[], PreparedLandmarkElements>();

function positionOf(element: OverpassLandmarkElement): {
  lat: number;
  lon: number;
  outline?: [number, number][];
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
} | null {
  if (element.type === "node" && element.lat !== undefined && element.lon !== undefined) {
    return {
      lat: element.lat,
      lon: element.lon,
      minLng: element.lon,
      minLat: element.lat,
      maxLng: element.lon,
      maxLat: element.lat,
    };
  }
  if (element.type === "way" && element.geometry) {
    const geom = element.geometry;
    let validCount = 0;
    let minLat = Number.POSITIVE_INFINITY;
    let maxLat = Number.NEGATIVE_INFINITY;
    let minLng = Number.POSITIVE_INFINITY;
    let maxLng = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < geom.length; i++) {
      const vertex = geom[i];
      if (!vertex || !Number.isFinite(vertex.lat) || !Number.isFinite(vertex.lon)) continue;
      validCount++;
      if (vertex.lat < minLat) minLat = vertex.lat;
      if (vertex.lat > maxLat) maxLat = vertex.lat;
      if (vertex.lon < minLng) minLng = vertex.lon;
      if (vertex.lon > maxLng) maxLng = vertex.lon;
    }
    if (validCount === 0) return null;
    // The centre of the way's bounding box, as Overpass reports it.
    const lat = round((minLat + maxLat) / 2, 7);
    const lon = round((minLng + maxLng) / 2, 7);
    if (validCount <= MAX_OUTLINE_VERTICES) {
      const outline: [number, number][] = new Array(validCount);
      let outIdx = 0;
      for (let i = 0; i < geom.length; i++) {
        const vertex = geom[i];
        if (!vertex || !Number.isFinite(vertex.lat) || !Number.isFinite(vertex.lon)) continue;
        outline[outIdx++] = [vertex.lon, vertex.lat];
      }
      return {
        lat,
        lon,
        outline,
        minLng: Math.min(minLng, lon),
        minLat: Math.min(minLat, lat),
        maxLng: Math.max(maxLng, lon),
        maxLat: Math.max(maxLat, lat),
      };
    }
    return {
      lat,
      lon,
      minLng: lon,
      minLat: lat,
      maxLng: lon,
      maxLat: lat,
    };
  }
  if (element.center) {
    const lat = element.center.lat;
    const lon = element.center.lon;
    return { lat, lon, minLng: lon, minLat: lat, maxLng: lon, maxLat: lat };
  }
  return null;
}

function prepareLandmarkElements(elements: OverpassLandmarkElement[]): PreparedLandmarkElements {
  const items: PreparedLandmarkItem[] = [];
  const grid = new Map<number, number[]>();
  const overflow: number[] = [];

  for (let i = 0; i < elements.length; i++) {
    const element = elements[i];
    if (!element) continue;
    const kind = element.tags ? classify(element.tags) : null;
    if (!kind) continue;
    const position = positionOf(element);
    if (!position) continue;

    const { lat, lon, outline, minLng, minLat, maxLng, maxLat } = position;
    const inSafeBounds =
      Number.isFinite(minLng) &&
      Number.isFinite(maxLng) &&
      Number.isFinite(minLat) &&
      Number.isFinite(maxLat) &&
      Math.abs(minLat) <= 85 &&
      Math.abs(maxLat) <= 85 &&
      Math.abs(minLng) <= 179.9 &&
      Math.abs(maxLng) <= 179.9;

    const itemIdx = items.length;
    items.push({
      kind,
      lat,
      lon,
      ...(outline ? { outline } : {}),
      minLng,
      minLat,
      maxLng,
      maxLat,
      inSafeBounds,
    });

    if (!inSafeBounds) {
      overflow.push(itemIdx);
      continue;
    }
    const x0 = Math.floor(minLng / GRID_CELL_DEG);
    const x1 = Math.floor(maxLng / GRID_CELL_DEG);
    const y0 = Math.floor(minLat / GRID_CELL_DEG);
    const y1 = Math.floor(maxLat / GRID_CELL_DEG);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_INDEXED_ITEM_CELLS) {
      overflow.push(itemIdx);
      continue;
    }
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = packGridCell(x, y);
        const bucket = grid.get(key);
        if (bucket) bucket.push(itemIdx);
        else grid.set(key, [itemIdx]);
      }
    }
  }

  return {
    length: elements.length,
    first: elements[0],
    mid: elements[elements.length >> 1],
    last: elements[elements.length - 1],
    items,
    grid,
    overflow,
    seen: new Int32Array(items.length),
    stamp: 0,
  };
}

function getPreparedLandmarkElements(
  elements: OverpassLandmarkElement[],
): PreparedLandmarkElements {
  const cached = PREPARED_LANDMARK_CACHE.get(elements);
  if (
    cached &&
    cached.length === elements.length &&
    cached.first === elements[0] &&
    cached.mid === elements[elements.length >> 1] &&
    cached.last === elements[elements.length - 1]
  ) {
    return cached;
  }
  const prepared = prepareLandmarkElements(elements);
  PREPARED_LANDMARK_CACHE.set(elements, prepared);
  return prepared;
}

/** The allowlisted candidates of the shared answer that lie near `point`. */
export function mapLandmarkElements(
  elements: OverpassLandmarkElement[],
  point: LandmarkPoint,
): LandmarkCandidate[] {
  const prepared = getPreparedLandmarkElements(elements);
  if (prepared.items.length === 0) return [];

  const centre: [number, number] = [point.lon, point.lat];
  const candidates: LandmarkCandidate[] = [];

  const pointSafe =
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lon) &&
    Math.abs(point.lat) <= 85 &&
    Math.abs(point.lon) <= 179.9;
  const maxAbsLat = Math.abs(point.lat) + POINT_LAT_PAD_DEG;
  let canUseGrid = pointSafe && maxAbsLat < 89;
  const qMinLat = point.lat - POINT_LAT_PAD_DEG;
  const qMaxLat = point.lat + POINT_LAT_PAD_DEG;
  const lngPad = canUseGrid
    ? POINT_MATCH_METERS / (110_000 * Math.cos((maxAbsLat * Math.PI) / 180)) + 1e-4
    : 0;
  const qMinLng = point.lon - lngPad;
  const qMaxLng = point.lon + lngPad;
  if (canUseGrid && (qMinLng <= -179.9 || qMaxLng >= 179.9)) {
    canUseGrid = false;
  }

  let candidateIndices: number[] | null = null;
  if (canUseGrid) {
    const x0 = Math.floor(qMinLng / GRID_CELL_DEG);
    const x1 = Math.floor(qMaxLng / GRID_CELL_DEG);
    const y0 = Math.floor(qMinLat / GRID_CELL_DEG);
    const y1 = Math.floor(qMaxLat / GRID_CELL_DEG);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_QUERY_CELLS) {
      canUseGrid = false;
    } else {
      let stamp = prepared.stamp + 1;
      if (stamp >= 0x7fff_ffff) {
        prepared.seen.fill(0);
        stamp = 1;
      }
      prepared.stamp = stamp;
      const seen = prepared.seen;
      const collected: number[] = [];
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          const bucket = prepared.grid.get(packGridCell(x, y));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const idx = itemAt(bucket, k);
            if (seen[idx] !== stamp) {
              seen[idx] = stamp;
              collected.push(idx);
            }
          }
        }
      }
      for (let k = 0; k < prepared.overflow.length; k++) {
        const idx = itemAt(prepared.overflow, k);
        if (seen[idx] !== stamp) {
          seen[idx] = stamp;
          collected.push(idx);
        }
      }
      if (collected.length > 1) collected.sort((a, b) => a - b);
      candidateIndices = collected;
    }
  }

  const count = candidateIndices ? candidateIndices.length : prepared.items.length;
  for (let c = 0; c < count; c++) {
    const idx = candidateIndices ? itemAt(candidateIndices, c) : c;
    const item = itemAt(prepared.items, idx);
    if (
      canUseGrid &&
      item.inSafeBounds &&
      (item.maxLat < qMinLat ||
        item.minLat > qMaxLat ||
        item.maxLng < qMinLng ||
        item.minLng > qMaxLng)
    ) {
      continue;
    }
    let near = haversineDistance(centre, [item.lon, item.lat]) <= POINT_MATCH_METERS;
    if (!near && item.outline) {
      for (let j = 0; j < item.outline.length; j++) {
        if (haversineDistance(centre, itemAt(item.outline, j)) <= POINT_MATCH_METERS) {
          near = true;
          break;
        }
      }
    }
    if (!near) continue;
    candidates.push({
      ...item.kind,
      lat: item.lat,
      lon: item.lon,
      ...(item.outline
        ? { outline: item.outline.map(([x, y]) => [x, y] as [number, number]) }
        : {}),
    });
  }
  return candidates;
}
