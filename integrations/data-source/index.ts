import { ConfigurationError } from "@openmapx/core";
import { currentOpeningHoursInfo } from "@openmapx/core/server";
import {
  type BoundingBoxLimits,
  clampViewportBoundingBox,
  type HostIntegrationContext,
  scalarQueries,
} from "@openmapx/integration-framework";
import { createDataSourceOrchestrator } from "./orchestrator.js";

const DATA_SOURCE_BBOX_LIMITS: BoundingBoxLimits = {
  maxLatitudeSpan: 30,
  maxLongitudeSpan: 60,
  maxArea: 900,
};

export function parseDataSourceBBox(query: Record<string, string>) {
  const bbox = clampViewportBoundingBox(
    { west: query.west, south: query.south, east: query.east, north: query.north },
    DATA_SOURCE_BBOX_LIMITS,
  );
  if (!bbox) return null;
  const [west, south, east, north] = bbox;
  return { south, west, north, east };
}

/**
 * A provider can be denied a source at any moment. The server forgets its kept
 * answers then. A browser or proxy would not hear of it, so it asks each time.
 */
const ASK_EACH_TIME = "private, no-cache";

export function setup(ctx: HostIntegrationContext): void {
  const orchestrator = createDataSourceOrchestrator(ctx);

  ctx.registerRoute("GET", "/", async (_req, reply) => {
    const sources = await orchestrator.listWithFilters();
    reply.send({ sources });
  });

  ctx.registerRoute("GET", "/:id/search", async (req, reply) => {
    const provider = orchestrator.getProvider(req.params.id);
    if (!provider) {
      reply.status(404).send({ error: "Unknown data source" });
      return;
    }

    const bbox = parseDataSourceBBox(scalarQueries(req.query));
    if (!bbox) {
      reply.status(400).send({ error: "Invalid bbox coordinates" });
      return;
    }

    let filters: Record<string, unknown> | undefined;
    const rawFilters = scalarQueries(req.query).filters;
    if (rawFilters) {
      try {
        filters = JSON.parse(rawFilters);
      } catch {
        reply.status(400).send({ error: "Invalid filters JSON" });
        return;
      }
    }

    const searchTtl = orchestrator.getSearchTtl(provider);
    const cacheKey = orchestrator.searchCacheKey(req.params.id, bbox, filters);

    try {
      // A partial answer lacks results a later read may hold; caching it would
      // serve the gap for the whole TTL.
      const envelope = await ctx.cache.withCache(
        cacheKey,
        searchTtl,
        () => provider.search(bbox, filters),
        undefined,
        (result) => result.partial === undefined,
      );
      const partial = envelope.partial;
      reply.header("Cache-Control", partial ? "no-store" : ASK_EACH_TIME);
      reply.send({
        data: envelope.data,
        attributions: envelope.attributions,
        freshness: envelope.freshness,
        ...(partial ? { partial } : {}),
      });
    } catch (err) {
      if (err instanceof ConfigurationError) {
        reply.status(503).send({ error: err.message });
        return;
      }
      throw err;
    }
  });

  ctx.registerRoute("GET", "/:id/detail/*", async (req, reply) => {
    const provider = orchestrator.getProvider(req.params.id);
    if (!provider) {
      reply.status(404).send({ error: "Unknown data source" });
      return;
    }

    const itemId = req.params["*"];
    if (!itemId) {
      reply.status(400).send({ error: "Missing item ID" });
      return;
    }

    const detailTtl = orchestrator.getDetailTtl(provider);
    const cacheKey = orchestrator.detailCacheKey(req.params.id, itemId);

    try {
      const envelope = await ctx.cache.withCache(cacheKey, detailTtl, () =>
        provider.getDetail(itemId),
      );
      if (!envelope.data) {
        reply.status(404).send({ error: "Item not found" });
        return;
      }
      const detail = envelope.data;
      // Hours are evaluated per response, never cached with the detail: the
      // verdict holds for a minute, so a response carrying one is not stored.
      const [lon, lat] = detail.coordinates;
      const openingHoursInfo = await currentOpeningHoursInfo(detail.openingHours, {
        lat,
        lon,
        countryCode: detail.address?.country,
      });
      reply.header("Cache-Control", openingHoursInfo ? "no-store" : ASK_EACH_TIME);
      // Stamp the producing provider id so the client resolves this detail's
      // I18nTokens against the right integration catalog. Done on the way out
      // (not inside the cached producer) so cached entries are stamped too.
      reply.send({
        data: {
          ...detail,
          providerId: provider.id,
          ...(openingHoursInfo ? { openingHoursInfo } : {}),
        },
        attributions: envelope.attributions,
        freshness: envelope.freshness,
      });
    } catch (err) {
      if (err instanceof ConfigurationError) {
        reply.status(503).send({ error: err.message });
        return;
      }
      throw err;
    }
  });

  ctx.registerRoute("GET", "/:id/map-context", async (req, reply) => {
    const provider = orchestrator.getProvider(req.params.id);
    if (!provider) {
      reply.status(404).send({ error: "Unknown data source" });
      return;
    }

    const getMapContext = provider.getMapContext;
    if (!getMapContext) {
      reply.send({
        data: null,
        attributions: [],
        freshness: {
          fetchedAt: new Date().toISOString(),
          hasRealtimeData: false,
          isStale: false,
        },
      });
      return;
    }

    const bbox = parseDataSourceBBox(scalarQueries(req.query));
    if (!bbox) {
      reply.status(400).send({ error: "Invalid bbox coordinates" });
      return;
    }

    let filters: Record<string, unknown> | undefined;
    const rawFilters = scalarQueries(req.query).filters;
    if (rawFilters) {
      try {
        filters = JSON.parse(rawFilters);
      } catch {
        reply.status(400).send({ error: "Invalid filters JSON" });
        return;
      }
    }

    let options: Record<string, unknown> | undefined;
    const rawOptions = scalarQueries(req.query).options;
    if (rawOptions) {
      try {
        options = JSON.parse(rawOptions);
      } catch {
        reply.status(400).send({ error: "Invalid options JSON" });
        return;
      }
    }

    const ttl = orchestrator.getMapContextTtl(provider);
    const cacheKey = orchestrator.mapContextCacheKey(req.params.id, bbox, filters, options);

    try {
      const envelope = await ctx.cache.withCache(cacheKey, ttl, () =>
        getMapContext(bbox, filters, options),
      );
      reply.header("Cache-Control", ASK_EACH_TIME);
      reply.send({
        data: envelope.data ?? null,
        attributions: envelope.attributions,
        freshness: envelope.freshness,
      });
    } catch (err) {
      if (err instanceof ConfigurationError) {
        reply.status(503).send({ error: err.message });
        return;
      }
      throw err;
    }
  });
}
