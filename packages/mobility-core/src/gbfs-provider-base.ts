import { pMapSettled } from "p-map";
import { snapshotContributors } from "./contributors.js";
import type { Attribution } from "./types/attribution.js";
/**
 * Shared GBFS data fetching logic used by bike, scooter, and car providers.
 * Handles catalog lookup, system probing, and station/vehicle extraction.
 */

import { type CacheClient, type CacheWriter, cacheGet, captureCacheWriter, TTL } from "./cache.js";
import { capitalizeWords } from "./capitalize-words.js";
import { isEnturGbfsUrl } from "./entur-gbfs.js";
import {
  filterCatalogByBbox,
  type GbfsCatalogClient,
  normalizeFormFactor,
  normalizeGbfsPropulsion,
  sortByRelevance,
} from "./gbfs-catalog.js";
import { fetchGbfsSystem, type GbfsSystemData } from "./gbfs-client.js";
import { bboxContains } from "./geo.js";
import type { MobilityHttpTransport } from "./json-transport.js";
import type { NominatimClient } from "./nominatim.js";
import { normalizeRentalReturnConstraint } from "./rental-constraints.js";
import { planRates, pricingSummary } from "./shared-mobility-pricing.js";
import type { BoundingBox, LngLat } from "./types/geometry.js";
import type {
  PricingDetail,
  SharedMobilityStation,
  SharedMobilityVehicle,
  VehicleFormFactor,
  VehicleTypeDetail,
} from "./types/shared-mobility.js";
import { vehicleTypeName } from "./vehicle-type-name.js";

const SYSTEM_PROBE_CONCURRENCY = 8;
const MAX_SYSTEMS_PER_SEARCH = 64;
/** Per-system wall-clock bound so one flaky feed can't stall the whole fan-out. */
const SYSTEM_PROBE_TIMEOUT_MS = 8_000;
const SYSTEM_FETCH_TIMEOUT_MS = 12_000;

/**
 * Bound a promise so an orphaned/hung fetch can't stall the fan-out. A malformed
 * upstream response can crash undici's HTTP parser, leaving the underlying fetch
 * permanently unsettled (its own AbortController timeout can't rescue a dead
 * parser) so racing an independent timer guarantees settlement. Rejections and
 * timeouts both resolve to `fallback`; the caller then just sees "no data from
 * that feed" instead of hanging.
 */
function settleWithin<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise.catch(() => fallback), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Operators covered by dedicated clients or known to be defunct: skip in GBFS catalog
const EXCLUDED_GBFS_PREFIXES = [
  "bird-", // Shut down in Europe (2024)
];
// Redis cache key prefix and TTL for per-system station/vehicle data
const SYSTEM_CACHE_PREFIX = "cache:gbfs:system:contributors-v1:";
const SYSTEM_CACHE_TTL = TTL.sharedMobility.stations; // 120s
const ENTUR_CLIENT_NAME = "openmapx-server";
const SWISS_SHARED_MOBILITY_SYSTEM_ID = "sharedmobility.ch";
const SWISS_SHARED_MOBILITY_DISCOVERY_URL = "https://sharedmobility.ch/gbfs.json";
export const SWISS_SHARED_MOBILITY_BBOX: BoundingBox = {
  west: 5.96,
  south: 45.82,
  east: 10.49,
  north: 47.81,
};

interface CachedSystemData {
  stations: SharedMobilityStation[];
  vehicles: SharedMobilityVehicle[];
}

export interface GbfsProviderDependencies {
  cache: CacheClient;
  catalog: GbfsCatalogClient;
  nominatim: NominatimClient;
  transport: MobilityHttpTransport;
  resolveContributors?: (sourceIds: readonly string[]) => Attribution[];
}

/** Detect GBFS station names that are internal IDs rather than human-readable. */
const GARBAGE_NAME_RE =
  /^(kml_\d+|\d+[._]\d+([._]\d+)?|station_?\d+|[A-Z]{2,5}[-_]\d+|[0-9a-f]{8,}|[-\d.,]+)$/i;

