import type { BBox, TemporalCapabilities } from "@openmapx/core";
import type { CoveragePolygon } from "@openmapx/core/coverage";

// The chained-plan shapes need both `TripSchedule` (core) and `TripItinerary`
// (mobility-core), so they are defined in core — which depends on both — and
// surfaced here for provider authors.
export type { ChainedTripPlan, ChainedTripSegment, ChainPlanWarning } from "@openmapx/core";

import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { TravelTimeField } from "@openmapx/mobility-core/isoline";
import type { MobilityResult } from "@openmapx/mobility-core/result";
import type {
  Departure,
  Facility,
  RouteStop,
  ServiceAlert,
  StopTransfer,
  TransitRoute,
  TransitStop,
  TransitStopInfrastructure,
  TransitTripResolveRequest,
  TripItinerary,
  TripPlan,
  VehicleJourney,
  VehiclePosition,
} from "@openmapx/mobility-core/transit";
import type { TransitIsochroneRequest } from "@openmapx/mobility-core/transit-isochrone";
import type {
  TransitReachabilityCapabilities,
  TransitReachabilityCheckRequest,
  TransitReachabilityCheckResult,
  TransitReachabilitySurface,
  TransitReachabilitySurfaceRequest,
} from "@openmapx/mobility-core/transit-reachability";
import type { LineString } from "geojson";
import type { HealthCheckResult } from "../context.js";
import type { ProviderCallContext } from "../provider-execution.js";

/** A provider endpoint lacks exact-reference resolution; other operations may work. */
export class TransitTripResolutionUnsupportedError extends Error {}

/**
 * Per-runtime-feed attribution map returned by `getFeedAttribution`. Keys
 * MUST match what downstream consumers carry on `TransitStop.provider`,
 * `VehicleJourney.provider`, and `ServiceAlert.providers[]` so the
 * frontend can render the correct license chip via the `/providers`
 * endpoint.
 */
export type ProviderAttribution = import("@openmapx/mobility-core/attribution").Attribution;

export interface TransitCapabilities {
  stops: {
    lookup: boolean;
    nearby: boolean;
    bbox: boolean;
    search: boolean;
    infrastructure: boolean;
    platforms: boolean;
    timetable: boolean;
  };
  departures: boolean;
  arrivals: boolean;
  /**
   * A stop's departures and arrivals include those of the source's other stops
   * of the same name within 300 m, so one of them answers for the station. It
   * also answers for the stops its departures name as their own `stop`.
   */
  stationBoards?: boolean;
  routes: {
    lookup: boolean;
    forStop: boolean;
    stops: boolean;
    geometry: boolean;
  };
  planning: boolean;
  /** Explicit planning matrix. Missing means every advanced constraint is unsupported. */
  planningFeatures?: TransitPlanningCapabilities;
  vehiclePositions: boolean;
  vehicleJourney: boolean;
  alerts: {
    byStop: boolean;
    byRoute: boolean;
    byBbox: boolean;
  };
  facilities: boolean;
  reachability?: { estimatedSurface: boolean; exactPointChecks: boolean };
}

export interface TransitPlanningMetadata {
  source: string;
  instance: string;
  datasetEpoch: string;
  rentalFormFactors: TransitRentalFormFactor[];
}

export type TransitProviderRole = "baseline" | "fallback" | "enrichment" | "regional";

export interface TransitPlanningCapabilities {
  maxTransfers: boolean;
  transferBuffer: boolean;
  wheelchairRequired: boolean;
  bikeTransport: boolean;
  elevation: boolean;
  rentalFilters: boolean;
  detailedTransfers: boolean;
  paging: boolean;
  refresh: boolean;
  /** Structured exact-trip lookup is known to be supported by this runtime. */
  resolveTrip?: boolean;
  /** Can serve one segment of a multi-stop chained plan. */
  chaining?: boolean;
  /** Per-semantic temporal support for chained planning. */
  temporal?: TemporalCapabilities;
}

export type TransitRentalFormFactor =
  "BICYCLE" | "CARGO_BICYCLE" | "SCOOTER_STANDING" | "SCOOTER_SEATED" | "CAR" | "MOPED";
export type TransitRentalPropulsion =
  "HUMAN" | "ELECTRIC_ASSIST" | "ELECTRIC" | "COMBUSTION" | "HYBRID";
export interface TransitRentalFilter {
  formFactors?: TransitRentalFormFactor[];
  propulsionTypes?: TransitRentalPropulsion[];
  providerIds?: string[];
  groupIds?: string[];
  source: string;
  instance: string;
  datasetEpoch: string;
}
export interface TransitRentalFilters {
  direct?: TransitRentalFilter;
  preTransit?: TransitRentalFilter;
  postTransit?: TransitRentalFilter;
}

