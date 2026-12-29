/**
 * GBFS catalog: loads the MobilityData systems.csv registry to discover
 * GBFS feeds worldwide. Similar to the transit dynamic registry pattern.
 */

import {
  type GbfsV30Manifest,
  listGbfsManifestDatasetVersions,
  parseCsvRecords,
} from "@openmapx/mobility-formats";
import { MOBILITYDATA_GBFS_CATALOG_URL } from "@openmapx/transitous-core";
import { LRUCache } from "lru-cache";
import { type CacheClient, TTL, withCache } from "./cache.js";
import { isEnturGbfsUrl } from "./entur-gbfs.js";
import { fetchGbfsSystem, type GbfsSystemData } from "./gbfs-client.js";
import type { MobilityHttpTransport } from "./json-transport.js";
import type { BoundingBox } from "./types/geometry.js";
import type { GbfsCatalogEntry, VehicleFormFactor } from "./types/shared-mobility.js";

// Use the same immutable registry revision as the import compiler.
// Bumped with its lock by maintainers (`pnpm pin:gbfs-catalog`); never point this at master.
const CATALOG_URL = MOBILITYDATA_GBFS_CATALOG_URL;
const CATALOG_CACHE_KEY = "shared-mobility:gbfs-catalog";
const ENTUR_CATALOG_CACHE_KEY = "shared-mobility:gbfs-catalog:entur";
/** The area a system operates in changes little within an hour. */
const COVERAGE_TTL_MS = 60 * 60 * 1000;
/** A system that did not answer in full, or has no vehicles now, may tell more soon. */
const DOUBTFUL_COVERAGE_TTL_MS = 5 * 60 * 1000;
const ENTUR_GBFS_MANIFEST_URL = "https://api.entur.io/mobility/v2/gbfs/v3/manifest.json";
const ENTUR_CLIENT_NAME = "openmapx-server";
const SWISS_SHARED_MOBILITY_ENTRY: GbfsCatalogEntry = {
  autoDiscoveryUrl: "https://sharedmobility.ch/gbfs.json",
  countryCode: "CH",
  location: "Switzerland",
  name: "sharedmobility.ch",
  systemId: "sharedmobility.ch",
  url: "https://sharedmobility.ch",
};

const CATALOG_REFRESH_MS = 24 * 60 * 60 * 1000;

interface SystemCoverage {
  /** `null` after a probe that found no station and no vehicle. */
  bbox: BoundingBox | null;
  vehicleTypes: Set<string>;
}

interface GbfsCatalogState {
  entries: GbfsCatalogEntry[] | null;
  loadedAt: number;
  generation: number;
  isCacheAvailable: () => boolean;
  systemCoverage: LRUCache<string, SystemCoverage & { expiresAt: number }>;
  inflightProbes: Map<string, Promise<GbfsSystemProbe | null>>;
}

export interface GbfsCatalogClient {
  clearCache(): void;
  loadCatalog(): Promise<GbfsCatalogEntry[]>;
  /** False while a recent probe is known to have found the system elsewhere or empty. */
  mayOperateIn(entry: GbfsCatalogEntry, bbox: BoundingBox): boolean;
  probeSystem(entry: GbfsCatalogEntry): Promise<GbfsSystemProbe | null>;
}

export function createGbfsCatalogClient(options: {
  cache: CacheClient;
  transport: MobilityHttpTransport;
  /** Runtime updates availability and calls clearCache on each invalidation. */
  isCacheAvailable?: () => boolean;
}): GbfsCatalogClient {
  const state: GbfsCatalogState = {
    entries: null,
    loadedAt: 0,
    generation: 0,
    isCacheAvailable: options.isCacheAvailable ?? (() => true),
    // Entry budget, rather than a memory-byte estimate.
    systemCoverage: new LRUCache({
      max: 10000,
      ttl: COVERAGE_TTL_MS,
      updateAgeOnGet: false,
    }),
    inflightProbes: new Map(),
  };
  return {
    clearCache() {
      state.generation++;
      state.entries = null;
      state.loadedAt = 0;
      state.systemCoverage.clear();
      state.inflightProbes.clear();
    },
    loadCatalog: () => loadCatalog(state, options.cache, options.transport),
    mayOperateIn(entry, bbox) {
      const coverage = knownCoverage(state, entry);
      return !coverage || (coverage.bbox !== null && bboxOverlaps(coverage.bbox, bbox));
    },
    probeSystem: (entry) => probeSystem(state, entry, options.transport),
  };
}

