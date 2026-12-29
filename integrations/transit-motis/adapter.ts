import { coreLog } from "@openmapx/core";
import { hexColorDigits } from "@openmapx/mobility-core/hex-color";
/**
 * Unified MOTIS adapter. All functions take a MotisInstance as first param,
 * replacing both the Transitous provider and the self-hosted MOTIS provider.
 */

import type {
  FareTransfer,
  Itinerary,
  Leg,
  Mode,
  FareProduct as MotisFareProduct,
  Place,
  Rental,
  RouteInfo,
  RoutePolyline,
  StopTime,
} from "@motis-project/motis-client";
import {
  geocode,
  refreshItinerary as motisRefreshItinerary,
  routes as motisRoutesApi,
  stops as motisStops,
  transfers as motisTransfers,
  trip as motisTrip,
  plan,
  routeDetails,
  stoptimes,
} from "@motis-project/motis-client";
import {
  type BBox,
  bboxAroundPoint,
  decodePolyline,
  timeZoneAt,
  zonedWallClockToInstant,
} from "@openmapx/core";
import { latLngOrNull } from "@openmapx/core/coordinates";
import { type LineName, splitLineName } from "@openmapx/mobility-core/line-name";
import { appliesBetween, mapMotisAlert } from "@openmapx/mobility-core/motis-alerts";
import type { MotisInstance } from "@openmapx/mobility-core/motis-client";
import { motisPlatform, motisTrack } from "@openmapx/mobility-core/motis-platform";
import { motisMode } from "@openmapx/mobility-core/motis-radar";
import type {
  Departure,
  FareProduct,
  GeoJSONLineString,
  ServiceAlert,
  StopTransfer,
  TransitFlexInfo,
  TransitLegAlternative,
  TransitRentalInfo,
  TransitRoute,
  TransitStop,
  TripFare,
  TripItinerary,
  TripLeg,
  TripPlan,
  VehicleJourney,
  VehicleJourneyStop,
} from "@openmapx/mobility-core/transit";
import { type AlternativeContext, alternativeReplacement } from "./alternative-itinerary.js";
import { delfiTripIdentity } from "./delfi-platforms.js";
import { motisLegMode, uniqueModes } from "./mode-map.js";
import {
  diversifyPlan,
  isRegional,
  isTransit as isTransitLeg,
  type PlanQuery,
} from "./plan-diversity.js";
import {
  decodeMotisLineReference,
  encodeMotisLineReference,
  encodeMotisRoutePatternId,
  validateMotisLineReferenceEpoch,
  validateMotisRoutePatternEpoch,
} from "./route-pattern-id.js";
import { streetSteps } from "./street-steps.js";

/**
 * The language asked for wherever a response is shown to people: boards, trips,
 * lines and their service alerts. A feed without English texts answers with its
 * own. By default MOTIS answers with a feed's first language, which is only
 * French for Belgian stations and only Japanese in Japan. Stop lookups keep that
 * default, because places are linked to stops by their local names.
 */
export const DISPLAY_LANGUAGE = ["en"];

/** Strip the instance prefix from a prefixed stop/trip ID. */
export function rawId(instance: MotisInstance, stopId: string): string {
  return stopId.startsWith(instance.prefix) ? stopId.slice(instance.prefix.length) : stopId;
}

/** True when a MOTIS place has coordinates in range, so it can be placed on the map. */
function isPlaceable(place: {
  lat?: unknown;
  lon?: unknown;
}): place is { lat: number; lon: number } {
  return latLngOrNull(place.lat, place.lon) !== null;
}

function legIsPlaceable(leg: Leg): boolean {
  return isPlaceable(leg.from) && isPlaceable(leg.to);
}

/** Convert a MOTIS Place to our TransitStop, or null when it has no coordinates. */
export function normalizeStop(instance: MotisInstance, place: Place): TransitStop | null {
  if (!isPlaceable(place)) return null;
  const stopCode = place.stopCode?.trim();
  return {
    id: `${instance.prefix}${place.stopId ?? ""}`,
    ...(stopCode ? { codes: [{ value: stopCode, namespace: "gtfs" as const }] } : {}),
    name: place.name ?? "Unknown",
    lat: place.lat,
    lng: place.lon,
    modes: uniqueModes(place.modes ?? []),
    platformCode: motisPlatform(place).platform,
    parentStationId: place.parentId ? `${instance.prefix}${place.parentId}` : undefined,
    provider: instance.provider,
  };
}

async function resolveRawStop(instance: MotisInstance, stopId: string): Promise<Place | null> {
  try {
    const { data } = await stoptimes({
      client: instance.client,
      query: { stopId: rawId(instance, stopId), n: 0, window: 0 },
    });
    return data?.place ?? null;
  } catch {
    return null;
  }
}

/**
 * Like `resolveRawStop`, but a failed request rejects instead of reading as an
 * unknown stop, for lookups whose empty answer must mean "none".
 */
async function requireRawStop(instance: MotisInstance, stopId: string): Promise<Place | null> {
  const response = await stoptimes({
    client: instance.client,
    query: { stopId: rawId(instance, stopId), n: 0, window: 0 },
  }).catch(() => null);
  if (!response || response.error || !response.data) {
    throw new Error("MOTIS stop lookup unavailable");
  }
  return response.data.place ?? null;
}

/** Fetch stops within a bounding box. */
export async function getStops(instance: MotisInstance, bbox: BBox): Promise<TransitStop[]> {
  const [west, south, east, north] = bbox;
  const { data } = await motisStops({
    client: instance.client,
    query: {
      min: `${south},${west}`,
      max: `${north},${east}`,
    },
  });
  if (!Array.isArray(data)) throw new Error("MOTIS stops unavailable");
  return data.flatMap((place) => normalizeStop(instance, place) ?? []);
}

/** Stops around a point, each station once: its timetable covers all of its platforms. */
export async function getStopsNearby(
  instance: MotisInstance,
  centerLat: number,
  centerLng: number,
  radiusMeters: number,
): Promise<TransitStop[]> {
  const { west, south, east, north } = bboxAroundPoint([centerLng, centerLat], radiusMeters);
  const stations = new Map<string, TransitStop>();
  for (const stop of await getStops(instance, [west, south, east, north])) {
    const { parentStationId: id, name, lat, lng, provider } = stop;
    if (!id) {
      stations.set(stop.id, stop);
      continue;
    }
    const modes = [...new Set([...(stations.get(id)?.modes ?? []), ...stop.modes])];
    stations.set(id, { id, name, lat, lng, modes, provider });
  }
  return [...stations.values()];
}

/**
 * Fetch the transit route network within a bounding box via the MOTIS
 * `map/routes` endpoint, reconstructing each route's geometry by merging the
 * segment polylines that reference it. Powers a color-coded line-network
 * overlay. `zoom` controls MOTIS's server-side filtering (low zoom = only
 * long-distance routes).
 */
type RouteMapResponse = {
  routes: RouteInfo[];
  polylines: RoutePolyline[];
  stops: Place[];
  zoomFiltered: boolean;
};

type DecodedPolylineCache = Array<[number, number][] | null | undefined>;

function coordinatesEqual(a: [number, number], b: [number, number]): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

function decodeRoutePolyline(
  polylines: RoutePolyline[],
  polylineIndex: number,
  cache?: DecodedPolylineCache,
): [number, number][] | null {
  if (cache && polylineIndex >= 0 && polylineIndex < cache.length) {
    const cached = cache[polylineIndex];
    if (cached !== undefined) return cached;
  }
  const polyline = polylines[polylineIndex];
  const points = polyline?.polyline?.points;
  let decoded: [number, number][] | null = null;
  if (points) {
    const coords = decodePolyline(points, polyline.polyline.precision ?? 6);
    if (coords.length >= 2) decoded = coords;
  }
  if (cache && polylineIndex >= 0 && polylineIndex < cache.length) {
    cache[polylineIndex] = decoded;
  }
  return decoded;
}

function orderedRouteLines(
  route: RouteInfo,
  polylines: RoutePolyline[],
  decodedPolylines?: DecodedPolylineCache,
): [number, number][][] {
  const lines: [number, number][][] = [];
  for (const segment of route.segments) {
    const decoded = decodeRoutePolyline(polylines, segment.polyline, decodedPolylines);
    if (!decoded) continue;
    const first = decoded[0];
    const last = decoded[decoded.length - 1];
    if (!first || !last) continue;
    const previous = lines[lines.length - 1];
    const previousEnd = previous ? previous[previous.length - 1] : undefined;
    if (previous && previousEnd && coordinatesEqual(previousEnd, first)) {
      for (let i = 1; i < decoded.length; i++) {
        const coord = decoded[i];
        if (coord) previous.push(decodedPolylines ? [coord[0], coord[1]] : coord);
      }
    } else if (previous && previousEnd && coordinatesEqual(previousEnd, last)) {
      // Shared polylines may be stored in the opposite traversal direction.
      for (let i = decoded.length - 2; i >= 0; i--) {
        const coord = decoded[i];
        if (coord) previous.push(decodedPolylines ? [coord[0], coord[1]] : coord);
      }
    } else if (decodedPolylines) {
      const copied = new Array<[number, number]>(decoded.length);
      for (let i = 0; i < decoded.length; i++) {
        const coord = decoded[i];
        if (coord) copied[i] = [coord[0], coord[1]];
      }
      lines.push(copied);
    } else {
      lines.push(decoded);
    }
  }
  return lines;
}

