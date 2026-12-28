import { bboxCacheKey, fetchJson, OverpassRateLimitError } from "@openmapx/core";
import {
  captureCacheWriter,
  dataSourceToAttribution,
  type IntegrationContext,
  normalizeViewportBoundingBox,
  scalarQueries,
  serializeContributors,
} from "@openmapx/integration-framework";
import { createTileProxyHandler } from "@openmapx/integration-framework/tile-proxy";
import { fetchRouteGeometry } from "./overpass-geometry.js";
import { searchTrails, trailDetail, trailsByArea } from "./waymarked-trails.js";

const MAX_BBOX_SPAN = 1.0;
const CACHE_TTL_SHORT = 300;
const CACHE_TTL_LONG = 3600;

import manifest from "./manifest.json";

/**
 * The kinds of point on Refuges.info that the map shows, by the source's type
 * id. Missing on purpose is 28, a building still to be looked at: nearly all of
 * them have turned out to be unusable.
 */
const SHELTER_TYPES: Record<number, string> = {
  3: "pt_passage",
  7: "cabane",
  9: "gite",
  10: "refuge",
  23: "pt_eau",
  29: "abri",
};

interface RefugesInfoPoint {
  type: string;
  id: number;
  properties: {
    nom: string;
    type?: { id: number };
    coord?: { alt: number };
    /** An empty list when the source does not know. */
    etat?: { valeur: string } | [] | null;
    /** Places to sleep. Without a name the figure means nothing for this kind of point. */
    places?: { nom: string; valeur: number | null };
    lien: string;
  };
  geometry: { type: string; coordinates: [number, number] };
}

/** What the source says about a point's condition; nothing for one in normal use. */
function shelterStatus({ etat }: RefugesInfoPoint["properties"]): string | undefined {
  const state = etat && "valeur" in etat ? etat.valeur : "";
  if (/^(?:Détruit|Tari)/.test(state)) return "gone";
  if (state.startsWith("Fermé")) return "closed";
  if (state.startsWith("Clés")) return "collectKey";
  if (state.startsWith("Ouverture sur contact")) return "onRequest";
  if (state === "Débit intermittent") return "intermittent";
  return undefined;
}

