import type { ContributingRecord } from "../contributors.js";
import type { LngLat } from "./geometry.js";
import type { Ids } from "./identified.js";

export interface SharedMobilityBranding {
  name?: string;
  legalName?: string;
  logoUrl?: string;
  logoUrlDark?: string;
  color?: string;
}

export interface SharedMobilityRentalAppLink {
  storeUri?: string;
  discoveryUri?: string;
}

export interface SharedMobilityRentalApps {
  ios?: SharedMobilityRentalAppLink;
  android?: SharedMobilityRentalAppLink;
}

export interface SharedMobilityAreaGeometry {
  type: "Polygon" | "MultiPolygon";
  coordinates: number[][][] | number[][][][];
}

export interface SharedMobilityMultiPolygonGeometry {
  type: "MultiPolygon";
  coordinates: number[][][][];
}

export type RentalServingOrigin = "motis-local" | "transitous";

export type RentalReturnConstraint = "none" | "any_station" | "roundtrip_station";

export interface SharedMobilityRestriction {
  vehicleTypeIds: string[];
  rideStartAllowed: boolean;
  rideEndAllowed: boolean;
  rideThroughAllowed: boolean;
  stationParking?: boolean;
}

export interface SharedMobilityProviderGroup {
  id: string;
  nativeId: string;
  name: string;
  color?: string;
  providerIds: string[];
  formFactors: VehicleFormFactor[];
}

export interface SharedMobilityProvider extends ContributingRecord {
  id: string;
  nativeId: string;
  name: string;
  operator?: string;
  groupId: string;
  url?: string;
  purchaseUrl?: string;
  color?: string;
  branding?: SharedMobilityBranding;
  bbox: [number, number, number, number];
  formFactors: VehicleFormFactor[];
  vehicleTypes: VehicleTypeDetail[];
  defaultRestrictions: SharedMobilityRestriction;
  globalRestrictions: SharedMobilityRestriction[];
  sourceId: string;
  servingOrigin: RentalServingOrigin;
}

export interface SharedMobilityZone extends ContributingRecord {
  id: string;
  providerId: string;
  providerGroupId: string;
  name?: string;
  z: number;
  bbox: [number, number, number, number];
  area: SharedMobilityMultiPolygonGeometry;
  rules: SharedMobilityRestriction[];
  sourceId: string;
  servingOrigin: RentalServingOrigin;
}

export interface MotisRentalSnapshotCompleteness {
  providers: boolean;
  providerGroups: boolean;
  stations: boolean;
  vehicles: boolean;
  zones: boolean;
  warnings: string[];
}

export interface MotisRentalSnapshot {
  origin: RentalServingOrigin;
  providers: SharedMobilityProvider[];
  providerGroups: SharedMobilityProviderGroup[];
  stations: SharedMobilityStation[];
  vehicles: SharedMobilityVehicle[];
  /** Reserved or disabled in this snapshot. Only exact direct matches are excluded. */
  unavailableVehicles?: SharedMobilityVehicle[];
  zones: SharedMobilityZone[];
  completeness: MotisRentalSnapshotCompleteness;
}

export interface SharedMobilityStation extends ContributingRecord {
  /** Collision-safe OpenMapX id containing origin, provider, kind and native id. */
  id: string;
  /** Scheme key in `ids` that is canonical for this station. */
  primaryScheme?: string;
  /** Cross-reference map — native system id plus any OSM/wikidata refs. */
  ids?: Ids;
  name: string;
  coordinates: LngLat;
  /**
   * Vehicles available to rent now. Absent when the source does not publish
   * live availability, such as a static open-data station list.
   */
  availableVehicles?: number;
  /** Number of empty docking slots (undefined for dockless). */
  emptySlots?: number;
  /**
   * Total station capacity: docks or parking spaces, or for a static car-sharing
   * feed the vehicles assigned to the station.
   */
  capacity?: number;
  systemId?: string;
  nativeId?: string;
  providerId?: string;
  providerGroupId?: string;
  providerName?: string;
  providerGroupName?: string;
  providerUrl?: string;
  purchaseUrl?: string;
  servingOrigin?: RentalServingOrigin;
  operator?: string;
  branding?: SharedMobilityBranding;
  /** Vehicle form factor(s) available at this station. */
  vehicleTypes: VehicleFormFactor[];
  /** Provider-specific vehicle type ids relevant to this station. */
  vehicleTypeIds?: string[];
  /** Whether the station is currently operational. Absent when the source does not say. */
  isActive?: boolean;
  isRenting?: boolean;
  isReturning?: boolean;
  returnConstraint?: RentalReturnConstraint;
  /** Source system identifiers — all data sources that contributed to this station. */
  sources: string[];
  /** How to access the station (e.g., "App", "Chipkarte", "Bordcomputer"). */
  accessMethod?: string;
  /** Nearby public transit connections. */
  transitInfo?: { lines?: string; stops?: string };
  /** Human-readable location hint / directions to the station. */
  locationHint?: string;
  /** Station type: fixed dock or free-floating zone. */
  stationType?: "fixed" | "free";
  /** Human-readable vehicle class names available (e.g., "Mini - Elektro", "Kombi"). */
  vehicleClassNames?: string[];
  /** Station address. */
  address?: {
    street?: string;
    city?: string;
    postcode?: string;
    country?: string;
  };
  crossStreet?: string;
  /** Operator notes (e.g., "Always bring the charging cable!"). */
  operatorNotes?: string;
  /** Per-station website or booking URL. */
  website?: string;
  /** App store / discovery links for the operator. */
  rentalApps?: SharedMobilityRentalApps;
  /** Station area polygon when the source provides one. */
  stationArea?: SharedMobilityAreaGeometry;
  /** Structured vehicle type details from GBFS (make, model, accessories, CO2). */
  vehicleTypeDetails?: VehicleTypeDetail[];
  /** Human-readable pricing summary (e.g., "from 0.28 €/km + 1.90 €/h"). */
  pricingSummary?: string;
  /** Full pricing plan details for detail view. */
  pricingDetails?: PricingDetail[];
  /** App deep links for booking. */
  rentalUris?: { web?: string; android?: string; ios?: string };
}

