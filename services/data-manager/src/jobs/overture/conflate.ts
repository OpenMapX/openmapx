import {
  type LockRetry,
  PUBLICATION_LOCK_RETRY,
  publishTableSwap,
} from "../publish-schema-swap.js";

export { buildConflationComponents } from "./components.js";

import { itemAt } from "@openmapx/core/item-at";
import { overtureTaxonomyToOpenMapX } from "@openmapx/core/places/overtureCategoryMap";
import {
  assignConflationPairs,
  type ConflationMethod,
  type ConflationPoint,
  type ConflationThresholds,
  DEFAULT_CONFLATION_THRESHOLDS,
  type PreparedConflationPoint,
  prepareConflationPoint,
  preparedDistanceWithin,
  preparedDistanceWithinSafeBox,
  preparedNameSimilarity,
  type ScoredConflationPair,
  scorePreparedConflationPair,
} from "@openmapx/core/places/poiConflation";
import {
  osmAddressKey,
  overtureAddressKey,
  parsePhones,
  websiteDomain,
} from "@openmapx/core/utils/geo-server";
import { gridDisk, latLngToCell } from "h3-js";
import type postgres from "postgres";
import { buildConflationComponents } from "./components.js";
import {
  cosineSimilarity,
  DEFAULT_MODEL,
  embed,
  ensureEmbeddingModel,
  SqlEmbeddingCache,
} from "./embeddings.js";
import { h3CellFromBigint, h3CellToBigint } from "./h3.js";
import { assertValidRegion, resolveOvertureRelease } from "./pull.js";
import { assertValidOvertureSchema, buildConflationLinkTableDDL } from "./schema.js";

// Overture confidence floor for conflation candidates. Calibrated to 0.5 (vs
// the earlier provisional 0.7) by the precision sweep: 0.7 excluded ~99.8% of
// Berlin places — including most genuine ones — starving the matcher. NULL
// confidence is always kept. A literal (not a parameter) interpolated into SQL.
const MIN_CONFLATE_CONFIDENCE = 0.5;

export interface OverturePlacePoint {
  gersId: string;
  name: string;
  lat: number;
  lng: number;
  h3_r8: string | null;
  category?: string;
  address?: string;
  confidence?: number;
  addressKey?: string;
  wikidata?: string;
  phones?: string[];
  website?: string;
}

export interface OsmPoiPoint {
  osm_type: string;
  osm_id: number;
  name: string;
  lat: number;
  lng: number;
  h3_r8?: string | null;
  category?: string;
  addressKey?: string;
  wikidata?: string;
  phones?: string[];
  website?: string;
}

export interface LinkRecord {
  osm_type: string;
  osm_id: number;
  gers_id: string;
  source_confidence: number | null;
  match_confidence: number;
  distance_m: number;
  method: ConflationMethod;
  evidence: {
    nameSimilarity: number;
    categoryCompatible: boolean;
    signals: string[];
  };
  release: string;
}

interface OsmEntry {
  source: OsmPoiPoint;
  point: ConflationPoint;
  prepared: PreparedConflationPoint;
}

interface PlaceEntry {
  source: OverturePlacePoint;
  point: ConflationPoint;
  prepared: PreparedConflationPoint;
  uniqueIdx: number;
}

interface IndexedPlaceEntry {
  entry: PlaceEntry;
  cell: string;
  orderInCell: number;
}

interface CandidateHit {
  entry: PlaceEntry;
  distanceM: number;
  ringRank: number;
  orderInCell: number;
}

interface EmbeddingCandidate {
  osm: OsmEntry;
  place: PlaceEntry;
  distanceM: number;
}

const SPATIAL_METERS_PER_DEG_LAT = 111_320;
const SPATIAL_MIN_LAT_COS = 0.01;
const SPATIAL_GRID_OFFSET = 10_000_000;
const SPATIAL_GRID_STRIDE = 20_000_000;
const SPATIAL_MAX_GRID_COORD = 9_000_000;
const SPATIAL_MAX_SAFE_LAT = 85;
const SPATIAL_MAX_SAFE_LNG = 179;
const SPATIAL_MAX_GRID_RANGE = 64;
const SPATIAL_GRID_MAX_WINDOW_M = 2_000;
const SPATIAL_EARTH_RADIUS_M = 6_371_000;
const SPATIAL_TO_RADIANS = Math.PI / 180;
const SPATIAL_DEG_PER_RAD = 180 / Math.PI;

function isSafeSpatialCoord(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= SPATIAL_MAX_SAFE_LAT &&
    Math.abs(lng) <= SPATIAL_MAX_SAFE_LNG
  );
}

function spatialLngRange(lat: number, maxDistM: number, lngCellDeg: number): number {
  const cosLat = Math.max(Math.cos(lat * SPATIAL_TO_RADIANS), SPATIAL_MIN_LAT_COS);
  const maxLngDiffDeg = maxDistM / (SPATIAL_METERS_PER_DEG_LAT * cosLat);
  return Math.ceil(maxLngDiffDeg / lngCellDeg + 1e-9);
}

function hasPhoneConflict(a: ConflationPoint, b: ConflationPoint): boolean {
  const aPhones = a.phones;
  const bPhones = b.phones;
  if (
    aPhones === undefined ||
    aPhones.length === 0 ||
    bPhones === undefined ||
    bPhones.length === 0
  ) {
    return false;
  }
  for (let i = 0; i < aPhones.length; i++) {
    const phone = aPhones[i];
    if (phone !== undefined && bPhones.includes(phone)) return false;
  }
  return true;
}