function mapMotisRouteInternal(
  response: RouteMapResponse,
  responseRouteIndex: number,
  activeEpoch: string,
  includeGeometry: boolean,
  decodedPolylines?: DecodedPolylineCache,
): TransitRoute | null {
  const route = response.routes[responseRouteIndex];
  if (!route) return null;
  const sourceRouteIds = route.transitRoutes.map((candidate) => candidate.id);
  const info = route.transitRoutes[0];
  const lines = includeGeometry
    ? orderedRouteLines(route, response.polylines, decodedPolylines)
    : [];
  return {
    id: encodeMotisRoutePatternId(activeEpoch, route.routeIdx, sourceRouteIds),
    shortName: info?.shortName ?? "",
    longName: info?.longName ?? "",
    mode: motisMode(route.mode),
    color: hexColorDigits(info?.color),
    textColor: hexColorDigits(info?.textColor),
    operatorName: "",
    geometry:
      lines.length === 1 && lines[0]
        ? { type: "LineString", coordinates: lines[0] }
        : lines.length > 1
          ? { type: "MultiLineString", coordinates: lines }
          : undefined,
  };
}

export function mapMotisRoute(
  response: RouteMapResponse,
  responseRouteIndex: number,
  activeEpoch: string,
  includeGeometry = true,
): TransitRoute | null {
  return mapMotisRouteInternal(response, responseRouteIndex, activeEpoch, includeGeometry);
}

export async function getRoutesInBbox(
  instance: MotisInstance,
  bbox: BBox,
  activeEpoch: string,
  zoom = 12,
): Promise<TransitRoute[]> {
  const [west, south, east, north] = bbox;
  const { data } = await motisRoutesApi({
    client: instance.client,
    query: {
      min: `${south},${west}`,
      max: `${north},${east}`,
      zoom,
      language: DISPLAY_LANGUAGE,
    },
  });
  if (!Array.isArray(data?.routes)) throw new Error("MOTIS routes unavailable");

  const decodedPolylines: DecodedPolylineCache = new Array(
    Array.isArray(data.polylines) ? data.polylines.length : 0,
  );
  const routes: TransitRoute[] = [];
  for (let routeIndex = 0; routeIndex < data.routes.length; routeIndex++) {
    // One oversized or malformed pattern must not blank the whole overlay.
    try {
      const mapped = mapMotisRouteInternal(data, routeIndex, activeEpoch, true, decodedPolylines);
      if (mapped !== null) routes.push(mapped);
    } catch (error) {
      coreLog.error("MOTIS bbox route mapping failed", { routeIndex, error });
    }
  }
  return routes;
}

/** Fetch a single stop by ID (using stoptimes with n=0). */
export async function getStopById(
  instance: MotisInstance,
  stopId: string,
): Promise<TransitStop | null> {
  const place = await resolveRawStop(instance, stopId);
  return place ? normalizeStop(instance, place) : null;
}

/** Enumerate actual platform/track child places for a stop area. */
export async function getStopPlatforms(
  instance: MotisInstance,
  stopId: string,
): Promise<TransitStop[]> {
  const requested = await resolveRawStop(instance, stopId);
  if (!requested?.stopId) return [];
  const rootId = requested.parentId ?? requested.stopId;
  const latDelta = 150 / 111_320;
  const lonDelta = latDelta / Math.max(Math.cos((requested.lat * Math.PI) / 180), 0.01);
  try {
    const { data } = await motisStops({
      client: instance.client,
      query: {
        min: `${requested.lat - latDelta},${requested.lon - lonDelta}`,
        max: `${requested.lat + latDelta},${requested.lon + lonDelta}`,
      },
    });
    if (!Array.isArray(data)) return [];
    const byId = new Map<string, TransitStop>();
    for (const place of data) {
      if (!place.stopId || place.parentId !== rootId) continue;
      const stop = normalizeStop(instance, place);
      if (stop) byId.set(place.stopId, stop);
    }
    if (requested.parentId === rootId && !byId.has(requested.stopId)) {
      const stop = normalizeStop(instance, requested);
      if (stop) byId.set(requested.stopId, stop);
    }
    return [...byId.values()];
  } catch {
    return [];
  }
}

/** Search stops by name using geocoding with STOP type filter. */
export async function searchByName(
  instance: MotisInstance,
  query: string,
  limit = 10,
): Promise<TransitStop[]> {
  // A failed search must not read as "no stop by that name"; callers decide how to degrade.
  try {
    const { data, error } = await geocode({
      client: instance.client,
      query: { text: query, type: ["STOP"] },
    });
    if (error || !Array.isArray(data)) throw new Error("MOTIS stop search unavailable");
    return data
      .filter(
        (match) =>
          (match.type === "STOP" || match.type === "PLACE") &&
          match.id != null &&
          isPlaceable(match),
      )
      .slice(0, limit)
      .map(
        (match): TransitStop => ({
          id: `${instance.prefix}${match.id}`,
          name: match.name ?? "Unknown",
          lat: match.lat,
          lng: match.lon,
          modes: [],
          provider: instance.provider,
        }),
      );
  } catch {
    throw new Error("MOTIS stop search unavailable");
  }
}

/** Codes some feeds give as the sign: "TAXE" for a stopping pattern, "XDB" or "0". */
const HEADSIGN_CODE = /^(?:[A-Z]{3,4}|\d+)$/;
/** What MOTIS shows as the name of a line without a short name: "95", "XR409000", "SZ 2968". */
const TRAIN_CODE = /^[A-Z]{0,2}(?: (\d+)|\d+)$/;

/**
 * The line riders know and the train number. MOTIS's `displayName` appends the
 * train number to regional lines ("RE1 (26826)") but is the only good name for
 * long-distance trains, whose route short name is a bare number ("ICE 203").
 * Where a feed only gives the line a long name, it is the train's number or an
 * internal code, and the long name is what riders know: "Elizabeth line", "S80".
 */
function motisLineName(service: {
  displayName?: string | null;
  routeShortName?: string | null;
  routeLongName?: string | null;
  tripShortName?: string | null;
}): LineName {
  const displayName = service.displayName ?? service.routeShortName ?? service.tripShortName ?? "";
  const longName = service.routeLongName?.trim();
  const code = service.routeShortName ? null : TRAIN_CODE.exec(displayName);
  if (code && longName) {
    const isLineCode = /^[A-Z]{1,2}\d{1,3}$/.test(longName);
    // "Beograd Centar - Bar" describes the route; riders know the train by its number.
    const isLineName = !code[1] && !/\s[-–]|[-–]\s/.test(longName);
    if (isLineCode && code[1]) return { name: longName, trainNumber: code[1] };
    if (isLineCode || isLineName) return { name: longName };
  }
  return splitLineName(displayName);
}

/**
 * The number riders find a train by, which on the RER has its mission in front
 * ("KADO28", as on the train itself). Other trip names are internal codes.
 */
function motisTrainNumber(service: {
  mode?: string;
  tripShortName?: string | null;
}): string | undefined {
  const number = service.tripShortName?.trim() ?? "";
  if (motisMode(service.mode) !== "rail") return undefined;
  if (!/^(?:[A-Z]{4}\d{2}|\d{1,8})$/.test(number)) return undefined;
  return number.replace(/^0+(?=\d)/, "");
}

/** Where a vehicle is heading: its sign, or its last stop when that is missing or a code. */
function motisHeadsign(service: { headsign?: string | null; tripTo?: Place }): string {
  const sign = service.headsign?.trim() ?? "";
  const terminus = service.tripTo?.name;
  if (!terminus) return sign;
  // "ASTI" and "SUSA" are places, which their last stop's name shows.
  const isCode = HEADSIGN_CODE.test(sign) && !terminus.toLowerCase().includes(sign.toLowerCase());
  return !sign || isCode ? terminus : sign;
}

/**
 * Compute a Departure from a MOTIS StopTime entry.
 * Handles both departures (arriveBy=false) and arrivals (arriveBy=true), whose
 * headsign names where the trip comes from.
 */