function isGarbageName(name: string): boolean {
  if (!name || name.length < 2) return true;
  return GARBAGE_NAME_RE.test(name.trim());
}

function bboxOverlaps(a: BoundingBox, b: BoundingBox): boolean {
  return a.south <= b.north && a.north >= b.south && a.west <= b.east && a.east >= b.west;
}

export function bboxOverlapsSwitzerland(bbox: BoundingBox): boolean {
  return bboxOverlaps(bbox, SWISS_SHARED_MOBILITY_BBOX);
}

function probeVehicleTypesMatchTarget(
  vehicleTypes: Set<string>,
  targetFormFactors: Set<VehicleFormFactor>,
  unknownFormFactor: VehicleFormFactor,
): boolean {
  if (vehicleTypes.size === 0) return true;
  for (const vehicleType of vehicleTypes) {
    if (targetFormFactors.has(vehicleType as VehicleFormFactor)) return true;
    if (vehicleType === "other" && targetFormFactors.has(unknownFormFactor)) return true;
  }
  return false;
}

/**
 * Fetch stations and vehicles from GBFS systems matching the bbox
 * and filter to the specified form factors.
 */
export async function fetchGbfsData(
  bbox: BoundingBox,
  targetFormFactors: Set<VehicleFormFactor>,
  dependencies: GbfsProviderDependencies,
  unknownFormFactor: VehicleFormFactor = "bicycle",
): Promise<{ stations: SharedMobilityStation[]; vehicles: SharedMobilityVehicle[] }> {
  const { cache, catalog: catalogClient, nominatim, transport } = dependencies;
  const catalog = await catalogClient.loadCatalog();
  const candidates = filterCatalogByBbox(catalog, bbox);

  // Exclude operators that are defunct, and systems known to be elsewhere. The latter
  // would otherwise use up the capped fan-out of every search in a large country.
  const filtered = candidates.filter(
    (e) =>
      !EXCLUDED_GBFS_PREFIXES.some((p) => e.systemId.startsWith(p)) &&
      catalogClient.mayOperateIn(e, bbox),
  );

  if (filtered.length === 0) {
    return { stations: [], vehicles: [] };
  }

  // Reverse-geocode bbox center to determine city for prioritization
  const centerLat = (bbox.south + bbox.north) / 2;
  const centerLon = (bbox.west + bbox.east) / 2;
  const city = await nominatim.reverseGeocodeCity(centerLat, centerLon);

  // Sort for deterministic probing/fetching order, then cap the fan-out so
  // large countries cannot trigger hundreds of full GBFS fetches per search.
  const sorted = sortByRelevance(filtered, city);
  const probeCandidates = sorted.slice(0, MAX_SYSTEMS_PER_SEARCH);
  // Probes already download system data, so the fence is captured before them.
  const writer = await captureCacheWriter(cache);

  const probed = await pMapSettled(
    probeCandidates,
    async (entry) => {
      const probe = await settleWithin(
        catalogClient.probeSystem(entry),
        SYSTEM_PROBE_TIMEOUT_MS,
        null,
      );
      if (!probe) return null;
      if (!bboxOverlaps(probe.bbox, bbox)) return null;
      if (!probeVehicleTypesMatchTarget(probe.vehicleTypes, targetFormFactors, unknownFormFactor)) {
        return null;
      }
      return { entry, systemData: probe.systemData };
    },
    { concurrency: SYSTEM_PROBE_CONCURRENCY },
  );
  const matchingEntries: Array<{
    entry: (typeof probeCandidates)[number];
    systemData?: GbfsSystemData;
  }> = [];
  for (const result of probed) {
    if (result.status === "fulfilled" && result.value) {
      matchingEntries.push(result.value);
    }
  }

  const results = await Promise.allSettled(
    matchingEntries.map(({ entry, systemData }) =>
      settleWithin(
        fetchSystemData(
          entry.systemId,
          entry.autoDiscoveryUrl,
          entry.name,
          transport,
          bbox,
          targetFormFactors,
          unknownFormFactor,
          systemData,
          cache,
          writer,
          dependencies.resolveContributors,
        ),
        SYSTEM_FETCH_TIMEOUT_MS,
        { stations: [], vehicles: [] },
      ),
    ),
  );

  const stations: SharedMobilityStation[] = [];
  const vehicles: SharedMobilityVehicle[] = [];

  for (const r of results) {
    if (r.status === "fulfilled" && r.value) {
      stations.push(...r.value.stations);
      vehicles.push(...r.value.vehicles);
    }
  }

  return { stations, vehicles };
}

