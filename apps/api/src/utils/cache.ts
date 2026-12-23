import { createHash } from "node:crypto";
import { TTL as TTL_POLICY } from "@openmapx/mobility-core/policy";
import { redis } from "../redis.js";
import { policyChanged, providerNamespace } from "../services/provider-access";

// Types

export type CacheStatus = "HIT" | "MISS" | "STALE";

export interface CacheResult<T> {
  data: T;
  status: CacheStatus;
}

// Low-level primitives

export async function cacheGet<T>(key: string): Promise<T | null> {
  if (!redis) return null;
  try {
    const val = await redis.get(key);
    return val ? (JSON.parse(val) as T) : null;
  } catch {
    return null;
  }
}

export async function cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  if (!redis) return;
  try {
    await redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
  } catch {
    // Redis unavailable — proceed without caching
  }
}

// Cache-or-fetch with status + optional stale-on-error

const inflight = new Map<string, Promise<unknown>>();

export async function withCacheStatus<T>(
  key: string,
  ttlSeconds: number,
  fn: () => Promise<T>,
  opts?: {
    staleOnError?: boolean;
    /** How long this result may be cached, when that depends on what came back. */
    ttlFor?: (value: T) => number;
  },
): Promise<CacheResult<T>> {
  const revision = providerNamespace();
  key += revision;
  const cached = await cacheGet<T>(key);
  if (cached !== null) {
    return { data: cached, status: "HIT" };
  }

  // Coalesce concurrent misses for the same key
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) {
    try {
      return { data: await existing, status: "MISS" };
    } catch (err) {
      if (opts?.staleOnError && revision === providerNamespace() && !policyChanged()) {
        const stale = await cacheGet<T>(`stale:${key}`);
        if (stale !== null) return { data: stale, status: "STALE" };
      }
      throw err;
    }
  }

  const promise = (async () => {
    const result = await fn();
    if (policyChanged() || revision !== providerNamespace())
      throw new Error("Provider policy changed");
    const ttl = opts?.ttlFor ? opts.ttlFor(result) : ttlSeconds;
    await cacheSet(key, result, ttl);
    if (opts?.staleOnError && revision === providerNamespace() && !policyChanged()) {
      await cacheSet(`stale:${key}`, result, ttl * 3);
    }
    return result;
  })();

  inflight.set(key, promise);

  try {
    const data = await promise;
    return { data, status: "MISS" };
  } catch (err) {
    if (opts?.staleOnError && revision === providerNamespace() && !policyChanged()) {
      const stale = await cacheGet<T>(`stale:${key}`);
      if (stale !== null) {
        return { data: stale, status: "STALE" };
      }
    }
    throw err;
  } finally {
    inflight.delete(key);
  }
}

// Simple cache-or-fetch (returns T directly)

export async function withCache<T>(
  key: string,
  ttlSeconds: number,
  fn: () => Promise<T>,
  opts?: { ttlFor?: (value: T) => number },
): Promise<T> {
  const { data } = await withCacheStatus(key, ttlSeconds, fn, opts);
  return data;
}

// Key building

export function hashKey(prefix: string, data: unknown): string {
  const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 16);
  return `${prefix}:${hash}`;
}

// Coordinate rounding for cache key stability

export function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Widens an area to the coordinate grid. Rounding each edge to the nearest step
 * would move some of them inward and lose features at the border of a small area.
 */
export function roundBboxOutward(
  bbox: { south: number; west: number; north: number; east: number },
  decimals: number,
): { south: number; west: number; north: number; east: number } {
  const factor = 10 ** decimals;
  const down = (value: number) => Math.floor(value * factor) / factor;
  const up = (value: number) => Math.ceil(value * factor) / factor;
  return {
    south: down(bbox.south),
    west: down(bbox.west),
    north: up(bbox.north),
    east: up(bbox.east),
  };
}

// Centralized TTL constants

export const TTL = {
  transit: {
    stops: TTL_POLICY.SCHEDULE,
    stop: TTL_POLICY.SCHEDULE,
    stopSearch: TTL_POLICY.SCHEDULE,
    departures: TTL_POLICY.REALTIME_WARM,
    arrivals: TTL_POLICY.REALTIME_WARM,
    routes: TTL_POLICY.SCHEDULE,
    routeStops: TTL_POLICY.SCHEDULE,
    routeGeometry: TTL_POLICY.STATIC_ARCHIVE,
    tripPlan: TTL_POLICY.SHORT_LIVED,
    placeStops: TTL_POLICY.PLACE_LINK,
    placeRoutes: TTL_POLICY.SHORT_LIVED,
    placeAlerts: TTL_POLICY.REALTIME_WARM,
    placeFacilities: TTL_POLICY.STATIC_ARCHIVE,
    // vehicles/radar: behavior change 15 → 30s (REALTIME_HOT). Authorized by A4 plan.
    vehicles: TTL_POLICY.REALTIME_HOT,
    vehicleJourney: TTL_POLICY.REALTIME_HOT,
    radar: TTL_POLICY.REALTIME_HOT,
    facilities: TTL_POLICY.SHORT_LIVED,
    alerts: TTL_POLICY.REALTIME_WARM,
    registry: TTL_POLICY.CATALOG_REFRESH,
  },
  geocoding: {
    forward: 86400,
    reverse: 86400,
    autocomplete: 3600,
  },
  places: {
    detail: 86400,
    /** A place some enrichment failed for: asked again soon, not kept a day without it. */
    incompleteDetail: 300,
  },
  directions: 3600,
  isochrone: 3600,
  category: TTL_POLICY.CATEGORY_SEARCH,
  dataSources: {
    filters: TTL_POLICY.CATALOG_REFRESH,
    search: TTL_POLICY.REFERENCE_DATA,
    detail: TTL_POLICY.REFERENCE_DATA,
    evReference: TTL_POLICY.CATALOG_REFRESH,
  },
  airQuality: {
    station: 3600,
    location: 3600,
  },
  winterSports: TTL_POLICY.REFERENCE_DATA,
  elevation: 86400,
  hiking: {
    search: 1800,
    area: 1800,
    detail: 86400,
    geometry: 86400,
    shelters: TTL_POLICY.REFERENCE_DATA,
  },
  photos: 3600,
  sharedMobility: {
    catalog: TTL_POLICY.STATIC_ARCHIVE,
    networks: TTL_POLICY.SCHEDULE,
    stations: TTL_POLICY.VEHICLE_STATUS,
  },
  weather: {
    current: 900,
    forecast: 1800,
  },
} as const;
