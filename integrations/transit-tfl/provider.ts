import { FetchJsonHttpError } from "@openmapx/core";
import {
  type IntegrationContext,
  ProviderInputError,
  ProviderPayloadError,
  parseProviderPayload,
  parseProviderRecords,
} from "@openmapx/integration-framework";
import { createKeyedTransitClient } from "@openmapx/integration-framework/keyed-transit-client";
import { oldestDataAsOf, upstreamDataAsOf } from "@openmapx/mobility-core/freshness";
import type {
  AlertSeverity,
  Departure,
  DepartureBoard,
  RouteStop,
  ServiceAlert,
  TransitStop,
  TransportMode,
} from "@openmapx/mobility-core/transit";
import { z } from "zod";

const BASE_URL = "https://api.tfl.gov.uk";
const MAX_RADIUS = 1000;

const MODE_MAP: Record<string, TransportMode> = {
  tube: "subway",
  dlr: "subway",
  "elizabeth-line": "rail",
  "national-rail": "rail",
  overground: "rail",
  bus: "bus",
  coach: "bus",
  "replacement-bus": "bus",
  tram: "tram",
  "river-bus": "ferry",
  "river-tour": "ferry",
  "cable-car": "cable_car",
};

export function createTflAccess(ctx: IntegrationContext) {
  return createKeyedTransitClient(ctx, {
    sourceId: "tfl",
    origin: BASE_URL,
    credential: { query: "app_key" },
    policy: { id: "tfl-registered", durationMs: 60000, limit: 500, minIntervalMs: 0 },
  });
}
export type TflAccess = ReturnType<typeof createTflAccess>;

/**
 * Fetch a TfL resource whose failure must not read as "nothing here". Request
 * URLs carry the app key, so the upstream error stays on the cause, where
 * provider health reads its status, and out of the message.
 */
async function tflJson(
  access: TflAccess,
  url: string,
  what: string,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await access.get(url, undefined, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`TfL ${what} unavailable`, { cause: error });
  }
}

/**
 * Fetch a TfL resource whose path carries an identifier the caller supplied.
 * A 404 there means TfL does not know that identifier: bad caller input, which
 * must not count against TfL's health.
 */
async function tflKeyedJson(
  access: TflAccess,
  url: string,
  what: string,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await tflJson(access, url, what, signal);
  } catch (error) {
    if (isNotFound(error))
      throw new ProviderInputError(`Unknown TfL ${what} identifier`, { cause: error });
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && error.cause instanceof FetchJsonHttpError
    ? error.cause.status === 404
    : false;
}

function mapTflMode(modeName: string): TransportMode {
  return MODE_MAP[modeName] ?? "bus";
}

const optionalText = z.string().nullish();
const latitude = z.number().finite().min(-90).max(90);
const longitude = z.number().finite().min(-180).max(180);

/** StopPoint and search-match fields the adapter maps; coordinates are required. */
const stopPointSchema = z
  .object({
    naptanId: optionalText,
    id: optionalText,
    commonName: optionalText,
    name: optionalText,
    lat: latitude,
    lon: longitude,
    modes: z.array(z.string()).nullish(),
    platformCode: optionalText,
  })
  .refine((stop) => Boolean(stop.naptanId || stop.id), { message: "stop has no identifier" });
type TflStopPoint = z.infer<typeof stopPointSchema>;

const lineStatusSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  lineStatuses: z
    .array(
      z.object({
        statusSeverity: z.number().nullish(),
        statusSeverityDescription: optionalText,
        reason: optionalText,
      }),
    )
    .nullish(),
});
type TflLineStatus = z.infer<typeof lineStatusSchema>;

const sequenceStopSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  lat: latitude.nullish(),
  lon: longitude.nullish(),
});

const disruptionSchema = z.object({
  category: optionalText,
  categoryDescription: optionalText,
  description: optionalText,
  additionalInfo: optionalText,
  disruptedRouteId: optionalText,
});

/** A live prediction; TfL publishes no scheduled time, only the expected one. */
const predictionSchema = z.object({
  vehicleId: optionalText,
  lineId: optionalText,
  lineName: optionalText,
  modeName: optionalText,
  destinationName: optionalText,
  towards: optionalText,
  platformName: optionalText,
  timeToStation: z.number().finite(),
  expectedArrival: z.iso.datetime({ offset: true }),
  timestamp: optionalText,
});

