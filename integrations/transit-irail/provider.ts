import { FetchJsonHttpError, fetchJson, isoWithOffsetInZone, itemAt } from "@openmapx/core";
import {
  ProviderInputError,
  parseProviderPayload,
  parseProviderRecords,
} from "@openmapx/integration-framework";
import { elapsedSecondsBetween } from "@openmapx/mobility-core/duration";
import type {
  Departure,
  TransitStop,
  TripItinerary,
  TripLeg,
  TripPlan,
  VehicleJourney,
  VehicleJourneyStop,
} from "@openmapx/mobility-core/transit";
import { z } from "zod";

const BASE_URL = "https://api.irail.be/v1";
const STATIONS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const BELGIAN_TIME_ZONE = "Europe/Brussels";

/**
 * iRail reads `date` and `time` as Belgian local time. Render the planning
 * instant on the Brussels wall clock, including across daylight-saving changes.
 */
export function brusselsWallClock(instant: Date): { date: string; time: string } {
  if (!Number.isFinite(instant.getTime()))
    throw Object.assign(new Error("invalid planning time"), { code: "invalid_request" });
  const local = isoWithOffsetInZone(instant, BELGIAN_TIME_ZONE);
  return { date: local.slice(0, 10), time: local.slice(11, 19) };
}

/** iRail writes dates as DDMMYY. */
function irailDate(date: string): string {
  const [year = "", month = "", day = ""] = date.split("-");
  return `${day}${month}${year.slice(2)}`;
}

/** iRail sends numbers as JSON strings in practice and as numbers in its docs. */
const numeric = z.union([
  z.number().finite(),
  z
    .string()
    .trim()
    .regex(/^-?\d+(\.\d+)?$/)
    .transform(Number),
]);
const latitude = numeric.pipe(z.number().min(-90).max(90));
const longitude = numeric.pipe(z.number().min(-180).max(180));
const flag = z.union([z.literal(0), z.literal(1), z.literal("0"), z.literal("1")]);
const optionalText = z.string().nullish();

const stationSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  standardname: optionalText,
  locationX: longitude,
  locationY: latitude,
});
const stationListSchema = z.object({ station: z.array(z.unknown()).min(1) });

interface IrailStation {
  id: string;
  name: string;
  englishName: string;
  /** Both names, as {@link searchText} writes them. */
  searchText: string;
  lat: number;
  lng: number;
}

/**
 * A station's name as on its signs and in other timetables: "Gent-Sint-Pieters"
 * and "Brussel-Zuid/Bruxelles-Midi", where `name` has the English
 * "Ghent-Sint-Pieters" and "Brussels-South/Brussels-Midi".
 */
function localName(
  station: { standardname?: string | null; name?: string | null } | null | undefined,
) {
  return station?.standardname || station?.name || undefined;
}