/**
 * Loads the GBFS systems catalog from MobilityData.
 * Caches in memory and Redis.
 */
async function loadCatalog(
  state: GbfsCatalogState,
  cache: CacheClient,
  transport: MobilityHttpTransport,
): Promise<GbfsCatalogEntry[]> {
  const startedGeneration = state.generation;
  if (
    state.isCacheAvailable() &&
    state.entries &&
    Date.now() - state.loadedAt < CATALOG_REFRESH_MS
  ) {
    return state.entries;
  }

  const [mobilityDataEntries, enturEntries] = await Promise.all([
    withCache<GbfsCatalogEntry[]>(
      cache,
      CATALOG_CACHE_KEY,
      TTL.sharedMobility.catalog,
      async () => {
        const text = await transport.fetchText(CATALOG_URL, {
          headers: { "User-Agent": transport.userAgent },
          timeoutMs: 15_000,
          maxBytes: 8 * 1024 * 1024,
        });
        return parseCatalogCsv(text);
      },
    ),
    withCache<GbfsCatalogEntry[]>(
      cache,
      ENTUR_CATALOG_CACHE_KEY,
      TTL.sharedMobility.catalog,
      async () => {
        try {
          const manifest = await transport.fetchJson<GbfsV30Manifest>(ENTUR_GBFS_MANIFEST_URL, {
            headers: {
              "User-Agent": transport.userAgent,
              "ET-Client-Name": ENTUR_CLIENT_NAME,
            },
            timeoutMs: 15_000,
            maxBytes: 8 * 1024 * 1024,
          });
          return parseEnturManifest(manifest);
        } catch {
          return [];
        }
      },
    ),
  ]);

  const entries = dedupeCatalogEntries([
    ...mobilityDataEntries,
    ...enturEntries,
    SWISS_SHARED_MOBILITY_ENTRY,
  ]);

  if (state.generation === startedGeneration && state.isCacheAvailable()) {
    state.entries = entries;
    state.loadedAt = Date.now();
  }
  return entries;
}

function parseCatalogCsv(csv: string): GbfsCatalogEntry[] {
  return parseCsvRecords(csv)
    .map((row) => ({
      countryCode: row["Country Code"] ?? "",
      name: row.Name ?? "",
      location: row.Location ?? "",
      systemId: row["System ID"] ?? "",
      url: row.URL ?? "",
      autoDiscoveryUrl: row["Auto-Discovery URL"] ?? "",
    }))
    .filter((entry) => entry.autoDiscoveryUrl.startsWith("http"));
}

function parseEnturManifest(manifest: GbfsV30Manifest): GbfsCatalogEntry[] {
  const bySystem = new Map<string, GbfsCatalogEntry>();

  for (const dataset of listGbfsManifestDatasetVersions(manifest)) {
    const existing = bySystem.get(dataset.systemId);
    const preferred =
      !existing || (dataset.version === "3.0" && !existing.autoDiscoveryUrl.includes("/v3/"));
    if (!preferred) continue;

    bySystem.set(dataset.systemId, {
      countryCode: "NO",
      name: dataset.systemId,
      location: "Norway",
      systemId: dataset.systemId,
      url: dataset.url,
      autoDiscoveryUrl: dataset.url,
    });
  }

  return [...bySystem.values()];
}

function dedupeCatalogEntries(entries: GbfsCatalogEntry[]): GbfsCatalogEntry[] {
  const bySystemId = new Map<string, GbfsCatalogEntry>();

  for (const entry of entries) {
    const existing = bySystemId.get(entry.systemId);
    if (!existing) {
      bySystemId.set(entry.systemId, entry);
      continue;
    }
    const existingIsV3 = existing.autoDiscoveryUrl.includes("/v3/");
    const incomingIsV3 = entry.autoDiscoveryUrl.includes("/v3/");
    if ((!existingIsV3 && incomingIsV3) || entry.autoDiscoveryUrl.includes("sharedmobility.ch")) {
      bySystemId.set(entry.systemId, entry);
    }
  }

  return [...bySystemId.values()];
}

