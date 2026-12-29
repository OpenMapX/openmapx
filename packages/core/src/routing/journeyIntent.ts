import z from "zod/v4";
import { persistedPlaceIdSchema, savedIdsSchema } from "../api/contracts/saved/identity";
import { TRANSIT_ACCESS_OPTIONS, TRANSIT_PREFER_OPTIONS } from "../constants/transit";
import {
  formatLinkBoolean,
  formatLngLat,
  MAX_MAP_QUERY_LENGTH,
  MAP_LINK_PARAMS as P,
  parseLinkBoolean,
  parseLngLatParam,
  setCsvParam,
  splitCsv,
} from "../deep-links/mapLinkParams";
import { PANEL } from "../panels/ids";
import type { DirectionsState } from "../stores/directionsStore";
import type { LngLat } from "../types/geometry";
import { savedPlaceIds, validSavedIdentity } from "../types/placeIds";
import type { TravelMode, Waypoint, WaypointSchedule } from "../types/routing";
import { createBoundedIntlCache } from "../utils/intlCache";
import {
  BIKE_HILL_PREFERENCES,
  BIKE_PROFILES,
  type BikeRoutingOptions,
  bicycleOptions,
  isBikeHillPreference,
  isBikeProfile,
  isBikeSpeedKmh,
} from "./bicycleOptions";

export const MAX_DIRECTIONS_WAYPOINTS = 10;
const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);

const placeSchema = z
  .strictObject({
    placeId: persistedPlaceIdSchema.nullable(),
    ids: savedIdsSchema.optional(),
    routingEntrance: z.tuple([longitude, latitude]).optional(),
  })
  .refine(validSavedIdentity);

export function waypointPlace(
  source: Parameters<typeof savedPlaceIds>[0] & {
    placeId?: string | null;
    routingEntrance?: LngLat;
  },
): Waypoint["place"] {
  const identity = savedPlaceIds({ id: source.placeId ?? source.id, ids: source.ids });
  if (!identity.placeId) return undefined;
  const parsed = placeSchema.safeParse({ ...identity, routingEntrance: source.routingEntrance });
  // A provider can supply more aliases than a saved reference can hold.
  if (parsed.success) return parsed.data;
  if (source.routingEntrance) {
    const entrance = placeSchema.safeParse({
      placeId: identity.placeId,
      routingEntrance: source.routingEntrance,
    });
    if (entrance.success) return entrance.data;
  }
  return identity.placeId ? { placeId: identity.placeId } : undefined;
}

const validTimeZones = createBoundedIntlCache<true, typeof Intl.DateTimeFormat>();

function isValidTimeZone(timeZone: string): boolean {
  if (validTimeZones.get(Intl.DateTimeFormat, timeZone)) return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    validTimeZones.set(Intl.DateTimeFormat, timeZone, true);
    return true;
  } catch {
    return false;
  }
}

export const journeyWaypointSchema = z.strictObject({
  lat: latitude,
  lng: longitude,
  label: z.string().max(200).optional(),
  place: placeSchema.optional(),
});
export const journeyScheduleSchema = z.strictObject({
  departAfter: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
    .optional(),
  arriveBy: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
    .optional(),
  fixedAt: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
    .optional(),
  dwellSeconds: z.number().int().min(0).max(86400).optional(),
  timeZone: z.string().max(256).refine(isValidTimeZone).optional(),
});

const transitSchema = z.strictObject({
  transitPreferredModes: z.array(z.enum(TRANSIT_PREFER_OPTIONS)).max(TRANSIT_PREFER_OPTIONS.length),
  transitRoutePreference: z.enum(["best", "fewerTransfers", "lessWalking"]),
  transitAccessMode: z.enum(TRANSIT_ACCESS_OPTIONS),
  wheelchairRequired: z.boolean(),
  maxTransfers: z.number().int().min(0).max(8).nullable(),
  transferBuffer: z.enum(["standard", "relaxed", "extra"]),
  requireBikeTransport: z.boolean(),
  deutschlandticketOnly: z.boolean(),
});

