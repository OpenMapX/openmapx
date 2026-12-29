import type {
  RentalReturnConstraint as MotisRentalReturnConstraint,
  MultiPolygon,
  RentalFormFactor,
  RentalProvider,
  RentalProviderGroup,
  RentalStation,
  RentalsResponse,
  RentalVehicle,
  RentalZone,
  RentalZoneRestrictions,
} from "@motis-project/motis-client";
import { snapshotContributors } from "./contributors.js";
import { cssHexColor } from "./hex-color";
import { decodePolyline } from "./polyline.js";
import { stableHash } from "./stable-hash.js";
import type { Attribution } from "./types/attribution.js";
import type { LngLat } from "./types/geometry.js";
import type {
  MotisRentalSnapshot,
  RentalReturnConstraint,
  RentalServingOrigin,
  SharedMobilityMultiPolygonGeometry,
  SharedMobilityProvider,
  SharedMobilityProviderGroup,
  SharedMobilityRestriction,
  SharedMobilityStation,
  SharedMobilityVehicle,
  SharedMobilityZone,
  VehicleFormFactor,
  VehiclePropulsion,
  VehicleTypeDetail,
} from "./types/shared-mobility.js";
import { vehicleTypeName } from "./vehicle-type-name.js";

/**
 * The text request the rental client needs. The integration host's `ctx.http`
 * satisfies it; a non-2xx answer must resolve with its status, not reject.
 */
export interface MotisRentalsHttp {
  getText(
    url: string,
    options: {
      params: Record<string, string | boolean>;
      maxBytes: number;
      contentTypes: readonly string[];
      discardErrorBody: true;
      timeoutMs: number;
    },
  ): Promise<{ status: number; body: string }>;
}

interface MotisInstance {
  baseUrl: string;
  origin: RentalServingOrigin;
}

export interface MotisRentalSourceIndexEntry {
  sourceId: string;
  registrySystemId?: string;
  providerId?: string;
}

export interface DecodedMotisRentalId {
  origin: RentalServingOrigin;
  providerId: string;
  kind: "provider" | "group" | "type" | "station" | "vehicle" | "zone";
  nativeId: string;
}

const LOCAL_BREAKER_FAILURES = 2;
const LOCAL_BREAKER_OPEN_MS = 15_000;
const RENTALS_TIMEOUT_MS = 15_000;
/** A dense city viewport with zones answers a few MiB. */
const MAX_RENTALS_BYTES = 32 * 1024 * 1024;

function sourceIndex(entries: readonly MotisRentalSourceIndexEntry[]): ReadonlyMap<string, string> {
  const byProvider = new Map<string, string>();
  for (const entry of entries) {
    if (entry.providerId) byProvider.set(entry.providerId, entry.sourceId);
    if (entry.registrySystemId) byProvider.set(entry.registrySystemId, entry.sourceId);
  }
  return byProvider;
}

export interface MotisRentalsClient {
  fetchMotisRentals(
    bbox: [number, number, number, number],
    formFactors?: VehicleFormFactor[],
    resolveContributors?: (sourceIds: readonly string[]) => Attribution[],
  ): Promise<MotisRentalSnapshot>;
}

function decodedSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function createMotisRentalId(
  origin: RentalServingOrigin,
  providerId: string,
  kind: DecodedMotisRentalId["kind"],
  nativeId: string,
): string {
  return `${origin}/${encodeURIComponent(providerId)}/${kind}/${encodeURIComponent(nativeId)}`;
}

export function decodeMotisRentalId(id: string): DecodedMotisRentalId | null {
  const parts = id.split("/");
  if (parts.length !== 4) return null;
  const [origin, providerSegment, kind, nativeSegment] = parts;
  if (origin !== "motis-local" && origin !== "transitous") return null;
  if (!kind || !["provider", "group", "type", "station", "vehicle", "zone"].includes(kind)) {
    return null;
  }
  const providerId = decodedSegment(providerSegment ?? "");
  const nativeId = decodedSegment(nativeSegment ?? "");
  if (providerId === null || nativeId === null) return null;
  return {
    origin,
    providerId,
    kind: kind as DecodedMotisRentalId["kind"],
    nativeId,
  };
}

