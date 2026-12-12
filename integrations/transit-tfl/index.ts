import { defineTransitProvider, type IntegrationContext } from "@openmapx/integration-framework";
import * as tfl from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const { attribution, wrap, wrapRT } = defineTransitProvider(ctx);
  const access = tfl.createTflAccess(ctx);
  ctx.registerHealthCheck(async () => {
    if (!access.configured) return { status: "unconfigured", error: "TfL API key not configured" };
    try {
      const stops = await tfl.searchByName(access, "victoria", 1);
      if (stops.some((stop) => /victoria/i.test(stop.name))) return { status: "up" };
    } catch {
      // Never disclose a credential-bearing URL in the health response.
    }
    return { status: "down", error: "TfL probe unavailable" };
  });
  ctx.registerTransitProvider({
    id: "transit-tfl",
    prefix: "tfl:",
    coverage: { bbox: [-0.51, 51.28, 0.33, 51.69] },
    priority: 1,
    role: "enrichment",
    attribution: attribution.all(),
    capabilities: {
      stops: {
        lookup: true,
        nearby: true,
        bbox: false,
        search: true,
        infrastructure: false,
        platforms: false,
        timetable: false,
      },
      departures: true,
      arrivals: false,
      routes: { lookup: false, forStop: false, stops: true, geometry: false },
      planning: false,
      vehiclePositions: false,
      vehicleJourney: false,
      alerts: { byStop: true, byRoute: true, byBbox: false },
      facilities: false,
    },
    async getStopsNearby(lat, lng, radiusMeters) {
      return wrap(await tfl.getStops(access, lat, lng, radiusMeters));
    },
    async getStop(id) {
      return wrap(await tfl.getStop(access, id));
    },
    async getDepartures(id, min) {
      const board = await tfl.getDepartures(access, id, min);
      return wrapRT(board.departures, undefined, { dataAsOf: board.dataAsOf });
    },
    async searchStopsByName(q, limit, context) {
      return wrap(await tfl.searchByName(access, q, limit ?? 10, context?.signal));
    },
    async getAlertsForStop(id) {
      return wrapRT(await tfl.getStopAlerts(access, id));
    },
    async getRouteStops(id, hintStopId) {
      return wrap(await tfl.getRouteStopSequence(access, id, hintStopId));
    },
    async getAlertsForRoute(id) {
      return wrapRT(await tfl.getRouteAlerts(access, id));
    },
  });
}