export function normalizeStoptime(
  instance: MotisInstance,
  st: StopTime,
  mode: "departure" | "arrival",
  provenance?: { datasetEpoch?: string; realtimeEnabled?: boolean },
): Departure {
  const place = st.place;

  const scheduledAt =
    mode === "departure"
      ? (place.scheduledDeparture ?? place.scheduledArrival ?? "")
      : (place.scheduledArrival ?? place.scheduledDeparture ?? "");

  const actualAt =
    mode === "departure"
      ? (place.departure ?? place.arrival ?? "")
      : (place.arrival ?? place.departure ?? "");

  // Only compute delay when realtime data is available
  let delaySeconds: number | undefined;
  let expectedAt: string | undefined;
  if (st.realTime === true && scheduledAt && actualAt && actualAt !== scheduledAt) {
    const diff = (new Date(actualAt).getTime() - new Date(scheduledAt).getTime()) / 1000;
    if (Number.isFinite(diff)) {
      delaySeconds = Math.round(diff);
      expectedAt = actualAt;
    }
  }

  const { platform, scheduledPlatform } = motisPlatform(place);
  const lineName = motisLineName(st);
  // GTFS-backed MOTIS can expose "RE9" as displayName and "010935" only
  // in tripShortName. Keep the operational number distinct from the line.
  const trainNumber = lineName.trainNumber ?? motisTrainNumber(st);

  return {
    tripId: st.tripId ? `${instance.prefix}${st.tripId}` : "",
    route: {
      // Without a dataset epoch (hosted Transitous, missing capability
      // snapshot) a provider-scoped sentinel keeps the reference typed and
      // non-empty; it can never match a real epoch, so resolution paths
      // still reject it cleanly.
      id: st.routeId
        ? encodeMotisLineReference(
            provenance?.datasetEpoch || `${instance.provider}-unversioned`,
            st.routeId,
          )
        : "",
      shortName: lineName.name,
      longName: st.routeLongName ?? "",
      mode: motisMode(st.mode),
      color: hexColorDigits(st.routeColor),
      textColor: hexColorDigits(st.routeTextColor),
    },
    headsign: mode === "arrival" ? (st.tripFrom?.name ?? "") : motisHeadsign(st),
    scheduledAt,
    expectedAt,
    delaySeconds,
    platform,
    scheduledPlatform,
    canceled: st.cancelled || st.tripCancelled || false,
    ...(trainNumber ? { serviceInfo: { trainNumber } } : {}),
    // A station's board includes its platforms' stop times, each naming its own stop.
    ...(place.stopId && place.name
      ? {
          stop: { id: `${instance.prefix}${place.stopId}`, name: place.name },
          stopPosition: { lat: place.lat, lng: place.lon },
        }
      : {}),
    provenance: {
      baselineSource: instance.provider === "ms" ? "transit-motis-local" : "transitous",
      instance: instance.provider,
      datasetEpoch: provenance?.datasetEpoch,
      realtimeCompleteness:
        st.realTime === true ? "merged" : st.realTime === false ? "none" : "unknown",
      observedAt: new Date().toISOString(),
    },
  };
}

function departureInstant(st: StopTime): number | null {
  // Civil-day membership is a static-schedule contract: a delayed 23:55
  // departure must stay on its scheduled day, not drift into the next one.
  const value = st.place.scheduledDeparture ?? st.place.departure;
  if (!value) return null;
  const instant = new Date(value).getTime();
  return Number.isFinite(instant) ? instant : null;
}

function nextCalendarDate(date: string): string | null {
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const instant = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (
    instant.getUTCFullYear() !== Number(match[1]) ||
    instant.getUTCMonth() + 1 !== Number(match[2]) ||
    instant.getUTCDate() !== Number(match[3])
  ) {
    return null;
  }
  instant.setUTCDate(instant.getUTCDate() + 1);
  return instant.toISOString().slice(0, 10);
}

/**
 * Departures whose absolute instants fall within the stop-local civil day
 * `[midnight(D), midnight(D+1))`. DST days may therefore span 23 or 25 hours.
 */
export async function getStopTimetable(
  instance: MotisInstance,
  stopId: string,
  date: string,
  activeEpoch: string,
): Promise<Departure[]> {
  const place = await resolveRawStop(instance, stopId);
  const nextDate = nextCalendarDate(date);
  if (!place || !nextDate) return [];
  const timeZone = place.tz ?? timeZoneAt(place.lat, place.lon);
  if (!timeZone) return [];
  const start = zonedWallClockToInstant(timeZone, `${date}T00:00`);
  const end = zonedWallClockToInstant(timeZone, `${nextDate}T00:00`);
  if (!start || !end || end.getTime() <= start.getTime()) return [];

  const accepted: Departure[] = [];
  const seen = new Set<string>();
  let pageCursor: string | undefined;
  // Hard page cap: a page full of undated (e.g. arrival-only) events neither
  // advances `accepted` nor trips the interval check, so without a cap the
  // cursor loop would keep requesting pages indefinitely.
  const maxPages = 10;
  let pages = 0;
  try {
    while (accepted.length < 300 && pages < maxPages) {
      pages++;
      const { data } = await stoptimes({
        client: instance.client,
        query: {
          stopId: rawId(instance, stopId),
          time: start.toISOString(),
          direction: "LATER",
          n: 200,
          language: DISPLAY_LANGUAGE,
          withAlerts: false,
          ...(pageCursor ? { pageCursor } : {}),
        },
      });
      if (!data?.stopTimes?.length) break;
      let outsideInterval = false;
      for (const stopTime of data.stopTimes) {
        const instant = departureInstant(stopTime);
        if (instant === null || instant < start.getTime()) continue;
        if (instant >= end.getTime()) {
          outsideInterval = true;
          break;
        }
        const key = [
          stopTime.tripId,
          stopTime.routeId,
          stopTime.place.stopId,
          stopTime.place.scheduledDeparture ?? stopTime.place.departure,
        ].join("\u0000");
        if (seen.has(key)) continue;
        seen.add(key);
        accepted.push(
          normalizeStoptime(instance, stopTime, "departure", { datasetEpoch: activeEpoch }),
        );
        if (accepted.length === 300) break;
      }
      if (outsideInterval || accepted.length === 300 || !data.nextPageCursor) break;
      if (data.nextPageCursor === pageCursor) break;
      pageCursor = data.nextPageCursor;
    }
    return accepted;
  } catch {
    return [];
  }
}

/**
 * MOTIS answers with every event in the window, or this many when there are
 * fewer. A larger number fills a station's board with hours of later departures.
 */
const QUIET_STOP_EVENTS = 20;

/** Fetch departures for a stop. */
export async function getDepartures(
  instance: MotisInstance,
  stopId: string,
  minutes: number,
  provenance?: { datasetEpoch?: string; realtimeEnabled?: boolean },
  time?: string,
): Promise<Departure[]> {
  const id = rawId(instance, stopId);
  try {
    const { data, error } = await stoptimes({
      client: instance.client,
      query: {
        stopId: id,
        time: time ?? new Date().toISOString(),
        n: QUIET_STOP_EVENTS,
        window: minutes * 60,
        arriveBy: false,
        direction: "LATER",
        language: DISPLAY_LANGUAGE,
        withAlerts: false,
      },
    });
    if (error || !Array.isArray(data?.stopTimes)) throw new Error("MOTIS timetable unavailable");
    return data.stopTimes.map((st) => normalizeStoptime(instance, st, "departure", provenance));
  } catch {
    throw new Error("MOTIS timetable unavailable");
  }
}

/** Fetch arrivals for a stop. */
export async function getArrivals(
  instance: MotisInstance,
  stopId: string,
  minutes: number,
  provenance?: { datasetEpoch?: string; realtimeEnabled?: boolean },
): Promise<Departure[]> {
  const id = rawId(instance, stopId);
  try {
    const { data, error } = await stoptimes({
      client: instance.client,
      query: {
        stopId: id,
        time: new Date().toISOString(),
        n: QUIET_STOP_EVENTS,
        window: minutes * 60,
        arriveBy: true,
        // With arriveBy, MOTIS searches EARLIER by default, which would list the
        // arrivals of the hour before `time` instead of the upcoming ones.
        direction: "LATER",
        language: DISPLAY_LANGUAGE,
        withAlerts: false,
      },
    });
    if (error || !Array.isArray(data?.stopTimes)) throw new Error("MOTIS timetable unavailable");
    return data.stopTimes.map((st) => normalizeStoptime(instance, st, "arrival", provenance));
  } catch {
    throw new Error("MOTIS timetable unavailable");
  }
}

/** Where an alert comes from, as {@link mapMotisAlert} takes it. */
function alertSource(instance: MotisInstance) {
  return {
    idPrefix: `${instance.prefix}alert:`,
    providers: [instance.provider === "ms" ? "transit-motis-local" : "transitous"],
  };
}

/** A stop shows the alerts of the day ahead. */
const STOP_ALERT_HORIZON_MS = 24 * 60 * 60_000;

/**
 * The alerts of the next departures at a stop. MOTIS lists none for the stop
 * itself, but repeats each at all the departures it concerns. They name no
 * line: a train that runs on as another line also brings the alerts of the line
 * it arrives as.
 */