export function setup(ctx: IntegrationContext): void {
  const tileUrl =
    (ctx.config.tileUrl as string | undefined) ??
    "https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png";

  ctx.registerRoute(
    "GET",
    "/tiles/:z/:x/:y.png",
    createTileProxyHandler(ctx, {
      kind: "raster",
      label: "Waymarked Trails tile",
      url: ({ z, x, y }) =>
        tileUrl.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y)),
      maxZoom: 18,
      fallbackContentType: "image/png",
      cacheControl: "public, max-age=604800, s-maxage=604800",
    }),
    { rateLimitTier: "tile" },
  );

  ctx.registerRoute("GET", "/hiking/search", async (req, reply) => {
    const query = scalarQueries(req.query).query ?? "";
    const limit = Math.min(Number(scalarQueries(req.query).limit ?? 20), 100);
    if (!query.trim()) {
      reply.send([]);
      return;
    }
    const cacheKey = `search:${query.toLowerCase().trim()}:${limit}`;
    try {
      const cached = await ctx.cache.get(cacheKey);
      if (cached) {
        reply.send(cached);
        return;
      }
      const writer = await captureCacheWriter(ctx.cache);
      const results = await searchTrails(query, limit);
      await writer.set(cacheKey, results, CACHE_TTL_SHORT);
      reply.send(results);
    } catch (err) {
      ctx.log.warn("Hiking trail search failed", err);
      reply.status(502).send({ error: "Trail search unavailable" });
    }
  });

  ctx.registerRoute("GET", "/hiking/area", async (req, reply) => {
    const viewport = normalizeViewportBoundingBox(scalarQueries(req.query));
    const limit = Math.min(Number(scalarQueries(req.query).limit ?? 50), 200);

    if (!viewport) {
      reply.status(400).send({ error: "Invalid bbox coordinates" });
      return;
    }
    const [west, south, east, north] = viewport;
    if (north - south > MAX_BBOX_SPAN || east - west > MAX_BBOX_SPAN) {
      reply.status(400).send({ error: "Bounding box too large" });
      return;
    }

    const cacheKey = `area:${bboxCacheKey({ south, west, north, east })}:${limit}`;

    try {
      const cached = await ctx.cache.get(cacheKey);
      if (cached) {
        reply.send(cached);
        return;
      }
      const writer = await captureCacheWriter(ctx.cache);
      const results = await trailsByArea(south, west, north, east, limit);
      await writer.set(cacheKey, results, CACHE_TTL_SHORT);
      reply.send(results);
    } catch (err) {
      ctx.log.warn("Hiking area search failed", err);
      reply.status(502).send({ error: "Trail area search unavailable" });
    }
  });

  ctx.registerRoute("GET", "/hiking/details/:id", async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      reply.status(400).send({ error: "Invalid trail ID" });
      return;
    }
    const cacheKey = `detail:${id}`;
    try {
      const cached = await ctx.cache.get(cacheKey);
      if (cached) {
        reply.send(cached);
        return;
      }
      const writer = await captureCacheWriter(ctx.cache);
      const detail = await trailDetail(id);
      await writer.set(cacheKey, detail, CACHE_TTL_LONG);
      reply.send(detail);
    } catch (err) {
      ctx.log.warn("Hiking trail detail failed", err);
      reply.status(502).send({ error: "Trail detail unavailable" });
    }
  });

  ctx.registerRoute("GET", "/hiking/geometry/:id", async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      reply.status(400).send({ error: "Invalid trail ID" });
      return;
    }
    const cacheKey = `geom:contributors-v1:${id}`;
    try {
      const cached = await ctx.cache.get(cacheKey);
      if (cached) {
        reply.send(cached);
        return;
      }
      const writer = await captureCacheWriter(ctx.cache);
      const geojson = await fetchRouteGeometry(id);
      await writer.set(cacheKey, geojson, CACHE_TTL_LONG);
      reply.send(geojson);
    } catch (err) {
      ctx.log.warn("Hiking trail geometry failed", err);
      if (err instanceof OverpassRateLimitError) {
        reply.status(429).send({ error: "Overpass rate limit exceeded" });
        return;
      }
      reply.status(502).send({ error: "Trail geometry unavailable" });
    }
  });

  ctx.registerRoute("GET", "/hiking/shelters", async (req, reply) => {
    const viewport = normalizeViewportBoundingBox(scalarQueries(req.query));
    const typeFilter = scalarQueries(req.query).type ?? "";

    if (!viewport) {
      reply.status(400).send({ error: "Invalid bbox coordinates" });
      return;
    }
    const [west, south, east, north] = viewport;
    if (north - south > MAX_BBOX_SPAN || east - west > MAX_BBOX_SPAN) {
      reply.status(400).send({ error: "Bounding box too large" });
      return;
    }

    const cacheKey = `shelters:contributors-v1:${bboxCacheKey({ south, west, north, east })}:${typeFilter}`;

    try {
      const cached = await ctx.cache.get(cacheKey);
      if (cached) {
        reply.send(cached);
        return;
      }
      const writer = await captureCacheWriter(ctx.cache);

      const bbox = `${west},${south},${east},${north}`;
      let url = `https://www.refuges.info/api/bbox?bbox=${bbox}&format=geojson&detail=simple&nb_points=all`;
      if (typeFilter) {
        url += `&type_points=${encodeURIComponent(typeFilter)}`;
      }

      const raw = await fetchJson<{ features: RefugesInfoPoint[] }>(url, {
        errorMessage: ({ status }) => `Refuges.info returned ${status}`,
      });
      const attributions = serializeContributors(
        manifest.dataSources
          .filter((s) => s.sourceId === "refuges-info")
          .map(dataSourceToAttribution),
      );

      const result = {
        type: "FeatureCollection",
        features: (raw.features ?? []).flatMap(({ id, geometry, properties }) => {
          const type = SHELTER_TYPES[properties.type?.id ?? 0];
          const status = shelterStatus(properties);
          if (!type || status === "gone") return [];
          return {
            type: "Feature",
            geometry,
            properties: {
              id,
              _mapAttributions: attributions,
              name: properties.nom,
              type,
              status,
              altitude: properties.coord?.alt,
              capacity: (properties.places?.nom && properties.places.valeur) || null,
              url: properties.lien,
            },
          };
        }),
      };

      await writer.set(cacheKey, result, CACHE_TTL_SHORT);
      reply.send(result);
    } catch (err) {
      ctx.log.warn("Mountain shelter fetch failed", err);
      reply.status(502).send({ error: "Shelter data unavailable" });
    }
  });
}
