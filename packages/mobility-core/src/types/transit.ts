import type { ContributingRecord, FieldContributors } from "../contributors.js";
import type { Attribution } from "./attribution.js";
import type { Ids } from "./identified.js";

export type TransportMode =
  | "bus"
  | "rail"
  | "subway"
  | "tram"
  | "ferry"
  | "gondola"
  | "funicular"
  | "cable_car"
  | "monorail"
  | "walking"
  // Non-transit street modes, used for intermodal first/last-mile and direct
  // (door-to-door) legs returned by the transit planner. `cycling` also covers
  // bike-share rentals; `driving` covers car, park-and-ride and car-share.
  | "cycling"
  | "driving"
  // A public transport service whose source mode has no category here, such as a
  // flight or taxi. Shown neutrally rather than as a guessed mode.
  | "other";

/** A public, source-backed identifier that riders can search for. */
export interface TransitStopCode extends ContributingRecord {
  value: string;
  namespace: "gtfs" | "uic" | "ifopt" | "eva" | "crs" | "naptan" | "nsr";
}

export interface TransitStop extends ContributingRecord {
  fieldContributors?: FieldContributors;
  /**
   * Canonical `scheme:value` id, typically `<provider>:<nativeId>`
   * (`tfl:490G00099A`, `mb:place-brntn`, `dyn:de/vrs:de:05315:11111`).
   * Duplicates `primaryScheme` + `ids[primaryScheme]` for convenience; use
   * the helpers in `@openmapx/core` to derive it consistently.
   */
  id: string;
  /**
   * Scheme key in `ids` that is canonical for this stop. Usually equal to
   * `provider`. Optional because many existing producers only set `id`
   * today; consumers that need the split should fall back to `parseId(id)`.
   */
  primaryScheme?: string;
  /**
   * Cross-reference map of every known identifier for this stop — native
   * provider id, plus any linked OSM/Wikidata refs a provider has matched.
   * Optional; when present, `geocodeStopAsPlace` carries entries forward
   * onto the resulting `Place.ids` so downstream panels can dispatch to
   * any of them.
   */
  ids?: Ids;
  /** Public codes supplied by the source; excludes OpenMapX's prefixed ids. */
  codes?: TransitStopCode[];
  name: string;
  lat: number;
  lng: number;
  modes: TransportMode[];
  platformCode?: string;
  parentStationId?: string;
  provider: string;
  /**
   * Travel time in minutes to reach this stop, populated only by reachability
   * (one-to-all) queries. Lets the UI colour stops by time band.
   */
  reachMinutes?: number;
  /** Number of transfers used to reach this stop in a reachability query. */
  reachTransfers?: number;
}

export interface TransitRoute extends ContributingRecord {
  fieldContributors?: FieldContributors;
  id: string;
  shortName: string;
  longName: string;
  mode: TransportMode;
  color?: string;
  textColor?: string;
  operatorName: string;
  geometry?: {
    type: "LineString" | "MultiLineString";
    coordinates: [number, number][] | [number, number][][];
  };
}

export interface GeoJSONLineString extends ContributingRecord {
  type: "LineString";
  coordinates: [number, number][];
}

export interface GeoJSONMultiLineString extends ContributingRecord {
  type: "MultiLineString";
  coordinates: [number, number][][];
}

export interface TripRemark extends ContributingRecord {
  text: string;
  type: "info" | "warning" | "cancellation";
}

export type OccupancyLevel = "low" | "medium" | "high" | "overcrowded";

export interface TransitFormationReference extends ContributingRecord {
  operatorRef?: string;
  operatingDayRef?: string;
  trainNumber?: string;
}

export interface TransitFormationStopSummary extends ContributingRecord {
  platform?: string;
  scheduledAt?: string;
  shortFormation?: string;
  stopId?: string;
  stopName?: string;
}

export interface TransitFormationVehicleDetail extends ContributingRecord {
  bikeSpaces?: number;
  closed?: boolean;
  hasAirConditioning?: boolean;
  hasLowFloorAccess?: boolean;
  hasToilet?: boolean;
  id?: string;
  lengthMeters?: number;
  order?: number;
  sector?: string;
  seatsFirstClass?: number;
  seatsSecondClass?: number;
  typeCode?: string;
  typeName?: string;
  wheelchairSpaces?: number;
}