function ensureH3(point: { lat: number; lng: number; h3_r8?: string | null }): string {
  return point.h3_r8 ?? latLngToCell(point.lat, point.lng, 8);
}

/**
 * Computes OSM↔Overture link records using one region-wide candidate graph.
 *
 * Step 1: Generate every candidate edge exactly once using H3-r8 ring-1
 *         blocking and the configured distance window.
 * Step 2: Add explainable structured scores and optional embedding scores where
 *         no phone/address/wikidata/category evidence contradicts the match.
 * Step 3: Assign the complete graph globally, one-to-one, maximizing cardinality
 *         first and total identity confidence second.
 */
export async function computeLinks(
  places: OverturePlacePoint[],
  osmPois: OsmPoiPoint[],
  opts: {
    thresholds: ConflationThresholds;
    embedFn?: (texts: string[]) => Promise<number[][]>;
    cosineFloor?: number;
    release: string;
  },
): Promise<LinkRecord[]> {
  const edges = await scoreLinkCandidates(places, osmPois, opts);
  return assignLinkRecords(edges);
}

/**
 * Scores every accepted edge in one already-bounded H3 candidate batch.
 * Assignment is deliberately separate: production persists these edges across
 * batches before solving the region-wide one-to-one graph.
 */
export async function scoreLinkCandidates(
  places: OverturePlacePoint[],
  osmPois: OsmPoiPoint[],
  opts: {
    thresholds: ConflationThresholds;
    embedFn?: (texts: string[]) => Promise<number[][]>;
    cosineFloor?: number;
    release: string;
  },
): Promise<LinkRecord[]> {
  const { thresholds, embedFn, cosineFloor = 0.87, release } = opts;
  const osmById = new Map<string, OsmEntry>();
  for (const source of osmPois) {
    const id = `${source.osm_type}:${source.osm_id}`;
    const point: ConflationPoint = {
      id,
      name: source.name,
      lat: source.lat,
      lng: source.lng,
      category: source.category,
      addressKey: source.addressKey,
      wikidata: source.wikidata,
      phones: source.phones,
      website: source.website,
    };
    osmById.set(id, { source, point, prepared: prepareConflationPoint(point) });
  }

  const placeById = new Map<string, PlaceEntry>();
  for (const source of places) {
    const existing = placeById.get(source.gersId);
    const uniqueIdx = existing ? existing.uniqueIdx : placeById.size;
    const point: ConflationPoint = {
      id: source.gersId,
      name: source.name,
      lat: source.lat,
      lng: source.lng,
      category: source.category,
      addressKey: source.addressKey,
      wikidata: source.wikidata,
      phones: source.phones,
      website: source.website,
    };
    placeById.set(source.gersId, {
      source,
      point,
      prepared: prepareConflationPoint(point),
      uniqueIdx,
    });
  }

  const uniquePlaceCount = placeById.size;
  const maxLatRad =
    thresholds.softWindowM >= 0 && thresholds.softWindowM < 1_000_000
      ? thresholds.softWindowM / SPATIAL_EARTH_RADIUS_M
      : Number.POSITIVE_INFINITY;
  const maxLatDeg =
    thresholds.softWindowM >= 0 && thresholds.softWindowM < 1_000_000
      ? maxLatRad * SPATIAL_DEG_PER_RAD + 1e-9
      : Number.POSITIVE_INFINITY;
  const maxArc =
    thresholds.softWindowM >= 0 && thresholds.softWindowM < 1_000_000
      ? Math.sin(thresholds.softWindowM / (2 * SPATIAL_EARTH_RADIUS_M)) ** 2
      : Number.POSITIVE_INFINITY;
  const arcRejectLimit = maxArc * (1 + 1e-12) + 1e-18;

  let sumSafeCosLat = 0;
  let safePlaceCount = 0;
  for (const entry of placeById.values()) {
    if (isSafeSpatialCoord(entry.point.lat, entry.point.lng)) {
      sumSafeCosLat += entry.prepared.cosLat;
      safePlaceCount++;
    }
  }

  const useSpatialGrid =
    thresholds.softWindowM >= 0 &&
    thresholds.softWindowM <= SPATIAL_GRID_MAX_WINDOW_M &&
    places.length > 32 &&
    safePlaceCount > 0;
  const meanCosLat =
    safePlaceCount > 0 ? Math.max(sumSafeCosLat / safePlaceCount, SPATIAL_MIN_LAT_COS) : 1;
  const latCellDeg = Math.max(maxLatDeg, 1e-4);
  const lngCellDeg = Math.max(maxLatDeg / meanCosLat, 1e-4);
  const invLatCell = 1 / latCellDeg;
  const invLngCell = 1 / lngCellDeg;

  const diskCache = new Map<string, string[]>();
  const ringOrderCache = new Map<string, Map<string, number>>();
  const getDisk = (cell: string): string[] => {
    let disk = diskCache.get(cell);
    if (!disk) {
      disk = gridDisk(cell, 1);
      diskCache.set(cell, disk);
    }
    return disk;
  };
  const getRingOrder = (cell: string): Map<string, number> => {
    let order = ringOrderCache.get(cell);
    if (!order) {
      const disk = getDisk(cell);
      order = new Map<string, number>();
      for (let i = 0; i < disk.length; i++) {
        const diskCell = disk[i];
        if (diskCell !== undefined && !order.has(diskCell)) {
          order.set(diskCell, i);
        }
      }
      ringOrderCache.set(cell, order);
    }
    return order;
  };

  let placesByCell: Map<string, PlaceEntry[]> | null = null;
  const placeCells: string[] = new Array(places.length);
  const gridBuckets = useSpatialGrid ? new Map<number, IndexedPlaceEntry[]>() : null;
  const gridOverflow: IndexedPlaceEntry[] = [];

  if (useSpatialGrid && gridBuckets) {
    const cellCounts = new Map<string, number>();
    for (let i = 0; i < places.length; i++) {
      const source = places[i];
      if (!source) continue;
      const entry = placeById.get(source.gersId);
      if (!entry) continue;
      const cell = ensureH3(source);
      placeCells[i] = cell;
      const orderInCell = cellCounts.get(cell) ?? 0;
      cellCounts.set(cell, orderInCell + 1);
      const indexed: IndexedPlaceEntry = { entry, cell, orderInCell };
      if (isSafeSpatialCoord(entry.point.lat, entry.point.lng)) {
        const bx = Math.floor(entry.point.lng * invLngCell);
        const by = Math.floor(entry.point.lat * invLatCell);
        if (Math.abs(bx) < SPATIAL_MAX_GRID_COORD && Math.abs(by) < SPATIAL_MAX_GRID_COORD) {
          const key = (by + SPATIAL_GRID_OFFSET) * SPATIAL_GRID_STRIDE + (bx + SPATIAL_GRID_OFFSET);
          const bucket = gridBuckets.get(key);
          if (bucket) bucket.push(indexed);
          else gridBuckets.set(key, [indexed]);
          continue;
        }
      }
      gridOverflow.push(indexed);
    }
  }

  const ensurePlacesByCell = (): Map<string, PlaceEntry[]> => {
    if (placesByCell) return placesByCell;
    const byCell = new Map<string, PlaceEntry[]>();
    for (let i = 0; i < places.length; i++) {
      const source = places[i];
      if (!source) continue;
      const entry = placeById.get(source.gersId);
      if (!entry) continue;
      const cell = placeCells[i] ?? ensureH3(source);
      const bucket = byCell.get(cell);
      if (bucket) bucket.push(entry);
      else byCell.set(cell, [entry]);
    }
    placesByCell = byCell;
    return byCell;
  };

  const seenStamp = new Int32Array(uniquePlaceCount);
  const hitPosByUniqueIdx = new Int32Array(uniquePlaceCount);
  let osmIter = 0;
  let candidateCount = 0;

  const links: LinkRecord[] = [];
  const embeddingCandidates: EmbeddingCandidate[] = [];

  const scoreHit = (osmEntry: OsmEntry, placeEntry: PlaceEntry, distanceM: number) => {
    const score = scorePreparedConflationPair(
      osmEntry.prepared,
      placeEntry.prepared,
      thresholds,
      distanceM,
    );
    if (score) {
      links.push({
        osm_type: osmEntry.source.osm_type,
        osm_id: osmEntry.source.osm_id,
        gers_id: placeEntry.source.gersId,
        source_confidence: placeEntry.source.confidence ?? null,
        match_confidence: score.matchConfidence,
        distance_m: score.distanceM,
        method: score.method,
        evidence: {
          nameSimilarity: score.nameSimilarity,
          categoryCompatible: score.categoryCompatible,
          signals: score.evidence,
        },
        release,
      });
      return;
    }
    if (!embedFn) return;
    const osmPoint = osmEntry.point;
    const placePoint = placeEntry.point;
    const addressConflict =
      osmPoint.addressKey !== undefined &&
      placePoint.addressKey !== undefined &&
      osmPoint.addressKey !== placePoint.addressKey;
    if (addressConflict) return;
    const wikidataConflict =
      osmPoint.wikidata !== undefined &&
      placePoint.wikidata !== undefined &&
      osmPoint.wikidata !== placePoint.wikidata;
    if (wikidataConflict) return;
    const categoryConflict =
      osmPoint.category !== undefined &&
      placePoint.category !== undefined &&
      osmPoint.category !== placePoint.category;
    if (categoryConflict) return;
    if (hasPhoneConflict(osmPoint, placePoint)) return;
    embeddingCandidates.push({ osm: osmEntry, place: placeEntry, distanceM });
  };

  const latRange = useSpatialGrid ? Math.max(1, Math.ceil(maxLatDeg * invLatCell + 1e-9)) : 1;
  const hits: CandidateHit[] = [];

  for (const osmEntry of osmById.values()) {
    osmIter++;
    const osmSource = osmEntry.source;
    const osm = osmEntry.point;
    const osmCell = ensureH3(osmSource);

    const safeOsm = useSpatialGrid && gridBuckets !== null && isSafeSpatialCoord(osm.lat, osm.lng);
    const lngRange = safeOsm ? spatialLngRange(osm.lat, thresholds.softWindowM, lngCellDeg) : 0;
    const bx = safeOsm ? Math.floor(osm.lng * invLngCell) : 0;
    const by = safeOsm ? Math.floor(osm.lat * invLatCell) : 0;
    const canProbeGrid =
      safeOsm &&
      lngRange <= SPATIAL_MAX_GRID_RANGE &&
      latRange <= SPATIAL_MAX_GRID_RANGE &&
      Math.abs(bx) + lngRange < SPATIAL_MAX_GRID_COORD &&
      Math.abs(by) + latRange < SPATIAL_MAX_GRID_COORD;

    if (canProbeGrid && gridBuckets) {
      const ringOrder = getRingOrder(osmCell);
      const minCosLat = Math.max(osmEntry.prepared.cosLat - maxLatRad, SPATIAL_MIN_LAT_COS);
      const maxLngDegForOsm =
        (thresholds.softWindowM / (SPATIAL_EARTH_RADIUS_M * minCosLat)) * SPATIAL_DEG_PER_RAD +
        1e-6;
      const baseKey = (by + SPATIAL_GRID_OFFSET) * SPATIAL_GRID_STRIDE + (bx + SPATIAL_GRID_OFFSET);
      hits.length = 0;

      const probeSafeBucket = (bucket: readonly IndexedPlaceEntry[]) => {
        for (let k = 0; k < bucket.length; k++) {
          const item = bucket[k];
          if (!item) continue;
          const placeEntry = item.entry;
          const distanceM = preparedDistanceWithinSafeBox(
            osmEntry.prepared,
            placeEntry.prepared,
            thresholds.softWindowM,
            maxLatDeg,
            maxLngDegForOsm,
            arcRejectLimit,
          );
          if (distanceM === null) continue;
          const ringRank = ringOrder.get(item.cell);
          if (ringRank === undefined) continue;
          const uIdx = placeEntry.uniqueIdx;
          if (seenStamp[uIdx] === osmIter) {
            const pos = hitPosByUniqueIdx[uIdx] ?? -1;
            const prevHit = hits[pos];
            if (
              prevHit &&
              (ringRank < prevHit.ringRank ||
                (ringRank === prevHit.ringRank && item.orderInCell < prevHit.orderInCell))
            ) {
              prevHit.ringRank = ringRank;
              prevHit.orderInCell = item.orderInCell;
            }
            continue;
          }
          seenStamp[uIdx] = osmIter;
          hitPosByUniqueIdx[uIdx] = hits.length;
          hits.push({
            entry: placeEntry,
            distanceM,
            ringRank,
            orderInCell: item.orderInCell,
          });
        }
      };

      for (let dy = -latRange; dy <= latRange; dy++) {
        const rowKey = baseKey + dy * SPATIAL_GRID_STRIDE;
        for (let dx = -lngRange; dx <= lngRange; dx++) {
          const bucket = gridBuckets.get(rowKey + dx);
          if (bucket) probeSafeBucket(bucket);
        }
      }
      if (gridOverflow.length > 0) {
        for (let k = 0; k < gridOverflow.length; k++) {
          const item = gridOverflow[k];
          if (!item) continue;
          const ringRank = ringOrder.get(item.cell);
          if (ringRank === undefined) continue;
          const placeEntry = item.entry;
          const uIdx = placeEntry.uniqueIdx;
          if (seenStamp[uIdx] === osmIter) {
            const pos = hitPosByUniqueIdx[uIdx] ?? -1;
            const prevHit = hits[pos];
            if (
              prevHit &&
              (ringRank < prevHit.ringRank ||
                (ringRank === prevHit.ringRank && item.orderInCell < prevHit.orderInCell))
            ) {
              prevHit.ringRank = ringRank;
              prevHit.orderInCell = item.orderInCell;
            }
            continue;
          }
          const distanceM = preparedDistanceWithin(
            osmEntry.prepared,
            placeEntry.prepared,
            thresholds.softWindowM,
            maxLatDeg,
            maxArc,
          );
          if (distanceM === null) continue;
          seenStamp[uIdx] = osmIter;
          hitPosByUniqueIdx[uIdx] = hits.length;
          hits.push({
            entry: placeEntry,
            distanceM,
            ringRank,
            orderInCell: item.orderInCell,
          });
        }
      }

      if (hits.length === 0) continue;
      candidateCount += hits.length;
      if (candidateCount > 50_000)
        throw new Error("Candidate page exceeds 50000 edges; investigate dense source data");

      if (hits.length > 1) {
        hits.sort((a, b) => a.ringRank - b.ringRank || a.orderInCell - b.orderInCell);
      }
      for (let h = 0; h < hits.length; h++) {
        const hit = hits[h];
        if (!hit) continue;
        scoreHit(osmEntry, hit.entry, hit.distanceM);
      }
    } else {
      const byCell = ensurePlacesByCell();
      const disk = getDisk(osmCell);
      for (let dIdx = 0; dIdx < disk.length; dIdx++) {
        const cell = disk[dIdx];
        if (cell === undefined) continue;
        const bucket = byCell.get(cell);
        if (!bucket) continue;
        for (let pIdx = 0; pIdx < bucket.length; pIdx++) {
          const placeEntry = bucket[pIdx];
          if (!placeEntry) continue;
          const uIdx = placeEntry.uniqueIdx;
          if (seenStamp[uIdx] === osmIter) continue;
          const distanceM = preparedDistanceWithin(
            osmEntry.prepared,
            placeEntry.prepared,
            thresholds.softWindowM,
            maxLatDeg,
            maxArc,
          );
          if (distanceM === null) continue;
          seenStamp[uIdx] = osmIter;
          candidateCount++;
          if (candidateCount > 50_000)
            throw new Error("Candidate page exceeds 50000 edges; investigate dense source data");
          scoreHit(osmEntry, placeEntry, distanceM);
        }
      }
    }
  }

  if (embedFn && embeddingCandidates.length > 0) {
    const osmIds = [
      ...new Set(embeddingCandidates.map((candidate) => candidate.osm.point.id)),
    ].sort();
    const placeIds = [
      ...new Set(embeddingCandidates.map((candidate) => candidate.place.point.id)),
    ].sort();
    const osmVectors = await embedFn(osmIds.map((id) => osmById.get(id)?.source.name ?? ""));
    const placeVectors = await embedFn(
      placeIds.map((id) => {
        const place = placeById.get(id)?.source;
        return [place?.name, place?.address].filter(Boolean).join(" ");
      }),
    );
    const osmVectorById = new Map(osmIds.map((id, index) => [id, osmVectors[index]]));
    const placeVectorById = new Map(placeIds.map((id, index) => [id, placeVectors[index]]));
    for (const candidate of embeddingCandidates) {
      const osmVector = osmVectorById.get(candidate.osm.point.id);
      const placeVector = placeVectorById.get(candidate.place.point.id);
      if (!osmVector || !placeVector) continue;
      const cosine = cosineSimilarity(osmVector, placeVector);
      if (cosine <= cosineFloor) continue;
      const proximity = 1 - candidate.distanceM / thresholds.softWindowM;
      links.push({
        osm_type: candidate.osm.source.osm_type,
        osm_id: candidate.osm.source.osm_id,
        gers_id: candidate.place.source.gersId,
        source_confidence: candidate.place.source.confidence ?? null,
        match_confidence: Math.min(1, cosine * (0.95 + 0.05 * proximity)),
        distance_m: candidate.distanceM,
        method: "embedding",
        evidence: {
          nameSimilarity: preparedNameSimilarity(candidate.osm.prepared, candidate.place.prepared),
          categoryCompatible: true,
          signals: [`embedding-cosine:${cosine.toFixed(6)}`, "no-structured-conflict"],
        },
        release,
      });
    }
  }

  return links;
}