/**
 * Geographic lookup helper. Since the GBFS catalog doesn't have coordinates,
 * we need to probe systems to find their coverage.
 *
 * Strategy: We fetch a subset of systems matching the region (by country/city heuristic)
 * and check if their stations fall within the requested bbox.
 */

/** Approximate country bounding boxes for fast pre-filtering. */
const COUNTRY_BBOXES: Record<string, BoundingBox> = {
  US: { south: 24, west: -125, north: 50, east: -66 },
  CA: { south: 41, west: -141, north: 84, east: -52 },
  DE: { south: 47, west: 5.8, north: 55.1, east: 15.1 },
  FR: { south: 41, west: -5.2, north: 51.1, east: 9.6 },
  GB: { south: 49.8, west: -8.2, north: 61, east: 1.8 },
  ES: { south: 27.5, west: -18.3, north: 43.8, east: 4.3 },
  IT: { south: 35.5, west: 6.6, north: 47.1, east: 18.5 },
  AT: { south: 46.3, west: 9.5, north: 49, east: 17.2 },
  CH: { south: 45.8, west: 5.9, north: 47.8, east: 10.5 },
  BE: { south: 49.5, west: 2.5, north: 51.5, east: 6.4 },
  NL: { south: 50.7, west: 3.3, north: 53.6, east: 7.2 },
  SE: { south: 55.3, west: 11, north: 69.1, east: 24.2 },
  NO: { south: 57.9, west: 4.6, north: 71.2, east: 31.1 },
  FI: { south: 59.8, west: 20.5, north: 70.1, east: 31.6 },
  DK: { south: 54.5, west: 8, north: 57.8, east: 12.7 },
  PL: { south: 49, west: 14.1, north: 54.8, east: 24.2 },
  CZ: { south: 48.5, west: 12.1, north: 51.1, east: 18.9 },
  PT: { south: 36.9, west: -9.5, north: 42.2, east: -6.2 },
  IE: { south: 51.4, west: -10.5, north: 55.4, east: -5.4 },
  AU: { south: -44, west: 113, north: -10, east: 154 },
  NZ: { south: -47.3, west: 166, north: -34.4, east: 178.6 },
  JP: { south: 24, west: 122.9, north: 45.5, east: 145.8 },
  BR: { south: -34, west: -73.9, north: 5.3, east: -34.8 },
  MX: { south: 14.5, west: -118.4, north: 32.7, east: -86.7 },
  IL: { south: 29.5, west: 34.2, north: 33.3, east: 35.9 },
  AE: { south: 22.6, west: 51, north: 26.1, east: 56.4 },
  RO: { south: 43.6, west: 20.3, north: 48.3, east: 29.7 },
  CL: { south: -56, west: -75.6, north: -17.5, east: -66.4 },
  HR: { south: 42.3, west: 13.4, north: 46.6, east: 19.5 },
  SI: { south: 45.4, west: 13.3, north: 46.9, east: 16.7 },
  SK: { south: 47.7, west: 16.8, north: 49.7, east: 22.6 },
  HU: { south: 45.7, west: 16.1, north: 48.6, east: 22.9 },
  BA: { south: 42.5, west: 15.7, north: 45.3, east: 19.7 },
  XK: { south: 41.8, west: 20, north: 43.3, east: 21.8 },
  GR: { south: 34.8, west: 19.3, north: 41.8, east: 29.7 },
  CY: { south: 34.5, west: 32.2, north: 35.8, east: 34.7 },
  TR: { south: 35.8, west: 25.6, north: 42.2, east: 44.9 },
  UA: { south: 44.3, west: 22.1, north: 52.4, east: 40.3 },
  LT: { south: 53.8, west: 20.9, north: 56.5, east: 26.9 },
  LV: { south: 55.6, west: 20.9, north: 58.1, east: 28.3 },
  IS: { south: 63.2, west: -24.6, north: 66.6, east: -13.4 },
  LU: { south: 49.4, west: 5.7, north: 50.2, east: 6.6 },
  LI: { south: 47, west: 9.4, north: 47.3, east: 9.7 },
  MC: { south: 43.7, west: 7.3, north: 43.8, east: 7.5 },
  SA: { south: 16.3, west: 34.5, north: 32.2, east: 55.7 },
  MY: { south: 0.8, west: 99.6, north: 7.4, east: 119.3 },
  AR: { south: -55.1, west: -73.6, north: -21.7, east: -53.6 },
  CO: { south: -4.3, west: -81.8, north: 13.5, east: -66.8 },
};