export async function getStopAlerts(
  instance: MotisInstance,
  stopId: string,
): Promise<ServiceAlert[]> {
  const now = Date.now();
  let departures: StopTime[];
  try {
    const { data, error } = await stoptimes({
      client: instance.client,
      query: {
        stopId: rawId(instance, stopId),
        time: new Date(now).toISOString(),
        n: 60,
        window: 30 * 60,
        arriveBy: false,
        direction: "LATER",
        withAlerts: true,
        language: DISPLAY_LANGUAGE,
      },
    });
    if (error || !Array.isArray(data?.stopTimes)) throw new Error("MOTIS alerts unavailable");
    departures = data.stopTimes;
  } catch {
    throw new Error("MOTIS alerts unavailable");
  }

  const byId = new Map<string, ServiceAlert>();
  // An untitled note of a single departure is a remark on that train, and doesn't say on which.
  const remarks = new Set<string>();
  for (const { place } of departures) {
    for (const source of place.alerts ?? []) {
      const alert = mapMotisAlert(source, {
        ...alertSource(instance),
        affectedStopIds: place.stopId ? [`${instance.prefix}${place.stopId}`] : [],
      });
      if (!appliesBetween(alert, now, now + STOP_ALERT_HORIZON_MS)) continue;
      const known = byId.get(alert.id);
      if (!known) {
        byId.set(alert.id, alert);
        if (!source.headerText.trim() && alert.severity === "info") remarks.add(alert.id);
      } else {
        remarks.delete(alert.id);
        known.affectedStopIds = [...new Set([...known.affectedStopIds, ...alert.affectedStopIds])];
      }
    }
  }
  return [...byId.values()].filter(({ id }) => !remarks.has(id));
}

function stopMatchesRequested(place: Place | undefined, requestedIds: Set<string>): boolean {
  return (
    !!place &&
    ((!!place.stopId && requestedIds.has(place.stopId)) ||
      (!!place.parentId && requestedIds.has(place.parentId)))
  );
}

/** The grid zoom-11 route probes are snapped to, in micro-degrees (~1.1 km of latitude). */
const ROUTE_PROBE_CELL_MICRODEGREES = 10_000;
/**
 * The margin a probe keeps around every stop in its cell, in micro-degrees (~100 m):
 * wide enough that shape-derived segment boxes snapped a few metres off a stop still
 * overlap. The stop-id/parent match in getRoutesForStop is the false-positive guard.
 */
const ROUTE_PROBE_MARGIN_MICRODEGREES = 1_000;

type RouteProbe = { data?: RouteMapResponse; error?: unknown };

/** Route probes in flight per instance; an entry is removed as soon as it settles. */
const routeProbesInFlight = new WeakMap<MotisInstance, Map<string, Promise<RouteProbe>>>();

/**
 * The probe box for the grid cell holding a point: the cell plus the margin, so it
 * contains the point's own ±margin box. Edges are exact six-decimal strings.
 */
export function routeProbeBox(
  lat: number,
  lon: number,
): { cell: string; min: string; max: string } {
  const cellLat = Math.floor((lat * 1e6) / ROUTE_PROBE_CELL_MICRODEGREES);
  const cellLon = Math.floor((lon * 1e6) / ROUTE_PROBE_CELL_MICRODEGREES);
  const edge = (cellIndex: number, offset: number) =>
    ((cellIndex * ROUTE_PROBE_CELL_MICRODEGREES + offset) / 1e6).toFixed(6);
  const lo = -ROUTE_PROBE_MARGIN_MICRODEGREES;
  const hi = ROUTE_PROBE_CELL_MICRODEGREES + ROUTE_PROBE_MARGIN_MICRODEGREES;
  return {
    cell: `${cellLat}\u0000${cellLon}`,
    min: `${edge(cellLat, lo)},${edge(cellLon, lo)}`,
    max: `${edge(cellLat, hi)},${edge(cellLon, hi)}`,
  };
}

/**
 * One zoom-11 `map/routes` request per instance, dataset epoch and grid cell at a
 * time: a station's linked stops share it instead of each fetching a near-identical
 * multi-megabyte response. Failures are not remembered.
 */
function probeRoutesNear(
  instance: MotisInstance,
  lat: number,
  lon: number,
  activeEpoch: string,
): Promise<RouteProbe> {
  const box = routeProbeBox(lat, lon);
  const key = `${activeEpoch}\u0000${box.cell}`;
  let inFlight = routeProbesInFlight.get(instance);
  if (!inFlight) {
    inFlight = new Map();
    routeProbesInFlight.set(instance, inFlight);
  }
  const pending = inFlight.get(key);
  if (pending) return pending;
  const probes = inFlight;
  const probe = Promise.resolve(
    motisRoutesApi({
      client: instance.client,
      query: { min: box.min, max: box.max, zoom: 11, language: DISPLAY_LANGUAGE },
    }) as Promise<RouteProbe>,
  ).finally(() => {
    if (probes.get(key) === probe) probes.delete(key);
  });
  probes.set(key, probe);
  return probe;
}

/** Discover every compiled route pattern incident to a stop via a zoom-11 map query shared by the stops in its grid cell. */
export async function getRoutesForStop(
  instance: MotisInstance,
  stopId: string,
  activeEpoch: string,
): Promise<TransitRoute[]> {
  const requested = await requireRawStop(instance, stopId);
  if (!requested?.stopId) return [];
  const requestedIds = new Set(
    [requested.stopId, requested.parentId].filter((id): id is string => typeof id === "string"),
  );
  try {
    // Shared with the station's other stops in this grid cell; the cell's box contains
    // this stop's ±100 m box, and the stop-id/parent match below selects its routes.
    const { data, error } = await probeRoutesNear(
      instance,
      requested.lat,
      requested.lon,
      activeEpoch,
    );
    if (error || !data) throw new Error("MOTIS route lookup unavailable");
    if (!data.routes?.length) return [];
    if (data.zoomFiltered !== false) {
      throw new Error("MOTIS zoom-11 route response was unexpectedly filtered");
    }
    const matches: TransitRoute[] = [];
    data.routes.forEach((route, responseRouteIndex) => {
      const incident = route.segments.some(
        (segment) =>
          stopMatchesRequested(data.stops[segment.from], requestedIds) ||
          stopMatchesRequested(data.stops[segment.to], requestedIds),
      );
      if (!incident) return;
      const mapped = mapMotisRoute(data, responseRouteIndex, activeEpoch, false);
      if (mapped) matches.push(mapped);
    });
    return matches;
  } catch (error) {
    // Rethrow so callers can distinguish "no incident pattern" (empty array)
    // from a failed lookup: the orchestrator only applies its departures
    // fallback to failures, not to legitimate empty answers.
    coreLog.error("MOTIS routes-for-stop failed", error);
    throw error;
  }
}

async function fetchRouteDetails(
  instance: MotisInstance,
  routeIdx: number,
): Promise<RouteMapResponse | null> {
  try {
    const { data } = await routeDetails({
      client: instance.client,
      query: { routeIdx, language: DISPLAY_LANGUAGE },
    });
    if (!data?.routes?.length || data.zoomFiltered !== false) {
      throw new Error("invalid MOTIS route-details response");
    }
    return data;
  } catch (error) {
    coreLog.error("MOTIS route-details failed", { routeIdx, error });
    return null;
  }
}

export async function getRoute(
  instance: MotisInstance,
  routeId: string,
  activeEpoch: string,
): Promise<TransitRoute | null> {
  const decoded = validateMotisRoutePatternEpoch(routeId, activeEpoch);
  if (!decoded) return null;
  const response = await fetchRouteDetails(instance, decoded.i);
  if (!response) return null;
  const responseIndex = response.routes.findIndex((route) => route.routeIdx === decoded.i);
  if (responseIndex < 0) {
    coreLog.error("MOTIS route-details omitted requested pattern", { routeIdx: decoded.i });
    return null;
  }
  return mapMotisRoute(response, responseIndex, activeEpoch);
}

function orderedRouteStops(
  instance: MotisInstance,
  route: RouteInfo,
  stops: Place[],
): Array<TransitStop & { sequence: number }> {
  const indexes: number[] = [];
  for (const segment of route.segments) {
    if (indexes[indexes.length - 1] !== segment.from) indexes.push(segment.from);
    if (indexes[indexes.length - 1] !== segment.to) indexes.push(segment.to);
  }
  return indexes
    .flatMap((index) => {
      const place = stops[index];
      return (place && normalizeStop(instance, place)) || [];
    })
    .map((stop, index) => ({ ...stop, sequence: index + 1 }));
}