export interface TripPlanRequest {
  /** Allow a bounded regional/local supplement without changing primary routing. */
  regionalAlternatives?: boolean;
  from: { lat: number; lng: number };
  to: { lat: number; lng: number };
  departureTime?: string;
  arrivalTime?: string;
  /**
   * Transit mode allow-list passed to MOTIS `transitModes` (e.g. ["BUS", "TRAM"]).
   * Absent, empty or containing `TRANSIT` means every transit mode; use
   * {@link isTransitModeRestriction} to tell a real restriction apart.
   */
  modes?: string[];
  /** When true, request wheelchair-accessible routing (MOTIS pedestrianProfile=WHEELCHAIR). */
  wheelchairRequired?: boolean;
  maxTransfers?: number;
  transferBuffer?: "standard" | "relaxed" | "extra";
  requireBikeTransport?: boolean;
  bikeHillPreference?: "default" | "avoid" | "strongly-avoid";
  rentalFilters?: TransitRentalFilters;
  capabilityEpoch?: string;
  pageCursor?: string;
  /** MOTIS `preTransitModes` — first-mile access modes (e.g. ["BIKE"], ["CAR_PARKING"]). */
  preTransitModes?: string[];
  /** MOTIS `postTransitModes` — last-mile egress modes. */
  postTransitModes?: string[];
  /** MOTIS `directModes` — non-transit door-to-door modes; surfaced as `direct` itineraries. */
  directModes?: string[];
  /** Number of itineraries to request (MOTIS `numItineraries`); the provider default applies when unset. */
  numItineraries?: number;
  /**
   * Restrict results to Deutschlandticket-valid connections (regional/local
   * transport only). Each provider applies this its own way — MOTIS intersects
   * the mode allow-list with the covered set; a provider that cannot honour it
   * returns no itineraries or steps aside.
   */
  deutschlandticketOnly?: boolean;
}

/**
 * Whether a plan request's `modes` restricts transit to a subset. `TRANSIT`
 * stands for every transit mode, so a list containing it is unrestricted, as is
 * an absent or empty list. Planners that cannot filter by mode serve only
 * unrestricted requests.
 */
export function isTransitModeRestriction(modes: readonly string[] | undefined): boolean {
  return Boolean(modes?.length) && !modes?.includes("TRANSIT");
}

export interface TripRefreshRequest {
  itineraryId: string;
  datasetEpoch: string;
  modes?: string[];
  wheelchairRequired?: boolean;
  requireBikeTransport?: boolean;
  detailedTransfers?: boolean;
}

// Re-exported so consumers of the framework barrel don't need a separate
// @openmapx/core import just for this one return type.
export type { VehicleJourney };

/**
 * Static timetable entry for a stop. Providers resolve
 * `getStopTimetable(stopId, date)` to a departure array, so the canonical shape
 * is reused here.
 */
export type TimetableEntry = Departure;

export interface TransitProvider {
  /** Live regional boundaries. Undefined when the engine's extent is unknown. */
  getCoverage?(): readonly CoveragePolygon[] | undefined;
  readonly id: string;
  readonly prefix: string;
  /**
   * Where the provider has data. `home`, within `bbox`, is the area it is the
   * source for, such as a regional operator's own network, where `bbox` also
   * spans the long-distance trains it sells. Its failure leaves gaps only there.
   */
  readonly coverage: { bbox: BBox; home?: BBox } | { all: true };
  readonly priority: number;
  /** Operation policy role. */
  readonly role: TransitProviderRole;
  readonly capabilities: TransitCapabilities;
  readonly planningMetadata?: TransitPlanningMetadata;
  /** Refresh cached rental types on planning-options or rental requests. Metadata reads stay offline. */
  refreshRentalFormFactors?(): Promise<void>;
  readonly attribution: Attribution[];

  getStop?(id: string): Promise<MobilityResult<TransitStop | null>>;
  getStopsNearby?(
    lat: number,
    lng: number,
    radiusMeters: number,
  ): Promise<MobilityResult<TransitStop[]>>;
  getStopsInBbox?(bbox: BBox): Promise<MobilityResult<TransitStop[]>>;
  searchStopsByName?(
    q: string,
    limit?: number,
    context?: ProviderCallContext,
  ): Promise<MobilityResult<TransitStop[]>>;
  getStopInfrastructure?(stopId: string): Promise<MobilityResult<TransitStopInfrastructure | null>>;
  getStopPlatforms?(stopId: string): Promise<MobilityResult<TransitStop[]>>;
  getStopTimetable?(stopId: string, date: string): Promise<MobilityResult<TimetableEntry[]>>;
  /** Accessibility-annotated transfers out of a stop (foot/wheelchair, elevator). */
  getStopTransfers?(stopId: string): Promise<MobilityResult<StopTransfer[]>>;

