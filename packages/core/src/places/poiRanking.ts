import type { PoiSearchResult } from "../types/category";
import type { BoundingBox } from "../types/geometry";
import { haversineMeters, normalizeName, parsePhones, websiteDomain } from "../utils/geo-server";

/**
 * How many results a POI search returns to the client.
 *
 * Deliberately far below the provider fetch ceilings: those bound what we
 * consider, this bounds what we send. Sized so a typical city-level viewport is
 * answered completely rather than sampled — map markers are a single MapLibre
 * symbol layer, so the binding cost is list rendering and payload, not the map.
 */
export const MAX_POI_SEARCH_RESULTS = 200;

const COINCIDENT_DUPLICATE_DISTANCE_M = 10;
const MAX_DUPLICATE_DISTANCE_M = 50;
// Grid cell size (~55.6 m in latitude) strictly exceeds MAX_DUPLICATE_DISTANCE_M
// (~0.000450° latitude), so checking ±1 latitude cell always covers 50 m.
const GRID_CELL_DEG = 0.0005;
const GRID_PROMOTION_THRESHOLD = 8;
const MAX_GRID_LAT = 85;
const MAX_GRID_LNG = 179.9;
// Strictly below R * pi / 180 (~111,194.9 m/deg) so longitude cell radius is
// always a conservative upper bound on the exact haversine distance.
const METERS_PER_DEG_LOWER_BOUND = 110_000;
const MAX_GRID_LNG_RANGE = 64;
const LAT_CELL_OFFSET = 200_000;
const LNG_CELL_OFFSET = 500_000;
const LNG_CELL_STRIDE = 1_000_000;
const DEG_TO_RAD = Math.PI / 180;

interface IdentitySignals {
  phones: string[];
  domain: string | null;
  address: string;
  brand: string;
}

interface NameBucket {
  items: PoiSearchResult[];
  grid?: Map<number, PoiSearchResult[]>;
  overflow?: PoiSearchResult[];
}

function completeness(result: PoiSearchResult): number {
  return (
    (result.address ? 1 : 0) +
    (result.phone ? 1 : 0) +
    (result.email ? 1 : 0) +
    (result.website ? 1 : 0) +
    (result.brand?.name ? 1 : 0) +
    (result.openingHours ? 1 : 0)
  );
}

function getIdentitySignals(
  result: PoiSearchResult,
  cache: Map<PoiSearchResult, IdentitySignals>,
): IdentitySignals {
  let signals = cache.get(result);
  if (!signals) {
    signals = {
      phones: parsePhones(result.phone),
      domain: websiteDomain(result.website),
      address: result.address ? normalizeName(result.address) : "",
      brand: result.brand?.wikidata ?? (result.brand?.name ? normalizeName(result.brand.name) : ""),
    };
    cache.set(result, signals);
  }
  return signals;
}

function hasSharedIdentitySignal(
  a: PoiSearchResult,
  b: PoiSearchResult,
  identityCache: Map<PoiSearchResult, IdentitySignals>,
): boolean {
  const aSignals = getIdentitySignals(a, identityCache);
  const bSignals = getIdentitySignals(b, identityCache);

  if (aSignals.phones.length > 0 && bSignals.phones.length > 0) {
    for (const phone of aSignals.phones) {
      if (bSignals.phones.includes(phone)) return true;
    }
  }

  if (aSignals.domain && aSignals.domain === bSignals.domain) return true;
  if (aSignals.address && aSignals.address === bSignals.address) return true;
  return Boolean(aSignals.brand && aSignals.brand === bSignals.brand);
}

/**
 * Duplicate test for two records already known to share a non-empty normalized
 * name — the name comparison is the caller's job, so it is not repeated here.
 */
function isDuplicateWithinNameBucket(
  a: PoiSearchResult,
  b: PoiSearchResult,
  identityCache: Map<PoiSearchResult, IdentitySignals>,
): boolean {
  if (a.category && b.category && a.category !== b.category) return false;

  const distance = haversineMeters(
    a.coordinates[1],
    a.coordinates[0],
    b.coordinates[1],
    b.coordinates[0],
  );
  // Coincident records are duplicates even when sparse. Beyond normal GPS
  // jitter, require an independent contact/address/brand signal so nearby
  // branches of the same chain remain distinct.
  return (
    distance <= COINCIDENT_DUPLICATE_DISTANCE_M ||
    (distance <= MAX_DUPLICATE_DISTANCE_M && hasSharedIdentitySignal(a, b, identityCache))
  );
}

function isGridCoordinate(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= MAX_GRID_LAT &&
    Math.abs(lng) <= MAX_GRID_LNG
  );
}