function mapFormFactor(formFactor: RentalFormFactor): VehicleFormFactor {
  switch (formFactor) {
    case "BICYCLE":
      return "bicycle";
    case "CARGO_BICYCLE":
      return "cargo_bicycle";
    case "CAR":
      return "car";
    case "MOPED":
      return "moped";
    case "SCOOTER_STANDING":
      return "scooter_standing";
    case "SCOOTER_SEATED":
      return "scooter_seated";
    default:
      return "other";
  }
}

function mapPropulsion(propulsion: string): VehiclePropulsion | undefined {
  switch (propulsion) {
    case "HUMAN":
      return "human";
    case "ELECTRIC_ASSIST":
      return "electric_assist";
    case "ELECTRIC":
      return "electric";
    case "COMBUSTION":
      return "combustion";
    case "COMBUSTION_DIESEL":
      return "combustion_diesel";
    case "HYBRID":
      return "hybrid";
    case "PLUG_IN_HYBRID":
      return "plug_in_hybrid";
    case "HYDROGEN_FUEL_CELL":
      return "hydrogen_fuel_cell";
    default:
      return undefined;
  }
}

function mapReturnConstraint(value: MotisRentalReturnConstraint): RentalReturnConstraint {
  switch (value) {
    case "ANY_STATION":
      return "any_station";
    case "ROUNDTRIP_STATION":
      return "roundtrip_station";
    default:
      return "none";
  }
}

function scopedTypeId(origin: RentalServingOrigin, providerId: string, nativeId: string): string {
  return createMotisRentalId(origin, providerId, "type", nativeId);
}

function mapRestriction(
  restriction: RentalZoneRestrictions,
  provider: RentalProvider,
  origin: RentalServingOrigin,
  types?: ProviderVehicleTypes,
): SharedMobilityRestriction {
  const vehicleTypeIds = restriction.vehicleTypeIdxs.map((index) => {
    const vehicleType = provider.vehicleTypes[index];
    if (!vehicleType) {
      throw new Error(
        `MOTIS provider ${provider.id} restriction references missing vehicle type index ${index}`,
      );
    }
    return types?.get(vehicleType.id)?.id ?? scopedTypeId(origin, provider.id, vehicleType.id);
  });
  return {
    vehicleTypeIds,
    rideStartAllowed: restriction.rideStartAllowed,
    rideEndAllowed: restriction.rideEndAllowed,
    rideThroughAllowed: restriction.rideThroughAllowed,
    ...(restriction.stationParking === undefined
      ? {}
      : { stationParking: restriction.stationParking }),
  };
}

function sourceIdForProvider(
  providerId: string,
  sourceByProvider: ReadonlyMap<string, string>,
): string {
  return sourceByProvider.get(providerId) ?? providerId;
}

function mapVehicleType(
  providerId: string,
  origin: RentalServingOrigin,
  vehicleType: RentalProvider["vehicleTypes"][number],
  idPrefixType?: string,
): VehicleTypeDetail {
  const formFactor = mapFormFactor(vehicleType.formFactor);
  return {
    id: idPrefixType
      ? `${idPrefixType}${encodeURIComponent(vehicleType.id)}`
      : scopedTypeId(origin, providerId, vehicleType.id),
    nativeId: vehicleType.id,
    name: vehicleTypeName(vehicleType, formFactor),
    formFactor,
    propulsion: mapPropulsion(vehicleType.propulsionType),
    returnConstraint: mapReturnConstraint(vehicleType.returnConstraint),
    returnConstraintGuessed: vehicleType.returnConstraintGuessed,
  };
}

function mapProviderGroup(
  group: RentalProviderGroup,
  groupMeta: ProviderGroupContext,
  getProviderMeta: (providerId: string) => ProviderMappingContext,
): SharedMobilityProviderGroup {
  return {
    id: groupMeta.scopedId,
    nativeId: group.id,
    name: group.name || group.id,
    color: cssHexColor(group.color),
    providerIds: group.providers.map((providerId) => getProviderMeta(providerId).scopedProviderId),
    formFactors: group.formFactors.map(mapFormFactor),
  };
}

