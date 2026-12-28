import {
  type BBox,
  fptfLineName,
  mapProducts,
  normalizeFptfDeparture,
  productToMode,
  USER_AGENT,
} from "@openmapx/core";
import { type LatLng, latLngOrNull } from "@openmapx/core/coordinates";
import {
  ProviderInputError,
  ProviderTimeoutError,
  parseProviderPayload,
  parseProviderRecords,
} from "@openmapx/integration-framework";
import { elapsedSecondsBetween } from "@openmapx/mobility-core/duration";
import { upstreamDataAsOf } from "@openmapx/mobility-core/freshness";
import { hexColorDigits } from "@openmapx/mobility-core/hex-color";
import type {
  Departure,
  GeoJSONLineString,
  ServiceAlert,
  TransitStop,
  TransportMode,
  TripItinerary,
  TripLeg,
  TripRemark,
  VehicleJourney,
  VehicleJourneyStop,
  VehiclePosition,
} from "@openmapx/mobility-core/transit";
import { createClient, type HafasClient, type HafasProfile } from "hafas-client";
import { z } from "zod";
import type { ProtocolAdapter } from "./adapter-types";
import type { RegistryEntry } from "./registry-types";
import { registryEndpointIsUsable } from "./validate-endpoint";

const TIMEOUT_MS = 8_000;

interface FptfCoordinates {
  latitude?: number | null;
  longitude?: number | null;
}

interface FptfPlace {
  type?: string;
  id?: string | null;
  name?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  location?: FptfCoordinates | null;
}

interface FptfLine {
  id?: string | null;
  fahrtNr?: string | null;
  name?: string | null;
  product?: string | null;
  productName?: string | null;
  color?: { bg?: string | null } | null;
}

interface FptfRemark {
  id?: string | null;
  type?: string | null;
  summary?: string | null;
  text?: string | null;
  priority?: number | null;
  affectedLines?: FptfLine[] | null;
  validFrom?: string | null;
  validUntil?: string | null;
}

interface FptfRemarksResponse {
  remarks?: FptfRemark[] | null;
}

interface FptfStopover {
  stop?: FptfPlace | null;
  platform?: string | null;
  plannedPlatform?: string | null;
  arrival?: string | null;
  plannedArrival?: string | null;
  departure?: string | null;
  plannedDeparture?: string | null;
  arrivalDelay?: number | null;
  departureDelay?: number | null;
  cancelled?: boolean | null;
}

interface FptfTrip {
  id?: string | null;
  direction?: string | null;
  line?: FptfLine | null;
  stopovers?: FptfStopover[] | null;
  remarks?: FptfRemark[] | null;
}

interface FptfTripResponse {
  trip?: FptfTrip | null;
}

interface FptfPolylineFeature {
  geometry?: {
    type?: string;
    coordinates?: unknown;
  } | null;
}

interface FptfLeg {
  origin?: FptfPlace | null;
  destination?: FptfPlace | null;
  departure?: string | null;
  departureDelay?: number | null;
  plannedDeparture?: string | null;
  arrival?: string | null;
  arrivalDelay?: number | null;
  plannedArrival?: string | null;
  line?: FptfLine | null;
  walking?: boolean | null;
  transfer?: boolean;
  checkin?: boolean;
  distance?: number | null;
  tripId?: string | null;
  stopovers?: FptfStopover[] | null;
  polyline?: { features?: FptfPolylineFeature[] | null } | null;
}

interface FptfJourney {
  legs?: FptfLeg[] | null;
}

interface FptfJourneysResponse {
  journeys?: FptfJourney[] | null;
}

interface FptfMovement {
  tripId?: string | null;
  trip?: string | null;
  direction?: string | null;
  line?: FptfLine | null;
  location?: FptfCoordinates | null;
  nextStopovers?: Array<{ stop?: FptfPlace | null }> | null;
}

interface FptfRadarResponse {
  movements?: FptfMovement[] | null;
}

// Profile building

interface TransportApiProduct {
  id: string;
  bitmasks: number[];
  name: string;
}

