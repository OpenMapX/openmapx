import { bboxAroundPoint } from "@openmapx/core";
import {
  defineTransitProvider,
  type IntegrationContext,
  toBBox,
} from "@openmapx/integration-framework";
import * as overpass from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const { attribution, wrap } = defineTransitProvider(ctx);
  const overpassFallbackEnabled = process.env.OPENMAPX_OVERPASS_TRANSIT_FALLBACK === "true";
  if (!overpassFallbackEnabled) {
    ctx.log.info(
      "transit-overpass disabled (set OPENMAPX_OVERPASS_TRANSIT_FALLBACK=true to enable)",
    );
    return;
  }

  ctx.registerTransitProvider({
    id: "transit-overpass",
    prefix: "osm:",
    coverage: { all: true },
    priority: 10,
    role: "enrichment",
    attribution: attribution.all(),
    capabilities: {
      stops: {
        lookup: false,
        nearby: true,
        bbox: true,
        search: false,
        infrastructure: false,
        platforms: false,
        timetable: false,
      },
      departures: false,
      arrivals: false,
      routes: { lookup: false, forStop: false, stops: false, geometry: false },
      planning: false,
      vehiclePositions: false,
      vehicleJourney: false,
      alerts: { byStop: false, byRoute: false, byBbox: false },
      facilities: false,
    },
    async getStopsNearby(lat, lng, radiusMeters) {
      return wrap(await overpass.getStops(toBBox(bboxAroundPoint([lng, lat], radiusMeters))));
    },
    async getStopsInBbox(bbox) {
      return wrap(await overpass.getStops(bbox));
    },
  });
}