/** Applies the exact cardinality-first global assignment to scored links. */
export function assignLinkRecords(edges: LinkRecord[]): LinkRecord[] {
  const byPair = new Map<string, LinkRecord>();
  const scored: ScoredConflationPair[] = edges.map((edge) => {
    const osmId = `${edge.osm_type}:${edge.osm_id}`;
    byPair.set(`${osmId}\u0000${edge.gers_id}`, edge);
    return {
      a: { id: osmId, name: "", lat: 0, lng: 0 },
      b: { id: edge.gers_id, name: "", lat: 0, lng: 0 },
      score: {
        method: edge.method,
        matchConfidence: edge.match_confidence,
        distanceM: edge.distance_m,
        nameSimilarity: edge.evidence.nameSimilarity,
        categoryCompatible: edge.evidence.categoryCompatible,
        evidence: edge.evidence.signals,
      },
    };
  });
  return assignConflationPairs(scored).map((edge) => {
    const link = byPair.get(`${edge.a.id}\u0000${edge.b.id}`);
    if (!link) throw new Error("Assigned conflation edge lost its persisted candidate");
    return link;
  });
}

const OSM_PAGE_SIZE = 2_000;
const COMPONENT_BATCH_SIZE = 2_000;
const LINK_COLUMN_COUNT = 9;
const LINK_ROWS_PER_BATCH = Math.floor(65_500 / LINK_COLUMN_COUNT);