export interface TransitFormationDetail extends ContributingRecord {
  lastUpdate?: string;
  lengthMeters?: number;
  operatorCode?: string;
  operationDate?: string;
  seats?: number;
  shortFormation?: string;
  source: string;
  stops?: TransitFormationStopSummary[];
  trainNumber?: string;
  vehicleCount?: number;
  vehicles?: TransitFormationVehicleDetail[];
}

export interface TransitServiceAttribute extends ContributingRecord {
  accessFacility?: string;
  code?: string;
  text?: string;
  userText?: string;
}

export interface TransitServiceInfo extends ContributingRecord {
  fieldContributors?: FieldContributors;
  attributes?: TransitServiceAttribute[];
  canceled?: boolean;
  destinationStopPointRef?: string;
  destinationText?: string;
  deviation?: boolean;
  directionRef?: string;
  formation?: TransitFormationReference[];
  journeyRef?: string;
  lineRef?: string;
  modeName?: string;
  modeShortName?: string;
  occupancy?: OccupancyLevel;
  occupancyClasses?: {
    firstClass?: OccupancyLevel;
    secondClass?: OccupancyLevel;
  };
  occupancyRaw?: string;
  occupancySource?: string;
  occupancyUpdatedAt?: string;
  operatingDayRef?: string;
  operatorAbbreviation?: string;
  operatorName?: string;
  operatorOrganisationNumber?: string;
  operatorParticipantRef?: string;
  operatorRef?: string;
  operatorRefs?: string[];
  originStopPointRef?: string;
  originText?: string;
  productCategoryName?: string;
  productCategoryRef?: string;
  productCategoryShortName?: string;
  ptMode?: string;
  publicCode?: string;
  publishedLineName?: string;
  publishedServiceName?: string;
  routeDescription?: string;
  serviceFeatureRefs?: string[];
  situationIds?: string[];
  submode?: string;
  trainNumber?: string;
  undefinedDelay?: boolean;
  unplanned?: boolean;
  vehicleFeatureRefs?: string[];
  vehicleRef?: string;
  viaStopPointRefs?: string[];
  viaTexts?: string[];
}

export interface TransitIntermodalLeg extends ContributingRecord {
  attributes?: TransitServiceAttribute[];
  bufferTimeSeconds?: number;
  durationSeconds?: number;
  feasibility?: string[];
  guidanceTexts?: string[];
  legDescription?: string;
  lengthMeters?: number;
  personalMode?: string;
  situationIds?: string[];
  timeWindowEnd?: string;
  timeWindowStart?: string;
  transferMode?: string;
  transferType?: string;
  walkDurationSeconds?: number;
}

export interface Departure extends ContributingRecord {
  fieldContributors?: FieldContributors;
  tripId: string;
  route: Pick<
    TransitRoute,
    | "id"
    | "shortName"
    | "longName"
    | "mode"
    | "color"
    | "textColor"
    | "contributors"
    | "fieldContributors"
  >;
  /** Where the vehicle is heading, or on an arrivals board where it comes from. */
  headsign: string;
  scheduledAt: string;
  expectedAt?: string;
  delaySeconds?: number;
  platform?: string;
  /** Scheduled platform/track; distinct from {@link platform} to flag changes. */
  scheduledPlatform?: string;
  canceled?: boolean;
  occupancy?: OccupancyLevel;
  formation?: TransitFormationReference[];
  remarks?: TripRemark[];
  serviceInfo?: TransitServiceInfo;
  provenance?: TransitObservationProvenance;
  /**
   * The stop this departure leaves from, or an arrival reaches. Sources set it
   * when they state it: a stop's board can include departures of related
   * stops. A place's merged board sets it on every row.
   */
  stop?: { id: string; name: string };
  /** Where {@link stop} is, when its source says so. A place's merged board leaves it out. */
  stopPosition?: { lat: number; lng: number };
}

export interface TransitObservationProvenance extends ContributingRecord {
  baselineSource: string;
  instance: string;
  datasetEpoch?: string;
  realtimeCompleteness: "none" | "merged" | "changed" | "unknown";
  /** Local adapter observation time, not upstream publication/validity time. */
  observedAt: string;
}

export interface FareProduct extends ContributingRecord {
  authorityName?: string;
  authorityRef?: string;
  id?: string;
  infoUrls?: string[];
  name: string;
  amount: number;
  currency: string;
  netAmount?: number;
  riderCategory?: { name: string; isDefault: boolean };
  media?: { name?: string; type: string };
  saleUrls?: string[];
  travelClass?: string;
  vatRate?: number;
}

