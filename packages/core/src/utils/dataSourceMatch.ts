import type { LngLat } from "../types/geometry";
import { haversineDistance } from "./coordinates";
import { normalizeName } from "./geo-server";

/** How far apart, in metres, a place and a data-source item may be and still be one site. */
export const DATA_SOURCE_MATCH_METERS = 100;

const DIRECT_SCAN_MAX_PAIRS = 256;
const SPATIAL_GRID_MAX_METERS = 50_000;
const MIN_CELL_LAT_DEGREES = 0.0001;
const CONSERVATIVE_METERS_PER_DEGREE = 111_000;
const CELL_LAT_MARGIN = 1.02;
const MAX_GRID_LATITUDE = 85;
const MAX_GRID_LONGITUDE = 179;
const MAX_LONGITUDE_CELL_RANGE = 16;
const GRID_OFFSET = 2_000_000;
const GRID_STRIDE = 4_000_000;
const DEG_TO_RAD = Math.PI / 180;

/** A place to find in a data source's results. */
export interface DataSourceMatchCandidate {
  id: string;
  coordinates: LngLat;
  /** The place's brand, when its source names one. */
  brand?: string;
}

/** The parts of a data-source result the match reads. */
export interface DataSourceMatchTarget {
  id: string;
  coordinates: LngLat;
  /** The brand or operator the data source names. */
  operator?: string;
}

function brandKey(brand: string | undefined): string {
  return brand ? normalizeName(brand).replaceAll(" ", "") : "";
}

/**
 * Whether two pre-normalized brand keys may name the same site: equal once
 * case, spacing and punctuation are ignored, or one a prefix of the other
 * ("Shell" and "Shell Deutschland"). A side without a brand rules nothing out.
 */
function brandKeysAgree(left: string, right: string): boolean {
  if (!left || !right) return true;
  return left.startsWith(right) || right.startsWith(left);
}

function packCellKey(bx: number, by: number): number {
  return (bx + GRID_OFFSET) * GRID_STRIDE + (by + GRID_OFFSET);
}

/**
 * Pairs places with the data-source results that describe the same site: the
 * closest result within {@link DATA_SOURCE_MATCH_METERS}, each result given to
 * at most one place. Pairs are taken closest first, so of two stations across
 * a road each keeps the result beside it, and a station the source lacks gets
 * no result rather than its neighbour's. A pair whose brands disagree is never
 * taken. Returns the matched result by place id.
 */
