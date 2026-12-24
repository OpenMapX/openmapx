import type { BBox } from "@openmapx/core";
import {
  ProviderInputError,
  ProviderPayloadError,
  parseProviderPayload,
  parseProviderRecords,
} from "@openmapx/integration-framework";
import { hexColorDigits } from "@openmapx/mobility-core/hex-color";
import type {
  Departure,
  TransitRoute,
  TransitStop,
  TransportMode,
} from "@openmapx/mobility-core/transit";
import { GTFS_ROUTE_TYPE_MODE, mapGtfsRouteTypeToMode } from "@openmapx/mobility-formats";
import { z } from "zod";

import type { TransitlandAccess } from "./client.js";

const optionalText = z.string().nullish();
const hexColor = optionalText.transform(hexColorDigits);
const coordinate = z.number().finite();

const position = z.tuple([coordinate.min(-180).max(180), coordinate.min(-90).max(90)]);
const line = z.array(position).min(2);
const routeGeometry = z.discriminatedUnion("type", [
  z.object({ type: z.literal("LineString"), coordinates: line }),
  z.object({ type: z.literal("MultiLineString"), coordinates: z.array(line).min(1) }),
]);

const stopIdSchema = z.string().regex(/^s-[^\s,/:]+$/);
const stopSchema = z.object({
  onestop_id: stopIdSchema,
  stop_name: optionalText,
  geometry: z.object({
    coordinates: position.rest(z.unknown()),
  }),
  platform_code: optionalText,
  parent: z.object({ onestop_id: stopIdSchema }).nullish().catch(undefined),
  route_stops: z
    .array(z.object({ route: z.object({ route_type: z.number().int().nullish() }).nullish() }))
    .nullish(),
});
type TransitlandStop = z.infer<typeof stopSchema>;
const stopsEnvelope = z.object({ stops: z.array(z.unknown()) });

const routeSchema = z.object({
  onestop_id: z.string().min(1),
  route_type: z.number().int(),
  route_short_name: optionalText,
  route_long_name: optionalText,
  route_color: hexColor,
  route_text_color: hexColor,
  agency: z.object({ agency_name: optionalText }).nullish(),
  geometry: routeGeometry.optional().catch(undefined),
});
type TransitlandRoute = z.infer<typeof routeSchema>;
const routesEnvelope = z.object({ routes: z.array(z.unknown()) });

/** A departure's scheduled and realtime instants live in its `departure` event. */
const departureSchema = z.object({
  departure: z.object({
    scheduled_utc: z.iso.datetime({ offset: true }),
    estimated_utc: z.iso.datetime({ offset: true }).nullish(),
  }),
  schedule_relationship: optionalText,
  stop_headsign: optionalText,
  trip: z.object({
    trip_id: z.string(),
    trip_headsign: optionalText,
    schedule_relationship: optionalText,
    route: z.object({
      onestop_id: optionalText,
      route_type: z.number().int().nullish(),
      route_short_name: optionalText,
      route_long_name: optionalText,
      route_color: hexColor,
    }),
  }),
});
type TransitlandDeparture = z.infer<typeof departureSchema>;
const departuresEnvelope = z.object({
  stops: z.array(
    z.object({
      platform_code: optionalText,
      departures: z.array(z.unknown()),
    }),
  ),
});

function mapModes(routeTypes: number[]): TransportMode[] {
  if (!routeTypes.length) return ["bus"];
  return routeTypes.map((t) => mapGtfsRouteTypeToMode(t));
}

function normalizeStop(s: TransitlandStop): TransitStop {
  const [lng, lat] = s.geometry.coordinates;
  const routeTypes = (s.route_stops ?? []).flatMap((rs) =>
    typeof rs.route?.route_type === "number" ? [rs.route.route_type] : [],
  );
  return {
    id: `tl:${s.onestop_id}`,
    name: s.stop_name ?? "Unknown",
    lat,
    lng,
    modes: mapModes(routeTypes),
    platformCode: s.platform_code ?? undefined,
    parentStationId: s.parent?.onestop_id ? `tl:${s.parent.onestop_id}` : undefined,
    provider: "transitland",
  };
}

function normalizeRoute(r: TransitlandRoute): TransitRoute {
  return {
    id: `tl:${r.onestop_id}`,
    shortName: r.route_short_name ?? r.route_long_name ?? "",
    longName: r.route_long_name ?? r.route_short_name ?? "",
    mode: mapGtfsRouteTypeToMode(r.route_type),
    color: r.route_color,
    textColor: r.route_text_color,
    operatorName: r.agency?.agency_name ?? "",
    geometry: r.geometry,
  };
}

const CANCELED = new Set(["CANCELED", "DELETED", "SKIPPED"]);