/** Format a Date as a `datetime-local` input value (`YYYY-MM-DDTHH:mm`, local wall-clock). */
export function toDateTimeLocalString(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const instant = z.iso.datetime({ offset: true });
const localTime = z.iso
  .datetime({ local: true, precision: -1 })
  .refine((value) => !value.endsWith("Z"));
function validTime(mode: string | null, time: string) {
  return (mode === "transit" ? instant : localTime).safeParse(time).success;
}

const details = z.strictObject({
  timeMode: z.enum(["depart", "arrive"]).optional(),
  tripTime: z.union([instant, localTime]).optional(),
  isEvMode: z.literal(true).optional(),
  transit: transitSchema.optional(),
});

const journeyLinkDetailsSchema = details.extend({
  places: z.array(placeSchema.nullable()).max(MAX_DIRECTIONS_WAYPOINTS).optional(),
  bikeHillPreference: z.enum(BIKE_HILL_PREFERENCES).optional(),
});

const journey = z.strictObject({
  version: z.literal(2),
  mode: z.enum(["driving", "walking", "cycling", "motorcycle", "transit"]),
  waypoints: z.array(journeyWaypointSchema).min(2).max(MAX_DIRECTIONS_WAYPOINTS),
  schedules: z
    .array(journeyScheduleSchema.nullable())
    .min(2)
    .max(MAX_DIRECTIONS_WAYPOINTS)
    .optional(),
  avoidHighways: z.boolean().optional(),
  avoidTolls: z.boolean().optional(),
  avoidFerries: z.boolean().optional(),
  bikeProfile: z.enum(BIKE_PROFILES).optional(),
  bikeHillPreference: z.enum(BIKE_HILL_PREFERENCES).optional(),
  bikePreferQuietRoads: z.boolean().optional(),
  bikePreferSmoothSurfaces: z.boolean().optional(),
  bikeSpeedKmh: z.number().min(5).max(60).optional(),
  ...details.shape,
});

export type JourneyIntent = z.infer<typeof journey>;
function validJourney(value: JourneyIntent) {
  return (
    (!value.schedules || value.schedules.length === value.waypoints.length) &&
    Boolean(value.timeMode) === Boolean(value.tripTime) &&
    (!value.tripTime || validTime(value.mode, value.tripTime)) &&
    (!value.transit || value.mode === "transit") &&
    (!value.isEvMode ||
      (value.mode === "driving" && value.timeMode !== "arrive" && value.waypoints.length === 2))
  );
}
export const journeyIntentSchema = journey.refine(validJourney);
/** The URL can also represent an unfinished draft with empty stop slots. */
export type JourneyDraft = Omit<JourneyIntent, "version" | "waypoints" | "schedules" | "mode"> & {
  mode: TravelMode;
  waypoints: readonly Pick<Waypoint, "coords" | "label" | "place" | "schedule">[];
};

export function journeyDraft(
  state: DirectionsState,
  waypoints: readonly Waypoint[] = state.waypoints,
): JourneyDraft {
  const transit = state.mode === "transit";
  const timeMode = transit ? state.transitTimeMode : state.timeMode;
  const time = transit
    ? timeMode === "arrive"
      ? state.transitArrivalTime
      : state.transitDepartureTime
    : state.tripTime;
  return {
    mode: state.mode,
    waypoints,
    avoidHighways: state.avoidHighways,
    avoidTolls: state.avoidTolls,
    avoidFerries: state.avoidFerries,
    ...bicycleOptions(state.mode, state),
    ...(state.isEvMode && { isEvMode: true as const }),
    ...(timeMode !== "now" &&
      time instanceof Date &&
      Number.isFinite(time.getTime()) && {
        timeMode,
        tripTime: transit ? time.toISOString() : toDateTimeLocalString(time),
      }),
    ...(transit && {
      bikeHillPreference: state.bikeHillPreference,
      transit: {
        transitPreferredModes: state.transitPreferredModes,
        transitRoutePreference: state.transitRoutePreference,
        transitAccessMode: state.transitAccessMode,
        wheelchairRequired: state.wheelchairRequired,
        maxTransfers: state.maxTransfers,
        transferBuffer: state.transferBuffer,
        requireBikeTransport: state.requireBikeTransport,
        deutschlandticketOnly: state.deutschlandticketOnly,
      },
    }),
  };
}

export function encodeJourneyIntent(draft: JourneyDraft): JourneyIntent | null {
  return (
    journeyIntentSchema.safeParse({
      ...draft,
      version: 2,
      waypoints: draft.waypoints.map(({ coords, label, place }) =>
        coords ? { lng: coords[0], lat: coords[1], label: label.slice(0, 200), place } : null,
      ),
      schedules: draft.waypoints.some((w) => w.schedule)
        ? draft.waypoints.map((w) => w.schedule ?? null)
        : undefined,
    }).data ?? null
  );
}

export function decodeJourneyIntent(intent: JourneyIntent): JourneyDraft {
  const { schedules, waypoints, ...options } = intent;
  return {
    ...options,
    waypoints: waypoints.map(({ lat, lng, label, place }, i) => ({
      coords: [lng, lat] as LngLat,
      label: label ?? "",
      place,
      schedule: schedules?.[i] ?? undefined,
    })),
  };
}

/**
 * The journey with a stop added on the way. `route` lists the points the new
 * route visits: the current position, then the stops still ahead, with the new
 * one at `index`. Counting back from the last one keeps the stops already
 * passed.
 */
export function journeyWithStop(
  journey: JourneyIntent,
  route: readonly LngLat[],
  { index, waypoint }: { index: number; waypoint: JourneyIntent["waypoints"][number] },
): JourneyIntent {
  const at = journey.waypoints.length + 1 - route.length + index;
  const waypoints = [...journey.waypoints];
  const schedules = journey.schedules?.slice();
  waypoints.splice(at, 0, waypoint);
  schedules?.splice(at, 0, null);
  return { ...journey, waypoints, schedules };
}

/** The journey without the stop at `index` of its points. */
export function journeyWithoutStop(journey: JourneyIntent, index: number): JourneyIntent {
  const kept = (_: unknown, i: number) => i !== index;
  return {
    ...journey,
    waypoints: journey.waypoints.filter(kept),
    schedules: journey.schedules?.filter(kept),
  };
}

export interface LabeledPointDeepLink {
  coords: LngLat;
  label: string;
}

export function formatLabeledPoint(point: LabeledPointDeepLink): string {
  const prefix = formatLngLat(point.coords);
  return point.label ? `${prefix},${point.label}` : prefix;
}

export function parseLabeledPoint(value: string | null): LabeledPointDeepLink | null {
  if (!value) return null;
  const parts = value.split(",");
  if (parts.length < 2) return null;
  const coords = parseLngLatParam(`${parts[0]},${parts[1]}`);
  if (!coords) return null;
  return { coords, label: parts.slice(2).join(",").trim() };
}

/** The cycling parameters of a link, booleans as `1`/`0`; none for another mode. */
function writeBikeParams(
  params: URLSearchParams,
  mode: string | undefined,
  options: BikeRoutingOptions,
): void {
  if (mode !== "cycling") return;
  const bike = bicycleOptions("cycling", options);
  if (bike.bikeProfile) params.set(P.bikeProfile, bike.bikeProfile);
  if (bike.bikeHillPreference) params.set(P.bikeHillPreference, bike.bikeHillPreference);
  params.set(P.bikePreferQuietRoads, formatLinkBoolean(bike.bikePreferQuietRoads === true));
  params.set(P.bikePreferSmoothSurfaces, formatLinkBoolean(bike.bikePreferSmoothSurfaces === true));
  if (bike.bikeSpeedKmh !== undefined) params.set(P.bikeSpeedKmh, String(bike.bikeSpeedKmh));
}

/** The `avoid` list of a link, or nothing when no road class is avoided. */
function writeAvoidParam(
  params: URLSearchParams,
  options: { avoidHighways?: boolean; avoidTolls?: boolean; avoidFerries?: boolean },
): void {
  setCsvParam(params, P.avoid, [
    options.avoidHighways ? "highways" : "",
    options.avoidTolls ? "tolls" : "",
    options.avoidFerries ? "ferries" : "",
  ]);
}

type JourneyOptions = Omit<JourneyDraft, "waypoints" | "mode"> & {
  mode?: string;
};
type LinkStop = Pick<Waypoint, "coords" | "place" | "schedule"> & { label?: string };
type DirectionsShareTarget = JourneyOptions & { waypoints: readonly LinkStop[] };

/** Write the current directions draft within the installed app’s map query limit. */
export function writeJourneyParams(params: URLSearchParams, target: DirectionsShareTarget) {
  const mapKeys = new Set(params.keys());
  if (!params.has(P.panel)) params.set(P.panel, PANEL.DIRECTIONS);
  if (target.mode && target.mode !== "driving") params.set(P.travelMode, target.mode);
  writeBikeParams(params, target.mode, target);
  writeAvoidParam(params, target);
  for (const value of formatWaypointParams(target.waypoints)) params.append(P.waypoint, value);
  const schedule = formatScheduleParam(target.waypoints);
  if (schedule) params.set(P.schedule, schedule);
  const { timeMode, tripTime, isEvMode, transit } = target;
  const places = target.waypoints.some((w) => w.place)
    ? target.waypoints.map((w) => w.place ?? null)
    : undefined;
  const writeDetails = (refs: typeof places) => {
    if (!refs && !timeMode && !isEvMode && !transit) {
      params.delete(P.journey);
      return;
    }
    params.set(
      P.journey,
      JSON.stringify({
        places: refs,
        timeMode,
        tripTime,
        isEvMode,
        transit,
        bikeHillPreference: transit ? target.bikeHillPreference : undefined,
      }),
    );
  };
  const tooLong = () => params.toString().length + 1 > MAX_MAP_QUERY_LENGTH;
  writeDetails(places);
  if (places && tooLong()) {
    writeDetails(
      places.map((p) => p && { placeId: p.placeId, routingEntrance: p.routingEntrance }),
    );
    if (tooLong()) writeDetails(undefined);
  }
  // Even the names alone can exceed the shell limit, especially after escaping.
  if (tooLong()) {
    params.delete(P.waypoint);
    for (const { coords } of target.waypoints)
      params.append(P.waypoint, coords ? formatLngLat(coords) : "");
  }
  // Prefer the stops over bulky map state (for example a measurement trace).
  if (tooLong()) {
    for (const key of Object.values(P)) if (mapKeys.has(key)) params.delete(key);
    params.set(P.panel, PANEL.DIRECTIONS);
  }
  if (tooLong()) {
    for (const key of mapKeys) if (key !== P.panel) params.delete(key);
  }
  if (schedule && tooLong()) params.delete(P.schedule);
}

function readJourneyDetails(raw: string | null) {
  if (!raw) return {};
  try {
    return journeyLinkDetailsSchema.safeParse(JSON.parse(raw)).data ?? {};
  } catch {
    return {};
  }
}

const SCHEDULE_PARAM_VERSION = 1;

const SCHEDULE_KEYS: Record<string, "departAfter" | "arriveBy" | "fixedAt" | "timeZone"> = {
  d: "departAfter",
  a: "arriveBy",
  f: "fixedAt",
  z: "timeZone",
};

/**
 * Records are separated by `;`, fields within a record by `,`. Not by `:`:
 * a wall clock contains one, and a comma appears in neither `YYYY-MM-DDTHH:mm`
 * nor an IANA zone id.
 */
export function parseScheduleParam(value: string | null): Record<number, WaypointSchedule> {
  if (!value || value.length > MAX_MAP_QUERY_LENGTH) return {};
  const separator = value.indexOf("|");
  if (separator < 0) return {};
  const version = value.slice(0, separator);
  const body = value.slice(separator + 1);
  if (Number(version) !== SCHEDULE_PARAM_VERSION || !body) return {};

  const result: Record<number, WaypointSchedule> = {};
  const records = body.split(";", MAX_DIRECTIONS_WAYPOINTS + 1);
  if (records.length > MAX_DIRECTIONS_WAYPOINTS) return {};
  for (const record of records) {
    const [rawIndex, ...fields] = record.split(",");
    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_DIRECTIONS_WAYPOINTS) continue;

    const schedule: WaypointSchedule = {};

    for (const field of fields) {
      const eq = field.indexOf("=");
      if (eq < 0) continue;
      const key = field.slice(0, eq);
      const raw = field.slice(eq + 1);
      if (key === "w" || key === "s") {
        const n = Number(raw);
        schedule.dwellSeconds = Number.isInteger(n) ? n * (key === "w" ? 60 : 1) : NaN;
        continue;
      }
      const target = SCHEDULE_KEYS[key];
      if (target) schedule[target] = raw;
    }
    const parsed = journeyScheduleSchema.safeParse(schedule);
    if (parsed.success && Object.keys(parsed.data).length > 0) result[index] = parsed.data;
  }
  return result;
}