function mapProvider(
  provider: RentalProvider,
  origin: RentalServingOrigin,
  providerMeta: ProviderMappingContext,
  groupMeta: ProviderGroupContext,
  mappedVehicleTypes: readonly VehicleTypeDetail[],
  getContributors: ((sourceId: string, sources: readonly string[]) => Attribution[]) | undefined,
): SharedMobilityProvider {
  return {
    id: providerMeta.scopedProviderId,
    nativeId: provider.id,
    name: providerMeta.providerName,
    operator: provider.operator,
    groupId: groupMeta.scopedId,
    url: provider.url,
    purchaseUrl: provider.purchaseUrl,
    color: providerMeta.brandingColor,
    branding: {
      name: provider.name,
      legalName: provider.operator,
      color: providerMeta.brandingColor,
    },
    bbox: provider.bbox,
    formFactors: provider.formFactors.map(mapFormFactor),
    vehicleTypes: mappedVehicleTypes.map((vt) => ({ ...vt })),
    defaultRestrictions: mapRestriction(
      provider.defaultRestrictions,
      provider,
      origin,
      providerMeta.types,
    ),
    globalRestrictions: provider.globalGeofencingRules.map((restriction) =>
      mapRestriction(restriction, provider, origin, providerMeta.types),
    ),
    sourceId: providerMeta.sourceId,
    servingOrigin: origin,
    ...(getContributors
      ? { contributors: getContributors(providerMeta.sourceId, providerMeta.sources) }
      : {}),
  };
}

function decodeMultiPolygon(
  encoded: MultiPolygon,
  warningLabel: string,
  warnings: string[],
): SharedMobilityMultiPolygonGeometry | undefined {
  const coordinates: number[][][][] = [];
  for (const [polygonIndex, polygon] of encoded.entries()) {
    const rings: number[][][] = [];
    let malformed = false;
    for (const [ringIndex, ring] of polygon.entries()) {
      if (ring.precision !== 6) {
        warnings.push(
          `${warningLabel}: polygon ${polygonIndex} ring ${ringIndex} uses precision ${ring.precision}, expected 6`,
        );
        malformed = true;
        break;
      }
      try {
        const decoded = decodePolyline(ring.points, 6);
        const first = decoded[0];
        const last = decoded[decoded.length - 1];
        let valid = decoded.length >= 4 && first !== undefined && last !== undefined;
        if (valid && first && last) {
          if (first[0] !== last[0] || first[1] !== last[1]) {
            valid = false;
          } else {
            for (const point of decoded) {
              if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
                valid = false;
                break;
              }
            }
          }
        }
        if (!valid) {
          throw new Error("ring is not a finite closed polygon");
        }
        rings.push(decoded);
      } catch (error) {
        warnings.push(
          `${warningLabel}: polygon ${polygonIndex} ring ${ringIndex} is malformed (${(error as Error).message})`,
        );
        malformed = true;
        break;
      }
    }
    if (!malformed && rings.length > 0) coordinates.push(rings);
  }
  return coordinates.length > 0 ? { type: "MultiPolygon", coordinates } : undefined;
}

/** The vehicle types of one provider by their native ID. */
type ProviderVehicleTypes = ReadonlyMap<string, VehicleTypeDetail>;

interface ProviderMappingContext {
  readonly provider: RentalProvider | undefined;
  readonly scopedProviderId: string;
  readonly idPrefixStation: string;
  readonly idPrefixVehicle: string;
  readonly idPrefixType: string;
  readonly idPrefixZone: string;
  readonly providerName: string;
  readonly providerUrl: string | undefined;
  readonly purchaseUrl: string | undefined;
  readonly brandingColor: string | undefined;
  readonly sourceId: string;
  readonly sources: readonly string[];
  readonly types: ProviderVehicleTypes | undefined;
}

interface ProviderGroupContext {
  readonly group: RentalProviderGroup | undefined;
  readonly scopedId: string;
}

