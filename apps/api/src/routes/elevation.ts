import type { FastifyPluginAsync } from "fastify";
import { elevationService } from "../services/elevation.service.js";
import { hashKey, TTL, withCache } from "../utils/cache.js";
import { declareRouteAuth } from "../utils/route-auth.js";
import { valhallaEndpoint } from "../utils/valhalla-endpoint.js";

export const elevationRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "public");

  fastify.post<{
    Body: {
      coordinates: [number, number][];
      routeDistance?: number;
    };
  }>("/elevation", {
    schema: {
      body: {
        type: "object",
        required: ["coordinates"],
        properties: {
          coordinates: {
            type: "array",
            items: {
              type: "array",
              items: { type: "number" },
              minItems: 2,
              maxItems: 2,
            },
            minItems: 2,
            maxItems: 5000,
          },
          routeDistance: { type: "number" },
        },
      },
    },
    handler: async (req, reply) => {
      const { coordinates, routeDistance } = req.body;

      const endpoint = valhallaEndpoint("/height");
      if (!endpoint) return reply.status(503).send({ error: "Elevation is not configured" });

      // Build cache key from a hash of the coordinates (rounded to 4 decimals)
      const rounded = coordinates.map(
        ([lng, lat]) =>
          [Math.round(lng * 1e4) / 1e4, Math.round(lat * 1e4) / 1e4] as [number, number],
      );
      const key = hashKey("cache:elevation:v4", {
        endpoint: endpoint.url,
        coords: rounded,
        dist: routeDistance,
      });

      try {
        const result = await withCache(key, TTL.elevation, async () => {
          const data = await elevationService.getElevation(coordinates, routeDistance, endpoint);
          if (!data) throw new Error("Elevation data unavailable");
          return data;
        });
        if (valhallaEndpoint("/height")?.url !== endpoint.url)
          return reply.status(503).send({ error: "Elevation is not configured" });
        reply.header("Cache-Control", "private, no-store");
        return result;
      } catch {
        return reply.status(502).send({ error: "Elevation data unavailable" });
      }
    },
  });
};