export function matchDataSourceResults<T extends DataSourceMatchTarget>(
  candidates: readonly DataSourceMatchCandidate[],
  results: readonly T[],
  maxMeters: number = DATA_SOURCE_MATCH_METERS,
): Map<string, T> {
  if (candidates.length === 0 || results.length === 0 || maxMeters < 0) {
    return new Map();
  }

  const candidateCount = candidates.length;
  const resultCount = results.length;
  const resultBrands = new Array<string | undefined>(resultCount).fill(undefined);
  const getResultBrand = (ri: number): string => {
    let key = resultBrands[ri];
    if (key === undefined) {
      key = brandKey(results[ri]?.operator);
      resultBrands[ri] = key;
    }
    return key;
  };

  const pairs: { candidate: number; result: number; meters: number }[] = [];

  const checkResult = (ci: number, cCoords: LngLat, cBrand: string, ri: number): void => {
    const result = results[ri];
    if (!result) return;
    if (cBrand !== "" && !brandKeysAgree(cBrand, getResultBrand(ri))) return;
    const meters = haversineDistance(cCoords, result.coordinates);
    if (meters > maxMeters) return;
    pairs.push({ candidate: ci, result: ri, meters });
  };

  const scanAllResults = (ci: number, cCoords: LngLat, cBrand: string): void => {
    for (let ri = 0; ri < resultCount; ri++) {
      checkResult(ci, cCoords, cBrand, ri);
    }
  };

  let useDirectScan =
    candidateCount * resultCount <= DIRECT_SCAN_MAX_PAIRS ||
    !Number.isFinite(maxMeters) ||
    maxMeters > SPATIAL_GRID_MAX_METERS;

  if (!useDirectScan) {
    for (let ci = 0; ci < candidateCount; ci++) {
      const coords = candidates[ci]?.coordinates;
      if (coords && (!Number.isFinite(coords[0]) || !Number.isFinite(coords[1]))) {
        useDirectScan = true;
        break;
      }
    }
  }
  if (!useDirectScan) {
    for (let ri = 0; ri < resultCount; ri++) {
      const coords = results[ri]?.coordinates;
      if (coords && (!Number.isFinite(coords[0]) || !Number.isFinite(coords[1]))) {
        useDirectScan = true;
        break;
      }
    }
  }

  if (useDirectScan) {
    for (let ci = 0; ci < candidateCount; ci++) {
      const candidate = candidates[ci];
      if (!candidate) continue;
      scanAllResults(ci, candidate.coordinates, brandKey(candidate.brand));
    }
  } else {
    const cellLat = Math.max(
      MIN_CELL_LAT_DEGREES,
      (maxMeters / CONSERVATIVE_METERS_PER_DEGREE) * CELL_LAT_MARGIN,
    );
    const grid = new Map<number, number[]>();
    const overflowResults: number[] = [];

    for (let ri = 0; ri < resultCount; ri++) {
      const result = results[ri];
      if (!result) continue;
      const [lng, lat] = result.coordinates;
      if (
        !Number.isFinite(lng) ||
        !Number.isFinite(lat) ||
        Math.abs(lat) > MAX_GRID_LATITUDE ||
        Math.abs(lng) > MAX_GRID_LONGITUDE
      ) {
        overflowResults.push(ri);
        continue;
      }
      const key = packCellKey(Math.floor(lng / cellLat), Math.floor(lat / cellLat));
      const bucket = grid.get(key);
      if (bucket) bucket.push(ri);
      else grid.set(key, [ri]);
    }

    for (let ci = 0; ci < candidateCount; ci++) {
      const candidate = candidates[ci];
      if (!candidate) continue;
      const cCoords = candidate.coordinates;
      const cBrand = brandKey(candidate.brand);
      const [cLng, cLat] = cCoords;
      if (
        !Number.isFinite(cLng) ||
        !Number.isFinite(cLat) ||
        Math.abs(cLat) > MAX_GRID_LATITUDE ||
        Math.abs(cLng) > MAX_GRID_LONGITUDE
      ) {
        scanAllResults(ci, cCoords, cBrand);
        continue;
      }

      const cosLat = Math.cos(Math.min(MAX_GRID_LATITUDE, Math.abs(cLat) + cellLat) * DEG_TO_RAD);
      const maxLngDeg = maxMeters / (CONSERVATIVE_METERS_PER_DEGREE * cosLat);
      const lngRange = Math.max(1, Math.ceil(maxLngDeg / cellLat));
      if (lngRange > MAX_LONGITUDE_CELL_RANGE || Math.abs(cLng) + maxLngDeg >= 180) {
        scanAllResults(ci, cCoords, cBrand);
        continue;
      }

      const cx = Math.floor(cLng / cellLat);
      const cy = Math.floor(cLat / cellLat);
      for (let dx = -lngRange; dx <= lngRange; dx++) {
        const colBase = (cx + dx + GRID_OFFSET) * GRID_STRIDE + (cy + GRID_OFFSET);
        for (let dy = -1; dy <= 1; dy++) {
          const bucket = grid.get(colBase + dy);
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const ri = bucket[k];
            if (ri !== undefined) checkResult(ci, cCoords, cBrand, ri);
          }
        }
      }

      for (let k = 0; k < overflowResults.length; k++) {
        const ri = overflowResults[k];
        if (ri !== undefined) checkResult(ci, cCoords, cBrand, ri);
      }
    }
  }

  pairs.sort((a, b) => a.meters - b.meters || a.candidate - b.candidate || a.result - b.result);
  const matches = new Map<string, T>();
  const taken = new Set<number>();
  for (const pair of pairs) {
    const candidate = candidates[pair.candidate];
    const result = results[pair.result];
    if (!candidate || !result || matches.has(candidate.id) || taken.has(pair.result)) continue;
    matches.set(candidate.id, result);
    taken.add(pair.result);
  }
  return matches;
}
