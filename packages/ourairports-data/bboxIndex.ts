import type { AirportType } from "@openmapx/core";
import type { AirportRecord } from "./types.js";

/** Above this cell count, scanning pre-sorted type ranges beats probing empty grid cells. */
const GRID_SCAN_CELL_LIMIT = 2048;

const QUERY_TYPE_RANK: Record<AirportType, number> = {
  large_airport: 0,
  medium_airport: 1,
  small_airport: 2,
  seaplane_base: 3,
  heliport: 4,
  balloonport: 5,
  closed_airport: 6,
};

const TYPE_RANK_COUNT = 7;

function bboxCellKey(latCell: number, lngCell: number): number {
  return (latCell + 512) * 1024 + (lngCell + 512);
}

export interface BboxQueryOptions {
  west: number;
  south: number;
  east: number;
  north: number;
  /** Airport types to include. Empty means all. */
  types?: AirportType[];
  /** Cap on the number of returned records, ordered by importance (large → small). */
  limit?: number;
  /** When set, exclude airports with `scheduledService=false`. */
  scheduledOnly?: boolean;
}

interface TypeRange {
  readonly type: AirportType;
  readonly start: number;
  readonly end: number;
}

/**
 * Spatial index for fast bbox queries across all airport types (including
 * `closed_airport` and `balloonport`).
 *
 * Records are pre-sorted once at build time by `(QUERY_TYPE_RANK, name.localeCompare,
 * originalIndex)` so every query avoids string comparisons:
 * - Small/medium bboxes probe only intersecting 1° cells and sort matched integer indices.
 * - Wide/global bboxes scan contiguous type-rank slices in order and stop as soon as `limit`
 *   matches are found.
 */
export interface BboxSpatialIndex {
  readonly ordered: readonly AirportRecord[];
  readonly cells: ReadonlyMap<number, readonly number[]>;
  readonly typeRanges: readonly TypeRange[];
  readonly minLatCell: number;
  readonly maxLatCell: number;
  readonly minLngCell: number;
  readonly maxLngCell: number;
}

const RANK_TYPES: readonly AirportType[] = [
  "large_airport",
  "medium_airport",
  "small_airport",
  "seaplane_base",
  "heliport",
  "balloonport",
  "closed_airport",
];

export function buildBboxIndex(all: readonly AirportRecord[]): BboxSpatialIndex {
  // Bucket by importance rank and sort each bucket once with localeCompare + stable tie-break.
  const buckets: Array<Array<{ rec: AirportRecord; origIdx: number }>> = Array.from(
    { length: TYPE_RANK_COUNT },
    () => [],
  );
  for (let i = 0; i < all.length; i++) {
    const rec = all[i];
    if (!rec) continue;
    const rank = QUERY_TYPE_RANK[rec.type] ?? TYPE_RANK_COUNT - 1;
    buckets[rank]?.push({ rec, origIdx: i });
  }

  const ordered: AirportRecord[] = [];
  const typeRanges: TypeRange[] = [];
  for (let rank = 0; rank < TYPE_RANK_COUNT; rank++) {
    const bucket = buckets[rank];
    const type = RANK_TYPES[rank];
    if (!bucket || !type || bucket.length === 0) continue;
    bucket.sort((a, b) => a.rec.name.localeCompare(b.rec.name) || a.origIdx - b.origIdx);
    const start = ordered.length;
    for (let i = 0; i < bucket.length; i++) {
      const item = bucket[i];
      if (item) ordered.push(item.rec);
    }
    typeRanges.push({ type, start, end: ordered.length });
  }

  const cells = new Map<number, number[]>();
  let minLatCell = Number.POSITIVE_INFINITY;
  let maxLatCell = Number.NEGATIVE_INFINITY;
  let minLngCell = Number.POSITIVE_INFINITY;
  let maxLngCell = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < ordered.length; i++) {
    const r = ordered[i];
    if (!r) continue;
    const latCell = Math.floor(r.lat);
    const lngCell = Math.floor(r.lng);
    if (latCell < minLatCell) minLatCell = latCell;
    if (latCell > maxLatCell) maxLatCell = latCell;
    if (lngCell < minLngCell) minLngCell = lngCell;
    if (lngCell > maxLngCell) maxLngCell = lngCell;

    const key = bboxCellKey(latCell, lngCell);
    let cell = cells.get(key);
    if (!cell) {
      cell = [];
      cells.set(key, cell);
    }
    cell.push(i);
  }

  return {
    ordered,
    cells,
    typeRanges,
    minLatCell,
    maxLatCell,
    minLngCell,
    maxLngCell,
  };
}