/**
 * Dedicated Swiss shared mobility entrypoint.
 * Uses the official sharedmobility.ch GBFS discovery feed directly so Swiss
 * coverage works even when the global GBFS catalog is stale or under-ranked.
 */
export async function fetchSwissSharedMobilityData(
  bbox: BoundingBox,
  targetFormFactors: Set<VehicleFormFactor>,
  dependencies: Pick<GbfsProviderDependencies, "cache" | "transport" | "resolveContributors">,
  unknownFormFactor: VehicleFormFactor = "bicycle",
): Promise<{ stations: SharedMobilityStation[]; vehicles: SharedMobilityVehicle[] }> {
  const result = await fetchSystemData(
    SWISS_SHARED_MOBILITY_SYSTEM_ID,
    SWISS_SHARED_MOBILITY_DISCOVERY_URL,
    "sharedmobility.ch",
    dependencies.transport,
    bbox,
    targetFormFactors,
    unknownFormFactor,
    undefined,
    dependencies.cache,
    undefined,
    dependencies.resolveContributors,
  );
  return result ?? { stations: [], vehicles: [] };
}

export async function fetchSwissSharedMobilityDataForBbox(
  bbox: BoundingBox,
  targetFormFactors: Set<VehicleFormFactor>,
  dependencies: Pick<GbfsProviderDependencies, "cache" | "transport" | "resolveContributors">,
  unknownFormFactor: VehicleFormFactor = "bicycle",
): Promise<{ stations: SharedMobilityStation[]; vehicles: SharedMobilityVehicle[] }> {
  if (!bboxOverlapsSwitzerland(bbox)) {
    return { stations: [], vehicles: [] };
  }
  return fetchSwissSharedMobilityData(bbox, targetFormFactors, dependencies, unknownFormFactor);
}

