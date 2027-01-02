import { projectPhotos } from "@integrations/photos/media";
import {
  type NeighborhoodCard,
  OverpassRateLimitError,
  OverpassTimeoutError,
} from "@openmapx/core";
import { normalizeViewportBoundingBox } from "@openmapx/integration-framework";
import type { FastifyPluginAsync } from "fastify";
import { getIntegration } from "../integration-host";
import { fetchNeighborhoods } from "../services/neighborhoods/index.js";
import { roundBboxOutward, TTL, withCacheStatus } from "../utils/cache.js";
import { declareRouteAuth } from "../utils/route-auth.js";

/**
 * City bboxes can be large; cap the span so we never hand Overpass an
 * unbounded region (which would time out anyway).
 */
const MAX_BBOX_SPAN = 1.5;

/** The card with a current image reference: cards are cached longer than one lasts. */
function withCurrentPhoto({ photo, photoUrl: _photoUrl, ...card }: NeighborhoodCard) {
  const current = photo && projectPhotos([photo])[0];
  return current
    ? { ...card, photo: current, photoUrl: current.thumbnailUrl ?? current.url }
    : card;
}

export const neighborhoodsRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "public");
  const ownerEnabled = () => getIntegration("geocoding")?.enabled;
  const ownerDisabled = new Error("Integration disabled during cache lookup");

  fastify.get<{
    Querystring: { south: string; west: string; north: string; east: string; lang?: string };
  }>("/neighborhoods", {
    schema: {
      querystring: {
        type: "object",
        required: ["south", "west", "north", "east"],
        properties: {
          south: { type: "string" },
          west: { type: "string" },
          north: { type: "string" },
          east: { type: "string" },
          lang: { type: "string" },
        },
      },
    },
    handler: async (req, reply) => {
      // Geocoding owns this feature and discloses its Overpass sources; without
      // it the route is absent, as a disabled integration's own routes are.
      if (!ownerEnabled()) {
        return reply.status(404).send({ error: "Not found" });
      }
      const viewport = normalizeViewportBoundingBox(req.query);
      const lang = req.query.lang;

      if (!viewport) {
        return reply.status(400).send({ error: "Invalid bbox coordinates" });
      }
      const [west, south, east, north] = viewport;
      if (north - south > MAX_BBOX_SPAN || east - west > MAX_BBOX_SPAN) {
        // Too coarse to be a city: return nothing so the section self-hides.
        return { neighborhoods: [] };
      }

      const area = roundBboxOutward({ south, west, north, east }, 2);
      const cacheKey = `cache:neighborhoods-v2-contributors:${area.south},${area.west},${area.north},${area.east}:${lang ?? "en"}`;

      try {
        let complete = true;
        const { data, status } = await withCacheStatus(
          cacheKey,
          TTL.winterSports,
          () => {
            if (!ownerEnabled()) throw ownerDisabled;
            return fetchNeighborhoods(area.south, area.west, area.north, area.east, lang, () => {
              complete = false;
            });
          },
          { ttlFor: () => (complete ? TTL.winterSports : TTL.incomplete) },
        );
        reply.header("Cache-Control", "private, no-store");
        reply.header("X-Cache", status);
        return { neighborhoods: data.neighborhoods.map(withCurrentPhoto) };
      } catch (error) {
        if (error === ownerDisabled) return reply.status(404).send({ error: "Not found" });
        // Overpass hiccups shouldn't surface as a panel error: degrade to empty.
        if (error instanceof OverpassRateLimitError || error instanceof OverpassTimeoutError) {
          return { neighborhoods: [] };
        }
        req.log.warn({ err: error }, "Neighborhoods fetch failed");
        return { neighborhoods: [] };
      }
    },
  });
};