interface PlaceRow {
  gers_id: string;
  name: string;
  lat: number;
  lng: number;
  /** The cell's bigint as decimal text. */
  h3_r8: string;
  basic_category: string | null;
  taxonomy_primary: string | null;
  taxonomy_hierarchy: string[] | null;
  taxonomy_alternates: string[] | null;
  addresses: unknown;
  wikidata: string | null;
  phones: string[] | null;
  website: string | null;
  confidence: number | null;
}

interface OsmRow {
  osm_type: string;
  osm_id: string;
  name: string;
  lat: number;
  lng: number;
  /** The cell's bigint as decimal text. */
  h3_r8: string;
  category: string | null;
  street: string | null;
  housenumber: string | null;
  postcode: string | null;
  wikidata: string | null;
  phone: string | null;
  website: string | null;
}

function placeRowToPoint(row: PlaceRow): OverturePlacePoint {
  let freeform: string | undefined;
  let postcode: string | undefined;
  if (row.addresses && typeof row.addresses === "object") {
    const addresses = row.addresses as Array<{ freeform?: string; postcode?: string }>;
    freeform = addresses[0]?.freeform;
    postcode = addresses[0]?.postcode;
  }
  return {
    gersId: row.gers_id,
    name: row.name,
    lat: Number(row.lat),
    lng: Number(row.lng),
    h3_r8: h3CellFromBigint(row.h3_r8),
    category: overtureTaxonomyToOpenMapX({
      basicCategory: row.basic_category,
      primary: row.taxonomy_primary,
      hierarchy: row.taxonomy_hierarchy,
      alternates: row.taxonomy_alternates,
    }),
    address: freeform,
    confidence: row.confidence ?? undefined,
    addressKey: overtureAddressKey(freeform, postcode) ?? undefined,
    wikidata: row.wikidata ?? undefined,
    phones: parsePhones(row.phones),
    website: websiteDomain(row.website) ?? undefined,
  };
}