function bboxOverlaps(a: BoundingBox, b: BoundingBox): boolean {
  return a.south <= b.north && a.north >= b.south && a.west <= b.east && a.east >= b.west;
}

/**
 * Find GBFS catalog entries that might cover the given bbox.
 * Uses country-level pre-filtering to avoid probing every system.
 */
export function filterCatalogByBbox(
  entries: GbfsCatalogEntry[],
  bbox: BoundingBox,
): GbfsCatalogEntry[] {
  // Outside every known area, such as on an overseas island, all could match.
  if (!Object.values(COUNTRY_BBOXES).some((area) => bboxOverlaps(bbox, area))) return entries;

  return entries.filter((entry) => {
    const area = COUNTRY_BBOXES[entry.countryCode];
    // A system of a country missing in the table could be anywhere.
    return !area || bboxOverlaps(bbox, area);
  });
}

/** Known GBFS operator keywords for scooter/moped systems. */
const SCOOTER_KEYWORDS =
  /\b(tier|voi|lime|bird|bolt|dott|spin|circ|link|zeus|hive|wind|flash|scooter|kick|e-scoot|escoot|superpedestrian|neuron|beam|zipp|felyx|moped)\b/i;

function entryMatchesCity(entry: GbfsCatalogEntry, cityLower: string): boolean {
  return (
    entry.systemId.toLowerCase().includes(cityLower) ||
    entry.name.toLowerCase().includes(cityLower) ||
    entry.location.toLowerCase().includes(cityLower)
  );
}

/**
 * Sort catalog entries by relevance to a specific city and form factor.
 * Priority tiers:
 *   3: city match + scooter keyword (e.g. "bolt_berlin" when searching Berlin)
 *   2: city match only (e.g. "nextbike_berlin")
 *   1: scooter keyword only (e.g. "voi_de", nationwide feeds)
 *   0: neither
 */
export function sortByRelevance(
  entries: GbfsCatalogEntry[],
  city: string | null,
): GbfsCatalogEntry[] {
  const cityLower = city?.toLowerCase() ?? null;

  return [...entries].sort((a, b) => {
    const aCity = cityLower && entryMatchesCity(a, cityLower) ? 2 : 0;
    const bCity = cityLower && entryMatchesCity(b, cityLower) ? 2 : 0;
    const aScooter = SCOOTER_KEYWORDS.test(a.name) || SCOOTER_KEYWORDS.test(a.systemId) ? 1 : 0;
    const bScooter = SCOOTER_KEYWORDS.test(b.name) || SCOOTER_KEYWORDS.test(b.systemId) ? 1 : 0;
    return bCity + bScooter - (aCity + aScooter);
  });
}

export interface GbfsSystemProbe {
  bbox: BoundingBox;
  vehicleTypes: Set<string>;
  /**
   * Present when this probe fetched fresh GBFS data. Absent for bbox-cache hits.
   * Callers can reuse it to avoid fetching the same system twice in one search.
   */
  systemData?: GbfsSystemData;
}

function systemKey(entry: GbfsCatalogEntry): string {
  return JSON.stringify([entry.systemId, entry.autoDiscoveryUrl]);
}

function knownCoverage(
  state: GbfsCatalogState,
  entry: GbfsCatalogEntry,
): SystemCoverage | undefined {
  if (!state.isCacheAvailable()) return undefined;
  const known = state.systemCoverage.get(systemKey(entry));
  // Keep the strict deadline: lru-cache may still return an entry at exactly its TTL.
  return known && known.expiresAt > Date.now() ? known : undefined;
}

/**
 * Probe a GBFS system to determine its geographic coverage and vehicle types.
 * The area found is cached in memory; a probe that found none is repeated when asked.
 * Concurrent probes for the same system are coalesced.
 */
