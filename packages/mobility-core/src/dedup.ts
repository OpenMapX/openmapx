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

const EARTH_RADIUS_M = 6_371_000;
const METERS_PER_DEGREE_LAT = (EARTH_RADIUS_M * Math.PI) / 180;
const FUZZY_LAT_DEG = STATION_DEDUP.FUZZY_RADIUS_M / METERS_PER_DEGREE_LAT;
// 0.0005° ≈ 55.6 m > 50 m fuzzy radius, so latitude search is always at most ±1 cell.
const GRID_CELL_LAT_DEG = 0.0005;
// Exact divisor of 360° so longitude cell wrapping across ±180° is exact.
const GRID_CELL_LNG_DEG = 0.001;
const LNG_CELLS_PER_360 = 360_000;
const CELL_KEY_LAT_OFFSET = 500_000;
const CELL_KEY_LAT_STRIDE = 1_000_000;
const MAX_GRID_LAT_DEG = 89;
const LINEAR_SCAN_THRESHOLD = 16;

interface IndexedStation {
  readonly station: SharedMobilityStation;
  readonly order: number;
  readonly normalizedName: string;
}

interface ScopeIndex {
  readonly byCoordKey: Map<string, SharedMobilityStation>;
  readonly all: IndexedStation[];
  readonly noId: IndexedStation[];
  gridAll: Map<number, IndexedStation[]> | null;
  gridNoId: Map<number, IndexedStation[]> | null;
  readonly polarAll: IndexedStation[];
  readonly polarNoId: IndexedStation[];
}

function wrapLngCell(cx: number): number {
  return ((cx % LNG_CELLS_PER_360) + LNG_CELLS_PER_360) % LNG_CELLS_PER_360;
}

function packStationCellKey(lng: number, lat: number): number | null {
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || Math.abs(lat) >= MAX_GRID_LAT_DEG) {
    return null;
  }
  const cx = wrapLngCell(Math.floor(lng / GRID_CELL_LNG_DEG));
  const cy = Math.floor(lat / GRID_CELL_LAT_DEG);
  return cx * CELL_KEY_LAT_STRIDE + (cy + CELL_KEY_LAT_OFFSET);
}

function insertStationIntoGrid(
  grid: Map<number, IndexedStation[]>,
  polar: IndexedStation[],
  entry: IndexedStation,
): void {
  const [lng, lat] = entry.station.coordinates;
  const key = packStationCellKey(lng, lat);
  if (key === null) {
    polar.push(entry);
    return;
  }
  let bucket = grid.get(key);
  if (!bucket) {
    bucket = [];
    grid.set(key, bucket);
  }
  bucket.push(entry);
}

function buildStationGrid(
  entries: readonly IndexedStation[],
  polar: IndexedStation[],
): Map<number, IndexedStation[]> {
  const grid = new Map<number, IndexedStation[]>();
  for (const entry of entries) insertStationIntoGrid(grid, polar, entry);
  return grid;
}