function mapStation(
  station: RentalStation,
  providerMeta: ProviderMappingContext,
  groupMeta: ProviderGroupContext,
  origin: RentalServingOrigin,
  filters: Set<VehicleFormFactor> | null,
  warnings: string[],
  getContributors: ((sourceId: string, sources: readonly string[]) => Attribution[]) | undefined,
): SharedMobilityStation | null {
  const { provider, types, idPrefixType } = providerMeta;
  const rawVehicleCounts = station.vehicleTypesAvailable;
  const rawDockCounts = station.vehicleDocksAvailable;

  let availableVehicles = 0;
  let emptySlots = 0;
  let hasDockCounts = false;
  let returnConstraint: RentalReturnConstraint | undefined;
  let multipleReturnConstraints = false;
  const vehicleTypeIds: string[] = [];
  const vehicleTypeDetails: VehicleTypeDetail[] = [];

  for (const typeId in rawVehicleCounts) {
    if (!Object.hasOwn(rawVehicleCounts, typeId)) continue;
    const type = types?.get(typeId);
    const formFactor = type?.formFactor;
    if (filters && (formFactor === undefined || !filters.has(formFactor))) continue;
    const count = rawVehicleCounts[typeId];
    if (count === undefined) continue;
    availableVehicles += count;
    vehicleTypeIds.push(type?.id ?? `${idPrefixType}${encodeURIComponent(typeId)}`);
    if (type) {
      vehicleTypeDetails.push({ ...type, available: count });
      const rc = type.returnConstraint;
      if (rc) {
        if (returnConstraint === undefined) returnConstraint = rc;
        else if (returnConstraint !== rc) multipleReturnConstraints = true;
      }
    }
  }

  for (const typeId in rawDockCounts) {
    if (!Object.hasOwn(rawDockCounts, typeId)) continue;
    const type = types?.get(typeId);
    const formFactor = type?.formFactor;
    if (filters && (formFactor === undefined || !filters.has(formFactor))) continue;
    const count = rawDockCounts[typeId];
    if (count === undefined) continue;
    hasDockCounts = true;
    emptySlots += count;
    if (!Object.hasOwn(rawVehicleCounts, typeId)) {
      vehicleTypeIds.push(type?.id ?? `${idPrefixType}${encodeURIComponent(typeId)}`);
      const rc = type?.returnConstraint;
      if (rc) {
        if (returnConstraint === undefined) returnConstraint = rc;
        else if (returnConstraint !== rc) multipleReturnConstraints = true;
      }
    }
  }

  const filteredFormFactors: VehicleFormFactor[] = [];
  for (const rawFactor of station.formFactors) {
    const formFactor = mapFormFactor(rawFactor);
    if (!filters || filters.has(formFactor)) filteredFormFactors.push(formFactor);
  }
  if (filters && filteredFormFactors.length === 0 && vehicleTypeIds.length === 0) {
    return null;
  }

  return {
    id: `${providerMeta.idPrefixStation}${encodeURIComponent(station.id)}`,
    nativeId: station.id,
    providerId: providerMeta.scopedProviderId,
    providerGroupId: groupMeta.scopedId,
    providerName: providerMeta.providerName,
    providerGroupName: groupMeta.group?.name,
    providerUrl: providerMeta.providerUrl,
    purchaseUrl: providerMeta.purchaseUrl,
    servingOrigin: origin,
    systemId: station.providerId,
    name: station.name,
    coordinates: [station.lon, station.lat] satisfies LngLat,
    availableVehicles,
    ...(hasDockCounts ? { emptySlots, capacity: availableVehicles + emptySlots } : {}),
    operator: providerMeta.providerName,
    branding: provider
      ? { name: provider.name, legalName: provider.operator, color: providerMeta.brandingColor }
      : undefined,
    vehicleTypes: filteredFormFactors.length > 0 ? filteredFormFactors : ["other"],
    vehicleTypeIds,
    isActive: station.isRenting || station.isReturning,
    isRenting: station.isRenting,
    isReturning: station.isReturning,
    returnConstraint: multipleReturnConstraints ? undefined : returnConstraint,
    sources: [...providerMeta.sources],
    address: station.address ? { street: station.address } : undefined,
    crossStreet: station.crossStreet,
    website: station.rentalUriWeb,
    rentalUris: {
      web: station.rentalUriWeb,
      android: station.rentalUriAndroid,
      ios: station.rentalUriIOS,
    },
    stationArea: station.stationArea
      ? decodeMultiPolygon(station.stationArea, `station ${station.id} area`, warnings)
      : undefined,
    vehicleTypeDetails,
    ...(getContributors
      ? { contributors: getContributors(providerMeta.sourceId, providerMeta.sources) }
      : {}),
  };
}