async function fetchSystemData(
  systemId: string,
  autoDiscoveryUrl: string,
  systemName: string,
  transport: MobilityHttpTransport,
  bbox: BoundingBox,
  targetFormFactors: Set<VehicleFormFactor>,
  unknownFormFactor: VehicleFormFactor,
  prefetchedSystemData: GbfsSystemData | undefined,
  cache: CacheClient,
  /**
   * Fence captured before a probe that already downloaded this system's data.
   * Without one, the fence is captured after the cache miss.
   */
  probeWriter: CacheWriter | undefined,
  resolveContributors?: (sourceIds: readonly string[]) => Attribution[],
): Promise<{ stations: SharedMobilityStation[]; vehicles: SharedMobilityVehicle[] } | null> {
  // Check Redis cache (persists across requests with different bboxes)
  const cacheKey = `${SYSTEM_CACHE_PREFIX}${systemId}:${[...targetFormFactors].sort().join(",")}:${unknownFormFactor}`;
  const cached = await cacheGet<CachedSystemData>(cache, cacheKey);
  if (cached) {
    return {
      stations: cached.stations.filter(
        (s) =>
          bboxContains(bbox, s.coordinates[1], s.coordinates[0]) &&
          s.vehicleTypes.some((vt) => targetFormFactors.has(vt)),
      ),
      vehicles: cached.vehicles.filter(
        (v) =>
          bboxContains(bbox, v.coordinates[1], v.coordinates[0]) &&
          targetFormFactors.has(v.formFactor),
      ),
    };
  }

  const writer = probeWriter ?? (await captureCacheWriter(cache));
  const systemData =
    prefetchedSystemData ??
    (await fetchGbfsSystem(autoDiscoveryUrl, getGbfsDiscoveryHeaders(autoDiscoveryUrl), {
      transport,
    }));
  if (!systemData) {
    return null;
  }

  const {
    systemInfo,
    stations: stationInfos,
    stationStatuses,
    vehicles: rawVehicles,
    vehicleTypes,
    pricingPlans,
  } = systemData;
  const operator = capitalizeWords(systemInfo?.operator ?? systemInfo?.name ?? systemName);
  const source = `gbfs/${systemId}`;

  // When a system has no vehicle_types feed, use the caller-specified default.
  // Bike-sharing passes "bicycle", scooter-sharing passes "other".
  const defaultFormFactor: VehicleFormFactor =
    vehicleTypes.size === 0 ? unknownFormFactor : "other";
  const defaultFormFactorIsTarget = targetFormFactors.has(defaultFormFactor);

  interface PreparedVehicleType {
    readonly vt: NonNullable<ReturnType<typeof vehicleTypes.get>>;
    readonly formFactor: VehicleFormFactor;
    readonly isTarget: boolean;
    typeNameOrUndefined?: string | null;
    propulsion?: SharedMobilityVehicle["propulsion"];
    detailBase?: Omit<VehicleTypeDetail, "available">;
  }

  const preparedVehicleTypes = new Map<string, PreparedVehicleType>();
  const getPreparedVehicleType = (vtId: string): PreparedVehicleType | undefined => {
    let prepared = preparedVehicleTypes.get(vtId);
    if (prepared !== undefined) return prepared;
    const vt = vehicleTypes.get(vtId);
    if (!vt) return undefined;
    const formFactor = normalizeFormFactor(vt.formFactor);
    prepared = {
      vt,
      formFactor,
      isTarget: targetFormFactors.has(formFactor),
    };
    preparedVehicleTypes.set(vtId, prepared);
    return prepared;
  };
  const getVehicleTypeDetailBase = (
    prepared: PreparedVehicleType,
  ): Omit<VehicleTypeDetail, "available"> => {
    if (prepared.detailBase !== undefined) return prepared.detailBase;
    const { vt, formFactor } = prepared;
    const typeName = vehicleTypeName(vt, formFactor);
    prepared.typeNameOrUndefined = typeName || null;
    prepared.detailBase = {
      id: vt.vehicleTypeId,
      name: typeName,
      formFactor,
      make: vt.make,
      model: vt.model,
      propulsion: vt.propulsionType,
      accessories: vt.vehicleAccessories,
      co2PerKm: vt.co2PerKm,
      riderCapacity: vt.riderCapacity,
      returnConstraint: normalizeRentalReturnConstraint(vt.returnConstraint),
    };
    return prepared.detailBase;
  };
  const getVehicleTypeName = (prepared: PreparedVehicleType): string | undefined => {
    if (prepared.typeNameOrUndefined === undefined) {
      prepared.typeNameOrUndefined = vehicleTypeName(prepared.vt, prepared.formFactor) || null;
    }
    return prepared.typeNameOrUndefined ?? undefined;
  };
  const getVehicleTypePropulsion = (
    prepared: PreparedVehicleType,
  ): SharedMobilityVehicle["propulsion"] => {
    if (prepared.propulsion === undefined) {
      prepared.propulsion = normalizeGbfsPropulsion(
        prepared.vt.propulsionType,
      ) as SharedMobilityVehicle["propulsion"];
    }
    return prepared.propulsion;
  };

  const preparedPricingPlans = new Map<string, PricingDetail>();
  for (const [planId, plan] of pricingPlans) {
    const { name, description, currency } = plan;
    preparedPricingPlans.set(planId, { name, description, currency, ...planRates(plan) });
  }

  let cachedGbfsContributors: readonly Attribution[] | undefined;
  const getGbfsContributors = resolveContributors
    ? (): Attribution[] => {
        if (cachedGbfsContributors === undefined) {
          cachedGbfsContributors = snapshotContributors(resolveContributors(["gbfs"]));
        }
        return [...cachedGbfsContributors];
      }
    : undefined;

  // Map stations
  const stations: SharedMobilityStation[] = [];
  for (const stInfo of stationInfos) {
    const status = stationStatuses.get(stInfo.stationId);
    if (!status) continue;
    if (!status.isInstalled || !status.isRenting) continue;

    // Determine vehicle types, availability count, and matching type IDs in one pass
    const stationVehicleTypes: VehicleFormFactor[] = [];
    const matchingVtIds: string[] = [];
    let availableCount = 0;
    let hasTargetFormFactor = false;

    const statusVta = status.vehicleTypesAvailable;
    const infoVta = stInfo.vehicleTypesAvailable;
    if (statusVta) {
      for (const vta of statusVta) {
        const prepared = vta.vehicleTypeId ? getPreparedVehicleType(vta.vehicleTypeId) : undefined;
        const ff = prepared ? prepared.formFactor : defaultFormFactor;
        if (!stationVehicleTypes.includes(ff)) stationVehicleTypes.push(ff);
        if (prepared ? prepared.isTarget : defaultFormFactorIsTarget) {
          hasTargetFormFactor = true;
          availableCount += vta.count;
          matchingVtIds.push(vta.vehicleTypeId);
        }
      }
    } else if (infoVta) {
      for (const vtId of infoVta) {
        const prepared = vtId ? getPreparedVehicleType(vtId) : undefined;
        const ff = prepared ? prepared.formFactor : defaultFormFactor;
        if (!stationVehicleTypes.includes(ff)) stationVehicleTypes.push(ff);
        if (prepared ? prepared.isTarget : defaultFormFactorIsTarget) {
          hasTargetFormFactor = true;
          matchingVtIds.push(vtId);
        }
      }
      if (hasTargetFormFactor) availableCount = status.numBikesAvailable;
    } else {
      stationVehicleTypes.push(defaultFormFactor);
      if (defaultFormFactorIsTarget) {
        hasTargetFormFactor = true;
        availableCount = status.numBikesAvailable;
      }
    }

    if (!hasTargetFormFactor) continue;

    // Collect vehicle type details for this station
    const vtDetails: VehicleTypeDetail[] = [];
    const pricingPlanIds = new Set<string>();
    const defaultPricingPlanIds = new Set<string>();
    if (statusVta) {
      const firstCountByVtId = statusVta.length > 1 ? new Map<string, number>() : undefined;
      for (const vta of statusVta) {
        let available = vta.count;
        if (firstCountByVtId) {
          const seen = firstCountByVtId.get(vta.vehicleTypeId);
          if (seen !== undefined) available = seen;
          else firstCountByVtId.set(vta.vehicleTypeId, available);
        }
        const prepared = getPreparedVehicleType(vta.vehicleTypeId);
        if (!prepared?.isTarget) continue;
        vtDetails.push({
          ...getVehicleTypeDetailBase(prepared),
          available,
        });
        if (prepared.vt.defaultPricingPlanId) {
          pricingPlanIds.add(prepared.vt.defaultPricingPlanId);
          defaultPricingPlanIds.add(prepared.vt.defaultPricingPlanId);
        }
        if (prepared.vt.pricingPlanIds) {
          for (const pid of prepared.vt.pricingPlanIds) {
            pricingPlanIds.add(pid);
          }
        }
      }
    } else if (infoVta) {
      for (const vtId of infoVta) {
        const prepared = getPreparedVehicleType(vtId);
        if (!prepared?.isTarget) continue;
        vtDetails.push({
          ...getVehicleTypeDetailBase(prepared),
          available: undefined,
        });
        if (prepared.vt.defaultPricingPlanId) {
          pricingPlanIds.add(prepared.vt.defaultPricingPlanId);
          defaultPricingPlanIds.add(prepared.vt.defaultPricingPlanId);
        }
        if (prepared.vt.pricingPlanIds) {
          for (const pid of prepared.vt.pricingPlanIds) {
            pricingPlanIds.add(pid);
          }
        }
      }
    }

    // Collect pricing details
    const pricingDetails: PricingDetail[] = [];
    for (const planId of pricingPlanIds) {
      const plan = preparedPricingPlans.get(planId);
      if (plan) pricingDetails.push({ ...plan });
    }
    // GBFS names the default plan as the one that prices a single trip. The
    // others may need a subscription.
    const defaultPlans: PricingDetail[] = [];
    for (const planId of defaultPricingPlanIds) {
      const plan = preparedPricingPlans.get(planId);
      if (plan) defaultPlans.push({ ...plan });
    }

    stations.push({
      id: `${source}/${stInfo.stationId}`,
      name: isGarbageName(stInfo.name) ? `${operator} Station` : stInfo.name,
      coordinates: [stInfo.lon, stInfo.lat] as LngLat,
      availableVehicles: availableCount,
      emptySlots: status.numDocksAvailable,
      capacity: stInfo.capacity,
      systemId,
      nativeId: stInfo.stationId,
      operator,
      vehicleTypes: stationVehicleTypes,
      vehicleTypeIds: matchingVtIds,
      isActive: true,
      sources: [source],
      ...(getGbfsContributors ? { contributors: getGbfsContributors() } : {}),
      website: stInfo.rentalUris?.web,
      rentalUris: stInfo.rentalUris,
      vehicleTypeDetails: vtDetails.length > 0 ? vtDetails : undefined,
      pricingSummary: pricingSummary(defaultPlans.length > 0 ? defaultPlans : pricingDetails),
      pricingDetails: pricingDetails.length > 0 ? pricingDetails : undefined,
    });
  }

  // Map free-floating vehicles: include ALL form factors so the cached entry can be
  // shared across providers (bike-sharing, scooter-sharing, car-sharing). Form factor
  // filtering happens on cache retrieval below.
  const vehicles: SharedMobilityVehicle[] = [];
  for (const v of rawVehicles) {
    if (v.isReserved || v.isDisabled) continue;
    if (!v.lat || !v.lon) continue;
    if (v.stationId) continue; // Skip vehicles at stations (already counted)

    const prepared = v.vehicleTypeId ? getPreparedVehicleType(v.vehicleTypeId) : undefined;
    const formFactor = prepared ? prepared.formFactor : defaultFormFactor;

    vehicles.push({
      id: `${source}/${v.bikeId}`,
      coordinates: [v.lon, v.lat] as LngLat,
      typeName: prepared ? getVehicleTypeName(prepared) : undefined,
      formFactor,
      propulsion: prepared ? getVehicleTypePropulsion(prepared) : undefined,
      batteryLevel:
        v.currentFuelPercent != null ? Math.round(v.currentFuelPercent * 100) : undefined,
      rangeMeters: v.currentRangeMeters,
      systemId,
      nativeId: v.bikeId,
      vehicleTypeId: v.vehicleTypeId,
      rentalUris: v.rentalUris,
      isReserved: v.isReserved,
      isDisabled: v.isDisabled,
      operator,
      sources: [source],
      ...(getGbfsContributors ? { contributors: getGbfsContributors() } : {}),
    });
  }

  // Cache all data (pre-bbox-filter, all form factors) in Redis for reuse across providers/bboxes
  await writer.set(cacheKey, { stations, vehicles }, SYSTEM_CACHE_TTL);

  // Filter to bbox and target form factors
  return {
    stations: stations.filter(
      (s) =>
        bboxContains(bbox, s.coordinates[1], s.coordinates[0]) &&
        s.vehicleTypes.some((vt) => targetFormFactors.has(vt)),
    ),
    vehicles: vehicles.filter(
      (v) =>
        bboxContains(bbox, v.coordinates[1], v.coordinates[0]) &&
        targetFormFactors.has(v.formFactor),
    ),
  };
}

function getGbfsDiscoveryHeaders(autoDiscoveryUrl: string): Record<string, string> | undefined {
  if (isEnturGbfsUrl(autoDiscoveryUrl)) {
    return { "ET-Client-Name": ENTUR_CLIENT_NAME };
  }
  return undefined;
}
