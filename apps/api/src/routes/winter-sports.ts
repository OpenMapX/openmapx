import { OverpassRateLimitError } from "@openmapx/core";
import { normalizeViewportBoundingBox } from "@openmapx/integration-framework";
import type { FastifyPluginAsync } from "fastify";
import { getIntegration } from "../integration-host";
import { fetchWinterSportsFeatures } from "../services/winter-sports/overpass";
import { roundBboxOutward, TTL, withCacheStatus } from "../utils/cache.js";
import { declareRouteAuth } from "../utils/route-auth.js";

const MAX_BBOX_SPAN = 0.5;

export const winterSportsRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "public");
  const ownerEnabled = () => getIntegration("overlay-winter-sports")?.enabled;
  const ownerDisabled = new Error("Integration disabled during cache lookup");

  fastify.get<{
    Querystring: { south: string; west: string; north: string; east: string };
  }>("/winter-sports/features", {
    schema: {
      querystring: {
        type: "object",
        required: ["south", "west", "north", "east"],
        properties: {
          south: { type: "string" },
          west: { type: "string" },
          north: { type: "string" },
          east: { type: "string" },
        },
      },
    },
    handler: async (req, reply) => {
      // overlay-winter-sports owns this feature and discloses its Overpass
      // sources; without it the route is absent, as its own routes are.
      if (!ownerEnabled()) {
        return reply.status(404).send({ error: "Not found" });
      }
      const viewport = normalizeViewportBoundingBox(req.query);

      if (!viewport) {
        return reply.status(400).send({ error: "Invalid bbox coordinates" });
      }
      const [west, south, east, north] = viewport;

      if (north - south > MAX_BBOX_SPAN || east - west > MAX_BBOX_SPAN) {
        return reply.status(400).send({
          error: `Bbox too large (max ${MAX_BBOX_SPAN} degree span)`,
        });
      }

      const area = roundBboxOutward({ south, west, north, east }, 2);
      const cacheKey = `cache:winter-sports:features-v2:${area.south},${area.west},${area.north},${area.east}`;

      try {
        let complete = true;
        const { data, status } = await withCacheStatus(
          cacheKey,
          TTL.winterSports,
          () => {
            if (!ownerEnabled()) throw ownerDisabled;
            return fetchWinterSportsFeatures(area.south, area.west, area.north, area.east, () => {
              complete = false;
            });
          },
          { ttlFor: () => (complete ? TTL.winterSports : TTL.incomplete) },
        );

        reply.header("Cache-Control", "private, no-store");
        reply.header("X-Cache", status);
        return data;
      } catch (error) {
        if (error === ownerDisabled) return reply.status(404).send({ error: "Not found" });
        if (error instanceof OverpassRateLimitError) {
          return reply.status(429).send({ error: "Overpass rate limit exceeded" });
        }
        req.log.warn({ err: error }, "Winter sports feature fetch failed");
        return reply.status(502).send({ error: "Winter sports data unavailable" });
      }
    },
  });
};