export interface TripFare extends ContributingRecord {
  results?: Array<{
    fromLegId?: string;
    products: FareProduct[];
    toLegId?: string;
  }>;
  source?: string;
  transfers: Array<{
    rule?: string;
    transferProducts?: FareProduct[];
    legProducts: FareProduct[][][];
  }>;
}

/**
 * Vehicle-rental (GBFS bike/scooter/car-share) details for a rental leg,
 * derived from the MOTIS `Rental` object. Present only on `RENTAL` legs.
 */
export interface TransitRentalInfo extends ContributingRecord {
  systemId: string;
  systemName?: string;
  /** Provider display name (falls back to systemName). */
  providerName?: string;
  /** Brand colour (hex, without a leading `#`, matching route/leg colours). */
  color?: string;
  /** GBFS form factor, e.g. "BICYCLE", "SCOOTER_STANDING", "CAR". */
  formFactor?: string;
  propulsionType?: string;
  providerId?: string;
  providerGroupId?: string;
  /** Where the rental must be returned; absent means MOTIS did not report it. */
  returnConstraint?: "NONE" | "ANY_STATION" | "ROUNDTRIP_STATION";
  fromStationName?: string;
  toStationName?: string;
  /** Best booking deep-link (web URI, falling back to the system URL). */
  bookingUrl?: string;
}

export interface TransitPlace extends ContributingRecord {
  name: string;
  lat: number;
  lng: number;
  stopId?: string;
  /** OSM floor/level. Absence is distinct from ground level (0). */
  level?: number;
  /** Current platform/track (realtime if available, else scheduled). */
  platformCode?: string;
  /** Short user-facing stop code from signage (GTFS `stop_code`). */
  stopCode?: string;
  /**
   * Scheduled platform/track from the static timetable. Kept distinct from
   * {@link platformCode} so a realtime platform change is derivable
   * (`platformCode !== scheduledPlatformCode`).
   */
  scheduledPlatformCode?: string;
}

export interface TransitStep extends ContributingRecord {
  /** Localized instruction supplied by a repaired ground walking route. */
  instructionText?: string;
  /** Stable MOTIS direction code; presentation layers localize it. */
  instruction: string;
  streetName?: string;
  coordinates?: [number, number][];
  fromLevel?: number;
  toLevel?: number;
  distanceMeters: number;
  durationSeconds?: number;
  stairs?: boolean;
  elevator?: boolean;
  accessibility?: "accessible" | "restricted" | "unknown";
  accessRestriction?: string;
  ascentMeters?: number;
  descentMeters?: number;
}

/**
 * On-demand / flexible transport metadata for a leg whose MOTIS mode is
 * `ODM`, `RIDE_SHARING` or `FLEX`. These services usually require advance
 * booking, so the UI surfaces a booking link and pickup window.
 */
export interface TransitFlexInfo extends ContributingRecord {
  kind: "odm" | "ride_sharing" | "flex";
  /** Booking deep-link (route or agency URL from the feed), when available. */
  bookingUrl?: string;
  /** Flex service area / location-group name (FLEX only). */
  areaName?: string;
  /** ISO start of the pickup/drop-off booking window (FLEX only). */
  pickupWindowStart?: string;
  /** ISO end of the pickup/drop-off booking window (FLEX only). */
  pickupWindowEnd?: string;
}

/** An alternative transit service, which can use a different route. */
export interface TransitLegAlternative extends ContributingRecord {
  /** Seconds to reach this departure from the start of the transfer, when known. */
  accessSeconds?: number;
  /** Validated inclusive parent-leg replacement span, present only with legs. */
  replaces?: { fromLegIndex: number; toLegIndex: number };
  legs?: Array<Omit<TripLeg, "alternatives">>;
  regionalOnly?: boolean;
  startTime: string;
  endTime: string;
  /** Prefixed trip id of the alternative's transit leg, when available. */
  tripId?: string;
  routeShortName?: string;
}