/** Lower-case words without accents, so "liege guillemins" finds "Liège-Guillemins". */
function searchText(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function toStation(s: z.infer<typeof stationSchema>): IrailStation {
  return {
    id: s.id,
    name: localName(s) ?? "",
    englishName: s.name,
    searchText: searchText(`${s.standardname ?? ""} ${s.name}`),
    lat: s.locationY,
    lng: s.locationX,
  };
}

/** One element or a list: iRail collapses single-entry lists in some responses. */
function oneOrMany<T extends z.ZodType>(item: T) {
  return z
    .union([z.array(item), item])
    .transform((value) => (Array.isArray(value) ? value : [value]));
}

/** iRail writes "?" for a platform that is not known yet. */
const platformCode = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((code) => (code == null || code === "?" ? undefined : String(code)));

const trainSchema = z.object({
  shortname: optionalText,
  type: optionalText,
  number: z.union([z.string(), z.number()]).nullish(),
});

const liveboardEntrySchema = z.object({
  time: numeric,
  delay: numeric.nullish(),
  vehicle: z.string().min(1),
  vehicleinfo: trainSchema.nullish(),
  station: optionalText,
  stationinfo: z.object({ name: optionalText, standardname: optionalText }).nullish(),
  platform: platformCode,
  canceled: flag.nullish(),
  occupancy: z.object({ name: optionalText }).nullish(),
});
type LiveboardEntry = z.infer<typeof liveboardEntrySchema>;

const departuresBoardSchema = z.object({
  departures: z.object({ departure: oneOrMany(z.unknown()).optional() }),
});
const arrivalsBoardSchema = z.object({
  arrivals: z.object({ arrival: oneOrMany(z.unknown()).optional() }),
});

const vehicleStopSchema = z.object({
  stationinfo: stationSchema,
  delay: numeric.nullish(),
  arrivalDelay: numeric.nullish(),
  scheduledDepartureTime: numeric.nullish(),
  scheduledArrivalTime: numeric.nullish(),
  platform: platformCode,
  canceled: flag.nullish(),
  left: flag.nullish(),
});

const vehicleSchema = z.object({
  vehicle: z.string().min(1),
  vehicleinfo: trainSchema.nullish(),
  stops: z.object({ stop: oneOrMany(vehicleStopSchema) }),
  occupancy: z.object({ name: optionalText }).nullish(),
});

const callSchema = z.object({ time: numeric, delay: numeric.nullish(), canceled: flag.nullish() });
const boardingSchema = callSchema.extend({
  vehicle: optionalText,
  vehicleinfo: trainSchema.nullish(),
  direction: z.object({ name: optionalText }).nullish(),
});
const viaSchema = z.object({
  station: optionalText,
  stationinfo: stationSchema.extend({ name: optionalText }),
  arrival: callSchema,
  departure: boardingSchema,
});
const connectionSchema = z.object({
  departure: boardingSchema,
  arrival: callSchema,
  vias: z.object({ via: oneOrMany(viaSchema).optional() }).nullish(),
});
type IrailConnection = z.infer<typeof connectionSchema>;

function flagSet(value: z.infer<typeof flag> | null | undefined): boolean {
  return value === 1 || value === "1";
}

function epochIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function isNotFound(error: unknown): boolean {
  return error instanceof FetchJsonHttpError && error.status === 404;
}

/** Fetch an iRail resource; failures throw so they never read as an empty answer. */
async function irailJson(url: string, what: string, signal?: AbortSignal): Promise<unknown> {
  try {
    return await fetchJson<unknown>(url, { signal });
  } catch (error) {
    if (signal?.aborted || isNotFound(error)) throw error;
    throw new Error(`iRail ${what} unavailable`, { cause: error });
  }
}

let stationsCache: IrailStation[] | null = null;
let stationsCachedAt = 0;

/**
 * The national station list, cached for a day. A failed or malformed refresh
 * serves the previous list when there is one and otherwise throws; a malformed
 * or empty list is never cached.
 */
async function getAllStations(signal?: AbortSignal): Promise<IrailStation[]> {
  if (stationsCache && Date.now() - stationsCachedAt < STATIONS_TTL_MS) {
    return stationsCache;
  }
  let stations: IrailStation[];
  try {
    const data = await irailJson(`${BASE_URL}/stations?format=json&lang=en`, "stations", signal);
    const { station } = parseProviderPayload(stationListSchema, data, "iRail stations");
    stations = parseProviderRecords(stationSchema, station, "iRail stations").map(toStation);
  } catch (error) {
    if (stationsCache && !signal?.aborted) return stationsCache;
    throw error;
  }
  stationsCache = stations;
  stationsCachedAt = Date.now();
  return stationsCache;
}

function stationToStop(s: IrailStation): TransitStop {
  return {
    id: `ir:${s.id}`,
    name: s.name,
    lat: s.lat,
    lng: s.lng,
    modes: ["rail"],
    provider: "irail",
  };
}

export async function getStops(
  lat: number,
  lng: number,
  radiusMeters: number,
): Promise<TransitStop[]> {
  const stations = await getAllStations();
  const radiusDeg = radiusMeters / 111_320;

  return stations
    .filter(
      (s) =>
        Math.abs(s.lat - lat) <= radiusDeg &&
        Math.abs(s.lng - lng) <= radiusDeg / Math.max(Math.cos((lat * Math.PI) / 180), 0.01),
    )
    .map(stationToStop);
}

export async function getStopById(stopId: string): Promise<TransitStop | null> {
  const rawId = stopId.startsWith("ir:") ? stopId.slice(3) : stopId;
  const stations = await getAllStations();
  const found = stations.find((s) => s.id === rawId);
  return found ? stationToStop(found) : null;
}

export async function searchByName(
  query: string,
  limit = 10,
  signal?: AbortSignal,
): Promise<TransitStop[]> {
  const stations = await getAllStations(signal);
  const words = searchText(query).split(" ");
  return stations
    .filter((s) => words.every((word) => s.searchText.includes(word)))
    .slice(0, limit)
    .map(stationToStop);
}

type IrailTrain = z.infer<typeof trainSchema> | null | undefined;

/**
 * A train as timetables name it: "S8" for a suburban line, and "IC 1931" for
 * the others, which have a number for each train but none for their line.
 */
function trainName(vehicle: string, train: IrailTrain): string {
  if (train?.type && /^S\d/.test(train.type)) return train.type;
  return train?.shortname || (vehicle.split(".").pop() ?? "");
}

/** The number of the train itself, which a suburban line's name leaves out. */
function trainNumberInfo(train: IrailTrain): Pick<Departure, "serviceInfo"> {
  return train?.number == null ? {} : { serviceInfo: { trainNumber: String(train.number) } };
}

/**
 * The id of the train that calls at a stop at `calledAt` (Unix time). The same
 * vehicle id runs every day, so the time says which day's train is meant.
 */
function trainRunId(vehicle: string, calledAt: number): string {
  return `ir:${vehicle}@${calledAt}`;
}

function normalizeLiveboardEntry(d: LiveboardEntry): Departure {
  const delaySeconds = d.delay ?? 0;
  const scheduledAt = epochIso(d.time);
  const expectedAt = delaySeconds !== 0 ? epochIso(d.time + delaySeconds) : undefined;
  const occupancy = d.occupancy?.name;
  return {
    tripId: trainRunId(d.vehicle, d.time),
    route: {
      id: `ir:${d.vehicle}`,
      shortName: trainName(d.vehicle, d.vehicleinfo),
      longName: "",
      mode: "rail",
    },
    headsign: localName(d.stationinfo) ?? d.station ?? "",
    scheduledAt,
    expectedAt,
    delaySeconds: delaySeconds || undefined,
    platform: d.platform,
    canceled: flagSet(d.canceled),
    occupancy:
      occupancy === "low" || occupancy === "medium" || occupancy === "high" ? occupancy : undefined,
    ...trainNumberInfo(d.vehicleinfo),
  };
}

async function fetchLiveboard(
  stopId: string,
  minutes: number,
  arrdep: "departure" | "arrival",
): Promise<Departure[]> {
  const raw = stopId.startsWith("ir:") ? stopId.slice(3) : stopId;
  const params = new URLSearchParams({
    id: raw,
    format: "json",
    lang: "en",
    arrdep,
  });
  // A failed or malformed board throws; it must not read as "no departures".
  let data: unknown;
  try {
    data = await irailJson(`${BASE_URL}/liveboard?${params}`, "timetable");
  } catch (error) {
    // The station id came from the caller: iRail's 404 means it is unknown.
    if (isNotFound(error))
      throw new ProviderInputError("Unknown iRail station identifier", { cause: error });
    throw error;
  }
  const entries =
    arrdep === "departure"
      ? parseProviderPayload(departuresBoardSchema, data, "iRail timetable").departures.departure
      : parseProviderPayload(arrivalsBoardSchema, data, "iRail timetable").arrivals.arrival;
  const cutoffMs = Date.now() + minutes * 60 * 1000;
  return parseProviderRecords(liveboardEntrySchema, entries ?? [], "iRail timetable")
    .filter((d) => d.time * 1000 <= cutoffMs)
    .map(normalizeLiveboardEntry);
}

export async function getDepartures(stopId: string, minutes: number): Promise<Departure[]> {
  return fetchLiveboard(stopId, minutes, "departure");
}

export async function getArrivals(stopId: string, minutes: number): Promise<Departure[]> {
  return fetchLiveboard(stopId, minutes, "arrival");
}

/** One day's run of a train; iRail means today without a date and answers 404 when there is none. */
async function fetchTrainRun(
  vehicleId: string,
  date?: string,
): Promise<z.infer<typeof vehicleSchema> | null> {
  const params = new URLSearchParams({
    id: vehicleId,
    format: "json",
    lang: "en",
    ...(date ? { date: irailDate(date) } : {}),
  });
  let data: unknown;
  try {
    data = await irailJson(`${BASE_URL}/vehicle?${params}`, "vehicle");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  // A journey is one ordered stop sequence; a stop without coordinates breaks it.
  return parseProviderPayload(vehicleSchema, data, "iRail vehicle");
}

/**
 * The run a train id means (see {@link trainRunId}). iRail files a run under
 * the day it sets off, so one that calls after midnight can be the day before's.
 */
async function findTrainRun(vehicleId: string, calledAt: number) {
  const { date } = brusselsWallClock(new Date(calledAt * 1000));
  const run = await fetchTrainRun(vehicleId, date);
  const setsOff = run?.stops.stop[0]?.scheduledDepartureTime;
  if (run && (setsOff == null || setsOff <= calledAt)) return run;
  const dayBefore = new Date(`${date}T00:00:00Z`);
  dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);
  return fetchTrainRun(vehicleId, dayBefore.toISOString().slice(0, 10));
}

export async function getVehicleJourney(vehicleId: string): Promise<VehicleJourney | null> {
  const rawId = vehicleId.startsWith("ir:") ? vehicleId.slice(3) : vehicleId;
  const [, train = rawId, calledAt] = /^(.+)@(\d+)$/.exec(rawId) ?? [];
  const vehicle = await (calledAt ? findTrainRun(train, Number(calledAt)) : fetchTrainRun(train));
  if (!vehicle) return null;
  const stops = vehicle.stops.stop.map((s): VehicleJourneyStop => {
    const delaySeconds = s.delay ?? 0;
    const arrivalDelaySeconds = s.arrivalDelay ?? delaySeconds;
    const scheduledDep = s.scheduledDepartureTime ?? 0;
    const scheduledArr = s.scheduledArrivalTime ?? 0;
    return {
      stopId: `ir:${s.stationinfo.id}`,
      name: localName(s.stationinfo) ?? "",
      lat: s.stationinfo.locationY,
      lng: s.stationinfo.locationX,
      platform: s.platform,
      scheduledDeparture: scheduledDep !== 0 ? epochIso(scheduledDep) : undefined,
      scheduledArrival: scheduledArr !== 0 ? epochIso(scheduledArr) : undefined,
      expectedDeparture:
        scheduledDep !== 0 && delaySeconds !== 0
          ? epochIso(scheduledDep + delaySeconds)
          : undefined,
      expectedArrival:
        scheduledArr !== 0 && arrivalDelaySeconds !== 0
          ? epochIso(scheduledArr + arrivalDelaySeconds)
          : undefined,
      delaySeconds: delaySeconds || undefined,
      canceled: flagSet(s.canceled),
      departed: flagSet(s.left),
    };
  });
  const occupancy = vehicle.occupancy?.name;
  return {
    id: `ir:${rawId}`,
    name: trainName(vehicle.vehicle, vehicle.vehicleinfo),
    provider: "irail",
    occupancy:
      occupancy === "low" || occupancy === "medium" || occupancy === "high" ? occupancy : undefined,
    ...trainNumberInfo(vehicle.vehicleinfo),
    stops,
  };
}

// Estimate straight-line distance in meters
function walkMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = (lat2 - lat1) * 111_320;
  const dLng = (lng2 - lng1) * 111_320 * Math.cos(((lat1 + lat2) / 2) * (Math.PI / 180));
  return Math.sqrt(dLat * dLat + dLng * dLng);
}