export function queryBboxIndex(index: BboxSpatialIndex, opts: BboxQueryOptions): AirportRecord[] {
  const { ordered } = index;
  const { west, south, east, north, types, limit = 2000, scheduledOnly = false } = opts;
  if (ordered.length === 0 || limit <= 0) return [];

  const typeFilter = types && types.length > 0 ? new Set(types) : null;
  const crossesAntimeridian = west > east;

  const finiteBounds =
    Number.isFinite(west) &&
    Number.isFinite(east) &&
    Number.isFinite(south) &&
    Number.isFinite(north);

  if (finiteBounds) {
    if (south > north) return [];

    const lat0 = Math.max(index.minLatCell, Math.floor(south));
    const lat1 = Math.min(index.maxLatCell, Math.floor(north));
    if (lat0 > lat1) return [];

    const latCount = lat1 - lat0 + 1;
    let useGrid = false;
    let seg1Start = 0;
    let seg1End = -1;
    let seg2Start = 0;
    let seg2End = -1;

    if (crossesAntimeridian) {
      seg1Start = index.minLngCell;
      seg1End = Math.min(index.maxLngCell, Math.floor(east));
      // Prevent probing the same cell twice when west and east fall inside one 1° column.
      seg2Start = Math.max(index.minLngCell, Math.floor(west), seg1End + 1);
      seg2End = index.maxLngCell;
      const lngCount = Math.max(0, seg1End - seg1Start + 1) + Math.max(0, seg2End - seg2Start + 1);
      if (lngCount === 0) return [];
      const cellCount = latCount * lngCount;
      useGrid = cellCount <= GRID_SCAN_CELL_LIMIT && cellCount < ordered.length;
    } else {
      seg1Start = Math.max(index.minLngCell, Math.floor(west));
      seg1End = Math.min(index.maxLngCell, Math.floor(east));
      if (seg1Start > seg1End) return [];
      const cellCount = latCount * (seg1End - seg1Start + 1);
      useGrid = cellCount <= GRID_SCAN_CELL_LIMIT && cellCount < ordered.length;
    }

    if (useGrid) {
      const matched: number[] = [];
      const collectCell = (key: number) => {
        const bucket = index.cells.get(key);
        if (!bucket) return;
        for (let i = 0; i < bucket.length; i++) {
          const idx = bucket[i];
          if (idx === undefined) continue;
          const r = ordered[idx];
          if (!r) continue;
          if (r.lat < south || r.lat > north) continue;
          if (crossesAntimeridian) {
            if (r.lng < west && r.lng > east) continue;
          } else {
            if (r.lng < west || r.lng > east) continue;
          }
          if (typeFilter && !typeFilter.has(r.type)) continue;
          if (scheduledOnly && !r.scheduledService) continue;
          matched.push(idx);
        }
      };

      for (let la = lat0; la <= lat1; la++) {
        const rowBase = (la + 512) * 1024 + 512;
        for (let ln = seg1Start; ln <= seg1End; ln++) {
          collectCell(rowBase + ln);
        }
        for (let ln = seg2Start; ln <= seg2End; ln++) {
          collectCell(rowBase + ln);
        }
      }

      if (matched.length > 1) matched.sort((a, b) => a - b);

      const outLen = Math.min(matched.length, limit);
      const out: AirportRecord[] = [];
      for (let i = 0; i < outLen; i++) {
        const idx = matched[i];
        if (idx === undefined) continue;
        const rec = ordered[idx];
        if (rec) out.push(rec);
      }
      return out;
    }
  }

  // Wide bbox (polar, continent, global) or non-finite bounds: iterate pre-sorted type ranges
  // directly in final output order and stop as soon as `limit` matches are collected.
  const results: AirportRecord[] = [];
  for (let t = 0; t < index.typeRanges.length; t++) {
    const range = index.typeRanges[t];
    if (!range) continue;
    if (typeFilter && !typeFilter.has(range.type)) continue;
    for (let i = range.start; i < range.end; i++) {
      const r = ordered[i];
      if (!r) continue;
      if (r.lat < south || r.lat > north) continue;
      if (crossesAntimeridian) {
        if (r.lng < west && r.lng > east) continue;
      } else {
        if (r.lng < west || r.lng > east) continue;
      }
      if (scheduledOnly && !r.scheduledService) continue;
      results.push(r);
      if (results.length >= limit) return results;
    }
  }

  return results;
}