export interface TripLeg extends ContributingRecord {
  fieldContributors?: FieldContributors;
  mode: TransportMode;
  startTime: string;
  endTime: string;
  /**
   * Scheduled leg departure/arrival from the static timetable (MOTIS
   * `scheduledStartTime`/`scheduledEndTime`). Kept alongside the realtime
   * {@link startTime}/{@link endTime} so per-leg delay is derivable without a
   * separate trip fetch. Transit legs only.
   */
  scheduledStartTime?: string;
  scheduledEndTime?: string;
  from: TransitPlace;
  to: TransitPlace;
  route?: Pick<
    TransitRoute,
    "shortName" | "longName" | "color" | "textColor" | "contributors" | "fieldContributors"
  >;
  /**
   * Destination sign shown on the vehicle (MOTIS `Leg.headsign`), e.g. the
   * "towards …" text riders match against at the platform. Transit legs only.
   */
  headsign?: string;
  /** Vehicle category, e.g. "ICE", "RE", "S" (MOTIS `Leg.category`). */
  category?: string;
  /** Trip/train number, e.g. "597" (MOTIS `Leg.tripShortName`). */
  tripShortName?: string;
  /** Operating agency/operator display name (MOTIS `Leg.agencyName`). */
  operatorName?: string;
  geometry: GeoJSONLineString;
  distanceMeters?: number;
  durationSeconds?: number;
  /** Whether MOTIS had realtime data for this leg. */
  realtime?: boolean;
  cancelled?: boolean;
  interlineWithPrevious?: boolean;
  bikesAllowed?: boolean;
  /** Absence means MOTIS did not report the restriction. */
  wheelchairAccessible?: boolean;
  steps?: TransitStep[];
  ascentMeters?: number;
  descentMeters?: number;
  /** Prefixed trip ID (e.g. "db:1234567"). Present on transit legs. Enables live trip tracking. */
  tripId?: string;
  /** Prefixed route ID (e.g. "db:line-123"). Enables route alerts and live vehicle display. */
  routeId?: string;
  /** Number of intermediate stops between from and to (excluding endpoints). @internal sent by backend. */
  _intermediateStopCount?: number;
  /** Richer OJP/SIRI service metadata for the transit vehicle operating this leg. */
  serviceInfo?: TransitServiceInfo;
  /** Additional modeling for transfer/continuous/intermodal legs. */
  intermodal?: TransitIntermodalLeg;
  fareTransferIndex?: number;
  effectiveFareLegIndex?: number;
  /** GBFS vehicle-rental details, present on bike/scooter/car-share (`RENTAL`) legs. */
  rental?: TransitRentalInfo;
  /** On-demand / flexible transport details, present on ODM/RIDE_SHARING/FLEX legs. */
  flex?: TransitFlexInfo;
  /**
   * Alternative departures that could replace this transit leg (earlier/later
   * services on the same or comparable routes), from MOTIS leg alternatives.
   * Present only on transit legs when alternatives were requested.
   */
  alternatives?: TransitLegAlternative[];
  /** Occupancy level for this transit leg (e.g. from RIS::Transports or FPTF). */
  occupancy?: OccupancyLevel;
  formation?: TransitFormationReference[];
  boardNameSuffix?: string;
  alightNameSuffix?: string;
  /**
   * Service alerts/disruptions affecting this leg or its board/alight stops
   * (from MOTIS `Leg.alerts` + endpoint `Place.alerts`). Surfaced during
   * navigation so a cancellation or disruption on the ridden line is visible.
   */
  alerts?: ServiceAlert[];
  /**
   * Per-leg attribution: which upstream feeds contributed this specific leg.
   * Typically a subset of the envelope-level attributions; the orchestrator
   * fans it out so the UI can render per-leg credits inline. Optional —
   * providers that cannot compute it (single-feed planners) emit nothing.
   */
  attributions?: Attribution[];
}

export interface TripItinerary extends ContributingRecord {
  /** Regional/local service alternative, not a ticket-validity claim. */
  regionalOnly?: boolean;
  id?: string;
  source?: string;
  instance?: string;
  datasetEpoch?: string;
  duration: number;
  startTime: string;
  endTime: string;
  transfers: number;
  walkDistance: number;
  distanceMeters?: number;
  /** Estimated CO2 emissions for the itinerary in grams, when the provider supplies it. */
  co2Grams?: number;
  ascentMeters?: number;
  descentMeters?: number;
  /** Hard requirements contradicted by provider output. */
  invalidRequirements?: string[];
  /** Opaque OpenMapX handle; never a raw MOTIS itinerary reference. */
  refreshToken?: string;
  refreshedAt?: string;
  plannedAt?: string;
  legs: TripLeg[];
  fare?: TripFare;
}