const MINUTE_MS = 60_000;
/** A station this close is where the rider already is. */
const WALK_THRESHOLD_METERS = 100;
const WALK_METERS_PER_MINUTE = 80;

/** The walk between a point and a station; no minutes when it is not worth a leg. */
function stationWalk(
  point: { lat: number; lng: number },
  station: IrailStation,
): { meters: number; minutes: number } {
  const meters = walkMeters(point.lat, point.lng, station.lat, station.lng);
  return meters > WALK_THRESHOLD_METERS
    ? { meters, minutes: Math.ceil(meters / WALK_METERS_PER_MINUTE) }
    : { meters: 0, minutes: 0 };
}

type StopPlace = TripLeg["from"];

function railLeg(
  from: StopPlace,
  to: StopPlace,
  departure: z.infer<typeof boardingSchema>,
  arrival: z.infer<typeof callSchema>,
  headsign: string | undefined,
): TripLeg {
  const { vehicle } = departure;
  return {
    mode: "rail",
    startTime: epochIso(departure.time + (departure.delay ?? 0)),
    endTime: epochIso(arrival.time + (arrival.delay ?? 0)),
    scheduledStartTime: epochIso(departure.time),
    scheduledEndTime: epochIso(arrival.time),
    cancelled: flagSet(departure.canceled) || flagSet(arrival.canceled),
    from,
    to,
    route: { shortName: trainName(vehicle ?? "", departure.vehicleinfo), longName: "" },
    headsign,
    tripShortName: trainNumberInfo(departure.vehicleinfo).serviceInfo?.trainNumber,
    tripId: vehicle ? trainRunId(vehicle, departure.time) : undefined,
    geometry: {
      type: "LineString",
      coordinates: [
        [from.lng, from.lat],
        [to.lng, to.lat],
      ],
    },
  };
}