export async function getRouteStops(
  instance: MotisInstance,
  routeId: string,
  activeEpoch: string,
  hintStopId?: string,
): Promise<Array<TransitStop & { sequence: number }>> {
  let pattern = validateMotisRoutePatternEpoch(routeId, activeEpoch);
  if (!pattern) {
    const line = validateMotisLineReferenceEpoch(routeId, activeEpoch);
    if (!line || !hintStopId) return [];
    const matchingPatterns = (await getRoutesForStop(instance, hintStopId, activeEpoch)).filter(
      (route) =>
        decodeMotisLineReference(route.id)?.r === line.r ||
        validateMotisRoutePatternEpoch(route.id, activeEpoch)?.r.includes(line.r),
    );
    const [match, ...otherMatches] = matchingPatterns;
    if (!match || otherMatches.length > 0) return [];
    pattern = validateMotisRoutePatternEpoch(match.id, activeEpoch);
  }
  if (!pattern) return [];
  const response = await fetchRouteDetails(instance, pattern.i);
  if (!response) return [];
  const route = response.routes.find((candidate) => candidate.routeIdx === pattern.i);
  return route ? orderedRouteStops(instance, route, response.stops) : [];
}

/** Map a MOTIS FareProduct to our FareProduct. */
function mapFareProduct(fp: MotisFareProduct): FareProduct {
  return {
    name: fp.name,
    amount: fp.amount,
    currency: fp.currency,
    riderCategory: fp.riderCategory
      ? {
          name: fp.riderCategory.riderCategoryName,
          isDefault: fp.riderCategory.isDefaultFareCategory,
        }
      : undefined,
    media: fp.media ? { name: fp.media.fareMediaName, type: fp.media.fareMediaType } : undefined,
  };
}

/** Map MOTIS FareTransfer[] to our TripFare. */
function mapFares(fareTransfers: FareTransfer[]): TripFare {
  return {
    transfers: fareTransfers.map((ft) => ({
      rule: ft.rule,
      transferProducts: ft.transferProducts?.map(mapFareProduct),
      legProducts: ft.effectiveFareLegProducts.map((efLeg) =>
        efLeg.map((options) => options.map(mapFareProduct)),
      ),
    })),
  };
}

/** Map a MOTIS Rental to our TransitRentalInfo. */
function mapRental(rental: Rental): TransitRentalInfo {
  return {
    systemId: rental.systemId,
    systemName: rental.systemName ?? undefined,
    providerName: rental.systemName ?? undefined,
    // Stored hash-stripped, matching route/leg colours; consumers prepend `#`.
    color: hexColorDigits(rental.color),
    formFactor: rental.formFactor ?? undefined,
    propulsionType: rental.propulsionType ?? undefined,
    providerId: rental.providerId,
    providerGroupId: rental.providerGroupId,
    returnConstraint: rental.returnConstraint ?? undefined,
    fromStationName: rental.fromStationName ?? undefined,
    toStationName: rental.toStationName ?? undefined,
    bookingUrl: rental.rentalUriWeb ?? rental.url ?? undefined,
  };
}

/** The ride of an alternative, which comes with the walks to and from it. */
function rideOf(chain: Leg[]): Leg | undefined {
  return chain.find(isTransitLeg) ?? chain[1];
}

/**
 * A leg's usable alternatives, each ride once. A train that two feeds carry comes
 * back as an alternative to itself, or twice, and one of them may lack a place.
 */
function distinctAlternatives(leg: Leg): Leg[][] {
  const key = (ride: Leg) => {
    const { name, trainNumber } = motisLineName(ride);
    return [name, trainNumber, Date.parse(ride.startTime), Date.parse(ride.endTime)].join("|");
  };
  const seen = new Set([key(leg)]);
  return (leg.alternatives ?? []).filter((chain) => {
    const ride = rideOf(chain);
    if (!ride?.startTime || !ride.endTime || !chain.every(legIsPlaceable)) return false;
    // Compact departures lose cancellation flags. Check the whole ride before
    // deduplication, including a through service's later legs, but not walks.
    if (chain.some((leg) => leg.cancelled && (leg === ride || isTransitLeg(leg)))) return false;
    if (seen.has(key(ride))) return false;
    seen.add(key(ride));
    return true;
  });
}

/**
 * Map MOTIS leg alternatives (each a `[ingress, transit, egress]` leg chain) to
 * our compact alternative-departure shape by extracting the transit leg.
 */
function mapAlternatives(instance: MotisInstance, alternatives: Leg[][]): TransitLegAlternative[] {
  const out: TransitLegAlternative[] = [];
  for (const chain of alternatives) {
    const transit = rideOf(chain);
    if (!transit?.startTime || !transit?.endTime) continue;
    // Keep the walk to this ride even when navigation drops the full leg chain.
    const access = chain.slice(0, chain.indexOf(transit));
    const accessSeconds =
      access.length > 0 && access.every((leg) => Number.isFinite(leg.duration) && leg.duration >= 0)
        ? access.reduce((sum, leg) => sum + leg.duration, 0)
        : undefined;
    out.push({
      accessSeconds,
      startTime: transit.startTime,
      // Exact trip reconstruction splits through trains where the rider stays on board.
      endTime: chain.findLast((leg) => leg.interlineWithPreviousLeg)?.endTime ?? transit.endTime,
      tripId: transit.tripId ? `${instance.prefix}${transit.tripId}` : undefined,
      routeShortName:
        transit.displayName || transit.routeShortName ? motisLineName(transit).name : undefined,
    });
  }
  return out;
}

/** Map an on-demand/flexible MOTIS leg to our TransitFlexInfo, or null. */
function mapFlex(leg: Leg): TransitFlexInfo | null {
  const kind =
    leg.mode === "ODM"
      ? "odm"
      : leg.mode === "RIDE_SHARING"
        ? "ride_sharing"
        : leg.mode === "FLEX"
          ? "flex"
          : null;
  if (!kind) return null;
  return {
    kind,
    bookingUrl: leg.routeUrl ?? leg.agencyUrl ?? undefined,
    areaName: leg.from.flex ?? undefined,
    pickupWindowStart: leg.from.flexStartPickupDropOffWindow ?? undefined,
    pickupWindowEnd: leg.from.flexEndPickupDropOffWindow ?? undefined,
  };
}

/**
 * Collect the service alerts affecting a leg (from the leg itself plus its
 * board/alight `Place.alerts`) into a deduped list. MOTIS attaches the same
 * alert to the leg and its endpoint places, so we key by id and keep the first.
 * It also attaches those of other days, which don't concern this trip.
 */
function mapLegAlerts(
  instance: MotisInstance,
  leg: Leg,
  datasetEpoch?: string,
): ServiceAlert[] | undefined {
  const routeId =
    leg.routeId && datasetEpoch ? encodeMotisLineReference(datasetEpoch, leg.routeId) : undefined;
  const start = Date.parse(leg.startTime);
  const end = Date.parse(leg.endTime);
  const byId = new Map<string, ServiceAlert>();
  const add = (alerts: Leg["alerts"], affectedStopId?: string) => {
    for (const alert of alerts ?? []) {
      const mapped = mapMotisAlert(alert, {
        ...alertSource(instance),
        affectedRouteIds: routeId ? [routeId] : [],
        affectedStopIds: affectedStopId ? [affectedStopId] : [],
      });
      if (!byId.has(mapped.id) && appliesBetween(mapped, start, end)) byId.set(mapped.id, mapped);
    }
  };
  add(leg.alerts);
  add(leg.from.alerts, leg.from.stopId ? `${instance.prefix}${leg.from.stopId}` : undefined);
  add(leg.to.alerts, leg.to.stopId ? `${instance.prefix}${leg.to.stopId}` : undefined);
  return byId.size > 0 ? Array.from(byId.values()) : undefined;
}

/** A ride's headsign. Feeds that end a train at the border name a stop it runs on from. */
function legHeadsign(leg: Leg): string | undefined {
  const sign = motisHeadsign(leg);
  const { tripTo } = leg;
  const runsOn =
    sign === tripTo?.name &&
    leg.intermediateStops?.some((stop) => stop.stopId && stop.stopId === tripTo.stopId);
  return (runsOn ? leg.to.name : sign) || undefined;
}