/** Exact provider trip identity; never contains display data from a sharing app. */
export interface TransitTripReference {
  datasetEpoch?: string;
  legs: Array<{
    tripId: string;
    fromStopId: string;
    toStopId: string;
    scheduledDeparture: string;
    scheduledArrival: string;
  }>;
}

export interface TransitTripResolveRequest {
  reference: TransitTripReference;
  modes?: string[];
  wheelchairRequired?: boolean;
  requireBikeTransport?: boolean;
  bikeHillPreference?: "default" | "avoid" | "strongly-avoid";
}

export interface TripPlan extends ContributingRecord {
  from: { name: string; lat: number; lng: number };
  to: { name: string; lat: number; lng: number };
  itineraries: TripItinerary[];
  provider?: string;
  source?: string;
  instance?: string;
  datasetEpoch?: string;
  /** Provider-native cursors are internal and must be replaced by signed API tokens. */
  previousPageCursor?: string;
  nextPageCursor?: string;
  previousPageToken?: string;
  nextPageToken?: string;
}

export type AlertSeverity = "info" | "warning" | "severe" | "critical";

export interface ServiceAlert extends ContributingRecord {
  id: string;
  providers: string[];
  severity: AlertSeverity;
  effect?: string;
  /** Disruption cause (e.g. MAINTENANCE, ACCIDENT), when the feed provides it. */
  cause?: string;
  title: string;
  description?: string;
  /** Text-to-speech-optimized header/description for voice guidance. */
  ttsTitle?: string;
  ttsDescription?: string;
  /** Operator's disruption page for "more info". */
  url?: string;
  imageUrl?: string;
  affectedRouteIds: string[];
  affectedStopIds: string[];
  /** Omitted bounds mean the period has no start/end limit. */
  activePeriods: { start?: string; end?: string }[];
}

export interface VehiclePosition extends ContributingRecord {
  id: string;
  provider: string;
  tripId?: string;
  routeId?: string;
  lat: number;
  lng: number;
  bearing?: number;
  speed?: number;
  /** Vehicle's transport mode, for map icon/colour. */
  mode?: TransportMode;
  label?: string;
  currentStopId?: string;
  currentStopSequence?: number;
  updatedAt: string;
}

export type LiveTransitPositionKind = "observed" | "interpolated";

/** A map-ready vehicle position produced by a realtime integration. */
/**
 * A scheduled journey named the same way by every source that knows it: a
 * NeTEx ServiceJourney id and, when known, its operating day (`YYYY-MM-DD`).
 * Sources prefix their own `tripId`s, so this is what recognizes one trip
 * reported by two sources.
 */
export interface ScheduledJourneyRef {
  id: string;
  operatingDay?: string;
}

export interface LiveTransitVehicle extends VehiclePosition {
  /** Captured ownership of independently supplied vehicle display fields. */
  fieldContributors?: FieldContributors;
  /** Manifest data-source id used for attribution and source filtering. */
  sourceId: string;
  mode: TransportMode;
  displayLabel: string;
  secondaryLabel?: string;
  codespaceId?: string;
  /** Whether the coordinate is a feed observation or a schedule-derived estimate. */
  positionKind: LiveTransitPositionKind;
  /** The scheduled journey this vehicle runs, when the source can name it source-independently. */
  scheduledJourney?: ScheduledJourneyRef;
  /**
   * The public train number of a German rail run (`204` for ICE 204,
   * `25055` for RB10 (25055)), when the source states one. Each run has its
   * own number within the network for the operating day, so the same number
   * reported by two sources close together is one train.
   */
  trainNumber?: string;
}

export interface RouteLive extends ContributingRecord {
  vehicles: VehiclePosition[];
  alerts: ServiceAlert[];
}

/**
 * An accessibility-annotated transfer option between two stops, from the MOTIS
 * `transfers` endpoint. Durations are in minutes; absence means no path was
 * found for that profile (e.g. no `wheelchairMinutes` = no step-free route).
 */
export interface StopTransfer extends ContributingRecord {
  toStopId: string;
  toName: string;
  /** Walking transfer time for the foot profile. */
  footMinutes?: number;
  /** Transfer time for the wheelchair profile; absent = no step-free path. */
  wheelchairMinutes?: number;
  /** Whether the step-free path relies on an elevator. */
  wheelchairUsesElevator?: boolean;
}

