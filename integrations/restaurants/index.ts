import {
  captureCacheWriter,
  type IntegrationContext,
  scalarQueries,
} from "@openmapx/integration-framework";
import { normalizeWebsite, resolveRestaurantLinks } from "./menu.js";

const POSITIVE_TTL = 7 * 24 * 60 * 60; // 7 days: menus rarely move
const NEGATIVE_TTL = 24 * 60 * 60; // 1 day: give new menus a chance to appear
// A website that could not be read says nothing about its menu: try it again
// soon, without crawling a site that is down on every place opened.
const UNREACHABLE_TTL = 15 * 60;

interface CachedMenu {
  found: boolean;
  /** The website could not be read; kept briefly, never as "no menu". */
  unreachable?: true;
  menuUrl?: string;
  source?: string;
  format?: string;
  orderUrl?: string;
  providerOrderUrls?: string[];
}

/**
 * Restaurant integration. Resolves a link to a restaurant's menu from its own
 * website (schema.org `hasMenu` → menu-link heuristics) so the place panel can
 * show a "Menu" row. OSM `website:menu` tags are handled client-side and never
 * reach this route. We link to menus: we never rehost menu content.
 *
 * Routes (under `/api/integrations/restaurants`):
 *   GET /menu?website=<url>  → { menuUrl, source, format } or 204 if none found
 */
export function setup(ctx: IntegrationContext): void {
  const readsWebsites = ctx.config.onlineLookup === true;
  ctx.registerRoute(
    "GET",
    "/menu",
    async (req, reply) => {
      const websiteRaw = (scalarQueries(req.query).website ?? "").trim();
      const normalized = normalizeWebsite(websiteRaw);
      if (!normalized) {
        reply.status(400).send({ error: "'website' must be a valid URL" });
        return;
      }
      if (!readsWebsites) {
        reply.header("Cache-Control", "no-cache");
        reply.status(204).send({});
        return;
      }

      // Key on origin+path so two POIs sharing a site reuse one crawl.
      const cacheKey = `menu:${normalized}`;
      const cached = await ctx.cache.get<CachedMenu>(cacheKey);
      let result: CachedMenu;
      if (cached) {
        result = cached;
      } else {
        const writer = await captureCacheWriter(ctx.cache);
        const resolved = await resolveRestaurantLinks(normalized, ctx.log);
        result =
          resolved.menu || resolved.orderUrl || resolved.providerOrderUrls.length > 0
            ? {
                found: true,
                menuUrl: resolved.menu?.menuUrl,
                source: resolved.menu?.source,
                format: resolved.menu?.format,
                orderUrl: resolved.orderUrl ?? undefined,
                providerOrderUrls: resolved.providerOrderUrls,
              }
            : resolved.unreachable
              ? { found: false, unreachable: true }
              : { found: false };
        await writer.set(
          cacheKey,
          result,
          result.found ? POSITIVE_TTL : result.unreachable ? UNREACHABLE_TTL : NEGATIVE_TTL,
        );
      }

      if (!result.found) {
        reply.header("Cache-Control", result.unreachable ? "no-cache" : "public, max-age=3600");
        reply.status(204).send({});
        return;
      }
      reply.header("Cache-Control", "public, max-age=86400");
      reply.send({
        menuUrl: result.menuUrl,
        source: result.source,
        format: result.format,
        orderUrl: result.orderUrl,
        providerOrderUrls: result.providerOrderUrls,
      });
    },
    { rateLimitTier: "expensive" },
  );
}