/** Map a single MOTIS Leg to our TripLeg. Callers check {@link legIsPlaceable} first. */
function mapLeg(instance: MotisInstance, leg: Leg, datasetEpoch?: string): TripLeg {
  // Rental legs report mode `RENTAL`; motisLegMode refines car-like form factors
  // to driving so the UI shows a car (not bike) glyph.
  const mode = motisLegMode(leg);
  const fromPlace = leg.from;
  const toPlace = leg.to;

  let geometry: GeoJSONLineString = {
    type: "LineString",
    coordinates: [
      [fromPlace.lon, fromPlace.lat],
      [toPlace.lon, toPlace.lat],
    ],
  };
  if (leg.legGeometry?.points) {
    const precision = leg.legGeometry.precision ?? 6;
    const decoded = decodePolyline(leg.legGeometry.points, precision);
    if (decoded.length >= 2) {
      geometry = { type: "LineString", coordinates: decoded };
    }
  }

  const isTransit = isTransitLeg(leg);

  // For transit legs, fall back to scheduled times when realtime data is
  // clearly wrong (e.g. all stops report the same time due to bad GTFS-RT)
  let legStart = leg.startTime ?? "";
  let legEnd = leg.endTime ?? "";
  if (isTransit && legStart && legEnd && legStart === legEnd) {
    const schedStart = leg.scheduledStartTime;
    const schedEnd = leg.scheduledEndTime;
    if (schedStart && schedEnd && schedStart !== schedEnd) {
      legStart = schedStart;
      legEnd = schedEnd;
    }
  }

  const lineName = motisLineName(leg);

  return {
    mode,
    startTime: legStart,
    endTime: legEnd,
    scheduledStartTime: isTransit ? leg.scheduledStartTime || undefined : undefined,
    scheduledEndTime: isTransit ? leg.scheduledEndTime || undefined : undefined,
    from: {
      name: fromPlace.name ?? "",
      lat: fromPlace.lat,
      lng: fromPlace.lon,
      stopId: fromPlace.stopId ? `${instance.prefix}${fromPlace.stopId}` : undefined,
      level: fromPlace.level,
      platformCode: motisPlatform(fromPlace).platform,
      scheduledPlatformCode: motisPlatform(fromPlace).scheduledPlatform,
      stopCode: fromPlace.stopCode ?? undefined,
    },
    to: {
      name: toPlace.name ?? "",
      lat: toPlace.lat,
      lng: toPlace.lon,
      stopId: toPlace.stopId ? `${instance.prefix}${toPlace.stopId}` : undefined,
      level: toPlace.level,
      platformCode: motisPlatform(toPlace).platform,
      scheduledPlatformCode: motisPlatform(toPlace).scheduledPlatform,
      stopCode: toPlace.stopCode ?? undefined,
    },
    route: isTransit
      ? {
          shortName: lineName.name,
          longName: leg.routeLongName ?? "",
          color: hexColorDigits(leg.routeColor),
          textColor: hexColorDigits(leg.routeTextColor),
        }
      : undefined,
    headsign: isTransit ? legHeadsign(leg) : undefined,
    category: isTransit ? leg.category?.shortName || leg.category?.name || undefined : undefined,
    tripShortName: isTransit ? (lineName.trainNumber ?? motisTrainNumber(leg)) : undefined,
    operatorName: isTransit ? (leg.agencyName ?? undefined) : undefined,
    geometry,
    distanceMeters: leg.distance,
    durationSeconds: leg.duration,
    realtime: leg.realTime,
    // MOTIS marks some walks between two running trains as cancelled.
    cancelled: isTransit ? leg.cancelled : undefined,
    interlineWithPrevious: leg.interlineWithPreviousLeg,
    bikesAllowed: leg.bikesAllowed,
    wheelchairAccessible:
      leg.wheelchairAccessible === "ACCESSIBLE"
        ? true
        : leg.wheelchairAccessible === "NOT_ACCESSIBLE"
          ? false
          : undefined,
    steps: streetSteps(leg),
    ascentMeters: leg.steps?.reduce((sum, step) => sum + (step.elevationUp ?? 0), 0),
    descentMeters: leg.steps?.reduce((sum, step) => sum + (step.elevationDown ?? 0), 0),
    tripId: isTransit && leg.tripId ? `${instance.prefix}${leg.tripId}` : undefined,
    routeId:
      isTransit && leg.routeId && datasetEpoch
        ? encodeMotisLineReference(datasetEpoch, leg.routeId)
        : undefined,
    rental: leg.rental ? mapRental(leg.rental) : undefined,
    flex: mapFlex(leg) ?? undefined,
    alternatives: leg.alternatives?.length
      ? mapAlternatives(instance, distinctAlternatives(leg))
      : undefined,
    _intermediateStopCount: Array.isArray(leg.intermediateStops)
      ? leg.intermediateStops.length
      : undefined,
    fareTransferIndex: leg.fareTransferIndex,
    effectiveFareLegIndex: leg.effectiveFareLegIndex,
    alerts: mapLegAlerts(instance, { ...leg, startTime: legStart, endTime: legEnd }, datasetEpoch),
  };
}

/** Map a single MOTIS Itinerary to our TripItinerary. */
export function mapItinerary(
  instance: MotisInstance,
  it: Itinerary,
  datasetEpoch?: string,
  context?: AlternativeContext,
  supplemented = false,
): TripItinerary | null {
  // An itinerary with a leg end MOTIS did not place cannot be drawn or followed.
  if (!it.legs.length || !it.legs.every(legIsPlaceable)) return null;
  const legs = it.legs.map((leg) => mapLeg(instance, leg, datasetEpoch));
  if (context) {
    for (const [index, raw] of it.legs.entries()) {
      const leg = legs[index];
      if (!leg || !raw.alternatives?.length) continue;
      leg.alternatives = distinctAlternatives(raw)
        .slice(0, 2)
        .flatMap((chain) => {
          const compact = mapAlternatives(instance, [chain])[0];
          if (!compact) return [];
          const replaces = alternativeReplacement(it, index, chain, context);
          if (replaces) {
            compact.replaces = replaces;
            compact.legs = chain.map((l) => {
              const {
                alternatives: _a,
                fareTransferIndex: _f,
                effectiveFareLegIndex: _e,
                ...retained
              } = l;
              return mapLeg(instance, retained, datasetEpoch);
            });
            if (
              supplemented &&
              isRegional({
                legs: [
                  ...it.legs.slice(0, replaces.fromLegIndex),
                  ...chain,
                  ...it.legs.slice(replaces.toLegIndex + 1),
                ],
              })
            )
              compact.regionalOnly = true;
          }
          return [compact];
        });
    }
  }

  const startTime = legs[0]?.startTime ?? "";
  const endTime = legs[legs.length - 1]?.endTime ?? "";
  const transfers =
    typeof it.transfers === "number"
      ? it.transfers
      : Math.max(0, legs.filter((l) => l.route).length - 1);

  // Sum distance of WALK legs only (raw legs expose `distance` in meters). Filter
  // on the mapped mode, not route-field absence: intermodal bike/car/rental
  // access legs also lack route ids but must not count as walking, or the "Less
  // walking" ranking and the "X walk" label would include cycled/driven metres.
  const walkDistance = it.legs.reduce(
    (sum, l, i) => (legs[i]?.mode === "walking" ? sum + (l.distance ?? 0) : sum),
    0,
  );

  const result: TripItinerary = {
    id: it.id,
    plannedAt: new Date().toISOString(),
    source: instance.provider,
    instance: instance.provider,
    duration: it.duration ?? 0,
    startTime,
    endTime,
    transfers,
    walkDistance: Math.round(walkDistance),
    legs,
    distanceMeters: it.legs.reduce((sum, leg) => sum + (leg.distance ?? 0), 0),
    ascentMeters: legs.reduce((sum, leg) => sum + (leg.ascentMeters ?? 0), 0),
    descentMeters: legs.reduce((sum, leg) => sum + (leg.descentMeters ?? 0), 0),
  };

  if (it.fareTransfers?.length) {
    result.fare = mapFares(it.fareTransfers);
  }

  return result;
}

/** Notes the required options that MOTIS does not confirm for a trip. */
function markUnmetRequirements(
  trip: TripItinerary,
  required?: { wheelchair?: boolean; requireBikeTransport?: boolean; maxTransfers?: number },
): void {
  const unmet: string[] = [];
  if (required?.wheelchair && trip.legs.some((leg) => leg.wheelchairAccessible === false)) {
    unmet.push("wheelchairRequired");
  }
  if (
    required?.requireBikeTransport &&
    trip.legs.some((leg) => leg.route && leg.bikesAllowed === false)
  ) {
    unmet.push("bikeTransport");
  }
  if (required?.maxTransfers !== undefined && trip.transfers > required.maxTransfers) {
    unmet.push("maxTransfers");
  }
  if (unmet.length > 0) trip.invalidRequirements = unmet;
}