/**
 * The `waypoint` values for a directions route: one per slot once any slot has
 * a place, a blank slot as an empty value so the slots after it (and the
 * `schedule` indices, which count every slot) keep their position.
 */
export function formatWaypointParams(waypoints: readonly LinkStop[]): string[] {
  if (!waypoints.some((waypoint) => waypoint.coords)) return [];
  return waypoints.map((waypoint) =>
    waypoint.coords
      ? formatLabeledPoint({ coords: waypoint.coords, label: waypoint.label ?? "" })
      : "",
  );
}

/**
 * `null` when no waypoint is constrained, so an ordinary link is unchanged.
 * Indices count every slot, blank ones included, matching `formatWaypointParams`.
 */
export function formatScheduleParam(waypoints: readonly LinkStop[]): string | null {
  const records: string[] = [];
  waypoints.forEach((waypoint, index) => {
    const schedule = waypoint.schedule;
    if (!schedule) return;
    const fields: string[] = [];
    if (schedule.departAfter) fields.push(`d=${schedule.departAfter}`);
    if (schedule.arriveBy) fields.push(`a=${schedule.arriveBy}`);
    if (schedule.fixedAt) fields.push(`f=${schedule.fixedAt}`);
    if (schedule.timeZone) fields.push(`z=${schedule.timeZone}`);
    const seconds = schedule.dwellSeconds;
    if (seconds !== undefined)
      fields.push(seconds % 60 === 0 ? `w=${seconds / 60}` : `s=${seconds}`);
    if (fields.length > 0) records.push([index, ...fields].join(","));
  });
  return records.length > 0 ? `${SCHEDULE_PARAM_VERSION}|${records.join(";")}` : null;
}