function osmRowToPoint(row: OsmRow): OsmPoiPoint {
  return {
    osm_type: row.osm_type,
    osm_id: Number(row.osm_id),
    name: row.name,
    lat: Number(row.lat),
    lng: Number(row.lng),
    h3_r8: h3CellFromBigint(row.h3_r8),
    category: row.category ?? undefined,
    addressKey: osmAddressKey(row.street, row.housenumber, row.postcode) ?? undefined,
    wikidata: row.wikidata ?? undefined,
    phones: parsePhones(row.phone),
    website: websiteDomain(row.website) ?? undefined,
  };
}

async function insertLinkRows(
  schema: string,
  table: "poi_conflation_candidate" | "poi_conflation_link" | "poi_conflation_link_next",
  links: LinkRecord[],
  execute: (query: string, parameters: (string | number | null)[]) => Promise<unknown>,
): Promise<void> {
  for (let i = 0; i < links.length; i += LINK_ROWS_PER_BATCH) {
    const batch = links.slice(i, i + LINK_ROWS_PER_BATCH);
    const placeholders = batch
      .map(
        (_, k) =>
          `($${k * LINK_COLUMN_COUNT + 1}, $${k * LINK_COLUMN_COUNT + 2}::BIGINT, ` +
          `$${k * LINK_COLUMN_COUNT + 3}, $${k * LINK_COLUMN_COUNT + 4}::DOUBLE PRECISION, ` +
          `$${k * LINK_COLUMN_COUNT + 5}::DOUBLE PRECISION, ` +
          `$${k * LINK_COLUMN_COUNT + 6}::DOUBLE PRECISION, $${k * LINK_COLUMN_COUNT + 7}, ` +
          `$${k * LINK_COLUMN_COUNT + 8}::JSONB, $${k * LINK_COLUMN_COUNT + 9})`,
      )
      .join(", ");
    const values: (string | number | null)[] = batch.flatMap((link) => [
      link.osm_type,
      link.osm_id,
      link.gers_id,
      link.source_confidence,
      link.match_confidence,
      link.distance_m,
      link.method,
      JSON.stringify(link.evidence),
      link.release,
    ]);
    await execute(
      `INSERT INTO "${schema}".${table}
           (osm_type, osm_id, gers_id, source_confidence, match_confidence,
            distance_m, method, evidence, release)
         VALUES ${placeholders}
         ON CONFLICT DO NOTHING`,
      values,
    );
  }
}