/** Source-scoped passenger platform for one arrival or departure event. */
export interface TransitPlatformEvidence {
  code: string;
  scheduledCode?: string;
  kind: "schedule" | "correction" | "realtime";
  sourceId: string;
  recordedAt?: string;
  fetchedAt?: string;
}

export interface JourneyPlatformUpdate {
  stopIndex: number;
  arrivalPlatform?: TransitPlatformEvidence;
  departurePlatform?: TransitPlatformEvidence;
}

export interface VehicleJourneyStop extends ContributingRecord {
  fieldContributors?: FieldContributors;
  stopId: string;
  name: string;
  /**
   * Absent when the provider could not place the stop. The stop stays in the
   * journey's stop list; only drawing and distance skip it.
   */
  lat?: number;
  lng?: number;
  platform?: string;
  arrivalPlatform?: TransitPlatformEvidence;
  departurePlatform?: TransitPlatformEvidence;
  /** Diagnostic only: the adapter withheld an exact known-bad static source code. */
  platformQuarantined?: boolean;
  /** Scheduled platform/track; distinct from {@link platform} to flag changes. */
  scheduledPlatform?: string;
  scheduledArrival?: string;
  scheduledDeparture?: string;
  expectedArrival?: string;
  expectedDeparture?: string;
  delaySeconds?: number;
  canceled?: boolean;
  departed?: boolean;
  /** Disruptions affecting this specific stop (e.g. lift out of service). */
  alerts?: ServiceAlert[];
}

export interface VehicleJourney extends ContributingRecord {
  id: string;
  name: string;
  provider: string;
  /** Present only when the provider can bind a complete single train to its service day. */
  identity?: {
    serviceDate: string;
    trainNumber: string;
    lineName: string;
    routeId: string;
    feedTag: string;
  };
  occupancy?: OccupancyLevel;
  formation?: TransitFormationReference[];
  formationDetails?: TransitFormationDetail;
  remarks?: TripRemark[];
  serviceInfo?: TransitServiceInfo;
  stops: VehicleJourneyStop[];
}

export interface Facility extends ContributingRecord {
  id: string;
  stopId: string;
  name: string;
  type: "elevator" | "escalator" | "bike_storage" | "parking" | "other";
  isAccessible: boolean;
  provider: string;
}

/** One stop of a route's ordered stop list. */
export interface RouteStop extends ContributingRecord {
  id: string;
  name: string;
  /** Absent when the source cannot place the stop: it stays in the list but is not drawn. */
  lat?: number;
  lng?: number;
  platformCode?: string;
  /** Position in the list, counting from 1 without gaps. */
  sequence: number;
}

export interface TransitStopAreaSummary extends ContributingRecord {
  id: string;
  name: string;
  lat: number;
  lng: number;
  modes: TransportMode[];
  level: "parent_stop" | "child_stop" | "platform";
  stopType?: string;
  weighting?: string;
  parentStopId?: string;
}

export interface TransitPlatformDetail extends ContributingRecord {
  id: string;
  name: string;
  lat: number;
  lng: number;
  modes: TransportMode[];
  parentStopId: string;
  publicCode?: string;
  privateCode?: string;
  bearing?: number;
  boardingPositions?: string[];
  accessibilityLabels?: string[];
  amenityLabels?: string[];
}

export interface TransitAccessibilityItem extends ContributingRecord {
  id: string;
  category: "step_free" | "wheelchair" | "elevator" | "escalator" | "visual" | "audible" | "other";
  label: string;
  available: boolean;
}

export interface TransitAmenityItem extends ContributingRecord {
  id: string;
  category: "waiting_room" | "ticketing" | "toilets" | "bike_storage" | "parking" | "other";
  label: string;
  count?: number;
}

export interface TransitStopParking extends ContributingRecord {
  id: string;
  name: string;
  lat: number;
  lng: number;
  kind: "bike_parking" | "parking" | "park_and_ride" | "other";
  vehicleTypes: string[];
  capacity?: number;
  freeSpaces?: number;
  hasRealtimeData?: boolean;
}

export type TransitInterchangeComplexity =
  "simple_stop" | "interchange" | "regional_hub" | "major_interchange";

export interface TransitStationIntelligence extends ContributingRecord {
  complexity: TransitInterchangeComplexity;
  modeCount: number;
  hasParking: boolean;
  hasRealtimeParking: boolean;
}

