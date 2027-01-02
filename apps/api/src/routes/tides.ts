import type { TidesPayload } from "@openmapx/core";
import type { TidesProvider } from "@openmapx/integration-framework";
import type { FastifyPluginAsync } from "fastify";
import { getIntegrationsByDomain } from "../integration-host";
import { getGatedIntegrationIds } from "../services/data-use-policy";
import { declareRouteAuth } from "../utils/route-auth.js";

/**
 * Predictions tell what comes next, so they go before mere measurements.
 * Between equals, the station closer to the place speaks for it.
 */
export function bestTides(answers: readonly TidesPayload[]): TidesPayload | undefined {
  return answers.toSorted(
    (a, b) =>
      Number(a.heightSource !== "prediction") - Number(b.heightSource !== "prediction") ||
      a.station.distanceKm - b.station.distanceKm,
  )[0];
}

export const tidesRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "public");

  fastify.get<{ Querystring: { lat: string; lng: string } }>(
    "/tides",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["lat", "lng"],
          properties: { lat: { type: "string" }, lng: { type: "string" } },
        },
      },
    },
    async (req, reply) => {
      const lat = Number.parseFloat(req.query.lat);
      const lng = Number.parseFloat(req.query.lng);
      if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180))
        return reply.status(400).send({ error: "Invalid coordinates" });
      reply.header("Cache-Control", "private, no-store");

      const disallowed = await getGatedIntegrationIds();
      const providers = getIntegrationsByDomain("tides")
        .filter((integration) => !disallowed.has(integration.id))
        .flatMap((integration) => (integration.providers.get("tides") ?? []) as TidesProvider[]);
      const settled = await Promise.allSettled(
        providers.map((provider) => provider.getTides(lat, lng)),
      );
      const best = bestTides(
        settled.flatMap((result) =>
          result.status === "fulfilled" && result.value ? [result.value] : [],
        ),
      );
      if (best) return best;
      const failure = settled.find((result) => result.status === "rejected");
      if (failure) {
        req.log.warn({ err: failure.reason }, "Tide provider failed");
        return reply.status(502).send({ error: "Tides unavailable" });
      }
      return reply.status(204).send();
    },
  );
};