function packCellKey(cellLat: number, cellLng: number): number {
  return (cellLat + LAT_CELL_OFFSET) * LNG_CELL_STRIDE + (cellLng + LNG_CELL_OFFSET);
}

function insertIntoGrid(
  grid: Map<number, PoiSearchResult[]>,
  overflow: PoiSearchResult[],
  item: PoiSearchResult,
): void {
  const lat = item.coordinates[1];
  const lng = item.coordinates[0];
  if (!isGridCoordinate(lat, lng)) {
    overflow.push(item);
    return;
  }
  const key = packCellKey(Math.floor(lat / GRID_CELL_DEG), Math.floor(lng / GRID_CELL_DEG));
  const cell = grid.get(key);
  if (cell) cell.push(item);
  else grid.set(key, [item]);
}

function promoteBucketToGrid(bucket: NameBucket): void {
  const grid = new Map<number, PoiSearchResult[]>();
  const overflow: PoiSearchResult[] = [];
  for (const item of bucket.items) {
    insertIntoGrid(grid, overflow, item);
  }
  bucket.grid = grid;
  bucket.overflow = overflow;
}

function hasDuplicateInBucket(
  bucket: NameBucket,
  candidate: PoiSearchResult,
  identityCache: Map<PoiSearchResult, IdentitySignals>,
): boolean {
  const grid = bucket.grid;
  if (!grid) {
    for (const existing of bucket.items) {
      if (isDuplicateWithinNameBucket(existing, candidate, identityCache)) return true;
    }
    return false;
  }

  const lat = candidate.coordinates[1];
  const lng = candidate.coordinates[0];
  if (!isGridCoordinate(lat, lng)) {
    for (const existing of bucket.items) {
      if (isDuplicateWithinNameBucket(existing, candidate, identityCache)) return true;
    }
    return false;
  }

  const maxAbsLatRad = (Math.abs(lat) + GRID_CELL_DEG) * DEG_TO_RAD;
  const lngRange =
    Math.ceil(
      MAX_DUPLICATE_DISTANCE_M /
        (METERS_PER_DEG_LOWER_BOUND * Math.max(Math.cos(maxAbsLatRad), 0.01) * GRID_CELL_DEG),
    ) + 1;
  if (lngRange > MAX_GRID_LNG_RANGE) {
    for (const existing of bucket.items) {
      if (isDuplicateWithinNameBucket(existing, candidate, identityCache)) return true;
    }
    return false;
  }

  const centerCellLat = Math.floor(lat / GRID_CELL_DEG);
  const centerCellLng = Math.floor(lng / GRID_CELL_DEG);
  for (let dLat = -1; dLat <= 1; dLat++) {
    const rowBase =
      (centerCellLat + dLat + LAT_CELL_OFFSET) * LNG_CELL_STRIDE +
      (centerCellLng + LNG_CELL_OFFSET);
    for (let dLng = -lngRange; dLng <= lngRange; dLng++) {
      const cell = grid.get(rowBase + dLng);
      if (!cell) continue;
      for (const existing of cell) {
        if (isDuplicateWithinNameBucket(existing, candidate, identityCache)) return true;
      }
    }
  }

  if (bucket.overflow && bucket.overflow.length > 0) {
    for (const existing of bucket.overflow) {
      if (isDuplicateWithinNameBucket(existing, candidate, identityCache)) return true;
    }
  }
  return false;
}

/**
 * Drop high-confidence duplicates from an already-ranked list, keeping the
 * earlier (better-ranked) record of each pair.
 *
 * Duplicates require either a shared GERS id or an exact normalized-name match,
 * so indexing on those two keys is exhaustive while avoiding the quadratic
 * all-pairs scan. Large name buckets (unnamed categories such as parking or
 * benches, or dense chain stores) are promoted to a conservative spatial grid
 * so each candidate only checks neighbors within 50 m.
 */
function dedupeRanked(ranked: readonly PoiSearchResult[]): PoiSearchResult[] {
  const unique: PoiSearchResult[] = [];
  const byName = new Map<string, NameBucket>();
  const byGers = new Set<string>();
  const identityCache = new Map<PoiSearchResult, IdentitySignals>();

  for (const candidate of ranked) {
    if (candidate.gersId && byGers.has(candidate.gersId)) continue;
    // Places without a name go by their kind: two benches side by side are one result.
    const name = normalizeName(candidate.name || (candidate.category ?? ""));
    const bucket = name ? byName.get(name) : undefined;
    if (bucket && hasDuplicateInBucket(bucket, candidate, identityCache)) continue;

    unique.push(candidate);
    if (candidate.gersId) byGers.add(candidate.gersId);
    if (name) {
      if (bucket) {
        bucket.items.push(candidate);
        if (bucket.grid && bucket.overflow) {
          insertIntoGrid(bucket.grid, bucket.overflow, candidate);
        } else if (bucket.items.length > GRID_PROMOTION_THRESHOLD) {
          promoteBucketToGrid(bucket);
        }
      } else {
        byName.set(name, { items: [candidate] });
      }
    }
  }
  return unique;
}