export async function refreshTrip(
  instance: MotisInstance,
  itineraryId: string,
  opts?: {
    modes?: string[];
    wheelchair?: boolean;
    requireBikeTransport?: boolean;
    detailedTransfers?: boolean;
    datasetEpoch?: string;
  },
): Promise<TripItinerary | null> {
  try {
    const { data, error, response } = await motisRefreshItinerary({
      client: instance.client,
      query: {
        itineraryId,
        detailedLegs: true,
        detailedTransfers: opts?.detailedTransfers ?? false,
        withFares: true,
        language: DISPLAY_LANGUAGE,
        ...(opts?.modes?.length ? { transitModes: opts.modes as Mode[] } : {}),
        ...(opts?.wheelchair ? { pedestrianProfile: "WHEELCHAIR" as const } : {}),
        ...(opts?.requireBikeTransport ? { requireBikeTransport: true } : {}),
        ...(opts?.detailedTransfers ? { useRoutedTransfers: true } : {}),
      },
    });
    // MOTIS v2.11.4 src/itinerary_id.cc uses this specific 400 for failed reconstruction.
    // An unrecognized HTTP error (including a missing endpoint) is availability failure.
    if (response?.status === 400 && error?.error === "no legs reconstructed") return null;
    if (error || !data || (response && !response.ok)) throw new Error("unavailable");
    const mapped = mapItinerary(instance, data, opts?.datasetEpoch);
    if (!mapped) return null;
    mapped.datasetEpoch = opts?.datasetEpoch;
    mapped.refreshedAt = new Date().toISOString();
    markUnmetRequirements(mapped, opts);
    return mapped;
  } catch {
    throw new Error("MOTIS itinerary refresh unavailable");
  }
}

/**
 * How long the way to and from the stops may take when MOTIS finds no trip within its 15 minutes.
 * Not the limit of every trip, where a long walk would replace a ride that leaves a little later.
 */
const FAR_STOP_SECONDS = 45 * 60;

/** Plan a trip between two coordinates. */
export async function planTrip(
  instance: MotisInstance,
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
  date: string,
  time: string,
  arriveBy?: boolean,
  numItineraries?: number,
  opts?: {
    modes?: string[];
    wheelchair?: boolean;
    preTransitModes?: string[];
    postTransitModes?: string[];
    directModes?: string[];
    maxTransfers?: number;
    transferBuffer?: "standard" | "relaxed" | "extra";
    requireBikeTransport?: boolean;
    bikeHillPreference?: "default" | "avoid" | "strongly-avoid";
    rentalFilters?: import("@openmapx/integration-framework").TransitRentalFilters;
    pageCursor?: string;
    detailedLegs?: boolean;
    detailedTransfers?: boolean;
    useRoutedTransfers?: boolean;
    datasetEpoch?: string;
    throwOnError?: boolean;
    regionalAlternatives?: boolean;
  },
): Promise<TripPlan | null> {
  try {
    const queryTime = date && time ? `${date}T${time}Z` : date ? `${date}T00:00:00Z` : undefined;
    // MOTIS treats `transitModes` as a hard allow-list; an empty list returns no
    // transit at all, so only set it when the user actually picked modes.
    const transitModes = opts?.modes && opts.modes.length > 0 ? (opts.modes as Mode[]) : undefined;
    const preTransitModes = opts?.preTransitModes?.length
      ? (opts.preTransitModes as Mode[])
      : undefined;
    const postTransitModes = opts?.postTransitModes?.length
      ? (opts.postTransitModes as Mode[])
      : undefined;
    const directModes = opts?.directModes?.length ? (opts.directModes as Mode[]) : undefined;
    const transferPreset =
      opts?.transferBuffer === "extra"
        ? { minTransferTime: 5, additionalTransferTime: 5 }
        : opts?.transferBuffer === "relaxed"
          ? { minTransferTime: 3, additionalTransferTime: 2 }
          : {};
    const elevationCosts =
      opts?.bikeHillPreference === "strongly-avoid"
        ? ("HIGH" as const)
        : opts?.bikeHillPreference === "avoid"
          ? ("LOW" as const)
          : undefined;
    const directRental = opts?.rentalFilters?.direct;
    const preRental = opts?.rentalFilters?.preTransit;
    const postRental = opts?.rentalFilters?.postTransit;

    const query: PlanQuery = {
      fromPlace: `${fromLat},${fromLng}`,
      toPlace: `${toLat},${toLng}`,
      numItineraries: numItineraries ?? 3,
      // Ask MOTIS for a couple of earlier/later alternatives per transit leg
      // so the UI can offer departure swaps without a re-query.
      numLegAlternatives: 2,
      language: DISPLAY_LANGUAGE,
      ...(queryTime ? { time: queryTime } : {}),
      ...(arriveBy ? { arriveBy: true } : {}),
      ...(transitModes ? { transitModes } : {}),
      ...(preTransitModes ? { preTransitModes } : {}),
      ...(postTransitModes ? { postTransitModes } : {}),
      ...(directModes ? { directModes } : {}),
      ...(opts?.maxTransfers !== undefined ? { maxTransfers: opts.maxTransfers } : {}),
      ...transferPreset,
      ...(opts?.requireBikeTransport ? { requireBikeTransport: true } : {}),
      ...(elevationCosts ? { elevationCosts } : {}),
      ...(opts?.pageCursor ? { pageCursor: opts.pageCursor } : {}),
      ...(opts?.detailedLegs ? { detailedLegs: true } : {}),
      ...(opts?.detailedTransfers ? { detailedTransfers: true } : {}),
      ...(opts?.useRoutedTransfers ? { useRoutedTransfers: true } : {}),
      ...(directRental?.formFactors?.length
        ? { directRentalFormFactors: directRental.formFactors }
        : {}),
      ...(directRental?.propulsionTypes?.length
        ? { directRentalPropulsionTypes: directRental.propulsionTypes }
        : {}),
      ...(directRental?.providerIds?.length
        ? { directRentalProviders: directRental.providerIds }
        : {}),
      ...(directRental?.groupIds?.length
        ? { directRentalProviderGroups: directRental.groupIds }
        : {}),
      ...(preRental?.formFactors?.length
        ? { preTransitRentalFormFactors: preRental.formFactors }
        : {}),
      ...(preRental?.propulsionTypes?.length
        ? { preTransitRentalPropulsionTypes: preRental.propulsionTypes }
        : {}),
      ...(preRental?.providerIds?.length
        ? { preTransitRentalProviders: preRental.providerIds }
        : {}),
      ...(preRental?.groupIds?.length
        ? { preTransitRentalProviderGroups: preRental.groupIds }
        : {}),
      ...(postRental?.formFactors?.length
        ? { postTransitRentalFormFactors: postRental.formFactors }
        : {}),
      ...(postRental?.propulsionTypes?.length
        ? { postTransitRentalPropulsionTypes: postRental.propulsionTypes }
        : {}),
      ...(postRental?.providerIds?.length
        ? { postTransitRentalProviders: postRental.providerIds }
        : {}),
      ...(postRental?.groupIds?.length
        ? { postTransitRentalProviderGroups: postRental.groupIds }
        : {}),
      ...(opts?.wheelchair ? { pedestrianProfile: "WHEELCHAIR" as const } : {}),
      withFares: true,
    };
    const search = (query: PlanQuery) =>
      diversifyPlan(
        query,
        (query, signal) => plan({ client: instance.client, query, ...(signal ? { signal } : {}) }),
        {
          enabled: opts?.regionalAlternatives,
          instance: instance.provider,
          epoch: opts?.datasetEpoch ?? "",
        },
      );
    const far = { maxPreTransitTime: FAR_STOP_SECONDS, maxPostTransitTime: FAR_STOP_SECONDS };
    let wanted = query;
    let diversified = await search(wanted);
    if (opts?.requireBikeTransport && diversified && !diversified.data.itineraries.length) {
      // A ride that takes the bike for certain is worth a longer way to its stop.
      diversified = await search({ ...query, ...far });
      if (diversified && !diversified.data.itineraries.length) {
        // MOTIS takes a timetable that says nothing about bikes for a "no", which is most of them.
        wanted = { ...query, requireBikeTransport: undefined };
        diversified = await search(wanted);
      }
    }
    if (diversified && !diversified.data.itineraries.length && !diversified.data.direct?.length) {
      diversified = await search({ ...wanted, ...far });
    }
    // A non-2xx response can resolve as an error envelope. Only a usable
    // primary timetable may stop the planner waterfall with an empty answer.
    if (!diversified && opts?.throwOnError) throw new Error("MOTIS plan unavailable");
    const data = diversified?.data;
    if (!data?.itineraries?.length && !data?.direct?.length) return null;

    // Transit itineraries first; append `direct` (door-to-door bike/car) options
    // only when the caller explicitly requested directModes: MOTIS otherwise
    // always computes a WALK direct trip we don't want cluttering transit results.
    const normalizeItinerary = (it: Itinerary): TripItinerary[] => {
      const mapped = mapItinerary(
        instance,
        it,
        opts?.datasetEpoch,
        {
          modes: opts?.modes,
          wheelchair: opts?.wheelchair,
          requireBikeTransport: opts?.requireBikeTransport,
          maxTransfers: opts?.maxTransfers,
          transferBufferMinutes:
            (transferPreset.minTransferTime ?? 0) + (transferPreset.additionalTransferTime ?? 0),
          additionalTransferMinutes: transferPreset.additionalTransferTime ?? 0,
          time: queryTime,
          arriveBy,
        },
        diversified?.supplemented,
      );
      if (!mapped) return [];
      mapped.datasetEpoch = opts?.datasetEpoch;
      if (diversified?.supplemented && isRegional(it)) mapped.regionalOnly = true;
      markUnmetRequirements(mapped, opts);
      return [mapped];
    };
    const transitItins = (data?.itineraries ?? []).flatMap(normalizeItinerary);
    const directItins = directModes ? (data?.direct ?? []).flatMap(normalizeItinerary) : [];
    const itineraries = [...transitItins, ...directItins];
    if (
      opts?.throwOnError &&
      !itineraries.length &&
      (data.itineraries.length || (directModes && data.direct?.length))
    ) {
      throw new Error("MOTIS returned no usable itineraries");
    }

    const from = data.from;
    const to = data.to;

    return {
      from: {
        name: from?.name ?? "",
        lat: from?.lat ?? fromLat,
        lng: from?.lon ?? fromLng,
      },
      to: {
        name: to?.name ?? "",
        lat: to?.lat ?? toLat,
        lng: to?.lon ?? toLng,
      },
      itineraries,
      provider: instance.provider,
      source: instance.provider === "ms" ? "transit-motis-local" : "transitous",
      instance: instance.provider,
      datasetEpoch: opts?.datasetEpoch,
      previousPageCursor: data.previousPageCursor || undefined,
      nextPageCursor: data.nextPageCursor || undefined,
    };
  } catch (error) {
    if (opts?.throwOnError) throw error;
    return null;
  }
}