export interface ConflationScoreCursor {
  /** The last scored POI's cell in h3-js hexadecimal form. */
  h3: string | null;
  osmType: string;
  osmId: string;
}

export interface ScoreOvertureCandidatesResult {
  candidates: number;
  processed: number;
  cursor: ConflationScoreCursor;
}

/**
 * Scores a release in bounded keyset pages. The caller owns the durable cursor
 * and decides whether this is a fresh score or a continuation. Each accepted
 * edge has a stable primary key, so replaying the page immediately before a
 * crash is harmless.
 */
export async function scoreOvertureCandidates(opts: {
  sql: postgres.Sql;
  region: string;
  release?: string;
  ollamaUrl?: string;
  useEmbeddings?: boolean;
  schema?: string;
  resume?: {
    cursor: ConflationScoreCursor;
    processed: number;
    candidates: number;
  };
  onProgress?: (msg: string) => void;
  onCheckpoint?: (
    processed: number,
    candidates: number,
    cursor: ConflationScoreCursor,
  ) => Promise<void>;
}): Promise<ScoreOvertureCandidatesResult> {
  assertValidRegion(opts.region);
  const { sql, ollamaUrl, useEmbeddings = false, onProgress } = opts;
  const release = await resolveOvertureRelease(opts.release);
  const schema = opts.schema ?? "overture_places";
  assertValidOvertureSchema(schema);

  if (useEmbeddings && ollamaUrl) {
    await ensureEmbeddingModel(DEFAULT_MODEL, ollamaUrl);
  }

  const cache = new SqlEmbeddingCache(sql);
  const embedFn = useEmbeddings
    ? (texts: string[]) => embed(texts, { ollamaUrl, cache })
    : undefined;
  if (!opts.resume) {
    await sql.unsafe(`TRUNCATE TABLE "${schema}".poi_conflation_candidate`);
  }

  let cursorCell = opts.resume?.cursor.h3 ?? null;
  let cursorType = opts.resume?.cursor.osmType ?? "";
  let cursorId = opts.resume?.cursor.osmId ?? "0";
  let processed = opts.resume?.processed ?? 0;
  let candidateCount = opts.resume?.candidates ?? 0;
  while (true) {
    const osmRows: OsmRow[] = await sql.unsafe<OsmRow[]>(
      `SELECT osm_type, osm_id, name, ST_Y(geom) AS lat, ST_X(geom) AS lng, h3_r8::TEXT, category,
              tags->>'addr:street' AS street,
              tags->>'addr:housenumber' AS housenumber,
              tags->>'addr:postcode' AS postcode,
              COALESCE(tags->>'wikidata', tags->>'brand:wikidata') AS wikidata,
              COALESCE(tags->>'phone', tags->>'contact:phone') AS phone,
              COALESCE(tags->>'website', tags->>'contact:website', tags->>'url') AS website
       FROM "${schema}".osm_pois AS poi
       WHERE ($1::BIGINT IS NULL
          OR (poi.h3_r8, poi.osm_type, poi.osm_id) > ($1::BIGINT, $2::TEXT, $3::BIGINT))
       -- Qualified, because a bare h3_r8 would name the text output column.
       -- The row comparison walks the (h3_r8, osm_type, osm_id) index in order.
       ORDER BY poi.h3_r8, poi.osm_type, poi.osm_id
       LIMIT $4`,
      [
        cursorCell === null ? null : h3CellToBigint(cursorCell),
        cursorType,
        cursorId,
        OSM_PAGE_SIZE,
      ],
    );
    if (osmRows.length === 0) break;

    const osmPois: OsmPoiPoint[] = osmRows.map(osmRowToPoint);
    const cells: string[] = [...new Set(osmPois.flatMap((poi) => gridDisk(ensureH3(poi), 1)))];
    const placeRows: PlaceRow[] = await sql.unsafe<PlaceRow[]>(
      `SELECT gers_id, name, ST_Y(geom) AS lat, ST_X(geom) AS lng, h3_r8::TEXT,
              basic_category, taxonomy_primary, taxonomy_hierarchy, taxonomy_alternates,
              addresses, brand->>'wikidata' AS wikidata, phones,
              (SELECT BTRIM(v) FROM unnest(websites) WITH ORDINALITY AS t(v, ord) WHERE BTRIM(v) <> '' ORDER BY ord LIMIT 1) AS website,
              confidence
       FROM "${schema}".places
       WHERE h3_r8 = ANY($1::BIGINT[])
         AND (operating_status IS NULL OR operating_status = 'open')
         AND (confidence IS NULL OR confidence >= ${MIN_CONFLATE_CONFIDENCE}) LIMIT 50001`,
      [cells.map(h3CellToBigint)],
    );
    if (placeRows.length > 50_000)
      throw new Error("Candidate neighborhood exceeds 50000 places; investigate dense source data");
    const candidates = await scoreLinkCandidates(placeRows.map(placeRowToPoint), osmPois, {
      thresholds: DEFAULT_CONFLATION_THRESHOLDS,
      embedFn,
      release,
    });
    await insertLinkRows(schema, "poi_conflation_candidate", candidates, (query, parameters) =>
      sql.unsafe(query, parameters),
    );
    processed += osmRows.length;
    candidateCount += candidates.length;
    const last: OsmRow | undefined = osmRows[osmRows.length - 1];
    if (!last) break;
    cursorCell = h3CellFromBigint(last.h3_r8);
    cursorType = last.osm_type;
    cursorId = last.osm_id;
    await opts.onCheckpoint?.(processed, candidateCount, {
      h3: cursorCell,
      osmType: cursorType,
      osmId: cursorId,
    });
    onProgress?.(
      `Scored ${processed} OSM POIs in bounded pages (${candidateCount} accepted edges)...`,
    );
  }

  await sql.unsafe(`ANALYZE "${schema}".poi_conflation_candidate`);
  const { count } = itemAt(
    await sql.unsafe<{ count: string }[]>(
      `SELECT COUNT(*)::TEXT AS count FROM "${schema}".poi_conflation_candidate`,
      [],
    ),
    0,
    "row from the conflation candidate count query",
  );
  candidateCount = Number(count ?? 0);
  return {
    candidates: candidateCount,
    processed,
    cursor: { h3: cursorCell, osmType: cursorType, osmId: cursorId },
  };
}