/** The products of the backend the Austrian regions share. */
const VAO_PRODUCTS: readonly TransportApiProduct[] = [
  { id: "trains", bitmasks: [1, 2], name: "Bahn & S-Bahn" },
  { id: "subway", bitmasks: [4], name: "U-Bahn" },
  { id: "tram", bitmasks: [16], name: "Straßenbahn" },
  { id: "long-distance-bus", bitmasks: [32], name: "Fernbus" },
  { id: "regional-bus", bitmasks: [64], name: "Regionalbus" },
  { id: "city-bus", bitmasks: [128], name: "Stadtbus" },
  { id: "aerial-lift", bitmasks: [256], name: "Seil-/Zahnradbahn" },
  { id: "ferry", bitmasks: [512], name: "Schiff" },
  { id: "on-call", bitmasks: [1024], name: "Anrufsammeltaxi" },
  { id: "other-bus", bitmasks: [2048], name: "sonstige Busse" },
];

/**
 * Products for the classes a catalogue entry leaves out or files under another
 * vehicle, read from the networks' own boards on 2026-12-24. hafas-client asks
 * only for the classes it is given, so one that is missing never shows:
 * Denmark's entry has no bus, metro or light rail. Each id has to be new to its
 * entry, and takes its classes from the entry's products.
 */
const PRODUCT_CORRECTIONS: Readonly<Record<string, readonly TransportApiProduct[]>> = {
  "at/oebb-hafas-mgate": [{ id: "other-bus", bitmasks: [1024], name: "Bus" }],
  "at/ooevv-hafas-mgate": VAO_PRODUCTS,
  "at/vor-hafas-mgate": VAO_PRODUCTS,
  "at/vvv-hafas-mgate": VAO_PRODUCTS,
  "de/invg-hafas-mgate": [
    { id: "regional-bus", bitmasks: [32], name: "Bus" },
    { id: "on-call", bitmasks: [512], name: "Flexi" },
  ],
  "de/nvv-hafas-mgate": [{ id: "regional-train", bitmasks: [4], name: "Regionalzug" }],
  "de/saarvv-hafas-mgate": [
    { id: "regional-bus", bitmasks: [128, 1024], name: "Bus" },
    { id: "long-distance-bus", bitmasks: [4], name: "Fernbus" },
    { id: "stadtbahn", bitmasks: [64], name: "Saarbahn" },
  ],
  "dk/rejseplanen-hafas-mgate": [
    { id: "bus", bitmasks: [32, 64, 128, 256], name: "Bus" },
    { id: "ferry", bitmasks: [512], name: "Færge" },
    { id: "metro", bitmasks: [1024], name: "Metro" },
    { id: "tram", bitmasks: [2048], name: "Letbane" },
  ],
};

/** The entry's products with {@link PRODUCT_CORRECTIONS} applied. */
function correctedProducts(entry: RegistryEntry): TransportApiProduct[] {
  const listed = (entry.options.products ?? []) as TransportApiProduct[];
  const corrections = PRODUCT_CORRECTIONS[entry.id] ?? [];
  const corrected = new Set(corrections.flatMap((product) => product.bitmasks));
  return [
    ...listed
      .map((product) => ({
        ...product,
        bitmasks: product.bitmasks.filter((bitmask) => !corrected.has(bitmask)),
      }))
      .filter((product) => product.bitmasks.length > 0),
    ...corrections,
  ];
}

/** The FPTF mode hafas-client expects on a product, where it is not "train". */
const FPTF_MODES: Partial<Record<TransportMode, string>> = {
  bus: "bus",
  ferry: "watercraft",
  gondola: "gondola",
  cable_car: "gondola",
  other: "aircraft",
};

function buildProducts(rawProducts: TransportApiProduct[]): Array<{
  id: string;
  mode: string;
  bitmasks: number[];
  name: string;
  short: string;
  default: boolean;
}> {
  return rawProducts.map((p) => ({
    id: p.id,
    mode: FPTF_MODES[productToMode(p.id)] ?? "train",
    bitmasks: p.bitmasks,
    name: p.name,
    short: p.id.slice(0, 6),
    default: true,
  }));
}