function walkingLeg(from: StopPlace, to: StopPlace, startTime: string, endTime: string): TripLeg {
  return {
    mode: "walking",
    startTime,
    endTime,
    durationSeconds: elapsedSecondsBetween(startTime, endTime),
    from,
    to,
    geometry: {
      type: "LineString",
      coordinates: [
        [from.lng, from.lat],
        [to.lng, to.lat],
      ],
    },
  };
}

function connectionToItinerary(
  conn: IrailConnection,
  fromStation: IrailStation,
  toStation: IrailStation,
  origin: { lat: number; lng: number },
  destination: { lat: number; lng: number },
  localNames: ReadonlyMap<string, string>,
): TripItinerary {
  const vias = conn.vias?.via ?? [];
  const stationStop = ({ id, name, lat, lng }: IrailStation) => ({
    name,
    lat,
    lng,
    stopId: `ir:${id}`,
  });
  const stops: StopPlace[] = [
    stationStop(fromStation),
    ...vias.map((via) => ({
      name: localName(via.stationinfo) ?? via.station ?? "",
      lat: via.stationinfo.locationY,
      lng: via.stationinfo.locationX,
      stopId: `ir:${via.stationinfo.id}`,
    })),
    stationStop(toStation),
  ];
  // A train runs from each stop to the next: it leaves the start or a change
  // and arrives at the following change or the end.
  const departures = [conn.departure, ...vias.map((via) => via.departure)];
  const arrivals = [...vias.map((via) => via.arrival), conn.arrival];
  const legs = departures.map((departure, i) => {
    const direction = departure.direction?.name ?? undefined;
    return railLeg(
      itemAt(stops, i, "stop"),
      itemAt(stops, i + 1, "stop"),
      departure,
      itemAt(arrivals, i, "arrival"),
      // Directions only come in English.
      direction && (localNames.get(direction) ?? direction),
    );
  });
  const boardAt = itemAt(legs, 0, "leg").startTime;
  const alightAt = itemAt(legs, legs.length - 1, "leg").endTime;

  // Add walking legs from the origin to the departure station and from the arrival station
  const access = stationWalk(origin, fromStation);
  const egress = stationWalk(destination, toStation);
  if (access.minutes > 0) {
    const leaveAt = new Date(Date.parse(boardAt) - access.minutes * MINUTE_MS).toISOString();
    legs.unshift(
      walkingLeg({ name: "Start", ...origin }, itemAt(stops, 0, "stop"), leaveAt, boardAt),
    );
  }
  if (egress.minutes > 0) {
    const arriveAt = new Date(Date.parse(alightAt) + egress.minutes * MINUTE_MS).toISOString();
    legs.push(
      walkingLeg(
        itemAt(stops, stops.length - 1, "stop"),
        { name: "End", ...destination },
        alightAt,
        arriveAt,
      ),
    );
  }

  const startTime = itemAt(legs, 0, "leg").startTime;
  const endTime = itemAt(legs, legs.length - 1, "leg").endTime;
  return {
    duration: (Date.parse(endTime) - Date.parse(startTime)) / 1000,
    startTime,
    endTime,
    transfers: vias.length,
    walkDistance: Math.round(access.meters + egress.meters),
    legs,
  };
}