export interface TransitFareZoneSummary extends ContributingRecord {
  id: string;
  name: string;
  authorityId?: string;
  authorityName?: string;
  privateCode?: string;
  hasGeometry?: boolean;
  isDeprecatedTariffZone?: boolean;
}

export interface TransitTopographicPlaceSummary extends ContributingRecord {
  id: string;
  name: string;
  placeType?: string;
  parentTopographicPlaceId?: string;
}

export interface TransitStopInfrastructureFact extends ContributingRecord {
  label: string;
  value: string;
}

export interface TransitGeoJsonPolygon extends ContributingRecord {
  type: "Polygon";
  coordinates: [number, number][][];
}

export interface TransitGeoJsonMultiPolygon extends ContributingRecord {
  type: "MultiPolygon";
  coordinates: [number, number][][][];
}

export interface TransitStopInfrastructureGeometry extends ContributingRecord {
  stopArea?: TransitGeoJsonPolygon | TransitGeoJsonMultiPolygon;
  fareZones?: Array<{
    contributors?: readonly Attribution[];
    fareZoneId: string;
    geometry: TransitGeoJsonPolygon | TransitGeoJsonMultiPolygon;
  }>;
}

export interface TransitStopInfrastructure extends ContributingRecord {
  stopId: string;
  provider: string;
  /** Legacy native upstream stop reference; use contributors for supplier identity. */
  sourceId: string;
  displayName: string;
  focusLevel: "parent_stop" | "child_stop" | "platform";
  requestedStop: TransitStopAreaSummary;
  canonicalStop: TransitStopAreaSummary;
  parentStop?: TransitStopAreaSummary;
  siblingStops: TransitStopAreaSummary[];
  childStops: TransitStopAreaSummary[];
  platforms: TransitPlatformDetail[];
  accessibility: TransitAccessibilityItem[];
  amenities: TransitAmenityItem[];
  parking: TransitStopParking[];
  fareZones: TransitFareZoneSummary[];
  topographicPlace?: TransitTopographicPlaceSummary;
  stationIntelligence?: TransitStationIntelligence;
  facts: TransitStopInfrastructureFact[];
  geometry?: TransitStopInfrastructureGeometry;
}

/**
 * A geometry plus the distance around it that still counts as inside. Kept
 * unbuffered so containment stays exact and cheap, and so a navigation engine
 * can widen it by the current GPS accuracy. Coordinates are `[lng, lat]`; a
 * polygon is its outer ring.
 */
export type TransitStopAreaShape =
  | { type: "point"; coordinates: [number, number]; bufferMeters: number }
  | { type: "line"; coordinates: [number, number][]; bufferMeters: number }
  | { type: "polygon"; coordinates: [number, number][]; bufferMeters: number };

/**
 * Where a stop physically is, for deciding that a rider has reached it: the
 * platform or quay a leg boards or alights at, and the whole stop place around
 * it. Either list may be empty when the source knows only the other.
 */
export interface TransitStopArea extends ContributingRecord {
  stopId: string;
  platform: TransitStopAreaShape[];
  station: TransitStopAreaShape[];
  /** `osm` when OpenStreetMap described it; `feed` when only the timetable's stop grouping did. */
  source: "osm" | "feed";
}

/** A transit route merged across multiple providers. */
export interface MergedRoute extends TransitRoute {
  providers: string[];
  /**
   * Human-readable names for {@link providers}, resolved from each provider's
   * attribution (e.g. "ms" → "MOTIS (self-hosted)"). Provider ids and attribution
   * sourceIds live in different namespaces, so the UI cannot derive these itself.
   */
  providerNames?: string[];
  /** Suggested stop ID to resolve route stop sequences for providers lacking route-stops APIs. */
  hintStopId?: string;
}

/**
 * A stop's departures or arrivals, with the time their realtime data was last
 * updated upstream when the source states one (see `Freshness.dataAsOf`).
 */
export interface DepartureBoard {
  departures: Departure[];
  dataAsOf?: string;
}

/** A departure merged across multiple providers/stops. */
export interface MergedDeparture extends Departure {
  providers: string[];
  /** All non-empty trip IDs collected from all providers (for fallback trip lookups). */
  tripIds?: string[];
  /**
   * True when the place's departures come from differently named stops and
   * this one's stop is not the place's main stop, so riders need its name.
   */
  atOtherStop?: boolean;
}
