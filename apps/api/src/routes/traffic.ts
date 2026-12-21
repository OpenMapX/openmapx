import type { ProviderDailyBudget } from "@openmapx/integration-framework/provider-daily-budget";
import { parseWebMercatorTileCoordinates } from "@openmapx/integration-framework/tile-proxy";
import type { FastifyPluginAsync } from "fastify";
import { hostedSourceAllowed, policyChanged, providerActive } from "../services/provider-access";
import {
  sendProviderBudgetRefusal,
  tomtomTrafficDailyBudget,
} from "../services/provider-daily-budget.js";
import { getTrafficProvider } from "../services/traffic.factory";
import { TrafficProviderHttpError } from "../services/traffic.provider";
import { bindRequestAbort } from "../utils/request-abort.js";
import { declareRouteAuth } from "../utils/route-auth";
import { normalizeUpstreamResponseStream } from "../utils/upstream-response.js";

const TOMTOM_TRAFFIC_MAX_ZOOM = 22;

export const trafficRoute: FastifyPluginAsync<{ budget?: ProviderDailyBudget }> = async (
  fastify,
  options,
) => {
  declareRouteAuth(fastify, "public");
  // Every tile is a live call on the operator's key, so all clients share one
  // daily budget on top of their per-client tile limit.
  const budget = options.budget ?? tomtomTrafficDailyBudget();

  fastify.get<{
    Params: { z: string; x: string; y: string };
  }>("/traffic/flow/:z/:x/:y.png", {
    schema: {
      params: {
        type: "object",
        required: ["z", "x", "y"],
        properties: {
          z: { type: "string", pattern: "^[0-9]{1,2}$" },
          x: { type: "string", pattern: "^[0-9]+$" },
          y: { type: "string", pattern: "^[0-9]+$" },
        },
      },
    },
    handler: async (req, reply) => {
      const coords = parseWebMercatorTileCoordinates(
        req.params.z,
        req.params.x,
        req.params.y,
        TOMTOM_TRAFFIC_MAX_ZOOM,
      );
      if (!coords) {
        return reply.status(400).send({ error: "Invalid tile coordinates" });
      }
      const { z, x, y } = coords;
      reply.header("Cache-Control", "no-store");
      if (!providerActive("overlay-traffic-tomtom") || !hostedSourceAllowed("tomtom", true))
        return reply.code(403).send({ error: "Traffic provider unavailable" });
      const requestAbort = bindRequestAbort(req, reply);

      try {
        const admission = await budget.admit(requestAbort.signal);
        if (!admission.allowed) {
          return sendProviderBudgetRefusal(reply, admission, "TomTom", req.log);
        }
        if (policyChanged()) return reply.code(503).send({ error: "Traffic policy changed" });
        const tile = await getTrafficProvider().getFlowTile(z, x, y, requestAbort.signal);

        if (policyChanged()) {
          tile.body.destroy();
          return reply.code(503).send({ error: "Traffic policy changed" });
        }
        reply.header("Cross-Origin-Resource-Policy", "cross-origin");
        reply.type(tile.contentType);
        return reply.send(
          normalizeUpstreamResponseStream(
            tile.body,
            "Traffic tile provider returned an invalid response",
          ),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : "Traffic tile request failed";
        req.log.warn({ err: error, z, x, y }, "Traffic tile request failed");

        if (message.includes("TOMTOM_TRAFFIC_KEY")) {
          return reply
            .status(503)
            .send({ error: "Traffic tiles are not configured on the API server" });
        }

        if (error instanceof TrafficProviderHttpError) {
          const statusCode =
            error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 502;
          return reply.status(statusCode).send({ error: error.message });
        }

        return reply.status(502).send({ error: "Traffic tile provider unavailable" });
      }
    },
  });
};
