import {
  type CacheClient,
  type ContributingRecord,
  captureCacheWriter,
  type HttpClient,
  type Logger,
  snapshotContributors,
} from "@openmapx/integration-framework";
import type { NoaaStation, NoaaStationCatalog, NoaaStationType } from "./types.js";

const MDAPI_BASE = "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json";

const STATIONS_CACHE_KEY = "stations:catalog-v2";
const STATIONS_CACHE_TTL = 7 * 24 * 60 * 60; // 7 days
/** A catalog without one of its lists hides those stations, so it is loaded again soon. */
const INCOMPLETE_CATALOG_TTL = 5 * 60;
const FETCH_TIMEOUT_MS = 15_000;
/** The largest list (current predictions) is about 4 MB. */
const MAX_STATION_LIST_BYTES = 16 * 1024 * 1024;

/** MDAPI station type filter values supported by NOAA. */
const TYPE_PARAM: Record<NoaaStationType, string> = {
  "tide-predictions": "tidepredictions",
  "water-level": "waterlevels",
  currents: "currents",
  "currents-predictions": "currentpredictions",
};

const DEFAULT_TYPES: NoaaStationType[] = [
  "tide-predictions",
  "water-level",
  "currents-predictions",
];

interface MdapiStation {
  id: string;
  name: string;
  lat: number;
  lng: number;
  state?: string;
  timezonecorr?: number;
  tidal?: boolean;
}

interface MdapiResponse {
  count?: number;
  stations?: MdapiStation[];
}