/**
 * Entries whose server moved its gateway from the path the catalogue lists to
 * `/hamm/gate/`, on the same host. The old path answers "not found" or a
 * redirect. An entry the catalogue has corrected keeps its address. Checked
 * 2026-12-24.
 */
const MOVED_GATEWAY_ENTRIES: ReadonlySet<string> = new Set([
  "at/ooevv-hafas-mgate",
  "at/stv-hafas-mgate",
  "at/svv-hafas-mgate",
  "at/vkg-hafas-mgate",
  "at/vor-hafas-mgate",
  "at/vvv-hafas-mgate",
]);

/**
 * HAFAS protocol versions for catalogue entries that state none, where the
 * endpoint rejects hafas-client's request without one, for example with
 * "Invalid version" or the bare error "HAMM". They come from hafas-client's own
 * profile for the same network. That library has no profile for GVH or for
 * VVT's current endpoint, so these use a version its other profiles are written
 * for.
 */
const PROTOCOL_VERSION_FALLBACKS: Readonly<Record<string, string>> = {
  "at/vkg-hafas-mgate": "1.39",
  "at/vvt-hafas-mgate": "1.45",
  "de/avv-hafas-mgate": "1.26",
  "de/gvh-hafas-mgate": "1.45",
  "de/vos-hafas-mgate": "1.42",
  "us/bart-hafas-mgate": "1.40",
};

/**
 * Entries whose endpoint takes a stop id as it is. It answers the HAFAS
 * location id hafas-client builds from one ("A=1@L=…@") with an empty board.
 */
const PLAIN_STOP_ID_ENTRIES = new Set(["de/gvh-hafas-mgate"]);

function buildProfile(entry: RegistryEntry): HafasProfile {
  const opts = entry.options;
  const profile: HafasProfile = {};

  // Same third-party-catalog gate the fetcher applies; an unset endpoint makes
  // hafas-client fail fast rather than talk to an unvetted host.
  if (typeof opts.endpoint === "string" && opts.endpoint && registryEndpointIsUsable(opts)) {
    profile.endpoint = MOVED_GATEWAY_ENTRIES.has(entry.id)
      ? opts.endpoint.replace(/\/bin\/mgate\.exe$/, "/hamm/gate/")
      : opts.endpoint;
  }
  if (opts.auth) profile.auth = opts.auth;
  if (opts.client) profile.client = opts.client;
  // Some catalogue entries name the protocol version `version` rather than `ver`.
  const ver = opts.ver ?? opts.version ?? PROTOCOL_VERSION_FALLBACKS[entry.id];
  if (typeof ver === "string" && ver) profile.ver = ver;
  if (PLAIN_STOP_ID_ENTRIES.has(entry.id)) {
    profile.formatStation = (id: string) => ({ type: "S", lid: id });
  }
  if (opts.ext) profile.ext = opts.ext;
  if (opts.checksumSalt) profile.salt = opts.checksumSalt;
  if (opts.micMacSalt) profile.micMacSalt = opts.micMacSalt;

  if (entry.timezone) profile.timezone = entry.timezone;
  const [language] = entry.supportedLanguages;
  if (language) profile.defaultLanguage = language;
  profile.locale = language ? `${language}-${entry.id.replace(/\/.*/s, "").toUpperCase()}` : "en";

  const products = correctedProducts(entry);
  if (products.length > 0) profile.products = buildProducts(products);

  // Enable trip for journey planning and tripsByName for vehicle detail
  profile.trip = true;
  profile.radar = true;

  return profile;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProviderTimeoutError()), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

// Helpers: raw-ID extraction

function rawId(stopId: string, entry: RegistryEntry): string {
  return stopId.startsWith(entry.prefix) ? stopId.slice(entry.prefix.length) : stopId;
}

// Normalisation helpers