function mapVehicle(
  vehicle: RentalVehicle,
  providerMeta: ProviderMappingContext,
  groupMeta: ProviderGroupContext,
  origin: RentalServingOrigin,
  unavailable: boolean,
  getContributors: ((sourceId: string, sources: readonly string[]) => Attribution[]) | undefined,
): SharedMobilityVehicle {
  const { provider, types } = providerMeta;
  const vehicleType = types?.get(vehicle.typeId);
  return {
    id: `${providerMeta.idPrefixVehicle}${encodeURIComponent(vehicle.id)}`,
    nativeId: vehicle.id,
    providerId: providerMeta.scopedProviderId,
    providerGroupId: groupMeta.scopedId,
    providerName: providerMeta.providerName,
    providerGroupName: groupMeta.group?.name,
    providerUrl: providerMeta.providerUrl,
    purchaseUrl: providerMeta.purchaseUrl,
    servingOrigin: origin,
    systemId: vehicle.providerId,
    coordinates: [vehicle.lon, vehicle.lat] satisfies LngLat,
    typeName: vehicleType?.name || undefined,
    formFactor: mapFormFactor(vehicle.formFactor),
    propulsion: mapPropulsion(vehicle.propulsionType),
    vehicleTypeId:
      vehicleType?.id ?? `${providerMeta.idPrefixType}${encodeURIComponent(vehicle.typeId)}`,
    returnConstraint: mapReturnConstraint(vehicle.returnConstraint),
    stationId: vehicle.stationId
      ? `${providerMeta.idPrefixStation}${encodeURIComponent(vehicle.stationId)}`
      : undefined,
    homeStationId: vehicle.homeStationId
      ? `${providerMeta.idPrefixStation}${encodeURIComponent(vehicle.homeStationId)}`
      : undefined,
    isReserved: vehicle.isReserved,
    isDisabled: vehicle.isDisabled,
    operator: providerMeta.providerName,
    branding: provider
      ? { name: provider.name, legalName: provider.operator, color: providerMeta.brandingColor }
      : undefined,
    rentalUris: {
      web: vehicle.rentalUriWeb,
      android: vehicle.rentalUriAndroid,
      ios: vehicle.rentalUriIOS,
    },
    sources: unavailable ? [providerMeta.sourceId] : [...providerMeta.sources],
    ...(!unavailable && getContributors
      ? { contributors: getContributors(providerMeta.sourceId, providerMeta.sources) }
      : {}),
  };
}

function mapZone(
  zone: RentalZone,
  provider: RentalProvider,
  providerMeta: ProviderMappingContext,
  groupMeta: ProviderGroupContext,
  origin: RentalServingOrigin,
  warnings: string[],
  getContributors: ((sourceId: string, sources: readonly string[]) => Attribution[]) | undefined,
): SharedMobilityZone | null {
  const rules = zone.rules.map((rule) =>
    mapRestriction(rule, provider, origin, providerMeta.types),
  );
  const area = decodeMultiPolygon(zone.area, `zone ${zone.name ?? "unnamed"}`, warnings);
  if (!area) return null;
  const nativeId = `zone-${stableHash(
    JSON.stringify([zone.providerId, zone.name, zone.z, zone.bbox, area, rules]),
  )}`;
  return {
    id: `${providerMeta.idPrefixZone}${encodeURIComponent(nativeId)}`,
    providerId: providerMeta.scopedProviderId,
    providerGroupId: groupMeta.scopedId,
    name: zone.name,
    z: zone.z,
    bbox: zone.bbox,
    area,
    rules,
    sourceId: providerMeta.sourceId,
    servingOrigin: origin,
    ...(getContributors
      ? { contributors: getContributors(providerMeta.sourceId, providerMeta.sources) }
      : {}),
  };
}