  getDepartures?(stopId: string, minutes: number): Promise<MobilityResult<Departure[]>>;
  /** Explicit scheduled-time board support. Current-only providers must not implement this. */
  getDeparturesAt?(
    stopId: string,
    minutes: number,
    time: string,
  ): Promise<MobilityResult<Departure[]>>;
  /** Arrivals reuse the departure shape; the `direction` field
   *  distinguishes inbound from outbound. Providers populate it with arriving
   *  trips at the given stop within `minutes`. */
  getArrivals?(stopId: string, minutes: number): Promise<MobilityResult<Departure[]>>;

  getRoute?(routeId: string): Promise<MobilityResult<TransitRoute | null>>;
  getRouteStops?(routeId: string, hintStopId?: string): Promise<MobilityResult<RouteStop[]>>;
  getRoutesForStop?(stopId: string): Promise<MobilityResult<TransitRoute[]>>;
  getLegGeometry?(
    tripId: string,
    fromStopId?: string,
    toStopId?: string,
  ): Promise<MobilityResult<LineString | null>>;

  planTrip?(opts: TripPlanRequest): Promise<MobilityResult<TripPlan[]>>;
  /** Re-query the same provider reference; never substitute an alternative plan. */
  resolveTrip?(opts: TransitTripResolveRequest): Promise<MobilityResult<TripPlan | null>>;
  refreshTrip?(opts: TripRefreshRequest): Promise<MobilityResult<TripItinerary | null>>;
  getVehicleJourney?(
    tripId: string,
    fallbackIds?: string[],
  ): Promise<MobilityResult<VehicleJourney | null>>;
  getVehiclePositions?(routeId: string): Promise<MobilityResult<VehiclePosition[]>>;
  getVehicleRadar?(bbox: BBox): Promise<MobilityResult<VehiclePosition[]>>;

  getAlertsForStop?(stopId: string): Promise<MobilityResult<ServiceAlert[]>>;
  getAlertsForRoute?(routeId: string): Promise<MobilityResult<ServiceAlert[]>>;
  getAlertsForBbox?(bbox: BBox): Promise<MobilityResult<ServiceAlert[]>>;
  getFacilities?(stopId: string): Promise<MobilityResult<Facility[]>>;

  /**
   * Optional bbox-scoped lookups. Not part of the declared capability set
   * because no consumer drives them today; kept on the interface so providers
   * (e.g. transit-overpass for route geometry) can opt in incrementally.
   */
  getRoutesInBbox?(bbox: BBox, zoom?: number): Promise<MobilityResult<TransitRoute[]>>;
  getReachabilityCapabilities?(): Promise<TransitReachabilityCapabilities>;
  getReachabilitySurface?(
    request: TransitReachabilitySurfaceRequest,
    signal?: AbortSignal,
  ): Promise<MobilityResult<TransitReachabilitySurface>>;
  /**
   * Sample travel times across the request's lattice.
   *
   * Returns the raw field rather than finished polygons: the field is what gets
   * cached, and it is independent of the thresholds, so changing a threshold
   * re-contours a cached field instead of re-sampling.
   */
  getTransitTravelTimeField?(
    request: TransitIsochroneRequest,
    signal?: AbortSignal,
  ): Promise<MobilityResult<TravelTimeField>>;
  checkReachabilityDestinations?(
    request: TransitReachabilityCheckRequest,
    signal?: AbortSignal,
  ): Promise<MobilityResult<TransitReachabilityCheckResult>>;

  /**
   * Optional per-instance attribution. Returned alongside the manifest-level
   * `dataSources[0]` attribution. Useful when one integration fronts many
   * distinct feeds or runtime instances each carrying its own license, such as
   * `transit-dynamic-registry` (one row per `transport-apis` instance).
   *
   * Keys MUST match what consumers look up: `TransitStop.provider`,
   * `VehicleJourney.provider`, `ServiceAlert.providers[]`.
   */
  getFeedAttribution?(): Promise<Record<string, ProviderAttribution>>;

  /** Optional. Providers that have no meaningful self-check (e.g. thin
   *  pass-throughs) may omit this and rely on `ctx.registerHealthCheck()`
   *  declared at integration setup instead. */
  healthCheck?(): Promise<HealthCheckResult>;
}