/** One MDAPI station list, or null when it could not be loaded. */
async function fetchOneType(
  http: HttpClient,
  type: NoaaStationType,
  log: Logger,
): Promise<MdapiStation[] | null> {
  try {
    const body = await http.get<MdapiResponse>(MDAPI_BASE, {
      params: { type: TYPE_PARAM[type], units: "english", application: "OpenMapX" },
      timeoutMs: FETCH_TIMEOUT_MS,
      maxResponseBytes: MAX_STATION_LIST_BYTES,
    });
    // MDAPI can report a failure with HTTP 200.
    if (!Array.isArray(body.stations)) throw new Error("answer without stations");
    return body.stations;
  } catch (err) {
    log.warn(
      `noaa-coops: MDAPI ${type} fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

type ContributorList = NonNullable<ContributingRecord["contributors"]>;

function plainEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!plainEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const protoA = Object.getPrototypeOf(a);
  const protoB = Object.getPrototypeOf(b);
  if (protoA !== protoB || (protoA !== Object.prototype && protoA !== null)) return false;
  const keysA = Object.getOwnPropertyNames(a);
  const keysB = Object.getOwnPropertyNames(b);
  if (keysA.length !== keysB.length) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key) || !plainEqual(objA[key], objB[key])) return false;
  }
  return true;
}

const MAX_MEMOIZED_RECEIPTS = 8;

function cloneCatalog({ stations, unavailable }: NoaaStationCatalog): NoaaStationCatalog {
  let lastRaw: ContributorList | undefined;
  let lastCanonical: ContributorList | undefined;
  const seen: Array<{ raw: ContributorList; canonical: ContributorList }> = [];

  const clonedStations: NoaaStation[] = [];
  for (const station of stations) {
    const raw = station.contributors;
    if (raw === undefined) {
      clonedStations.push({ ...station, types: [...station.types] });
    } else if (Array.isArray(raw) && raw.length === 0) {
      clonedStations.push({ ...station, types: [...station.types], contributors: [] });
    } else {
      let canonical: ContributorList | undefined;
      if (
        lastCanonical !== undefined &&
        lastRaw !== undefined &&
        (raw === lastRaw || plainEqual(raw, lastRaw))
      ) {
        canonical = lastCanonical;
      } else {
        for (const entry of seen) {
          if (raw === entry.raw || plainEqual(raw, entry.raw)) {
            canonical = entry.canonical;
            lastRaw = entry.raw;
            lastCanonical = entry.canonical;
            break;
          }
        }
        if (canonical === undefined) {
          canonical = snapshotContributors(raw);
          lastRaw = raw;
          lastCanonical = canonical;
          if (seen.length < MAX_MEMOIZED_RECEIPTS) {
            seen.push({ raw, canonical });
          }
        }
      }
      clonedStations.push({
        ...station,
        types: [...station.types],
        contributors: canonical.slice(),
      });
    }
  }
  return { stations: clonedStations, unavailable: [...unavailable] };
}

/**
 * Build a deduplicated catalog spanning every MDAPI station type that
 * OpenMapX consumes. A single station ID can appear in multiple type
 * collections (e.g. water-level + tide-predictions for the same physical
 * gauge); we union them and record every type the station offers. A list that
 * fails is named in `unavailable`: its stations are unknown, not absent.
 */
export async function loadStations(
  http: HttpClient,
  cache: CacheClient,
  log: Logger,
  types: NoaaStationType[] = DEFAULT_TYPES,
  contributors?: Readonly<NonNullable<ContributingRecord["contributors"]>>,
): Promise<NoaaStationCatalog> {
  // Receipt-aware callers cannot retrofit today's metadata onto a raw catalog
  // cached for a week, so each has its own entry. Never key a catalog by
  // mutable notice text.
  const cacheKey =
    contributors === undefined ? STATIONS_CACHE_KEY : `${STATIONS_CACHE_KEY}:contributors`;
  const captured = contributors === undefined ? undefined : snapshotContributors(contributors);
  const cached = await cache.get<NoaaStationCatalog>(cacheKey);
  if (cached) return cloneCatalog(cached);

  const writer = await captureCacheWriter(cache);
  const responses = await Promise.all(
    types.map(async (type) => ({ type, stations: await fetchOneType(http, type, log) })),
  );
  const byId = new Map<string, NoaaStation>();
  const unavailable: NoaaStationType[] = [];

  for (const { type, stations } of responses) {
    if (!stations) unavailable.push(type);
    for (const s of stations ?? []) {
      if (!Number.isFinite(s.lat) || !Number.isFinite(s.lng)) continue;
      const existing = byId.get(s.id);
      if (existing) {
        if (!existing.types.includes(type)) existing.types.push(type);
        // currents stations don't carry `tidal`; preserve once we've seen it.
        if (existing.tidal === undefined && typeof s.tidal === "boolean") {
          existing.tidal = s.tidal;
        }
      } else {
        byId.set(s.id, {
          ...(captured === undefined ? {} : { contributors: captured.slice() }),
          id: s.id,
          name: s.name,
          lat: s.lat,
          lng: s.lng,
          state: s.state,
          timezoneCorrHours: typeof s.timezonecorr === "number" ? s.timezonecorr : undefined,
          types: [type],
          tidal: typeof s.tidal === "boolean" ? s.tidal : undefined,
        });
      }
    }
  }

  const catalog: NoaaStationCatalog = { stations: Array.from(byId.values()), unavailable };
  if (catalog.stations.length > 0) {
    await writer.set(
      cacheKey,
      cloneCatalog(catalog),
      unavailable.length === 0 ? STATIONS_CACHE_TTL : INCOMPLETE_CATALOG_TTL,
    );
    log.info(
      `noaa-coops: cached ${catalog.stations.length} stations across ${types.length - unavailable.length} type(s)`,
    );
  }
  return catalog;
}

export interface NearestStation {
  station: NoaaStation;
  distanceKm: number;
}

const EARTH_RADIUS_KM = 6371;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const BOUND_EPS_DEG = 1e-9;

function computeLngBound(
  lat: number,
  lng: number,
  limitKm: number,
  maxLatDeg: number,
): { useLngFilter: boolean; maxLngDeg: number } {
  const maxAbsLat = Math.abs(lat) + maxLatDeg;
  if (
    maxAbsLat < 85 &&
    limitKm >= 0 &&
    limitKm < Math.PI * EARTH_RADIUS_KM &&
    lng >= -180 &&
    lng <= 180
  ) {
    const ratio = Math.sin(limitKm / (2 * EARTH_RADIUS_KM)) / Math.cos(maxAbsLat * DEG_TO_RAD);
    if (ratio < 1) {
      const maxLngDeg = 2 * Math.asin(ratio) * RAD_TO_DEG + BOUND_EPS_DEG;
      if (maxLngDeg < 180) return { useLngFilter: true, maxLngDeg };
    }
  }
  return { useLngFilter: false, maxLngDeg: 180 };
}

/**
 * Find the closest station to a coordinate within `maxKm`. Optionally filter
 * to stations that publish a specific data type (e.g. `tide-predictions`).
 */
export function findNearestStation(
  stations: NoaaStation[],
  lat: number,
  lng: number,
  maxKm: number,
  requireType?: NoaaStationType,
): NearestStation | null {
  if (!(maxKm >= 0) || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  let best: NearestStation | null = null;
  let limitKm = maxKm;
  let maxLatDeg = Number.isFinite(limitKm)
    ? (limitKm / EARTH_RADIUS_KM) * RAD_TO_DEG + BOUND_EPS_DEG
    : Number.POSITIVE_INFINITY;
  let { useLngFilter, maxLngDeg } = Number.isFinite(limitKm)
    ? computeLngBound(lat, lng, limitKm, maxLatDeg)
    : { useLngFilter: false, maxLngDeg: 180 };

  for (const s of stations) {
    if (Math.abs(s.lat - lat) > maxLatDeg) continue;
    if (useLngFilter) {
      let dLng = Math.abs(s.lng - lng);
      if (dLng > 180 && dLng <= 360) dLng = 360 - dLng;
      if (dLng <= 180 && dLng > maxLngDeg) continue;
    }
    if (requireType && !s.types.includes(requireType)) continue;
    const distKm = haversineKm(lat, lng, s.lat, s.lng);
    if (distKm <= maxKm && (best === null || distKm < best.distanceKm)) {
      best = { station: s, distanceKm: distKm };
      limitKm = distKm;
      maxLatDeg = (limitKm / EARTH_RADIUS_KM) * RAD_TO_DEG + BOUND_EPS_DEG;
      ({ useLngFilter, maxLngDeg } = computeLngBound(lat, lng, limitKm, maxLatDeg));
    }
  }
  return best;
}

/** Find a single station by ID. */
export function findStationById(stations: NoaaStation[], id: string): NoaaStation | null {
  return stations.find((s) => s.id === id) ?? null;
}

export interface BboxQuery {
  west: number;
  south: number;
  east: number;
  north: number;
  types?: NoaaStationType[];
}

/** Stations inside a bbox, optionally filtered by type. */
export function queryStationsInBbox(stations: NoaaStation[], opts: BboxQuery): NoaaStation[] {
  const { west, south, east, north, types } = opts;
  const typeFilter = types && types.length > 0 ? new Set(types) : null;
  const crossesAntimeridian = west > east;

  const out: NoaaStation[] = [];
  for (const s of stations) {
    if (s.lat < south || s.lat > north) continue;
    if (crossesAntimeridian) {
      if (s.lng < west && s.lng > east) continue;
    } else {
      if (s.lng < west || s.lng > east) continue;
    }
    if (typeFilter && !s.types.some((t) => typeFilter.has(t))) continue;
    out.push(s);
  }
  return out;
}

const toRad = (deg: number) => (deg * Math.PI) / 180;

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}