function modesFromStopPoint(s: TflStopPoint): TransportMode[] {
  // s.modes is the authoritative list of transport modes for this stop point
  if (!s.modes?.length) return ["bus"];
  const unique = [...new Set(s.modes.map(mapTflMode))];
  return unique.length ? unique : ["bus"];
}

function normalizeStop(s: TflStopPoint): TransitStop {
  const naptanId = s.naptanId?.trim() ?? "";
  return {
    id: `tfl:${s.naptanId ?? s.id}`,
    ...(naptanId ? { codes: [{ value: naptanId, namespace: "naptan" as const }] } : {}),
    name: s.commonName ?? s.name ?? "Unknown",
    lat: s.lat,
    lng: s.lon,
    modes: modesFromStopPoint(s),
    platformCode: s.platformCode ?? undefined,
    provider: "tfl",
  };
}

export async function getStops(
  access: TflAccess,
  lat: number,
  lng: number,
  radiusMeters: number,
): Promise<TransitStop[]> {
  if (!access.configured) return [];

  const clampedRadius = Math.min(Math.round(radiusMeters), MAX_RADIUS);
  const params = new URLSearchParams({
    lat: String(lat),
    lon: String(lng),
    radius: String(clampedRadius),
    stoptypes: "NaptanMetroStation,NaptanRailStation,NaptanPublicBusCoachTram,NaptanFerryBerth",
  });

  const data = await tflJson(access, `${BASE_URL}/StopPoint?${params}`, "nearby stops");
  const { stopPoints } = parseProviderPayload(
    z.object({ stopPoints: z.array(z.unknown()) }),
    data,
    "TfL nearby stops",
  );
  return parseProviderRecords(stopPointSchema, stopPoints, "TfL nearby stops").map(normalizeStop);
}

/** Each method addresses one resource. Dot segments change the endpoint
 * even after encodeURIComponent and lists are different operations. */
function pathId(value: string) {
  const id = value.startsWith("tfl:") ? value.slice(4) : value;
  if (!id || id === "." || id === ".." || id.includes(","))
    throw new ProviderInputError("Invalid TfL identifier");
  return id;
}