function findFuzzyStationMatch(
  scopeIndex: ScopeIndex,
  station: SharedMobilityStation,
  identity: string | undefined,
  lng: number,
  lat: number,
): SharedMobilityStation | undefined {
  const list = identity ? scopeIndex.noId : scopeIndex.all;
  if (list.length === 0) return undefined;

  let nameA: string | undefined;
  const normalizedNameA = (): string => {
    nameA ??= station.name.toLowerCase().trim();
    return nameA;
  };

  if (
    list.length <= LINEAR_SCAN_THRESHOLD ||
    !Number.isFinite(lng) ||
    !Number.isFinite(lat) ||
    Math.abs(lat) >= MAX_GRID_LAT_DEG
  ) {
    for (const entry of list) {
      if (identity && entry.station.nativeId) continue;
      const dist = haversineMeters(
        lat,
        lng,
        entry.station.coordinates[1],
        entry.station.coordinates[0],
      );
      if (dist > STATION_DEDUP.FUZZY_RADIUS_M) continue;
      if (
        diceSimilarity(normalizedNameA(), entry.normalizedName) > STATION_DEDUP.NAME_SIMILARITY_MIN
      ) {
        return entry.station;
      }
    }
    return undefined;
  }

  let grid: Map<number, IndexedStation[]>;
  let polar: IndexedStation[];
  if (identity) {
    scopeIndex.gridNoId ??= buildStationGrid(scopeIndex.noId, scopeIndex.polarNoId);
    grid = scopeIndex.gridNoId;
    polar = scopeIndex.polarNoId;
  } else {
    scopeIndex.gridAll ??= buildStationGrid(scopeIndex.all, scopeIndex.polarAll);
    grid = scopeIndex.gridAll;
    polar = scopeIndex.polarAll;
  }

  // Track minimum insertion order across all candidate cells so tie-breaking
  // matches a linear scan over accepted stations identically.
  let bestOrder = Number.POSITIVE_INFINITY;
  let bestStation: SharedMobilityStation | undefined;

  const scanBucket = (bucket: readonly IndexedStation[]): void => {
    for (const entry of bucket) {
      if (entry.order >= bestOrder) break;
      if (identity && entry.station.nativeId) continue;
      const dist = haversineMeters(
        lat,
        lng,
        entry.station.coordinates[1],
        entry.station.coordinates[0],
      );
      if (dist > STATION_DEDUP.FUZZY_RADIUS_M) continue;
      if (
        diceSimilarity(normalizedNameA(), entry.normalizedName) > STATION_DEDUP.NAME_SIMILARITY_MIN
      ) {
        bestOrder = entry.order;
        bestStation = entry.station;
        break;
      }
    }
  };

  if (polar.length > 0) scanBucket(polar);

  const maxLatRad = (Math.min(Math.abs(lat) + FUZZY_LAT_DEG, 89.99) * Math.PI) / 180;
  const dLngDeg = (FUZZY_LAT_DEG * 1.01) / Math.cos(maxLatRad);
  const rx = Math.ceil(dLngDeg / GRID_CELL_LNG_DEG);
  const baseCx = Math.floor(lng / GRID_CELL_LNG_DEG);
  const baseCy = Math.floor(lat / GRID_CELL_LAT_DEG);

  for (let dx = -rx; dx <= rx; dx++) {
    const cx = wrapLngCell(baseCx + dx);
    const colBase = cx * CELL_KEY_LAT_STRIDE + CELL_KEY_LAT_OFFSET;
    for (let dy = -1; dy <= 1; dy++) {
      const bucket = grid.get(colBase + (baseCy + dy));
      if (bucket) scanBucket(bucket);
    }
  }

  return bestStation;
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
  const byScope = new Map<string, ScopeIndex>();
  const byIdentity = new Map<string, SharedMobilityStation>();
  const byBooking = new BookingIndex(stations);
  const result: SharedMobilityStation[] = [];

  for (const station of stations) {
    const identity = rentalIdentity(station);
    const scope = spatialScope(station);
    let scopeIndex = byScope.get(scope);
    if (!scopeIndex) {
      scopeIndex = {
        byCoordKey: new Map(),
        all: [],
        noId: [],
        gridAll: null,
        gridNoId: null,
        polarAll: [],
        polarNoId: [],
      };
      byScope.set(scope, scopeIndex);
    }

    const [lng, lat] = station.coordinates;
    const coordKey = `${lng.toFixed(STATION_DEDUP.GRID_DECIMALS)},${lat.toFixed(STATION_DEDUP.GRID_DECIMALS)}`;
    const hasOtherId = (existing: SharedMobilityStation) => Boolean(identity && existing.nativeId);
    const inCell = scopeIndex.byCoordKey.get(coordKey);
    const match =
      (identity ? byIdentity.get(identity) : undefined) ??
      byBooking.find(station) ??
      (inCell && !hasOtherId(inCell) ? inCell : undefined) ??
      findFuzzyStationMatch(scopeIndex, station, identity, lng, lat);

    if (match) {
      if (authoritative?.has(match)) fillMetadata(match, station, STATION_METADATA_FIELDS);
      else mergeStation(match, station);
    } else {
      const entry: IndexedStation = {
        station,
        order: scopeIndex.all.length,
        normalizedName: station.name.toLowerCase().trim(),
      };
      scopeIndex.all.push(entry);
      if (scopeIndex.gridAll) insertStationIntoGrid(scopeIndex.gridAll, scopeIndex.polarAll, entry);
      if (!station.nativeId) {
        scopeIndex.noId.push(entry);
        if (scopeIndex.gridNoId) {
          insertStationIntoGrid(scopeIndex.gridNoId, scopeIndex.polarNoId, entry);
        }
      }
      scopeIndex.byCoordKey.set(coordKey, station);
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