/**
 * Plan between the stations nearest to two points, leaving at `when` or, with
 * `arriveBy`, reaching the destination by then. iRail plans between stations, so
 * the walks to and from them are taken off the time it is asked for. Null means iRail cannot
 * serve the trip (outside Belgium, no nearby station, no connection); upstream
 * failures and malformed answers throw.
 */
export async function planConnections(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
  when: Date,
  arriveBy?: boolean,
  numItineraries = 3,
): Promise<TripPlan | null> {
  // iRail only covers Belgium — at least one endpoint must be within Belgium
  const BE_BBOX = { west: 2.54, south: 49.49, east: 5.92, north: 51.51 };
  const inBelgium = (lat: number, lng: number) =>
    lat >= BE_BBOX.south && lat <= BE_BBOX.north && lng >= BE_BBOX.west && lng <= BE_BBOX.east;
  if (!inBelgium(fromLat, fromLng) && !inBelgium(toLat, toLng)) return null;

  const stations = await getAllStations();

  // Max snap distance ~20 km — keep results relevant to the Belgian rail network
  const MAX_SNAP_DIST_DEG = 0.18; // ~20 km at European latitudes

  function nearestStation(lat: number, lng: number): IrailStation | null {
    let best: IrailStation | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const s of stations) {
      const dist = (s.lat - lat) ** 2 + (s.lng - lng) ** 2;
      if (dist < bestDist) {
        bestDist = dist;
        best = s;
      }
    }
    // Reject if the nearest station is too far away
    if (bestDist > MAX_SNAP_DIST_DEG ** 2) return null;
    return best;
  }

  const fromStation = nearestStation(fromLat, fromLng);
  const toStation = nearestStation(toLat, toLng);
  if (!fromStation || !toStation) return null;

  const origin = { lat: fromLat, lng: fromLng };
  const destination = { lat: toLat, lng: toLng };
  // iRail takes whole minutes, so round to the side that is still in time.
  const { date, time } = brusselsWallClock(
    new Date(
      arriveBy
        ? Math.floor(when.getTime() / MINUTE_MS) * MINUTE_MS -
            stationWalk(destination, toStation).minutes * MINUTE_MS
        : Math.ceil(when.getTime() / MINUTE_MS) * MINUTE_MS +
            stationWalk(origin, fromStation).minutes * MINUTE_MS,
    ),
  );

  const params = new URLSearchParams({
    from: fromStation.id,
    to: toStation.id,
    date: irailDate(date),
    time: time.slice(0, 5).replace(":", ""),
    timeSel: arriveBy ? "arrival" : "departure",
    format: "json",
    lang: "en",
  });
  let data: unknown;
  try {
    data = await irailJson(`${BASE_URL}/connections?${params}`, "connections");
  } catch (error) {
    // iRail answers 404 when it finds no connection between the stations.
    if (isNotFound(error)) return null;
    throw error;
  }
  const { connection } = parseProviderPayload(
    z.object({ connection: z.array(z.unknown()) }),
    data,
    "iRail connections",
  );
  const connections = parseProviderRecords(connectionSchema, connection, "iRail connections");

  const localNames = new Map(stations.map((s) => [s.englishName, s.name]));
  const all = connections.map((conn) =>
    connectionToItinerary(conn, fromStation, toStation, origin, destination, localNames),
  );
  // Listed by time, so the last ones that arrive in time are the closest to a
  // deadline. iRail compares the timetable; a delay can miss it.
  const itineraries = arriveBy
    ? all.filter(({ endTime }) => Date.parse(endTime) <= when.getTime()).slice(-numItineraries)
    : all.slice(0, numItineraries);
  if (itineraries.length === 0) return null;
  return {
    from: { name: fromStation.name, ...origin },
    to: { name: toStation.name, ...destination },
    itineraries,
  };
}