/** FPTF stop and station fields the adapter maps; a stop needs real coordinates. */
const fptfStopSchema = z.object({
  type: z.string().optional(),
  id: z.string().min(1),
  name: z.string().nullish(),
  location: z.object({
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
  }),
  products: z.record(z.string(), z.boolean()).nullish(),
});
type FptfStop = z.infer<typeof fptfStopSchema>;

const isoInstant = z.iso.datetime({ offset: true });

/**
 * A departure needs a planned or current time; the rest passes through to the
 * shared FPTF mapper, which reads optional line, platform and remark fields.
 */
const fptfDepartureSchema = z
  .looseObject({
    tripId: z.string().nullish(),
    plannedWhen: isoInstant.nullish(),
    when: isoInstant.nullish(),
    delay: z.number().finite().nullish(),
  })
  .refine((departure) => Boolean(departure.plannedWhen || departure.when), {
    message: "departure has no time",
    path: ["plannedWhen"],
  });
type FptfDepartureRecord = z.infer<typeof fptfDepartureSchema>;

const fptfBoardSchema = z.union([
  z.array(z.unknown()),
  z.object({ departures: z.array(z.unknown()) }).transform((board) => board.departures),
  z.object({ arrivals: z.array(z.unknown()) }).transform((board) => board.arrivals),
]);

function normalizeStop(s: FptfStop, entry: RegistryEntry): TransitStop {
  return {
    id: `${entry.prefix}${s.id}`,
    name: s.name ?? "Unknown",
    lat: s.location.latitude,
    lng: s.location.longitude,
    modes: mapProducts(s.products ?? undefined),
    provider: entry.slug,
  };
}

function parseStops(raw: unknown, entry: RegistryEntry, what: string): TransitStop[] {
  const results = parseProviderPayload(z.array(z.unknown()), raw, `HAFAS ${what}`);
  return parseProviderRecords(fptfStopSchema, results, `HAFAS ${what}`).map((s) =>
    normalizeStop(s, entry),
  );
}

/** Enough for the largest stations' hour, as a board cut short leaves out whole stops. */
const BOARD_LIMIT = 500;

/** The board of the asked time: an endpoint that ignores it (GVH) answers with the whole day. */
function parseBoard(raw: unknown, entry: RegistryEntry, until: number, what: string): Departure[] {
  const records = parseProviderPayload(fptfBoardSchema, raw, `HAFAS ${what}`);
  return parseProviderRecords(fptfDepartureSchema, records, `HAFAS ${what}`)
    .map((d) => normalizeDeparture(d, entry))
    .filter((departure) => Date.parse(departure.scheduledAt) <= until);
}

/** Keep the library's error code on the cause, where provider health reads it. */
function unavailable(what: string, error: unknown): Error {
  return new Error(`HAFAS ${what} unavailable`, { cause: error });
}

/**
 * A board is keyed by a stop id the caller supplied, so HAFAS's NOT_FOUND
 * (unknown stop) or INVALID_REQUEST (a malformed stop id, HAFAS `PARAMETER`)
 * there is bad caller input, not a provider failure.
 */
function boardUnavailable(error: unknown): Error {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === "NOT_FOUND" || code === "INVALID_REQUEST"
    ? new ProviderInputError("Unknown HAFAS stop identifier", { cause: error })
    : unavailable("timetable", error);
}

function mapRemark(r: FptfRemark): TripRemark {
  const text = (
    r.summary && r.text && r.text !== r.summary
      ? `${r.summary}: ${r.text}`
      : (r.summary ?? r.text ?? "")
  ).trim();
  return {
    text,
    type: r.type === "warning" ? "warning" : "info",
  };
}

function normalizeDeparture(d: FptfDepartureRecord, entry: RegistryEntry): Departure {
  return normalizeFptfDeparture(d, entry.prefix);
}

/** An FPTF location's coordinates, or null when it has none in range. */
function fptfPosition(
  location: { latitude?: unknown; longitude?: unknown } | null | undefined,
): LatLng | null {
  return latLngOrNull(location?.latitude, location?.longitude);
}

