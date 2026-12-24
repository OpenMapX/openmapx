import { bboxAroundPoint } from "@openmapx/core";
import {
  defineTransitProvider,
  type IntegrationContext,
  toBBox,
} from "@openmapx/integration-framework";
import { createTransitlandAccess } from "./client.js";
import * as transitland from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const { attribution, wrap, wrapRT } = defineTransitProvider(ctx);
  const access = createTransitlandAccess(ctx);
  ctx.registerHealthCheck(async () => {
    if (!access.configured)
      return { status: "unconfigured", error: "Transitland API key not configured" };
    try {
      const probe = await access.get("/feeds", { limit: "1" }, "probe");
      if (probe && typeof probe === "object" && "feeds" in probe && Array.isArray(probe.feeds))
        return { status: "up" };
    } catch {
      /* Return a fixed, credential-free failure below. */
    }
    return { status: "down", error: "Transitland probe unavailable" };
  });
  ctx.registerTransitProvider({
    id: "transit-transitland",
    prefix: "tl:",
    coverage: { all: true },
    priority: 9,
    role: "enrichment",
    attribution: attribution.all(),
    capabilities: {
      stops: {
        lookup: true,
        nearby: true,
        bbox: true,
        search: false,
        infrastructure: false,
        platforms: false,
        timetable: false,
      },
      departures: true,
      arrivals: false,
      routes: { lookup: true, forStop: true, stops: false, geometry: false },
      planning: false,
      vehiclePositions: false,
      vehicleJourney: false,
      alerts: { byStop: false, byRoute: false, byBbox: false },
      facilities: false,
    },
    async getStopsNearby(lat, lng, radiusMeters) {
      return wrap(
        await transitland.getStops(access, toBBox(bboxAroundPoint([lng, lat], radiusMeters))),
      );
    },
    async getStopsInBbox(bbox) {
      return wrap(await transitland.getStops(access, bbox));
    },
    async getStop(id) {
      return wrap(await transitland.getStop(access, id));
    },
    async getDepartures(id, min) {
      return wrapRT(await transitland.getDepartures(access, id, min));
    },
    async getRoutesForStop(id) {
      return wrap(await transitland.getRoutesForStop(access, id));
    },
    async getRoute(id) {
      return wrap(await transitland.getRoute(access, id));
    },
  });
}