export async function getStop(access: TflAccess, stopId: string): Promise<TransitStop | null> {
  if (!access.configured) return null;
  const naptanId = pathId(stopId);
  let data: unknown;
  try {
    data = await tflJson(access, `${BASE_URL}/StopPoint/${encodeURIComponent(naptanId)}`, "stop");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  return normalizeStop(parseProviderPayload(stopPointSchema, data, "TfL stop"));
}

export async function searchByName(
  access: TflAccess,
  query: string,
  limit = 10,
  signal?: AbortSignal,
): Promise<TransitStop[]> {
  if (!access.configured) return [];
  // An empty, "." or ".." path segment collapses during URL normalisation and
  // would query a different TfL path, whose failure would count against TfL.
  // Such text names no stop.
  if (query === "" || query === "." || query === "..") return [];
  const params = new URLSearchParams({
    maxResults: String(Math.min(limit, 50)),
  });
  // Search text is not an identifier: TfL answers unmatched text with no
  // matches, so a 404 here means the endpoint broke and counts as a failure.
  const data = await tflJson(
    access,
    `${BASE_URL}/StopPoint/Search/${encodeURIComponent(query)}?${params}`,
    "stop search",
    signal,
  );
  // TfL omits `matches` when nothing matched.
  const { matches } = parseProviderPayload(
    z.object({ matches: z.array(z.unknown()).nullish() }),
    data,
    "TfL stop search",
  );
  return parseProviderRecords(stopPointSchema, matches ?? [], "TfL stop search")
    .slice(0, limit)
    .map(normalizeStop);
}

/**
 * TfL line-status codes (GET /Line/Meta/Severity). Above 10 the scale is not
 * ordered by badness: 11–17 and 19 are disruptions or notices, 18 means no
 * issues and 20 is the routine end of service. Null means no alert.
 */
function mapTflSeverity(code: number): AlertSeverity | null {
  switch (code) {
    case 10: // Good Service
    case 18: // No Issues
    case 20: // Service Closed (overnight); "No Service" for national-rail
      return null;
    case 16: // Not Running
      return "severe";
    case 11: // Part Closed
    case 12: // Exit Only
    case 13: // No Step Free Access
    case 15: // Diverted
    case 17: // Issues Reported
      return "warning";
    case 14: // Change of frequency
    case 19: // Information
      return "info";
  }
  if (code > 10) return "info"; // a code TfL may add later: show, do not hide
  if (code >= 9) return "info";
  if (code >= 5) return "warning";
  if (code >= 1) return "severe";
  return "critical";
}

function stripTags(text: string): string {
  // Repeat until stable, so that removing one tag cannot leave another behind.
  let current = text;
  let previous: string;
  do {
    previous = current;
    current = current.replace(/<[^>]+>/g, "");
  } while (current !== previous);
  return current;
}

/** One alert per distinct alerting status code on the line. */
function lineToAlerts(line: TflLineStatus): ServiceAlert[] {
  const byCode = new Map<number, ServiceAlert>();
  for (const status of line.lineStatuses ?? []) {
    const code = status.statusSeverity;
    if (code === null || code === undefined) continue;
    const severity = mapTflSeverity(code);
    if (!severity) continue;
    const reason = status.reason ? stripTags(status.reason) : undefined;
    const existing = byCode.get(code);
    if (existing) {
      // Same status on another section: keep one card, list each reason once.
      if (reason && !existing.description?.split("\n\n").includes(reason))
        existing.description = existing.description
          ? `${existing.description}\n\n${reason}`
          : reason;
      continue;
    }
    byCode.set(code, {
      id: `tfl:status:${line.id}:${code}`,
      providers: ["tfl"],
      severity,
      effect: status.statusSeverityDescription ?? undefined,
      title: `${line.name}: ${status.statusSeverityDescription ?? ""}`,
      description: reason,
      affectedRouteIds: [`tfl:${line.id}`],
      affectedStopIds: [],
      activePeriods: [],
    });
  }
  return [...byCode.values()];
}

export async function getRouteAlerts(access: TflAccess, lineId: string): Promise<ServiceAlert[]> {
  if (!access.configured) return [];
  const rawId = pathId(lineId);
  const what = "line status";
  const data = await tflKeyedJson(
    access,
    `${BASE_URL}/Line/${encodeURIComponent(rawId)}/Status`,
    what,
  );
  const lines = parseProviderPayload(z.array(z.unknown()), data, `TfL ${what}`);
  const alerts: ServiceAlert[] = [];
  for (const line of parseProviderRecords(lineStatusSchema, lines, `TfL ${what}`)) {
    alerts.push(...lineToAlerts(line));
  }
  return alerts;
}

const sequenceSchema = z.object({
  stopPointSequences: z.array(z.object({ stopPoint: z.array(sequenceStopSchema) })),
  orderedLineRoutes: z.array(z.object({ naptanIds: z.array(z.string().min(1)).min(2) })).nullish(),
});

/** A line detail displays a single path. Branch fragments alone cannot be
 * concatenated: only an ordered route identifies the connections and loops. */
function selectSequence(payload: unknown, hint: string | undefined) {
  const { stopPointSequences, orderedLineRoutes } = parseProviderPayload(
    sequenceSchema,
    payload,
    "TfL route sequence",
  );
  const points = stopPointSequences.flatMap((sequence) => sequence.stopPoint);
  const byId = new Map(points.map((stop) => [stop.id, stop]));
  const paths = orderedLineRoutes?.length
    ? orderedLineRoutes.map((r) => r.naptanIds)
    : stopPointSequences.length === 1 && points.length >= 2
      ? [points.map((stop) => stop.id)]
      : [];
  const candidates = new Map(
    paths.filter((ids) => !hint || ids.includes(hint)).map((ids) => [JSON.stringify(ids), ids]),
  );
  if (candidates.size !== 1) return [];
  const [path] = candidates.values();
  return (path ?? []).map((id, sequence): RouteStop => {
    const point = byId.get(id);
    if (!point) throw new ProviderPayloadError("TfL sequence references an unknown stop");
    return {
      id: `tfl:${point.id}`,
      name: point.name,
      ...(point.lat != null && point.lon != null ? { lat: point.lat, lng: point.lon } : {}),
      sequence: sequence + 1,
    };
  });
}

export async function getRouteStopSequence(
  access: TflAccess,
  lineId: string,
  hintStopId?: string,
): Promise<RouteStop[]> {
  if (!access.configured) return [];
  const id = pathId(lineId);
  const hint = hintStopId?.startsWith("tfl:") ? hintStopId.slice(4) : undefined;
  // This is a line overview, not an itinerary. Prefer the standard outbound
  // order, then check inbound for one-way stops and asymmetric routes.
  for (const direction of ["outbound", "inbound"] as const) {
    const payload = await tflKeyedJson(
      access,
      `${BASE_URL}/Line/${encodeURIComponent(id)}/Route/Sequence/${direction}`,
      "route sequence",
    );
    const stops = selectSequence(payload, hint);
    if (stops.length) return stops;
  }
  return [];
}

export async function getStopAlerts(access: TflAccess, stopId: string): Promise<ServiceAlert[]> {
  if (!access.configured) return [];
  const naptanId = pathId(stopId);
  const data = await tflKeyedJson(
    access,
    `${BASE_URL}/StopPoint/${encodeURIComponent(naptanId)}/Disruption`,
    "stop alerts",
  );
  const disruptions = parseProviderPayload(z.array(z.unknown()), data, "TfL stop alerts");
  return parseProviderRecords(disruptionSchema, disruptions, "TfL stop alerts")
    .map((d): ServiceAlert => {
      // Map TfL disruption category to severity
      let severity: AlertSeverity = "warning";
      const cat = (d.category ?? d.categoryDescription ?? "").toLowerCase();
      if (/closure|suspend|cancel/.test(cat)) severity = "severe";
      else if (/information|planned/.test(cat)) severity = "info";

      return {
        id: `tfl:disruption:${naptanId}:${d.disruptedRouteId ?? d.description?.slice(0, 30) ?? "unknown"}`,
        providers: ["tfl"],
        severity,
        title: d.description ?? "Service disruption",
        description: d.additionalInfo ?? undefined,
        affectedRouteIds: d.disruptedRouteId ? [`tfl:${d.disruptedRouteId}`] : [],
        affectedStopIds: [`tfl:${naptanId}`],
        activePeriods: [],
      };
    })
    .filter((a) => a.title);
}

/**
 * Live arrival predictions at a stop. Each prediction carries the time TfL made
 * it; the board's age is the oldest of them.
 */
export async function getDepartures(
  access: TflAccess,
  stopId: string,
  minutes: number,
): Promise<DepartureBoard> {
  if (!access.configured) return { departures: [] };

  const naptanId = pathId(stopId);
  const data = await tflKeyedJson(
    access,
    `${BASE_URL}/StopPoint/${encodeURIComponent(naptanId)}/Arrivals`,
    "timetable",
  );
  const arrivals = parseProviderPayload(z.array(z.unknown()), data, "TfL timetable");
  const cutoff = minutes * 60;
  const inWindow = parseProviderRecords(predictionSchema, arrivals, "TfL timetable")
    // Filter to the requested time window
    .filter((arr) => arr.timeToStation <= cutoff)
    // Sort ascending by arrival time
    .sort((a, b) => a.timeToStation - b.timeToStation);
  const dataAsOf = oldestDataAsOf(inWindow.map((arr) => upstreamDataAsOf(arr.timestamp)));
  return {
    ...(dataAsOf ? { dataAsOf } : {}),
    departures: inWindow.map((arr): Departure => {
      const expectedAt = arr.expectedArrival;
      return {
        tripId: arr.vehicleId ?? "",
        route: {
          id: `tfl:${arr.lineId ?? ""}`,
          shortName: arr.lineName ?? arr.lineId ?? "",
          longName: arr.lineName ?? "",
          mode: mapTflMode(arr.modeName ?? ""),
        },
        headsign: arr.destinationName ?? arr.towards ?? "",
        // TfL is real-time only; scheduledAt = expectedAt
        scheduledAt: expectedAt,
        expectedAt,
        platform: arr.platformName ?? undefined,
        canceled: false,
      };
    }),
  };
}