/**
 * The coordinates of a leg end. hafas-client nests a stop's or station's
 * coordinates under `location`; an address or POI is itself a `location` with
 * top-level coordinates.
 */
function fptfPlacePosition(place: FptfPlace | null | undefined): LatLng | null {
  return fptfPosition(place?.type === "location" ? place : place?.location);
}

/** The stop id of a leg end that is a stop or station; an address or POI has none. */
function fptfStopId(place: FptfPlace | null | undefined, prefix: string): string | undefined {
  return (place?.type === "stop" || place?.type === "station") && place.id
    ? `${prefix}${place.id}`
    : undefined;
}

function walkDurationSeconds(leg: FptfLeg): number | undefined {
  // hafas-client also marks transfers and check-ins as walking.
  if (leg.walking !== true || leg.transfer || leg.checkin) return undefined;
  // Each timestamp falls back to the schedule independently. A delay of zero
  // still means a prediction was supplied, unlike a missing delay.
  const liveDeparture = leg.plannedDeparture == null || Number.isFinite(leg.departureDelay);
  const liveArrival = leg.plannedArrival == null || Number.isFinite(leg.arrivalDelay);
  const live =
    liveDeparture && liveArrival ? elapsedSecondsBetween(leg.departure, leg.arrival) : undefined;
  return live ?? elapsedSecondsBetween(leg.plannedDeparture, leg.plannedArrival);
}

/** A trip leg, or null when either end has no coordinates to place it by. */
function legToTripLeg(leg: FptfLeg, entry: RegistryEntry): TripLeg | null {
  const line = leg.line ?? {};
  const isWalking = leg.walking === true || !line.id;
  // Walking legs must use the "walking" mode, not "bus"
  const mode: TransportMode = isWalking ? "walking" : productToMode(line.product ?? undefined);

  const origin = fptfPlacePosition(leg.origin);
  const destination = fptfPlacePosition(leg.destination);
  if (!origin || !destination) return null;
  const { lat: fromLat, lng: fromLng } = origin;
  const { lat: toLat, lng: toLng } = destination;

  // Use the GeoJSON polyline returned by hafas-client (when polylines: true)
  let geometry: GeoJSONLineString = {
    type: "LineString",
    coordinates: [
      [fromLng, fromLat],
      [toLng, toLat],
    ],
  };
  const polyFeature = leg.polyline?.features?.[0]?.geometry;
  if (polyFeature?.type === "LineString" && Array.isArray(polyFeature.coordinates)) {
    geometry = polyFeature as GeoJSONLineString;
  }

  const intermediateStops: number = Array.isArray(leg.stopovers)
    ? Math.max(0, leg.stopovers.length - 2) // stopovers includes origin + destination
    : 0;

  return {
    mode,
    startTime: leg.departure ?? leg.plannedDeparture ?? "",
    endTime: leg.arrival ?? leg.plannedArrival ?? "",
    durationSeconds: walkDurationSeconds(leg),
    from: {
      name: leg.origin?.name ?? "",
      lat: fromLat,
      lng: fromLng,
      stopId: fptfStopId(leg.origin, entry.prefix),
    },
    to: {
      name: leg.destination?.name ?? "",
      lat: toLat,
      lng: toLng,
      stopId: fptfStopId(leg.destination, entry.prefix),
    },
    route: isWalking
      ? undefined
      : {
          shortName: line.name ? fptfLineName(line).name : "",
          longName: line.productName ?? line.name ?? "",
          color: hexColorDigits(line.color?.bg),
        },
    geometry,
    tripId: !isWalking && leg.tripId ? `${entry.prefix}${leg.tripId}` : undefined,
    _intermediateStopCount: intermediateStops,
  };
}

// Adapter

/**
 * A HAFAS adapter that owns its library clients. Create one per setup
 * generation: a reload builds new clients from the new registry entries, and a
 * retired generation's clients go with it.
 */