export function mapMotisRentalSnapshot(
  response: RentalsResponse,
  origin: RentalServingOrigin,
  formFactors?: VehicleFormFactor[],
  rentalSourceIndex: readonly MotisRentalSourceIndexEntry[] = [],
  resolveContributors?: (sourceIds: readonly string[]) => Attribution[],
): MotisRentalSnapshot {
  const sourceByProvider = sourceIndex(rentalSourceIndex);
  const warnings: string[] = [];
  const filters = formFactors && formFactors.length > 0 ? new Set(formFactors) : null;
  const rawProviders = response.providers ?? [];
  const rawGroups = response.providerGroups ?? [];

  const contributorsBySourceId = new Map<string, readonly Attribution[]>();
  const getContributors = resolveContributors
    ? (sourceId: string, sources: readonly string[]): Attribution[] => {
        let snapped = contributorsBySourceId.get(sourceId);
        if (snapped === undefined) {
          snapped = snapshotContributors(resolveContributors(sources));
          contributorsBySourceId.set(sourceId, snapped);
        }
        return [...snapped];
      }
    : undefined;

  const groupMetaById = new Map<string, ProviderGroupContext>();
  for (const group of rawGroups) {
    const encodedGroupId = encodeURIComponent(group.id);
    groupMetaById.set(group.id, {
      group,
      scopedId: `${origin}/${encodedGroupId}/group/${encodedGroupId}`,
    });
  }
  const getGroupMeta = (groupId: string): ProviderGroupContext => {
    let meta = groupMetaById.get(groupId);
    if (!meta) {
      const encodedGroupId = encodeURIComponent(groupId);
      meta = {
        group: undefined,
        scopedId: `${origin}/${encodedGroupId}/group/${encodedGroupId}`,
      };
      groupMetaById.set(groupId, meta);
    }
    return meta;
  };

  const providerMetaById = new Map<string, ProviderMappingContext>();
  const buildProviderMeta = (
    providerId: string,
    provider: RentalProvider | undefined,
  ): { meta: ProviderMappingContext; mappedTypes: VehicleTypeDetail[] } => {
    const encodedProviderId = encodeURIComponent(providerId);
    const idPrefix = `${origin}/${encodedProviderId}`;
    const idPrefixType = `${idPrefix}/type/`;
    const sourceId = sourceIdForProvider(providerId, sourceByProvider);
    const sources: readonly string[] =
      origin === "transitous" && sourceId !== "transitous" ? [sourceId, "transitous"] : [sourceId];
    let types: ProviderVehicleTypes | undefined;
    const mappedTypes: VehicleTypeDetail[] = [];
    if (provider) {
      const typeMap = new Map<string, VehicleTypeDetail>();
      for (const vt of provider.vehicleTypes) {
        const mapped = mapVehicleType(providerId, origin, vt, idPrefixType);
        typeMap.set(vt.id, mapped);
        mappedTypes.push(mapped);
      }
      types = typeMap;
    }
    return {
      meta: {
        provider,
        scopedProviderId: `${idPrefix}/provider/${encodedProviderId}`,
        idPrefixStation: `${idPrefix}/station/`,
        idPrefixVehicle: `${idPrefix}/vehicle/`,
        idPrefixType,
        idPrefixZone: `${idPrefix}/zone/`,
        providerName: provider?.name || provider?.operator || providerId,
        providerUrl: provider?.url,
        purchaseUrl: provider?.purchaseUrl,
        brandingColor: provider ? cssHexColor(provider.color) : undefined,
        sourceId,
        sources,
        types,
      },
      mappedTypes,
    };
  };

  const preparedProviderRows: Array<{
    meta: ProviderMappingContext;
    mappedTypes: VehicleTypeDetail[];
  }> = [];
  for (const provider of rawProviders) {
    const prepared = buildProviderMeta(provider.id, provider);
    preparedProviderRows.push(prepared);
    providerMetaById.set(provider.id, prepared.meta);
  }
  const getProviderMeta = (providerId: string): ProviderMappingContext => {
    let meta = providerMetaById.get(providerId);
    if (!meta) {
      meta = buildProviderMeta(providerId, undefined).meta;
      providerMetaById.set(providerId, meta);
    }
    return meta;
  };

  const providers: SharedMobilityProvider[] = [];
  const includedProviderNativeIds = new Set<string>();
  for (let i = 0; i < rawProviders.length; i++) {
    const provider = rawProviders[i];
    const prepared = preparedProviderRows[i];
    if (!provider || !prepared) continue;
    if (filters && !provider.formFactors.some((factor) => filters.has(mapFormFactor(factor)))) {
      continue;
    }
    providers.push(
      mapProvider(
        provider,
        origin,
        prepared.meta,
        getGroupMeta(provider.groupId),
        prepared.mappedTypes,
        getContributors,
      ),
    );
    includedProviderNativeIds.add(provider.id);
  }

  const providerGroups: SharedMobilityProviderGroup[] = [];
  for (const group of rawGroups) {
    const filteredProviders = group.providers.filter((providerId) =>
      includedProviderNativeIds.has(providerId),
    );
    const filteredFormFactors = filters
      ? group.formFactors.filter((factor) => filters.has(mapFormFactor(factor)))
      : group.formFactors;
    if (filteredProviders.length === 0 && filteredFormFactors.length === 0) continue;
    providerGroups.push(
      mapProviderGroup(
        { ...group, providers: filteredProviders, formFactors: filteredFormFactors },
        getGroupMeta(group.id),
        getProviderMeta,
      ),
    );
  }

  const stations: SharedMobilityStation[] = [];
  for (const station of response.stations ?? []) {
    const mapped = mapStation(
      station,
      getProviderMeta(station.providerId),
      getGroupMeta(station.providerGroupId),
      origin,
      filters,
      warnings,
      getContributors,
    );
    if (mapped !== null) stations.push(mapped);
  }

  const vehicles: SharedMobilityVehicle[] = [];
  const unavailableVehicles: SharedMobilityVehicle[] = [];
  for (const vehicle of response.vehicles ?? []) {
    if (filters && !filters.has(mapFormFactor(vehicle.formFactor))) continue;
    const unavailable = vehicle.isReserved || vehicle.isDisabled;
    const mapped = mapVehicle(
      vehicle,
      getProviderMeta(vehicle.providerId),
      getGroupMeta(vehicle.providerGroupId),
      origin,
      unavailable,
      getContributors,
    );
    if (unavailable) unavailableVehicles.push(mapped);
    else vehicles.push(mapped);
  }

  const zones: SharedMobilityZone[] = [];
  for (const zone of response.zones ?? []) {
    const providerMeta = providerMetaById.get(zone.providerId);
    const provider = providerMeta?.provider;
    if (!provider || !providerMeta) {
      warnings.push(
        `zone ${zone.name ?? "unnamed"} references missing provider ${zone.providerId}`,
      );
      continue;
    }
    if (!includedProviderNativeIds.has(provider.id)) continue;
    const mapped = mapZone(
      zone,
      provider,
      providerMeta,
      getGroupMeta(zone.providerGroupId),
      origin,
      warnings,
      getContributors,
    );
    if (mapped) zones.push(mapped);
  }
  zones.sort((a, b) => a.z - b.z || a.id.localeCompare(b.id));

  return {
    origin,
    providers,
    providerGroups,
    stations,
    vehicles,
    ...(unavailableVehicles.length ? { unavailableVehicles } : {}),
    zones,
    completeness: {
      providers: true,
      providerGroups: true,
      stations: true,
      vehicles: true,
      zones: warnings.every((warning) => !warning.startsWith("zone ")),
      warnings,
    },
  };
}