/** Convert a MOTIS Place (from trip legs) to a VehicleJourneyStop, or null when it has no coordinates. */
export function motisPlaceToJourneyStop(
  instance: MotisInstance,
  place: Place,
): VehicleJourneyStop | null {
  if (!isPlaceable(place)) return null;
  const scheduled = (place.scheduledArrival ?? place.scheduledDeparture) as string | undefined;
  const actual = (place.arrival ?? place.departure) as string | undefined;
  let delaySec: number | undefined;
  if (scheduled && actual && actual !== scheduled) {
    const diff = (new Date(actual).getTime() - new Date(scheduled).getTime()) / 1000;
    if (Number.isFinite(diff)) delaySec = Math.round(diff);
  }
  const arrival = actual ?? scheduled ?? "";
  const departure = place.departure ?? place.scheduledDeparture ?? arrival;
  const alerts = (place.alerts ?? [])
    .map((alert) =>
      mapMotisAlert(alert, {
        ...alertSource(instance),
        affectedStopIds: place.stopId ? [`${instance.prefix}${place.stopId}`] : [],
      }),
    )
    .filter((alert) => appliesBetween(alert, Date.parse(arrival), Date.parse(departure)));
  return {
    stopId: `${instance.prefix}${place.stopId ?? ""}`,
    name: place.name ?? "",
    lat: place.lat,
    lng: place.lon,
    ...motisPlatform(place),
    ...((place.scheduledTrack && !motisTrack(place.stopId, place.scheduledTrack)) ||
    (place.track && !motisTrack(place.stopId, place.track))
      ? { platformQuarantined: true }
      : {}),
    scheduledArrival: place.scheduledArrival ?? undefined,
    scheduledDeparture: place.scheduledDeparture ?? undefined,
    expectedArrival: place.arrival ?? undefined,
    expectedDeparture: place.departure ?? undefined,
    delaySeconds: delaySec,
    canceled: place.cancelled ?? false,
    departed: actual != null && new Date(actual).getTime() < Date.now(),
    alerts: alerts.length > 0 ? alerts : undefined,
  };
}

/**
 * Accessibility-annotated transfers out of a stop via the MOTIS `transfers`
 * endpoint: per-profile durations (foot / wheelchair) and whether the step-free
 * path uses an elevator. Powers step-free transfer guidance during navigation.
 */
export async function getStopTransfers(
  instance: MotisInstance,
  stopId: string,
): Promise<StopTransfer[]> {
  const id = rawId(instance, stopId);
  try {
    const { data } = await motisTransfers({ client: instance.client, query: { id } });
    if (!data?.transfers) return [];
    return data.transfers.map((tr) => ({
      toStopId: `${instance.prefix}${tr.to.stopId ?? ""}`,
      toName: tr.to.name ?? "",
      footMinutes: tr.footRouted ?? tr.foot ?? tr.default ?? undefined,
      wheelchairMinutes: tr.wheelchairRouted ?? tr.wheelchair ?? undefined,
      wheelchairUsesElevator: tr.wheelchairUsesElevator ?? undefined,
    }));
  } catch {
    return [];
  }
}

async function fetchTripLegs(instance: MotisInstance, tripId: string): Promise<Leg[] | null> {
  const id = rawId(instance, tripId);
  try {
    const { data } = await motisTrip({
      client: instance.client,
      query: { tripId: id, language: DISPLAY_LANGUAGE },
    });
    return data?.legs ?? null;
  } catch {
    return null;
  }
}

function legPlaces(leg: Leg): Place[] {
  return [leg.from, ...(leg.intermediateStops ?? []), leg.to];
}

function nearestCoordinateIndex(
  coordinates: [number, number][],
  place: Place | undefined,
): number | undefined {
  if (!place) return undefined;
  let nearest = 0;
  let distance = Number.POSITIVE_INFINITY;
  coordinates.forEach(([lng, lat], index) => {
    const candidate = (lng - place.lon) ** 2 + (lat - place.lat) ** 2;
    if (candidate < distance) {
      distance = candidate;
      nearest = index;
    }
  });
  return nearest;
}

/** Fetch exact MOTIS geometry for the requested transit portion of a trip. */
export async function getLegGeometry(
  instance: MotisInstance,
  tripId: string,
  fromStopId?: string,
  toStopId?: string,
): Promise<GeoJSONLineString | null> {
  const legs = await fetchTripLegs(instance, tripId);
  if (!legs?.length) return null;
  const rawFrom = fromStopId ? rawId(instance, fromStopId) : undefined;
  const rawTo = toStopId ? rawId(instance, toStopId) : undefined;
  const transitLegs = legs.filter((leg) => !!leg.routeId);
  const startLeg = rawFrom
    ? transitLegs.findIndex((leg) => legPlaces(leg).some((place) => place.stopId === rawFrom))
    : 0;
  if (startLeg < 0) return null;
  const endLeg = rawTo
    ? transitLegs.findLastIndex((leg) => legPlaces(leg).some((place) => place.stopId === rawTo))
    : transitLegs.length - 1;
  if (endLeg < startLeg) return null;

  const coordinates: [number, number][] = [];
  for (const leg of transitLegs.slice(startLeg, endLeg + 1)) {
    if (!leg.legGeometry?.points) return null;
    const decoded = decodePolyline(leg.legGeometry.points, leg.legGeometry.precision ?? 6);
    const [first] = decoded;
    if (decoded.length < 2 || !first) return null;
    const end = coordinates.at(-1);
    if (end) {
      if (!coordinatesEqual(end, first)) return null;
      coordinates.push(...decoded.slice(1));
    } else {
      coordinates.push(...decoded);
    }
  }
  if (coordinates.length < 2) return null;

  const selectedLegs = transitLegs.slice(startLeg, endLeg + 1);
  const fromPlace = rawFrom
    ? selectedLegs.flatMap(legPlaces).find((place) => place.stopId === rawFrom)
    : undefined;
  const toPlace = rawTo
    ? selectedLegs.flatMap(legPlaces).find((place) => place.stopId === rawTo)
    : undefined;
  const fromIndex = nearestCoordinateIndex(coordinates, fromPlace) ?? 0;
  const toIndex = nearestCoordinateIndex(coordinates, toPlace) ?? coordinates.length - 1;
  if (toIndex <= fromIndex) return null;
  return { type: "LineString", coordinates: coordinates.slice(fromIndex, toIndex + 1) };
}

/** Fetch full trip details by trip ID. */
export async function getTrip(
  instance: MotisInstance,
  tripId: string,
): Promise<VehicleJourney | null> {
  const id = rawId(instance, tripId);
  const legs = await fetchTripLegs(instance, tripId);
  if (!legs?.length) return null;
  try {
    const journeyStops: VehicleJourneyStop[] = [];
    for (const [i, leg] of legs.entries()) {
      // A stop without coordinates cannot be drawn on the journey; it is left out.
      const places = [...(i === 0 ? [leg.from] : []), ...(leg.intermediateStops ?? []), leg.to];
      for (const place of places) {
        const stop = motisPlaceToJourneyStop(instance, place);
        if (stop) journeyStops.push(stop);
      }
    }
    const firstLeg = legs[0];
    return {
      id: `${instance.prefix}${id}`,
      name: firstLeg?.routeShortName ?? firstLeg?.headsign ?? id,
      identity: delfiTripIdentity(id, legs),
      provider: instance.provider,
      stops: journeyStops,
    };
  } catch {
    return null;
  }
}