export function createHafasMgateAdapter(): ProtocolAdapter {
  const clients = new WeakMap<RegistryEntry, HafasClient>();
  function getClient(entry: RegistryEntry): HafasClient {
    let client = clients.get(entry);
    if (!client) {
      client = createClient(buildProfile(entry), USER_AGENT);
      clients.set(entry, client);
    }
    return client;
  }

  return {
    async getStopsNearby(entry, lat, lng, radiusMeters) {
      let results: unknown;
      try {
        results = await withTimeout(
          getClient(entry).nearby(
            { type: "location", latitude: lat, longitude: lng },
            { results: 30, distance: Math.round(radiusMeters) },
          ),
          TIMEOUT_MS,
        );
      } catch (error) {
        // A failed lookup must not read as "no stops here".
        throw unavailable("nearby stops", error);
      }
      return parseStops(results, entry, "nearby stops");
    },

    async getStopById(entry, stopId) {
      try {
        const client = getClient(entry);
        const result = await withTimeout(client.stop(rawId(stopId, entry)), TIMEOUT_MS);
        if (!result) return null;
        return normalizeStop(parseProviderPayload(fptfStopSchema, result, "HAFAS stop"), entry);
      } catch {
        return null;
      }
    },

    async getDepartures(entry, stopId, minutes) {
      const until = Date.now() + minutes * 60_000;
      let result: unknown;
      try {
        result = await withTimeout(
          getClient(entry).departures(rawId(stopId, entry), {
            duration: minutes,
            results: BOARD_LIMIT,
            remarks: true,
          }),
          TIMEOUT_MS,
        );
      } catch (error) {
        // A failed board must not read as "no departures".
        throw boardUnavailable(error);
      }
      const departures = parseBoard(result, entry, until, "timetable");
      // HAFAS's planrtTS: the latest realtime update in this answer. A cached answer has none.
      const dataAsOf = upstreamDataAsOf(
        (result as { realtimeDataUpdatedAt?: number | null } | null)?.realtimeDataUpdatedAt,
      );
      return { departures, ...(dataAsOf ? { dataAsOf } : {}) };
    },

    async getArrivals(entry, stopId, minutes) {
      const until = Date.now() + minutes * 60_000;
      let result: unknown;
      try {
        result = await withTimeout(
          getClient(entry).arrivals(rawId(stopId, entry), {
            duration: minutes,
            results: BOARD_LIMIT,
            remarks: true,
          }),
          TIMEOUT_MS,
        );
      } catch (error) {
        // A failed board must not read as "no departures".
        throw boardUnavailable(error);
      }
      const departures = parseBoard(result, entry, until, "arrivals");
      const dataAsOf = upstreamDataAsOf(
        (result as { realtimeDataUpdatedAt?: number | null } | null)?.realtimeDataUpdatedAt,
      );
      return { departures, ...(dataAsOf ? { dataAsOf } : {}) };
    },

    async searchByName(entry, query, limit) {
      let results: unknown;
      try {
        results = await withTimeout(
          getClient(entry).locations(query, {
            results: limit,
            stops: true,
            addresses: false,
            poi: false,
          }),
          TIMEOUT_MS,
        );
      } catch (error) {
        // A failed search must not read as "no stop by that name".
        throw unavailable("stop search", error);
      }
      const locations = parseProviderPayload(z.array(z.unknown()), results, "HAFAS stop search");
      const stops = locations.filter(
        (location) =>
          typeof location === "object" &&
          location !== null &&
          "type" in location &&
          (location.type === "stop" || location.type === "station"),
      );
      return parseProviderRecords(fptfStopSchema, stops, "HAFAS stop search").map((s) =>
        normalizeStop(s, entry),
      );
    },

    async getAlerts(entry, params) {
      try {
        const client = getClient(entry);
        // client.remarks() fetches all regional service alerts known to the endpoint.
        // Not all HAFAS endpoints support this method — the catch handles that.
        const result = (await withTimeout(client.remarks(), TIMEOUT_MS)) as
          | FptfRemarksResponse
          | FptfRemark[]
          | null
          | undefined;
        const remarks: FptfRemark[] = Array.isArray(result) ? result : (result?.remarks ?? []);

        const filterRouteId = params?.routeId ? rawId(params.routeId, entry) : undefined;

        return remarks
          .filter((r) => {
            if (r.type !== "warning") return false;
            // If a routeId filter is requested, only include alerts affecting that line
            if (filterRouteId && Array.isArray(r.affectedLines) && r.affectedLines.length > 0) {
              return r.affectedLines.some(
                (l) => l.id === filterRouteId || l.fahrtNr === filterRouteId,
              );
            }
            return true;
          })
          .map(
            (r): ServiceAlert => ({
              // Prefer the server-assigned ID; fall back to a hash of the text
              id: r.id ?? `${entry.slug}:${(r.summary ?? r.text ?? "").slice(0, 40)}`,
              providers: [entry.slug],
              // HAFAS priority: lower number = higher priority. Treat priority < 50 as severe.
              severity: typeof r.priority === "number" && r.priority < 50 ? "severe" : "warning",
              title: r.summary ?? (r.text ?? "").slice(0, 120),
              description: r.text ?? undefined,
              affectedRouteIds: (r.affectedLines ?? [])
                .map((l) => {
                  const id = l.id ?? l.fahrtNr ?? "";
                  return id ? `${entry.prefix}${id}` : "";
                })
                .filter(Boolean),
              affectedStopIds: [],
              activePeriods: r.validFrom
                ? [{ start: r.validFrom, end: r.validUntil ?? undefined }]
                : [],
            }),
          );
      } catch {
        return [];
      }
    },

    async getTrip(entry, tripId): Promise<VehicleJourney | null> {
      try {
        const client = getClient(entry);
        const raw = rawId(tripId, entry);
        const data = (await withTimeout(
          client.trip(raw, { stopovers: true, remarks: true }),
          TIMEOUT_MS,
        )) as (FptfTripResponse & FptfTrip) | null | undefined;
        const trip: FptfTrip | null | undefined = data?.trip ?? data;
        if (!trip) return null;
        const stopovers = trip.stopovers ?? [];
        // A stop without coordinates keeps its place in the list, unplaced.
        const stops: VehicleJourneyStop[] = stopovers.map((s): VehicleJourneyStop => {
          const at = fptfPlacePosition(s.stop);
          return {
            stopId: `${entry.prefix}${s.stop?.id ?? ""}`,
            name: s.stop?.name ?? "",
            ...(at ? { lat: at.lat, lng: at.lng } : {}),
            platform: s.platform ?? s.plannedPlatform ?? undefined,
            scheduledPlatform: s.plannedPlatform ?? undefined,
            scheduledArrival: s.plannedArrival ?? undefined,
            scheduledDeparture: s.plannedDeparture ?? undefined,
            expectedArrival: s.arrival ?? undefined,
            expectedDeparture: s.departure ?? undefined,
            delaySeconds:
              typeof s.arrivalDelay === "number"
                ? s.arrivalDelay
                : typeof s.departureDelay === "number"
                  ? s.departureDelay
                  : undefined,
            canceled: s.cancelled ?? false,
            departed: s.departure != null && new Date(s.departure).getTime() < Date.now(),
          };
        });
        const remarks: TripRemark[] | undefined =
          Array.isArray(trip.remarks) && trip.remarks.length > 0
            ? trip.remarks.map(mapRemark).filter((r) => r.text.length > 0)
            : undefined;
        return {
          id: `${entry.prefix}${trip.id ?? raw}`,
          name:
            (trip.line?.name ? fptfLineName(trip.line).name : undefined) ?? trip.direction ?? "",
          provider: entry.slug,
          remarks: remarks?.length ? remarks : undefined,
          stops,
        };
      } catch {
        return null;
      }
    },

    async getVehicleRadar(entry, bbox) {
      try {
        const client = getClient(entry);
        const [west, south, east, north] = bbox as BBox;
        const rawRadarResult = await withTimeout(
          client.radar(
            { north, west, south, east },
            // duration:30 computes one position snapshot 30 s ahead; frames:1 keeps payload small
            { results: 256, duration: 30, frames: 1 },
          ),
          TIMEOUT_MS,
        );
        const result = rawRadarResult as FptfRadarResponse | null | undefined;
        const movements = result?.movements ?? [];
        return movements
          .filter(
            (m): m is FptfMovement & { location: { latitude: number; longitude: number } } =>
              m.location?.latitude != null && m.location?.longitude != null,
          )
          .map(
            (m, idx): VehiclePosition => ({
              id: `${entry.prefix}${m.tripId ?? m.trip ?? `r${idx}`}`,
              provider: entry.slug,
              tripId:
                m.tripId != null
                  ? `${entry.prefix}${m.tripId}`
                  : m.trip != null
                    ? `${entry.prefix}${m.trip}`
                    : undefined,
              routeId: m.line?.id ? `${entry.prefix}${m.line.id}` : undefined,
              lat: m.location.latitude,
              lng: m.location.longitude,
              // HAFAS does not return bearing or speed in the radar response
              label:
                (m.line?.name ? fptfLineName(m.line).name : undefined) ?? m.direction ?? undefined,
              currentStopId: m.nextStopovers?.[0]?.stop?.id
                ? `${entry.prefix}${m.nextStopovers[0].stop.id}`
                : undefined,
              updatedAt: new Date().toISOString(),
            }),
          );
      } catch {
        return [];
      }
    },

    async planJourney(entry, fromLat, fromLng, toLat, toLng, date, time, arriveBy, numItineraries) {
      try {
        const client = getClient(entry);
        const dt = new Date(`${date}T${time}Z`);
        const result = (await withTimeout(
          client.journeys(
            { type: "location", address: "Origin", latitude: fromLat, longitude: fromLng },
            { type: "location", address: "Destination", latitude: toLat, longitude: toLng },
            {
              ...(arriveBy ? { arrival: dt } : { departure: dt }),
              results: numItineraries ?? 3,
              stopovers: true,
              polylines: true,
              remarks: true,
            },
          ),
          TIMEOUT_MS,
        )) as FptfJourneysResponse | null | undefined;

        const journeys = result?.journeys ?? [];
        if (!journeys.length) return null;

        // A journey with a leg that cannot be placed is incomplete and left out.
        const itineraries: TripItinerary[] = journeys.flatMap((j): TripItinerary[] => {
          const rawLegs = j.legs ?? [];
          const mapped = rawLegs.map((l) => legToTripLeg(l, entry));
          if (mapped.length === 0 || mapped.some((leg): leg is null => leg === null)) {
            return [];
          }
          const legs = mapped as TripLeg[];
          const startTime = legs[0]?.startTime ?? "";
          const endTime = legs[legs.length - 1]?.endTime ?? "";
          const durationMs =
            startTime && endTime ? new Date(endTime).getTime() - new Date(startTime).getTime() : 0;
          const transfers = Math.max(0, legs.filter((l) => l.route !== undefined).length - 1);
          // Walk distance: use the distance field from raw legs
          const walkDistance = rawLegs
            .filter((l) => l.walking === true)
            .reduce((sum, l) => sum + (l.distance ?? 0), 0);
          return [
            {
              duration: Math.round(durationMs / 1000),
              startTime,
              endTime,
              transfers,
              walkDistance: Math.round(walkDistance),
              legs,
            },
          ];
        });
        if (itineraries.length === 0) return null;

        const firstLeg = itineraries[0]?.legs[0];
        const lastItinerary = itineraries[0];
        const lastLeg = lastItinerary?.legs[lastItinerary.legs.length - 1];

        return {
          from: {
            name: firstLeg?.from.name ?? "",
            lat: firstLeg?.from.lat ?? fromLat,
            lng: firstLeg?.from.lng ?? fromLng,
          },
          to: {
            name: lastLeg?.to.name ?? "",
            lat: lastLeg?.to.lat ?? toLat,
            lng: lastLeg?.to.lng ?? toLng,
          },
          itineraries,
        };
      } catch {
        return null;
      }
    },
  };
}
