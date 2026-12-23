import { createHash } from "node:crypto";
import { getBrandByQid, suggestBrands, warmBrandIndex } from "@openmapx/brands";
import {
  type BrandKind,
  type BrandSummary,
  bboxCacheKey,
  brandSuggestionRows,
  fetchCommonsMetadata,
  isDisplayablePhoto,
  normalizeFilter,
  OverpassRateLimitError,
  OverpassTimeoutError,
  OverpassUnavailableError,
  type PlacePhoto,
  presetSuggestionRows,
  validateOverpassFilter,
} from "@openmapx/core";
import { currentOpeningHoursInfo } from "@openmapx/core/server";
import {
  contributorsForField,
  type HostIntegrationContext,
  type RouteHandler,
  scalarQueries,
  snapshotContributors,
} from "@openmapx/integration-framework";
import { projectPhotos } from "@openmapx/integration-photos/media";
import { getChipTranslations, suggestPresets } from "@openmapx/presets";
import { createPoiSearchOrchestrator, type PoiSearchResponse } from "./orchestrator.js";

const BRAND_KINDS: readonly BrandKind[] = ["brand", "operator", "network"];

/**
 * Answers an Overpass failure the app can act on: zoom in for a query that
 * ran out of time, try again later for a server that is busy or did not
 * answer. False for anything else.
 */
function sendOverpassFailure(reply: Parameters<RouteHandler>[1], err: unknown): boolean {
  if (err instanceof OverpassTimeoutError) {
    reply
      .status(422)
      .send({ error: "The area is too large; zoom in and try again", code: "AREA_TOO_LARGE" });
    return true;
  }
  if (err instanceof OverpassUnavailableError || err instanceof OverpassRateLimitError) {
    reply.status(503).send({
      error: "Place search is unavailable; try again later",
      code: "OVERPASS_UNAVAILABLE",
    });
    return true;
  }
  return false;
}

/** Re-evaluate the final fused schedule after reading the stable-result cache. */
async function withCurrentHours(result: PoiSearchResponse): Promise<PoiSearchResponse> {
  return {
    ...result,
    results: await Promise.all(
      result.results.map(async (place) => ({
        ...place,
        openingHoursInfo: await currentOpeningHoursInfo(place.openingHours, {
          lat: place.coordinates[1],
          lon: place.coordinates[0],
          countryCode: place.countryCode,
        }),
      })),
    ),
  };
}