async function probeSystem(
  state: GbfsCatalogState,
  entry: GbfsCatalogEntry,
  transport: MobilityHttpTransport,
): Promise<GbfsSystemProbe | null> {
  const key = systemKey(entry);
  const startedGeneration = state.generation;
  const known = knownCoverage(state, entry);
  if (known?.bbox) return { bbox: known.bbox, vehicleTypes: known.vehicleTypes };

  const existing = state.isCacheAvailable() ? state.inflightProbes.get(key) : undefined;
  if (existing) return existing;

  const promise = probeSystemInner(state, entry, transport, key, startedGeneration).finally(() => {
    if (state.inflightProbes.get(key) === promise) state.inflightProbes.delete(key);
  });
  if (state.isCacheAvailable()) state.inflightProbes.set(key, promise);
  return promise;
}

async function probeSystemInner(
  state: GbfsCatalogState,
  entry: GbfsCatalogEntry,
  transport: MobilityHttpTransport,
  key: string,
  startedGeneration: number,
): Promise<GbfsSystemProbe | null> {
  const remember = (coverage: SystemCoverage, ttl: number) => {
    if (state.generation === startedGeneration && state.isCacheAvailable()) {
      state.systemCoverage.set(key, { ...coverage, expiresAt: Date.now() + ttl }, { ttl });
    }
  };
  const nowhere = () => {
    remember({ bbox: null, vehicleTypes: new Set() }, DOUBTFUL_COVERAGE_TTL_MS);
    return null;
  };

  const system = await fetchGbfsSystem(entry.autoDiscoveryUrl, getGbfsDiscoveryHeaders(entry), {
    transport,
  });
  if (!system) return nowhere();

  // Determine bbox from stations
  let minLat = 90;
  let maxLat = -90;
  let minLon = 180;
  let maxLon = -180;
  let hasCoords = false;

  for (const s of system.stations) {
    if (s.lat && s.lon) {
      minLat = Math.min(minLat, s.lat);
      maxLat = Math.max(maxLat, s.lat);
      minLon = Math.min(minLon, s.lon);
      maxLon = Math.max(maxLon, s.lon);
      hasCoords = true;
    }
  }

  for (const v of system.vehicles) {
    if (v.lat && v.lon) {
      minLat = Math.min(minLat, v.lat);
      maxLat = Math.max(maxLat, v.lat);
      minLon = Math.min(minLon, v.lon);
      maxLon = Math.max(maxLon, v.lon);
      hasCoords = true;
    }
  }

  if (!hasCoords) return nowhere();

  // Stations stay where they are, vehicles may leave the area while it is remembered.
  const padding = system.vehicles.length > 0 ? 0.1 : 0.01;
  const bbox: BoundingBox = {
    south: minLat - padding,
    west: minLon - padding,
    north: maxLat + padding,
    east: maxLon + padding,
  };

  // Collect vehicle types
  const vehicleTypes = new Set<string>();
  for (const vt of system.vehicleTypes.values()) {
    vehicleTypes.add(normalizeFormFactor(vt.formFactor));
  }
  // If no vehicle types defined, default to "other" (unknown)
  if (vehicleTypes.size === 0) {
    vehicleTypes.add("other");
  }

  remember({ bbox, vehicleTypes }, system.incomplete ? DOUBTFUL_COVERAGE_TTL_MS : COVERAGE_TTL_MS);
  return { bbox, systemData: system, vehicleTypes };
}

function getGbfsDiscoveryHeaders(entry: GbfsCatalogEntry): Record<string, string> | undefined {
  if (isEnturGbfsUrl(entry.autoDiscoveryUrl)) {
    return { "ET-Client-Name": ENTUR_CLIENT_NAME };
  }
  return undefined;
}

/** Normalize GBFS form_factor to our VehicleFormFactor type. */
export function normalizeFormFactor(gbfsFormFactor: string): VehicleFormFactor {
  switch (gbfsFormFactor) {
    case "bicycle":
      return "bicycle";
    case "cargo_bicycle":
      return "cargo_bicycle";
    case "scooter_standing":
    case "scooter":
      return "scooter_standing";
    case "scooter_seated":
    case "moped":
      return "moped";
    case "car":
      return "car";
    default:
      return "other";
  }
}

export function normalizeGbfsPropulsion(gbfsPropulsion: string): string {
  switch (gbfsPropulsion) {
    case "human":
      return "human";
    case "electric_assist":
      return "electric_assist";
    case "electric":
      return "electric";
    case "combustion":
    case "combustion_diesel":
      return "combustion";
    default:
      return gbfsPropulsion;
  }
}
