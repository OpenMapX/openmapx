import { contributionState, retainContributions } from "./contribution-merge.js";
import { diceSimilarity, haversineMeters } from "./geo.js";
import { STATION_DEDUP } from "./policy.js";
import type {
  PricingDetail,
  SharedMobilityStation,
  SharedMobilityVehicle,
  VehicleTypeDetail,
} from "./types/shared-mobility.js";

type Rental = SharedMobilityStation | SharedMobilityVehicle;
type RentalIdentifiers = Pick<Rental, "systemId" | "providerId" | "nativeId">;

// MOTIS wraps providerId with its serving origin. The raw systemId is
// the common namespace with GBFS. Never infer identity from display IDs.
function rentalScope(record: RentalIdentifiers): string | undefined {
  const scope = record.systemId || record.providerId;
  return typeof scope === "string" && scope.trim() ? scope : undefined;
}

function rentalIdentity(record: RentalIdentifiers): string | undefined {
  const scope = rentalScope(record);
  return scope && typeof record.nativeId === "string" && record.nativeId.trim()
    ? JSON.stringify([scope, record.nativeId])
    : undefined;
}

function bookingKey({ rentalUris, coordinates }: Rental): string | undefined {
  const link = rentalUris?.web || rentalUris?.ios || rentalUris?.android;
  return link ? JSON.stringify([link, ...coordinates]) : undefined;
}

/**
 * Finds a record that systems and sources list under names and IDs of their own
 * by its booking link and point. A link that one source gives to several records
 * of a system at a point is the operator's general link and identifies none.
 */
class BookingIndex<T extends Rental> {
  private readonly general = new Set<string>();
  private readonly listed = new Map<string, T>();

  constructor(records: readonly T[]) {
    const identities = new Map<string, string | undefined>();
    for (const record of records) {
      const key = bookingKey(record);
      if (!key) continue;
      const identity = rentalIdentity(record);
      const inFeed = JSON.stringify([key, rentalScope(record), record.sources]);
      if (!identities.has(inFeed)) identities.set(inFeed, identity);
      else if (!identity || identities.get(inFeed) !== identity) this.general.add(key);
    }
  }

  add(record: T): void {
    const key = bookingKey(record);
    if (key && !this.general.has(key) && !this.listed.has(key)) this.listed.set(key, record);
  }

  find(record: T): T | undefined {
    const key = bookingKey(record);
    return key ? this.listed.get(key) : undefined;
  }
}

const STATION_METADATA_FIELDS = [
  "capacity",
  "address",
  "crossStreet",
  "branding",
  "rentalApps",
  "rentalUris",
  "website",
  "vehicleTypeDetails",
  "vehicleClassNames",
  "pricingSummary",
  "pricingDetails",
] as const;
const VEHICLE_METADATA_FIELDS = [
  "typeName",
  "batteryLevel",
  "rangeMeters",
  "branding",
  "rentalApps",
  "rentalUris",
  "vehicleImageUrl",
  "vehicleIconUrl",
  "vehicleIconUrlDark",
] as const;

// MOTIS can supply a booking link on one platform and leave the others empty.
function fillRentalUris(existing: Rental, incoming: Rental): void {
  if (!incoming.rentalUris) return;
  const mergedRentalUris = {
    web: existing.rentalUris?.web || incoming.rentalUris.web,
    android: existing.rentalUris?.android || incoming.rentalUris.android,
    ios: existing.rentalUris?.ios || incoming.rentalUris.ios,
  };
  if (mergedRentalUris.web || mergedRentalUris.android || mergedRentalUris.ios) {
    existing.rentalUris = mergedRentalUris;
  }
}

function fillMetadata<T extends Rental>(
  kept: T,
  incoming: T,
  fields: readonly (keyof T & string)[],
): void {
  const before = contributionState(kept, fields);
  for (const field of fields) {
    if (field === "rentalUris") fillRentalUris(kept, incoming);
    else kept[field] ??= incoming[field];
  }
  if (contributionState(kept, fields) !== before) retainContributions(kept, incoming);
}

