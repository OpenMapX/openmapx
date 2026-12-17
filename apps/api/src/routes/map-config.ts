import type { MapConfig } from "@openmapx/core";
import type { FastifyPluginAsync } from "fastify";
import { freshBasemapCoverage } from "../services/osm-query-engine-state";
import { serviceUrl } from "../services/service-registry";
import { resolveSetting } from "../services/settings";
import { tileserverDatasets } from "../services/tileserver-datasets";
import { loadMapSettings } from "../utils/map-settings";
import { declareRouteAuth } from "../utils/route-auth";

export const mapConfigRoute: FastifyPluginAsync = async (app) => {
  declareRouteAuth(app, "public");
  app.get("/map-config", async (_request, reply) => {
    const tileserver = Boolean(serviceUrl("tileserver"));
    // Advertise what the tileserver serves. While it cannot be asked, keep the
    // self-hosted basemap and leave street detail out.
    const datasets = tileserver ? await tileserverDatasets() : null;
    // A missing worldwide archive is a local outage. Regional PBF coverage
    // describes street detail only and must never authorize external tiles.
    const world = process.env.TILESERVER_BASEMAP?.trim().toLowerCase() === "openfreemap";
    const local = world || (tileserver && (datasets?.basemap ?? true));
    const boundary = local && !world ? freshBasemapCoverage() : undefined;
    // A missing boundary or unavailable settings store never opts a local map in.
    const fallback =
      boundary?.length &&
      (await resolveSetting("basemap.hostedFallback").catch(() => false)) === true;
    const settings =
      local && !fallback
        ? { hostedBasemapProvider: "auto" as const, maptilerApiKey: "" }
        : await loadMapSettings();
    const config: MapConfig = {
      ...(fallback && boundary === freshBasemapCoverage() ? { fallbackCoverage: boundary } : {}),
      hostedBasemapProvider: settings.hostedBasemapProvider,
      maptilerConfigured: Boolean(settings.maptilerApiKey),
      selfHostedTilesUrl: world
        ? "/tiles/data/world.json"
        : local
          ? "/tiles/data/openmapx.json"
          : "",
      selfHostedGlyphsUrl: local ? "/tiles" : "",
      streetDetailTilesUrl: datasets?.streetDetail ? "/tiles/data/street_detail.json" : "",
    };
    return reply.header("Cache-Control", "no-store").send(config);
  });
};