export function setup(ctx: HostIntegrationContext): void {
  const orchestrator = createPoiSearchOrchestrator(ctx);
  // Results depend on which providers are loaded and in which order (the
  // fusion base, the text/filter provider), so a reorder or a provider joining
  // or leaving must not replay a result computed under the previous set.
  // No shared storage or inflight reuse for metered search results.
  const searchCache: typeof ctx.cache.withCache = (key, ttl, load, signal) => {
    const metered = ctx
      .getIntegrationsByDomain("poi-search")
      .some(
        (entry) =>
          entry.id === "poi-overpass" &&
          entry.config?.overpassChMode &&
          entry.config.overpassChMode !== "off",
      );
    return metered
      ? load(signal ?? new AbortController().signal)
      : ctx.cache.withCache(key, ttl, load, signal);
  };
  const providerOrderKey = () => ctx.getProviderOrderFingerprint("poi-search");
  const captureBrand = <T extends BrandSummary>(brand: T): T => ({
    ...brand,
    contributors: snapshotContributors(brand.contributors ?? []),
    fieldContributors: Object.fromEntries(
      Object.keys(brand)
        .filter((field) => !["contributors", "fieldContributors"].includes(field))
        .map((field) => [field, contributorsForField(brand, field)]),
    ),
  });

  // Build the brand index off the request path so the first search does not pay
  // the artifact parse. Failure is non-fatal: the routes below surface it.
  queueMicrotask(() => {
    try {
      warmBrandIndex();
    } catch (err) {
      ctx.log.warn("Brand index warm-up failed", err);
    }
  });

  ctx.registerRoute("GET", "/search", async (req, reply) => {
    const {
      category,
      south = "",
      west = "",
      north = "",
      east = "",
      lang,
    } = scalarQueries(req.query);

    const bbox = {
      south: Number.parseFloat(south),
      west: Number.parseFloat(west),
      north: Number.parseFloat(north),
      east: Number.parseFloat(east),
    };

    for (const [key, val] of Object.entries(bbox)) {
      if (!Number.isFinite(val)) {
        reply.status(400).send({ error: `Invalid bbox parameter: ${key}` });
        return;
      }
    }

    const cacheKey = `category:${category}:${lang ?? "en"}:${bboxCacheKey(bbox)}:${providerOrderKey()}`;

    try {
      const result = await searchCache(
        cacheKey,
        300,
        (signal) => orchestrator.search(category, bbox, { lang, signal }),
        req.signal,
      );
      req.signal?.throwIfAborted();
      reply.header("Cache-Control", "no-store");
      reply.send(await withCurrentHours(result));
    } catch (err) {
      if (sendOverpassFailure(reply, err)) return;
      const e = err as { statusCode?: number; message: string };
      if (e.statusCode === 400) {
        reply.status(400).send({ error: e.message });
        return;
      }
      throw err;
    }
  });

  ctx.registerRoute("GET", "/text", async (req, reply) => {
    const { q, south = "", west = "", north = "", east = "", lang } = scalarQueries(req.query);

    if (!q || q.trim().length < 2) {
      reply.send({ results: [], partial: false, truncated: false, total: 0 });
      return;
    }

    const bbox = {
      south: Number.parseFloat(south),
      west: Number.parseFloat(west),
      north: Number.parseFloat(north),
      east: Number.parseFloat(east),
    };
    for (const [key, val] of Object.entries(bbox)) {
      if (!Number.isFinite(val)) {
        reply.status(400).send({ error: `Invalid bbox parameter: ${key}` });
        return;
      }
    }

    const cacheKey = `text:${q.trim().toLowerCase()}:${lang ?? "en"}:${bboxCacheKey(bbox)}:${providerOrderKey()}`;

    try {
      const result = await searchCache(
        cacheKey,
        300,
        (signal) => orchestrator.searchText(q, bbox, { lang, signal }),
        req.signal,
      );
      req.signal?.throwIfAborted();
      reply.header("Cache-Control", "no-store");
      reply.send(await withCurrentHours(result));
    } catch (err) {
      if (sendOverpassFailure(reply, err)) return;
      const e = err as { statusCode?: number; message: string };
      if (e.statusCode === 400) {
        reply.status(400).send({ error: e.message });
        return;
      }
      throw err;
    }
  });

  ctx.registerRoute("GET", "/filtered", async (req, reply) => {
    const { category, tags, south, west, north, east, lang } = scalarQueries(req.query) as {
      category?: string;
      tags?: string;
      south?: string;
      west?: string;
      north?: string;
      east?: string;
      lang?: string;
    };

    if (!category) {
      reply.status(400).send({ error: "Missing category parameter" });
      return;
    }

    let attributes: Record<string, string> = {};
    if (tags) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(tags);
      } catch {
        reply.status(400).send({ error: "Invalid tags parameter: must be valid JSON" });
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        reply.status(400).send({ error: "Invalid tags: must be a JSON object" });
        return;
      }
      // Every tag value must be a string — non-string values (e.g. numbers)
      // would otherwise reach escapeOverpassLiteral and throw an unhandled 500.
      if (!Object.values(parsed).every((v) => typeof v === "string")) {
        reply.status(400).send({ error: "Invalid tags: values must be strings" });
        return;
      }
      attributes = parsed as Record<string, string>;
    }

    const bbox = {
      south: Number.parseFloat(south ?? ""),
      west: Number.parseFloat(west ?? ""),
      north: Number.parseFloat(north ?? ""),
      east: Number.parseFloat(east ?? ""),
    };
    for (const [key, val] of Object.entries(bbox)) {
      if (!Number.isFinite(val)) {
        reply.status(400).send({ error: `Invalid bbox parameter: ${key}` });
        return;
      }
    }

    const sortedTagKey = Object.keys(attributes)
      .sort()
      .map((k) => `${k}=${attributes[k]}`)
      .join(",");
    const cacheKey = `filtered:${category}:${sortedTagKey}:${lang ?? "en"}:${bboxCacheKey(bbox)}:${providerOrderKey()}`;

    try {
      const result = await searchCache(
        cacheKey,
        300,
        (signal) => orchestrator.searchFiltered(category, attributes, bbox, { lang, signal }),
        req.signal,
      );
      req.signal?.throwIfAborted();
      reply.header("Cache-Control", "no-store");
      reply.send(await withCurrentHours(result));
    } catch (err) {
      if (sendOverpassFailure(reply, err)) return;
      const e = err as { statusCode?: number; message: string };
      if (e.statusCode === 400) {
        reply.status(400).send({ error: e.message });
        return;
      }
      throw err;
    }
  });

  function presets(q: string, lang: string | undefined, limitN: number) {
    const cacheKey = `preset-suggest:${lang ?? "en"}:${limitN}:${q.toLowerCase()}`;
    return ctx.cache.withCache(cacheKey, 300, async () => ({
      matches: suggestPresets(q, lang, limitN),
    }));
  }
  function brands(q: string, cc: string | undefined, limitN: number, brandKind?: BrandKind) {
    const cacheKey = `brand-suggest:v3:${cc ?? "-"}:${brandKind ?? "-"}:${limitN}:${q.trim().toLowerCase()}`;
    return ctx.cache.withCache(cacheKey, 3600, async () => ({
      matches: suggestBrands(q, cc, limitN, brandKind).map((brand) => captureBrand(brand)),
    }));
  }

  ctx.registerSearchSuggestionProvider({
    id: "poi-search-presets",
    async searchSuggestions({ query, lang, limit }) {
      const { matches } = await presets(query, lang, limit);
      return {
        suggestions: [],
        autocomplete: presetSuggestionRows(matches, ""),
        attributions: [],
        freshnessSeconds: 300,
      };
    },
  });
  ctx.registerSearchSuggestionProvider({
    id: "poi-search-brands",
    async searchSuggestions({ query, country, limit }) {
      const { matches } = await brands(query, country, limit, "brand");
      return {
        suggestions: [],
        autocomplete: brandSuggestionRows(matches, ""),
        attributions: [],
        freshnessSeconds: 3600,
      };
    },
  });

  ctx.registerRoute("GET", "/preset-suggest", async (req, reply) => {
    const { q, lang, limit } = scalarQueries(req.query) as {
      q?: string;
      lang?: string;
      limit?: string;
    };

    if (!q || q.trim().length < 2) {
      reply.header("Cache-Control", "public, max-age=60");
      reply.send({ matches: [] });
      return;
    }

    const parsedLimit = limit ? Number.parseInt(limit, 10) : Number.NaN;
    const limitN = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(20, parsedLimit)) : 8;
    const result = await presets(q, lang, limitN);
    reply.header("Cache-Control", "public, max-age=300");
    reply.send(result);
  });

  ctx.registerRoute("GET", "/brand-suggest", async (req, reply) => {
    const { q, country, limit, kind } = scalarQueries(req.query) as {
      q?: string;
      country?: string;
      limit?: string;
      kind?: string;
    };

    if (!q || q.trim().length < 2) {
      reply.header("Cache-Control", "public, max-age=60");
      reply.send({ matches: [] });
      return;
    }

    const parsedLimit = limit ? Number.parseInt(limit, 10) : Number.NaN;
    const limitN = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(20, parsedLimit)) : 8;
    // Only a two-letter country code participates in ranking; anything else is
    // ignored rather than rejected, so a stale client cannot break search.
    const cc =
      typeof country === "string" && /^[A-Za-z]{2}$/.test(country)
        ? country.toLowerCase()
        : undefined;

    // Unknown roles are ignored like an unknown country, so the filter only narrows.
    const brandKind = BRAND_KINDS.find((known) => known === kind);

    const result = await brands(q, cc, limitN, brandKind);
    reply.header("Cache-Control", "public, max-age=3600");
    reply.send(result);
  });

  ctx.registerRoute("GET", "/brand/:qid", async (req, reply) => {
    const { qid } = req.params;

    if (!qid || !/^Q\d{1,12}$/.test(qid)) {
      reply.status(400).send({ error: "Invalid Wikidata QID" });
      return;
    }

    const entry = getBrandByQid(qid);
    if (!entry) {
      reply.status(404).send({ error: `Unknown brand: ${qid}` });
      return;
    }

    reply.header("Cache-Control", "public, max-age=86400");
    reply.send(captureBrand(entry));
  });

  // Every rendered logo needs this exact file's receipt, including map/list icons.
  ctx.registerRoute("GET", "/brand/:qid/logo-attribution", async (req, reply) => {
    const { qid } = req.params;

    if (!qid || !/^Q\d{1,12}$/.test(qid)) {
      reply.status(400).send({ error: "Invalid Wikidata QID" });
      return;
    }

    const entry = getBrandByQid(qid);
    if (!entry?.logoFile) {
      reply.status(404).send({ error: `No logo for brand: ${qid}` });
      return;
    }

    const disallowed = await ctx.getDisallowedSourceIds?.();
    if (disallowed?.has("wikimedia-commons-logos") || disallowed?.has("wikimedia-commons")) {
      reply.header("Cache-Control", "no-store");
      reply.status(503).send({ error: "Logo source disabled" });
      return;
    }
    const cacheKey = `brand-logo-file:v4:${qid}:${entry.logoFile}`;
    try {
      const result = await ctx.cache.withCache(
        cacheKey,
        86400,
        async (signal) => {
          const metadata = await fetchCommonsMetadata([entry.logoFile as string], {
            strict: true,
            signal,
            getJson: (url, options) => ctx.http.get(url, options),
          });
          const photo = metadata.get((entry.logoFile as string).replace(/_/g, " "));
          if (!photo || !isDisplayablePhoto(photo))
            throw new Error("Commons logo metadata unavailable");
          return { ...photo, logoFile: entry.logoFile };
        },
        undefined,
        (value) => isDisplayablePhoto(value),
      );
      if (!isDisplayablePhoto(result as PlacePhoto)) throw new Error("Incomplete cached logo");
      // The image proxy serves a logo only through a short-lived reference.
      const [logo] = projectPhotos([result as PlacePhoto], "poi-search");
      if (!logo) throw new Error("Logo display not permitted");
      reply.header("Cache-Control", "private, no-store");
      reply.send(logo);
    } catch {
      reply.header("Cache-Control", "no-store");
      reply.status(503).send({ error: "Logo metadata unavailable" });
    }
  });

  ctx.registerRoute("GET", "/chip-translations", async (req, reply) => {
    const { lang } = scalarQueries(req.query) as { lang?: string };
    const cacheKey = `chip-translations:${lang ?? "en"}`;
    const result = await ctx.cache.withCache(cacheKey, 3600, async () => ({
      translations: getChipTranslations(lang),
    }));
    reply.header("Cache-Control", "public, max-age=3600");
    reply.send(result);
  });

  ctx.registerRoute("POST", "/filter", async (req, reply) => {
    const body = req.body as
      | {
          filter?: unknown;
          south?: number | string;
          north?: number | string;
          west?: number | string;
          east?: number | string;
          lang?: string;
        }
      | null
      | undefined;

    const v = validateOverpassFilter(body?.filter);
    if (!v.ok) {
      reply.status(400).send({ error: v.error });
      return;
    }

    const bbox = {
      south: Number(body?.south),
      west: Number(body?.west),
      north: Number(body?.north),
      east: Number(body?.east),
    };
    for (const [key, val] of Object.entries(bbox)) {
      if (!Number.isFinite(val)) {
        reply.status(400).send({ error: `Invalid bbox parameter: ${key}` });
        return;
      }
    }

    const lang = typeof body?.lang === "string" ? body.lang : undefined;

    const filterHash = createHash("sha256")
      .update(JSON.stringify(normalizeFilter(v.filter)))
      .digest("hex")
      .slice(0, 16);
    const cacheKey = `filter:${filterHash}:${lang ?? "en"}:${bboxCacheKey(bbox)}:${providerOrderKey()}`;

    try {
      const result = await searchCache(
        cacheKey,
        300,
        (signal) => orchestrator.searchByFilter(v.filter, bbox, { lang, signal }),
        req.signal,
      );
      req.signal?.throwIfAborted();
      reply.header("Cache-Control", "no-store");
      reply.send(await withCurrentHours(result));
    } catch (err) {
      if (sendOverpassFailure(reply, err)) return;
      const e = err as { statusCode?: number; message: string };
      if (e.statusCode === 400) {
        reply.status(400).send({ error: e.message });
        return;
      }
      throw err;
    }
  });
}