/** Which grid row/column a coordinate falls in, clamped to the bbox. */
function cellIndex(value: number, origin: number, span: number, divisions: number): number {
  if (!(span > 0)) return 0;
  const raw = Math.floor(((value - origin) / span) * divisions);
  return Math.min(divisions - 1, Math.max(0, raw));
}

/**
 * Choose `limit` results that cover the bbox rather than crowding into it.
 *
 * The bbox is split into a grid and candidates are taken round-robin across the
 * populated cells, so every occupied part of the viewport contributes a result
 * before any part contributes a second. Straight nearest-first truncation would
 * instead spend the whole budget on the densest corner and leave the rest of the
 * map looking empty. Cells are visited in the order their best-ranked member
 * appears, so the centre of the map still fills first.
 */
function selectSpatiallyEven(
  ranked: readonly PoiSearchResult[],
  bbox: BoundingBox,
  limit: number,
): PoiSearchResult[] {
  const divisions = Math.max(1, Math.ceil(Math.sqrt(limit)));
  const latSpan = bbox.north - bbox.south;
  const lonSpan = bbox.east - bbox.west;

  const cells = new Map<number, PoiSearchResult[]>();
  const cellOrder: number[] = [];
  for (const result of ranked) {
    const row = cellIndex(result.coordinates[1], bbox.south, latSpan, divisions);
    const col = cellIndex(result.coordinates[0], bbox.west, lonSpan, divisions);
    const key = row * divisions + col;
    const bucket = cells.get(key);
    if (bucket) {
      bucket.push(result);
    } else {
      cells.set(key, [result]);
      cellOrder.push(key);
    }
  }

  const picked = new Set<PoiSearchResult>();
  for (let round = 0; picked.size < limit; round++) {
    let placedAny = false;
    for (const key of cellOrder) {
      const result = cells.get(key)?.[round];
      if (!result) continue;
      picked.add(result);
      placedAny = true;
      if (picked.size === limit) break;
    }
    if (!placedAny) break;
  }

  // Restore rank order — the round-robin only decides membership, not sequence.
  return ranked.filter((result) => picked.has(result));
}

export interface RankedPoiResults {
  results: PoiSearchResult[];
  /** How many distinct results the candidate pool held before the cap. */
  total: number;
  /** True when the cap dropped candidates that the caller had in hand. */
  truncated: boolean;
}

/**
 * Produces deterministic, map-centred category results: removes high-confidence
 * within-source duplicates, then applies the public cap by spatial spread so the
 * capped list still represents the whole viewport. Also reports how many
 * distinct results existed, so callers can say how much was left out.
 */
export function rankPoiResults(
  results: PoiSearchResult[],
  bbox: BoundingBox,
  limit = MAX_POI_SEARCH_RESULTS,
): RankedPoiResults {
  const centerLat = (bbox.south + bbox.north) / 2;
  const centerLng = (bbox.west + bbox.east) / 2;
  const rankedEntries = results.map((result) => ({
    result,
    distance: haversineMeters(centerLat, centerLng, result.coordinates[1], result.coordinates[0]),
    completeness: completeness(result),
  }));
  rankedEntries.sort((a, b) => {
    if (a.distance !== b.distance) return a.distance - b.distance;
    const completenessDelta = b.completeness - a.completeness;
    if (completenessDelta !== 0) return completenessDelta;
    return a.result.id.localeCompare(b.result.id);
  });
  const ranked = rankedEntries.map((entry) => entry.result);

  const unique = dedupeRanked(ranked);
  if (unique.length <= limit) {
    return { results: unique, total: unique.length, truncated: false };
  }
  return {
    results: selectSpatiallyEven(unique, bbox, limit),
    total: unique.length,
    truncated: true,
  };
}

/** {@link rankPoiResults} for callers that only need the capped list. */
export function rankAndLimitPoiResults(
  results: PoiSearchResult[],
  bbox: BoundingBox,
  limit = MAX_POI_SEARCH_RESULTS,
): PoiSearchResult[] {
  return rankPoiResults(results, bbox, limit).results;
}