export interface VehicleTypeDetail {
  id?: string;
  nativeId?: string;
  /** Empty when the source says no more than the form factor. */
  name: string;
  /** How many of them the station has. */
  available?: number;
  formFactor?: VehicleFormFactor;
  make?: string;
  model?: string;
  propulsion?: string;
  accessories?: string[];
  co2PerKm?: number;
  riderCapacity?: number;
  returnConstraint?: RentalReturnConstraint;
  returnConstraintGuessed?: boolean;
  imageUrl?: string;
  iconUrl?: string;
  iconUrlDark?: string;
  color?: string;
}

export interface PricingDetail {
  name: string;
  description?: string;
  currency: string;
  perKmRate?: number;
  /** Normalized hourly rate (computed from per_min_pricing rate/interval). */
  perHourRate?: number;
  flatRate?: number;
}

export interface SharedMobilityVehicle extends ContributingRecord {
  /** Collision-safe OpenMapX id containing origin, provider, kind and native id. */
  id: string;
  /** Scheme key in `ids` that is canonical for this vehicle. */
  primaryScheme?: string;
  /** Cross-reference map — native system id plus any other known refs. */
  ids?: Ids;
  coordinates: LngLat;
  /** What the vehicle's type is called, when the source names it. */
  typeName?: string;
  /** Vehicle form factor. */
  formFactor: VehicleFormFactor;
  /** Propulsion type. */
  propulsion?: VehiclePropulsion;
  /** Battery level 0–100 (for electric vehicles). */
  batteryLevel?: number;
  /** Estimated range in meters. */
  rangeMeters?: number;
  systemId?: string;
  nativeId?: string;
  vehicleTypeId?: string;
  providerId?: string;
  providerGroupId?: string;
  providerName?: string;
  providerGroupName?: string;
  providerUrl?: string;
  purchaseUrl?: string;
  servingOrigin?: RentalServingOrigin;
  returnConstraint?: RentalReturnConstraint;
  stationId?: string;
  homeStationId?: string;
  /** Whether currently reserved. */
  isReserved: boolean;
  /** Whether currently disabled. */
  isDisabled: boolean;
  operator?: string;
  branding?: SharedMobilityBranding;
  vehicleImageUrl?: string;
  vehicleIconUrl?: string;
  vehicleIconUrlDark?: string;
  rentalUris?: { web?: string; android?: string; ios?: string };
  rentalApps?: SharedMobilityRentalApps;
  sources: string[];
}

export type VehicleFormFactor =
  "bicycle" | "cargo_bicycle" | "scooter_standing" | "scooter_seated" | "car" | "moped" | "other";

export type VehiclePropulsion =
  | "human"
  | "electric_assist"
  | "electric"
  | "combustion"
  | "combustion_diesel"
  | "hybrid"
  | "plug_in_hybrid"
  | "hydrogen_fuel_cell";

export interface GbfsCatalogEntry {
  countryCode: string;
  name: string;
  location: string;
  systemId: string;
  url: string;
  autoDiscoveryUrl: string;
}

export interface GbfsSystemInfo {
  systemId: string;
  name: string;
  operator?: string;
  url?: string;
  timezone: string;
  /** OSM-format opening hours. */
  openingHours?: string;
}

export interface GbfsStationInfo {
  stationId: string;
  name: string;
  lat: number;
  lon: number;
  capacity?: number;
  vehicleTypesAvailable?: string[];
  rentalUris?: { web?: string; android?: string; ios?: string };
}

export interface GbfsStationStatus {
  stationId: string;
  numBikesAvailable: number;
  numDocksAvailable?: number;
  isInstalled: boolean;
  isRenting: boolean;
  isReturning: boolean;
  vehicleTypesAvailable?: { vehicleTypeId: string; count: number }[];
}

export interface GbfsVehicleType {
  vehicleTypeId: string;
  formFactor: string;
  propulsionType: string;
  name?: string;
  maxRangeMeters?: number;
  make?: string;
  model?: string;
  riderCapacity?: number;
  vehicleAccessories?: string[];
  co2PerKm?: number;
  returnConstraint?: string;
  defaultPricingPlanId?: string;
  pricingPlanIds?: string[];
}

export interface GbfsPricingPlan {
  planId: string;
  name: string;
  currency: string;
  price: number;
  isTaxable: boolean;
  description?: string;
  perKmPricing?: { start: number; rate: number; interval: number; end?: number }[];
  perMinPricing?: { start: number; rate: number; interval: number; end?: number }[];
}

export interface GbfsVehicleStatus {
  bikeId: string;
  lat?: number;
  lon?: number;
  isReserved: boolean;
  isDisabled: boolean;
  vehicleTypeId?: string;
  currentRangeMeters?: number;
  currentFuelPercent?: number;
  stationId?: string;
  rentalUris?: { web?: string; android?: string; ios?: string };
}