function mergeUnique<T>(
  current: T[] | undefined,
  incoming: T[] | undefined,
  keyFn?: (item: T) => string,
): T[] | undefined {
  if ((!current || current.length === 0) && (!incoming || incoming.length === 0)) return undefined;
  const merged = [...(current ?? [])];
  if (keyFn) {
    const seen = new Set(merged.map(keyFn));
    for (const item of incoming ?? []) {
      const key = keyFn(item);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
    return merged;
  }
  for (const item of incoming ?? []) {
    if (!merged.includes(item)) merged.push(item);
  }
  return merged;
}

function vehicleTypeDetailKey(v: VehicleTypeDetail): string {
  return (
    v.id ?? [v.formFactor ?? "", v.make ?? "", v.model ?? "", v.propulsion ?? "", v.name].join("|")
  );
}

function pricingDetailKey(p: PricingDetail): string {
  return [p.name, p.currency, p.flatRate ?? "", p.perKmRate ?? "", p.perHourRate ?? ""].join("|");
}

const MERGED_STATION_FIELDS = [
  "vehicleTypes",
  "vehicleTypeIds",
  "systemId",
  "nativeId",
  "operator",
  "branding",
  "availableVehicles",
  "emptySlots",
  "capacity",
  "isActive",
  "accessMethod",
  "transitInfo",
  "locationHint",
  "stationType",
  "vehicleClassNames",
  "address",
  "operatorNotes",
  "website",
  "rentalApps",
  "stationArea",
  "vehicleTypeDetails",
  "pricingSummary",
  "pricingDetails",
  "rentalUris",
] as const;

function mergeStation(existing: SharedMobilityStation, incoming: SharedMobilityStation): void {
  const before = contributionState(existing, MERGED_STATION_FIELDS);
  existing.vehicleTypes =
    mergeUnique(existing.vehicleTypes, incoming.vehicleTypes) ?? existing.vehicleTypes;
  existing.vehicleTypeIds =
    mergeUnique(existing.vehicleTypeIds, incoming.vehicleTypeIds) ?? existing.vehicleTypeIds;
  if (!existing.systemId && incoming.systemId) existing.systemId = incoming.systemId;
  if (!existing.nativeId && incoming.nativeId) existing.nativeId = incoming.nativeId;
  if (!existing.operator && incoming.operator) existing.operator = incoming.operator;
  if (!existing.branding && incoming.branding) {
    existing.branding = incoming.branding;
  } else if (existing.branding && incoming.branding) {
    existing.branding = {
      name: existing.branding.name ?? incoming.branding.name,
      legalName: existing.branding.legalName ?? incoming.branding.legalName,
      logoUrl: existing.branding.logoUrl ?? incoming.branding.logoUrl,
      logoUrlDark: existing.branding.logoUrlDark ?? incoming.branding.logoUrlDark,
      color: existing.branding.color ?? incoming.branding.color,
    };
  }
  if (existing.availableVehicles === undefined && incoming.availableVehicles !== undefined) {
    existing.availableVehicles = incoming.availableVehicles;
  }
  if (existing.emptySlots === undefined && incoming.emptySlots !== undefined) {
    existing.emptySlots = incoming.emptySlots;
  }
  if (existing.capacity === undefined && incoming.capacity !== undefined) {
    existing.capacity = incoming.capacity;
  }
  if (incoming.isActive !== undefined && existing.isActive !== true) {
    existing.isActive = incoming.isActive;
  }
  if (!existing.accessMethod && incoming.accessMethod)
    existing.accessMethod = incoming.accessMethod;
  if (!existing.transitInfo && incoming.transitInfo) existing.transitInfo = incoming.transitInfo;
  if (!existing.locationHint && incoming.locationHint)
    existing.locationHint = incoming.locationHint;
  if (!existing.stationType && incoming.stationType) existing.stationType = incoming.stationType;
  existing.vehicleClassNames =
    mergeUnique(existing.vehicleClassNames, incoming.vehicleClassNames) ??
    existing.vehicleClassNames;
  const mergedAddress = {
    street: existing.address?.street ?? incoming.address?.street,
    city: existing.address?.city ?? incoming.address?.city,
    postcode: existing.address?.postcode ?? incoming.address?.postcode,
    country: existing.address?.country ?? incoming.address?.country,
  };
  if (
    mergedAddress.street ||
    mergedAddress.city ||
    mergedAddress.postcode ||
    mergedAddress.country
  ) {
    existing.address = mergedAddress;
  }
  if (!existing.operatorNotes && incoming.operatorNotes)
    existing.operatorNotes = incoming.operatorNotes;
  if (!existing.website && incoming.website) existing.website = incoming.website;
  if (!existing.rentalApps && incoming.rentalApps) {
    existing.rentalApps = incoming.rentalApps;
  } else if (existing.rentalApps && incoming.rentalApps) {
    existing.rentalApps = {
      ios: {
        storeUri: existing.rentalApps.ios?.storeUri ?? incoming.rentalApps.ios?.storeUri,
        discoveryUri:
          existing.rentalApps.ios?.discoveryUri ?? incoming.rentalApps.ios?.discoveryUri,
      },
      android: {
        storeUri: existing.rentalApps.android?.storeUri ?? incoming.rentalApps.android?.storeUri,
        discoveryUri:
          existing.rentalApps.android?.discoveryUri ?? incoming.rentalApps.android?.discoveryUri,
      },
    };
  }
  if (!existing.stationArea && incoming.stationArea) existing.stationArea = incoming.stationArea;
  existing.vehicleTypeDetails =
    mergeUnique(existing.vehicleTypeDetails, incoming.vehicleTypeDetails, vehicleTypeDetailKey) ??
    existing.vehicleTypeDetails;
  if (!existing.pricingSummary && incoming.pricingSummary)
    existing.pricingSummary = incoming.pricingSummary;
  existing.pricingDetails =
    mergeUnique(existing.pricingDetails, incoming.pricingDetails, pricingDetailKey) ??
    existing.pricingDetails;
  fillRentalUris(existing, incoming);
  if (contributionState(existing, MERGED_STATION_FIELDS) !== before)
    retainContributions(existing, incoming);
  else if (existing.contributors === undefined && incoming.contributors === undefined) {
    // Preserve the historical footprint for legacy callers without claiming a captured display receipt.
    existing.sources = mergeUnique(existing.sources, incoming.sources) ?? existing.sources;
  }
}

/** Legacy station feeds without system or provider IDs can still match within a source. */
function spatialScope(station: SharedMobilityStation): string {
  const scope = rentalScope(station);
  return scope ? `system:${scope}` : `sources:${JSON.stringify([...station.sources].sort())}`;
}

/**
 * Match exact identities first, then a scoped coordinate grid or a nearby
 * station with a similar name. Two IDs of one system are two stations, however
 * close they stand. Only metadata can supplement a MOTIS station.
 */
export function dedupStations(
  stations: SharedMobilityStation[],
  authoritative?: ReadonlySet<SharedMobilityStation>,
): SharedMobilityStation[] {
  const byScope = new Map<string, SharedMobilityStation[]>();
  const byCoordKey = new Map<string, SharedMobilityStation>();
  const byIdentity = new Map<string, SharedMobilityStation>();
  const byBooking = new BookingIndex(stations);
  const result: SharedMobilityStation[] = [];

  for (const station of stations) {
    const identity = rentalIdentity(station);
    const scope = spatialScope(station);
    const candidates = byScope.get(scope) ?? [];
    const [lng, lat] = station.coordinates;
    const key = JSON.stringify([
      scope,
      lng.toFixed(STATION_DEDUP.GRID_DECIMALS),
      lat.toFixed(STATION_DEDUP.GRID_DECIMALS),
    ]);
    const hasOtherId = (existing: SharedMobilityStation) => identity && existing.nativeId;
    const inCell = byCoordKey.get(key);
    const match =
      (identity ? byIdentity.get(identity) : undefined) ??
      byBooking.find(station) ??
      (inCell && !hasOtherId(inCell) ? inCell : undefined) ??
      candidates.find((existing) => {
        if (hasOtherId(existing)) return false;
        const dist = haversineMeters(lat, lng, existing.coordinates[1], existing.coordinates[0]);
        if (dist > STATION_DEDUP.FUZZY_RADIUS_M) return false;
        const nameA = station.name.toLowerCase().trim();
        const nameB = existing.name.toLowerCase().trim();
        return diceSimilarity(nameA, nameB) > STATION_DEDUP.NAME_SIMILARITY_MIN;
      });

    if (match) {
      if (authoritative?.has(match)) fillMetadata(match, station, STATION_METADATA_FIELDS);
      else mergeStation(match, station);
    } else {
      candidates.push(station);
      byScope.set(scope, candidates);
      byCoordKey.set(key, station);
      byBooking.add(station);
      result.push(station);
    }
    if (identity) byIdentity.set(identity, match ?? station);
  }

  return result;
}

/**
 * First-seen operational state wins. Every exact match may fill missing
 * metadata. A match of an unavailable vehicle is left out.
 */
export function dedupVehicles(
  vehicles: SharedMobilityVehicle[],
  unavailable: SharedMobilityVehicle[] = [],
): SharedMobilityVehicle[] {
  const records = [...unavailable, ...vehicles];
  const excluded = new Set(unavailable);
  const byIdentity = new Map<string, SharedMobilityVehicle>();
  const byBooking = new BookingIndex(records);
  const result: SharedMobilityVehicle[] = [];
  for (const vehicle of records) {
    const identity = rentalIdentity(vehicle);
    const match = (identity ? byIdentity.get(identity) : undefined) ?? byBooking.find(vehicle);
    if (!match) {
      byBooking.add(vehicle);
      if (!excluded.has(vehicle)) result.push(vehicle);
    } else if (!excluded.has(match)) {
      fillMetadata(match, vehicle, VEHICLE_METADATA_FIELDS);
    }
    if (identity) byIdentity.set(identity, match ?? vehicle);
  }
  return result;
}
