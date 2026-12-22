import { createHash } from "node:crypto";
import type { MapConfig } from "@openmapx/core";
import type { FastifyPluginAsync } from "fastify";
import { observeServingCoverage } from "../services/osm-query-engine-state";
import { policyChanged, providerNamespace } from "../services/provider-access";
import { serviceUrl } from "../services/service-registry";
import { tileserverDatasets } from "../services/tileserver-datasets";
import { loadMapSettings, mapSettingsGeneration, terrainPolicy } from "../utils/map-settings";
import { declareRouteAuth } from "../utils/route-auth";

const basemapMode = () => process.env.TILESERVER_BASEMAP?.trim().toLowerCase() || "build";

async function fallbackFor(
  settings: Awaited<ReturnType<typeof loadMapSettings>>,
  endpoint: string | null,
  signal: AbortSignal,
) {
  if (!endpoint || !settings.hostedFallback || basemapMode() !== "build" || policyChanged()) return;
  const policy = providerNamespace();
  const generation = mapSettingsGeneration();
  const served = await observeServingCoverage("tileserver", endpoint, signal);
  if (
    served.state !== "verified" ||
    served.expiresAt <= Date.now() ||
    endpoint !== serviceUrl("tileserver") ||
    generation !== mapSettingsGeneration() ||
    policyChanged() ||
    providerNamespace() !== policy ||
    basemapMode() !== "build"
  )
    return;
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        "regional-basemap-v1",
        policy,
        endpoint,
        served.artifactDigest,
        served.boundaryDigest,
        served.generation,
        settings.hostedBasemapProvider,
      ]),
    )
    .digest("hex");
  return {
    fallbackRevision: revision,
    fallbackExpiresAt: served.expiresAt,
    fallbackCoverage: served.polygons,
  };
}

export const mapConfigRoute: FastifyPluginAsync = async (app) => {
  declareRouteAuth(app, "public");
  app.get(
    "/map-config/revision",
    {
      schema: {
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            required: ["revision", "checkedAt", "expiresAt"],
            properties: {
              revision: { type: "string", nullable: true },
              checkedAt: { type: "integer" },
              expiresAt: { type: "integer" },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const settings = await loadMapSettings();
      const approved = await fallbackFor(settings, serviceUrl("tileserver"), request.signal);
      return reply.header("Cache-Control", "no-store").send({
        revision: approved?.fallbackRevision ?? null,
        checkedAt: Date.now(),
        expiresAt: approved?.fallbackExpiresAt ?? 0,
      });
    },
  );
  app.get("/map-config", async (request, reply) => {
    const endpoint = serviceUrl("tileserver");
    const datasets = endpoint ? await tileserverDatasets() : null;
    // A missing managed archive is a local outage. Only an explicit hosted
    // installation may treat a missing local file as hosted primary.
    const mode = basemapMode();
    const world = mode === "openfreemap";
    const local = world || (!!endpoint && (mode !== "hosted" || (datasets?.basemap ?? true)));
    const settings = await loadMapSettings();
    const fallback =
      local && datasets?.basemap
        ? await fallbackFor(settings, endpoint, request.signal)
        : undefined;
    const config: MapConfig = {
      ...fallback,
      hostedBasemapProvider: settings.hostedBasemapProvider,
      localQueriesOnly: settings.localQueriesOnly,
      onlineVectors: settings.onlineVectors && (!local || Boolean(fallback)),
      imagery: settings.imagery,
      terrain: terrainPolicy,
      contours: terrainPolicy,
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