interface ComponentLinkRow extends LinkRecord {
  component_id: string;
}

export interface AssignOvertureCandidatesResult {
  components: number;
  assignmentCursor: number;
  stagedLinks: number;
}

/** Solves exact one-to-one assignments independently per graph component. */
export async function assignOvertureCandidates(opts: {
  sql: postgres.Sql;
  schema?: string;
  componentCount?: number | null;
  assignmentCursor?: number | null;
  stagedLinks?: number | null;
  onProgress?: (msg: string) => void;
  onWorkspace?: (components: number) => Promise<void>;
  onCheckpoint?: (assignmentCursor: number, stagedLinks: number) => Promise<void>;
}): Promise<AssignOvertureCandidatesResult> {
  const { sql } = opts;
  const schema = opts.schema ?? "overture_places";
  assertValidOvertureSchema(schema);
  let components = opts.componentCount ?? null;
  let assignmentCursor = opts.assignmentCursor ?? 0;
  let stagedLinks = opts.stagedLinks ?? 0;

  const { mappings } = itemAt(
    await sql.unsafe<{ mappings: string }[]>(
      `SELECT COUNT(*)::TEXT AS mappings FROM "${schema}".poi_conflation_component`,
      [],
    ),
    0,
    "row from the conflation component count query",
  );
  if (components === null || (components > 0 && Number(mappings ?? 0) === 0)) {
    components = await buildConflationComponents(sql, schema, opts.onProgress);
    assignmentCursor = 0;
    stagedLinks = 0;
    await opts.onWorkspace?.(components);
  }

  while (true) {
    const readPage = (size: number) =>
      sql.unsafe<ComponentLinkRow[]>(
        `WITH next_components AS MATERIALIZED (
         SELECT DISTINCT component_id
         FROM "${schema}".poi_conflation_component
         WHERE component_id > $1
         ORDER BY component_id
         LIMIT $2
       )
       SELECT component.component_id::TEXT, candidate.osm_type,
              candidate.osm_id, candidate.gers_id, candidate.source_confidence,
              candidate.match_confidence, candidate.distance_m, candidate.method,
              candidate.evidence, candidate.release
       FROM next_components
       JOIN "${schema}".poi_conflation_component AS component USING (component_id)
       JOIN "${schema}".poi_conflation_candidate AS candidate
         USING (osm_type, osm_id)
       ORDER BY component.component_id, candidate.osm_type,
                candidate.osm_id, candidate.gers_id LIMIT 50001`,
        [assignmentCursor, size],
      );
    let rows = await readPage(COMPONENT_BATCH_SIZE);
    if (rows.length > 50_000) rows = await readPage(1);
    if (rows.length > 50_000)
      throw new Error("Conflation component exceeds 50000 edges; investigate dense source data");
    if (rows.length === 0) break;

    const byComponent = new Map<number, LinkRecord[]>();
    for (const row of rows) {
      const componentId = Number(row.component_id);
      const links = byComponent.get(componentId) ?? [];
      links.push({
        osm_type: row.osm_type,
        osm_id: Number(row.osm_id),
        gers_id: row.gers_id,
        source_confidence: row.source_confidence === null ? null : Number(row.source_confidence),
        match_confidence: Number(row.match_confidence),
        distance_m: Number(row.distance_m),
        method: row.method,
        evidence: row.evidence,
        release: row.release,
      });
      byComponent.set(componentId, links);
    }
    for (const links of byComponent.values()) {
      if (
        new Set(links.map((l) => `${l.osm_type}:${l.osm_id}`)).size > 512 ||
        new Set(links.map((l) => l.gers_id)).size > 512
      )
        throw new Error(
          "Conflation component exceeds 512 nodes per side; investigate dense source data",
        );
    }
    const selected = [...byComponent.values()].flatMap(assignLinkRecords);
    await insertLinkRows(schema, "poi_conflation_link_next", selected, (query, parameters) =>
      sql.unsafe(query, parameters),
    );
    assignmentCursor = Math.max(...byComponent.keys());
    stagedLinks += selected.length;
    await opts.onCheckpoint?.(assignmentCursor, stagedLinks);
    opts.onProgress?.(
      `Assigned ${assignmentCursor}/${components} exact components ` +
        `(${stagedLinks} staged links)...`,
    );
  }

  const { linked } = itemAt(
    await sql.unsafe<{ linked: string }[]>(
      `SELECT COUNT(*)::TEXT AS linked FROM "${schema}".poi_conflation_link_next`,
      [],
    ),
    0,
    "row from the staged conflation link count query",
  );
  return { components, assignmentCursor, stagedLinks: Number(linked ?? 0) };
}