function emptySnapshot(origin: RentalServingOrigin, warning: string): MotisRentalSnapshot {
  return {
    origin,
    providers: [],
    providerGroups: [],
    stations: [],
    vehicles: [],
    zones: [],
    completeness: {
      providers: false,
      providerGroups: false,
      stations: false,
      vehicles: false,
      zones: false,
      warnings: [warning],
    },
  };
}

interface RentalQueryOutcome {
  data?: RentalsResponse;
  fallbackEligible: boolean;
  failure?: string;
}

/** Drops trailing slashes in linear time, whatever the configured base URL holds. */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

async function queryRentals(
  http: MotisRentalsHttp,
  instance: MotisInstance,
  bbox: [number, number, number, number],
): Promise<RentalQueryOutcome> {
  const [west, south, east, north] = bbox;
  try {
    const response = await http.getText(
      `${withoutTrailingSlashes(instance.baseUrl)}/api/v1/rentals`,
      {
        params: {
          min: `${south},${west}`,
          max: `${north},${east}`,
          withProviders: true,
          withStations: true,
          withVehicles: true,
          withZones: true,
        },
        maxBytes: MAX_RENTALS_BYTES,
        contentTypes: ["application/json"],
        discardErrorBody: true,
        timeoutMs: RENTALS_TIMEOUT_MS,
      },
    );
    if (response.status >= 200 && response.status < 300) {
      return { data: JSON.parse(response.body) as RentalsResponse, fallbackEligible: false };
    }
    return { fallbackEligible: response.status >= 500, failure: `HTTP ${response.status}` };
  } catch (error) {
    return { fallbackEligible: true, failure: (error as Error).message };
  }
}