export function readJourneyParams(params: URLSearchParams) {
  if (params.toString().length + 1 > MAX_MAP_QUERY_LENGTH) return undefined;
  const slots = params.getAll(P.waypoint);
  if (slots.length > MAX_DIRECTIONS_WAYPOINTS) return undefined;
  const mode = params.get(P.travelMode);
  const avoid = splitCsv(params.get(P.avoid));
  const details = readJourneyDetails(params.get(P.journey));
  const points = slots.map(parseLabeledPoint);
  const bikeProfile = params.get(P.bikeProfile);
  const bikeHillPreference = params.get(P.bikeHillPreference);
  const bikeSpeedKmh = Number(params.get(P.bikeSpeedKmh));

  return params.has(P.waypoint) || mode !== null || params.get(P.panel) === PANEL.DIRECTIONS
    ? {
        mode: mode ?? undefined,
        ...(mode === "cycling"
          ? bicycleOptions("cycling", {
              bikeProfile: isBikeProfile(bikeProfile) ? bikeProfile : undefined,
              bikeHillPreference: isBikeHillPreference(bikeHillPreference)
                ? bikeHillPreference
                : undefined,
              bikePreferQuietRoads: parseLinkBoolean(params.get(P.bikePreferQuietRoads)),
              bikePreferSmoothSurfaces: parseLinkBoolean(params.get(P.bikePreferSmoothSurfaces)),
              bikeSpeedKmh: isBikeSpeedKmh(bikeSpeedKmh) ? bikeSpeedKmh : undefined,
            })
          : {}),
        avoidHighways: avoid.includes("highways"),
        avoidTolls: avoid.includes("tolls"),
        avoidFerries: avoid.includes("ferries"),
        // Schedules address the original slots, including unreadable ones.
        waypoints: points.map((point, index) => {
          const place = details.places?.length === points.length && details.places[index];
          if (!point || !place) return point;
          const { routingEntrance, ...identity } = place;
          // A link is a preview, not evidence that another point is an entrance.
          return {
            ...point,
            place:
              routingEntrance &&
              routingEntrance[0] === point.coords[0] &&
              routingEntrance[1] === point.coords[1]
                ? place
                : identity,
          };
        }),
        ...(details.timeMode &&
          details.tripTime &&
          validTime(mode, details.tripTime) && {
            timeMode: details.timeMode,
            tripTime: details.tripTime,
          }),
        ...(mode === "transit" &&
          details.transit && {
            transit: details.transit,
            bikeHillPreference: details.bikeHillPreference,
          }),
        ...((!mode || mode === "driving") &&
          points.length === 2 &&
          details.timeMode !== "arrive" &&
          details.isEvMode && { isEvMode: true as const }),
        schedules: parseScheduleParam(params.get(P.schedule)),
      }
    : undefined;
}