export interface PublishOvertureLinksOptions {
  /**
   * Runs in the swap's transaction with the published link count. Recording
   * the run as complete here commits it with the swap: once the next
   * snapshot is published, it is empty, and a retried publication would
   * otherwise swap that empty table in.
   */
  complete?: (tx: postgres.TransactionSql, linked: number) => Promise<void>;
  retry?: LockRetry;
}

/**
 * Atomically publishes the completely assigned next-link snapshot by renaming
 * it to the published table, and starts an empty next snapshot. No row is
 * copied or deleted, so the published table never carries a whole snapshot
 * of dead rows. A snapshot that does not hold the number of links assignment
 * recorded is refused.
 */
export async function publishOvertureLinks(
  sql: postgres.Sql,
  schema = "overture_places",
  options: PublishOvertureLinksOptions = {},
): Promise<{ linked: number }> {
  assertValidOvertureSchema(schema);

  let linked = 0;
  await publishTableSwap(sql, {
    schema,
    live: "poi_conflation_link",
    staging: "poi_conflation_link_next",
    retry: options.retry ?? PUBLICATION_LOCK_RETRY,
    afterSwap: async (tx) => {
      const counts = itemAt(
        await tx.unsafe<{ linked: string; expected: string | null }[]>(
          `SELECT (SELECT COUNT(*) FROM "${schema}".poi_conflation_link)::TEXT AS linked,
                  (SELECT staged_link_count FROM "${schema}".conflation_state
                    WHERE singleton = 1)::TEXT AS expected`,
        ),
        0,
        "row from the published conflation link count query",
      );
      linked = Number(counts.linked);
      if (counts.expected !== null && Number(counts.expected) !== linked)
        throw new Error(
          `The staged link snapshot holds ${linked} links but assignment recorded ` +
            `${counts.expected}; refusing to publish it`,
        );
      await options.complete?.(tx, linked);
      await tx.unsafe(buildConflationLinkTableDDL(schema, "poi_conflation_link_next"));
    },
  });
  return { linked };
}

/** Clears retry artifacts only after state has durably reached `completed`. */
export async function cleanupOvertureConflationWorkspace(
  sql: postgres.Sql,
  schema = "overture_places",
): Promise<void> {
  assertValidOvertureSchema(schema);
  await sql.unsafe(
    `TRUNCATE TABLE "${schema}".poi_conflation_candidate,
                    "${schema}".poi_conflation_component,
                    "${schema}".poi_conflation_link_next`,
  );
}