export function createMotisRentalsClient(options: {
  http: MotisRentalsHttp;
  motisUrl?: string;
  transitousUrl?: string;
  rentalSourceIndex?: readonly MotisRentalSourceIndexEntry[];
  resolveContributors?: (sourceIds: readonly string[]) => Attribution[];
}): MotisRentalsClient {
  // The host resolves defaults and policy together. An absent endpoint must
  // stay absent during a local failure or while the circuit breaker is open.
  const localUrl = options.motisUrl?.trim();
  const hostedUrl = options.transitousUrl?.trim();
  const localInstance: MotisInstance | undefined = localUrl
    ? { baseUrl: localUrl, origin: "motis-local" }
    : undefined;
  const hostedInstance: MotisInstance | undefined = hostedUrl
    ? { baseUrl: hostedUrl, origin: "transitous" }
    : undefined;
  const sources = options.rentalSourceIndex ?? [];
  let localFailures = 0;
  let localBreakerOpenUntil = 0;

  return {
    async fetchMotisRentals(bbox, formFactors, resolveContributors = options.resolveContributors) {
      const now = Date.now();
      if (localInstance && now >= localBreakerOpenUntil) {
        const local = await queryRentals(options.http, localInstance, bbox);
        if (local.data) {
          localFailures = 0;
          localBreakerOpenUntil = 0;
          return mapMotisRentalSnapshot(
            local.data,
            "motis-local",
            formFactors,
            sources,
            resolveContributors,
          );
        }
        if (!local.fallbackEligible) {
          return emptySnapshot(
            "motis-local",
            local.failure ?? "local MOTIS rejected rentals request",
          );
        }
        localFailures++;
        if (localFailures >= LOCAL_BREAKER_FAILURES) {
          localBreakerOpenUntil = now + LOCAL_BREAKER_OPEN_MS;
        }
      }

      if (!hostedInstance) return emptySnapshot("motis-local", "local MOTIS rentals unavailable");
      const hosted = await queryRentals(options.http, hostedInstance, bbox);
      if (hosted.data) {
        return mapMotisRentalSnapshot(
          hosted.data,
          "transitous",
          formFactors,
          sources,
          resolveContributors,
        );
      }
      return emptySnapshot("transitous", hosted.failure ?? "hosted Transitous rentals unavailable");
    },
  };
}