function normalizeDeparture(d: TransitlandDeparture, platform: string | undefined): Departure {
  const route = d.trip.route;
  const scheduledAt = new Date(d.departure.scheduled_utc).toISOString();
  const expectedAt = d.departure.estimated_utc
    ? new Date(d.departure.estimated_utc).toISOString()
    : undefined;
  const delaySeconds = expectedAt
    ? Math.round((Date.parse(expectedAt) - Date.parse(scheduledAt)) / 1000)
    : undefined;
  return {
    tripId: d.trip.trip_id,
    route: {
      id: route.onestop_id ? `tl:${route.onestop_id}` : "",
      shortName: route.route_short_name ?? "",
      longName: route.route_long_name ?? "",
      mode: mapGtfsRouteTypeToMode(route.route_type ?? 3),
      color: route.route_color,
    },
    headsign: d.trip.trip_headsign ?? d.stop_headsign ?? "",
    scheduledAt,
    expectedAt,
    delaySeconds: delaySeconds ? delaySeconds : undefined,
    platform,
    canceled:
      CANCELED.has(d.schedule_relationship ?? "") ||
      CANCELED.has(d.trip.schedule_relationship ?? ""),
  };
}

export async function getStops(
  access: TransitlandAccess,
  bbox: BBox,
  modes?: TransportMode[],
): Promise<TransitStop[]> {
  const [w, s, e, n] = bbox;
  const params: Record<string, string> = {
    bbox: `${w},${s},${e},${n}`,
    limit: "100",
  };
  if (modes?.length) {
    // Collect all explicit GTFS route_type values for the requested modes.
    const routeTypes = Object.entries(GTFS_ROUTE_TYPE_MODE)
      .filter(([, value]) => modes.includes(value))
      .map(([routeType]) => routeType);
    if (routeTypes.length) {
      params.served_by_route_types = routeTypes.join(",");
    }
  }
  const data = await access.get("/stops", params, "stops");
  if (data === null) return [];
  const { stops } = parseProviderPayload(stopsEnvelope, data, "Transitland stops");
  return parseProviderRecords(stopSchema, stops, "Transitland stops").map(normalizeStop);
}

function stopOnestopId(stopId: string) {
  const id = stopId.startsWith("tl:") ? stopId.slice(3) : stopId;
  if (!stopIdSchema.safeParse(id).success)
    throw new ProviderInputError("Invalid Transitland stop identifier");
  return id;
}

export async function getStop(access: TransitlandAccess, id: string): Promise<TransitStop | null> {
  if (!access.configured) return null;
  const onestopId = stopOnestopId(id);
  const data = await access.get("/stops", { onestop_id: onestopId }, "stop");
  if (data === null) return null;
  const { stops } = parseProviderPayload(stopsEnvelope, data, "Transitland stop");
  if (stops.length === 0) return null;
  return normalizeStop(parseProviderPayload(stopSchema, stops[0], "Transitland stop"));
}

export async function getDepartures(
  access: TransitlandAccess,
  stopId: string,
  minutes = 60,
): Promise<Departure[]> {
  if (!access.configured) return [];
  const onestopId = stopOnestopId(stopId);
  // A failed or malformed board throws; it must not read as "no departures".
  const data = await access.get(
    `/stops/${encodeURIComponent(onestopId)}/departures`,
    { next: String(minutes * 60) },
    "timetable",
    true,
  );
  if (data === null) return [];
  const { stops } = parseProviderPayload(departuresEnvelope, data, "Transitland departures");
  const stop = stops[0];
  if (!stop) return [];
  const platform = stop.platform_code ?? undefined;
  return parseProviderRecords(departureSchema, stop.departures, "Transitland departures").map((d) =>
    normalizeDeparture(d, platform),
  );
}

const routePage = z.object({
  routes: z.array(routeSchema.omit({ geometry: true })),
  meta: z
    .object({ after: z.number().int().positive().safe().nullish(), next: z.string().nullish() })
    .nullish(),
});

/** Ignore generated links, which can include a key. Only the server's opaque
 * integer cursor is copied into the next request to the same fixed endpoint.
 * The orchestrator can fall back to departures if no complete list is available. */
export async function getRoutesForStop(
  access: TransitlandAccess,
  stopId: string,
): Promise<TransitRoute[]> {
  const id = stopOnestopId(stopId);
  const params: Record<string, string> = {
    serves_stop_onestop_id: id,
    limit: "100",
    include_geometry: "false",
  };
  const results = new Map<string, TransitRoute>();
  const seen = new Set<number>();
  for (let page = 0; page < 5; page++) {
    const data = await access.get("/routes", { ...params }, "routes");
    if (data === null) return [];
    const { routes, meta } = parseProviderPayload(routePage, data, "Transitland routes");
    for (const entry of routes) {
      if (!results.has(entry.onestop_id)) results.set(entry.onestop_id, normalizeRoute(entry));
    }
    const after = meta?.after;
    if (after == null && !meta?.next) return [...results.values()];
    if (after == null || seen.has(after))
      throw new ProviderPayloadError("Invalid Transitland route cursor");
    seen.add(after);
    params.after = String(after);
  }
  throw new ProviderPayloadError("Transitland route page budget exceeded");
}

export async function getRoute(
  access: TransitlandAccess,
  id: string,
): Promise<TransitRoute | null> {
  const onestopId = id.startsWith("tl:") ? id.slice(3) : id;
  const data = await access.get(
    "/routes",
    { onestop_id: onestopId, include_geometry: "true" },
    "route",
  );
  if (data === null) return null;
  const { routes } = parseProviderPayload(routesEnvelope, data, "Transitland route");
  if (routes.length === 0) return null;
  return normalizeRoute(parseProviderPayload(routeSchema, routes[0], "Transitland route"));
}
