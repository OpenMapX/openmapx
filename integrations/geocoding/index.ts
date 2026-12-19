import { createHash } from "node:crypto";
import type { AutocompleteResult } from "@openmapx/core";
import {
  type HostIntegrationContext,
  isGeorsActive,
  scalarQueries,
} from "@openmapx/integration-framework";
import { registerPlaceResolver } from "@openmapx/place-ids";
import {
  expandSearchQuery,
  fetchWithVariants,
  type GeocodingBias,
} from "@openmapx/provider-kit/geocoding";
import { geocodingCacheIdentity, usesGeorsSearch } from "./cache-identity.js";
import { isStationQuery, mergeForwardEvidence, rankForwardResults } from "./forward-ranking.js";
import { MemCache } from "./mem-cache.js";
import { getGeocodingProvider, prepareReverseLookup } from "./orchestrator.js";
import {
  clearPlaceLookupCaches,
  lookupByOsmRef,
  reverseGeocodeCountry,
  setPlaceLookupNominatimUrl,
} from "./place-lookup.js";

/** Build a short hash key from a prefix + arbitrary data. */
function hashKey(prefix: string, data: unknown): string {
  const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 16);
  return `${prefix}:${hash}`;
}

/** Round a number to a fixed number of decimal places. */
function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

const TTL_FORWARD = 86400;
const TTL_REVERSE = 86400;
const TTL_AUTOCOMPLETE = 3600;
// Deepest map zoom accepted as an autocomplete bias hint.
const MAX_BIAS_ZOOM = 24;

// L1 in-memory cache: sub-millisecond reads for hot autocomplete queries.
// Soft TTL 5 min (serve stale + background refresh), hard TTL 2 h (evict).
const MEM_SOFT_MS = 5 * 60_000;
const MEM_HARD_MS = 2 * 3600_000;
export function setup(ctx: HostIntegrationContext): void {
  const memCache = new MemCache<AutocompleteResult[]>(1000);
  let generation = 0;
  let cacheAvailable = !ctx.cache.onInvalidate;
  let active = false;
  const unsubscribe = ctx.cache.onInvalidate?.(({ available }) => {
    generation++;
    cacheAvailable = available;
    memCache.clear();
    if (active) clearPlaceLookupCaches(available);
  });
  ctx.onShutdown(async () => {
    generation++;
    active = false;
    cacheAvailable = false;
    memCache.clear();
    unsubscribe?.();
  });
  ctx.onActivate(() => {
    active = true;
    clearPlaceLookupCaches(cacheAvailable);
    setPlaceLookupNominatimUrl(() => ctx.resolvePlatformEndpoint("nominatim")?.url, ctx.http);
  });

  // OSM primary-id dispatch: when a Place.id arrives as `osm:node/123`,
  // resolve it via Nominatim's OSM-ref detail lookup.
  registerPlaceResolver("osm", async (value, resolverCtx) => {
    const [, osmType, osmId] = value.match(/^(node|way|relation)\/(\d+)/) ?? [];
    if (osmType === undefined || osmId === undefined) return null;
    if (isGeorsActive() && (value !== `${osmType}/${osmId}` || osmId.startsWith("0"))) return null;
    return lookupByOsmRef(osmType, osmId, `osm:${value}`, resolverCtx.lang);
  });

  // GET /geocode
  ctx.registerRoute(
    "GET",
    "/geocode",
    async (req, reply) => {
      const q = scalarQueries(req.query).q;
      const lang = scalarQueries(req.query).lang;

      if (!q || typeof q !== "string" || q.trim().length === 0) {
        reply.status(400).send({ error: "Query parameter 'q' is required" });
        return;
      }

      const lat = Number.parseFloat(scalarQueries(req.query).lat ?? "");
      const lng = Number.parseFloat(scalarQueries(req.query).lng ?? "");
      const proximity: [number, number] | undefined =
        Number.isFinite(lat) && Number.isFinite(lng) ? [lng, lat] : undefined;

      const effectiveLang = lang ?? "en";
      const expandedQ = expandSearchQuery(q);
      const normalizedQ = expandedQ.trim().toLowerCase();
      // ~1 km rounding so nearby anchors share a cache slot; unbiased queries keep a distinct key.
      const proxKey = proximity ? `${round(proximity[0], 2)},${round(proximity[1], 2)}` : "none";

      try {
        const provider = getGeocodingProvider(ctx);
        const local = usesGeorsSearch(ctx);
        const load = async () => {
          // Equivalent station queries must fetch/deduplicate in the same order,
          // whichever spelling first populates their shared cache slot.
          const stationQuery = isStationQuery(q);
          const candidates = await fetchWithVariants(
            stationQuery ? normalizedQ : q,
            (v) => provider.geocode(v, effectiveLang, proximity),
            stationQuery ? mergeForwardEvidence : undefined,
          );
          return rankForwardResults(q, candidates);
        };
        const result = local
          ? await load()
          : await ctx.cache.withCache(
              hashKey("cache:geocode", {
                identity: geocodingCacheIdentity(ctx),
                q: normalizedQ,
                lang: effectiveLang,
                prox: proxKey,
              }),
              TTL_FORWARD,
              load,
            );
        reply.header("Cache-Control", local ? "no-store" : "public, max-age=86400");
        reply.send(result);
      } catch (err) {
        ctx.log.error("geocode upstream failed", err);
        reply.header("Cache-Control", "no-cache");
        reply.send([]);
      }
    },
    { rateLimitTier: "typeahead" },
  );

  // GET /geocode/reverse
  ctx.registerRoute(
    "GET",
    "/geocode/reverse",
    async (req, reply) => {
      const lat = Number.parseFloat(scalarQueries(req.query).lat ?? "");
      const lng = Number.parseFloat(scalarQueries(req.query).lng ?? "");
      const lang = scalarQueries(req.query).lang;

      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        reply.status(400).send({ error: "lat and lng must be valid numbers" });
        return;
      }

      const effectiveLang = lang ?? "en";
      let uncacheable = false;
      try {
        const lookup = prepareReverseLookup(ctx, lat, lng, effectiveLang);
        // Nearby points in one rounded cache cell may straddle an extract edge.
        uncacheable = lookup.coverageKey === null || usesGeorsSearch(ctx);
        const result = uncacheable
          ? await lookup.run()
          : await ctx.cache.withCache(
              `cache:geocode:rev:${geocodingCacheIdentity(ctx)}${lookup.coverageKey}:${round(lat, 4)}:${round(lng, 4)}:${effectiveLang}`,
              TTL_REVERSE,
              lookup.run,
            );
        reply.header("Cache-Control", uncacheable ? "no-store" : "public, max-age=86400");
        reply.send(result);
      } catch (err) {
        ctx.log.error("reverse geocode upstream failed", err);
        reply.header("Cache-Control", uncacheable ? "no-store" : "no-cache");
        reply.send(null);
      }
    },
    { rateLimitTier: "expensive" },
  );

  // GET /geocode/country — coordinate → lowercase ISO 3166-1 alpha-2 country
  // code. Used by region-aware integrations (e.g. food-delivery) when a place
  // carries no countryCode of its own. Country-level zoom, cached 24 h per
  // ~1 km cell; failed lookups are not cached.
  ctx.registerRoute(
    "GET",
    "/geocode/country",
    async (req, reply) => {
      const lat = Number.parseFloat(scalarQueries(req.query).lat ?? "");
      const lng = Number.parseFloat(scalarQueries(req.query).lng ?? "");
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        reply.status(400).send({ error: "lat and lng must be valid numbers" });
        return;
      }
      const countryCode = await reverseGeocodeCountry(lat, lng);
      // A failed lookup answers like "no country" but must not be kept for a
      // day by browsers or shared caches.
      reply.header(
        "Cache-Control",
        isGeorsActive()
          ? "no-store"
          : countryCode === undefined
            ? "no-cache"
            : "public, max-age=86400",
      );
      reply.send({ countryCode: countryCode ?? null });
    },
    { rateLimitTier: "expensive" },
  );

  async function autocomplete(
    q: string,
    effectiveLang: string,
    bias?: GeocodingBias,
    caller?: AbortSignal,
  ) {
    const expandedQ = expandSearchQuery(q);
    // Normalize for cache key so "Hamburg"/"hamburg" and "Hbf"/"Hauptbahnhof" share a slot
    const normalizedQ = expandedQ.trim().toLowerCase();
    const disallowed = await ctx.getDisallowedIntegrationIds?.();
    const key = hashKey("cache:autocomplete", {
      excluded: disallowed && ctx.getProviderOrder("geocoding").filter((id) => disallowed.has(id)),
      identity: geocodingCacheIdentity(ctx),
      q: normalizedQ,
      lang: effectiveLang,
      prox: bias ? bias.proximity.join(",") : "none",
      zoom: bias?.zoom ?? "none",
    });
    const provider = getGeocodingProvider(ctx, disallowed);
    const requestGeneration = generation;
    const load = (signal: AbortSignal) =>
      fetchWithVariants(q, (v) => {
        signal.throwIfAborted();
        return provider.autocomplete(v, effectiveLang, bias, { signal });
      });
    if (usesGeorsSearch(ctx))
      return { rows: await load(caller ?? new AbortController().signal), stale: false };
    const remember = (data: AutocompleteResult[]) => {
      if (cacheAvailable && requestGeneration === generation) {
        memCache.set(key, data, MEM_SOFT_MS, MEM_HARD_MS);
      }
    };

    // L1: in-memory check (sub-millisecond)
    const mem = cacheAvailable ? memCache.get(key) : null;
    if (mem) {
      if (mem.stale) {
        // Stale-while-revalidate: serve immediately, refresh in background
        void ctx.cache
          .withCache(key, TTL_AUTOCOMPLETE, load)
          .then(remember)
          .catch(() => {});
      }
      return { rows: mem.data, stale: false };
    }

    try {
      const rows = await ctx.cache.withCache(key, TTL_AUTOCOMPLETE, load, caller);
      remember(rows);
      return { rows, stale: false };
    } catch (err) {
      caller?.throwIfAborted();
      const stale = await ctx.cache.get<AutocompleteResult[]>(key);
      if (!stale) throw err;
      remember(stale);
      return { rows: stale, stale: true };
    }
  }

  ctx.registerSearchSuggestionProvider({
    id: "geocoding",
    async searchSuggestions({ query, lang, proximity, zoom }, { signal }) {
      const bias = proximity
        ? { proximity: [round(proximity[0], 2), round(proximity[1], 2)] as [number, number], zoom }
        : undefined;
      const { rows, stale } = await autocomplete(query, lang, bias, signal);
      return {
        suggestions: [],
        autocomplete: rows,
        attributions: [],
        freshnessSeconds: stale ? 60 : TTL_AUTOCOMPLETE,
      };
    },
  });

  // GET /autocomplete
  ctx.registerRoute(
    "GET",
    "/autocomplete",
    async (req, reply) => {
      const q = scalarQueries(req.query).q;
      const lang = scalarQueries(req.query).lang;

      if (!q || typeof q !== "string" || q.trim().length === 0) {
        reply.status(400).send({ error: "Query parameter 'q' is required" });
        return;
      }

      const latRaw = scalarQueries(req.query).lat;
      const lngRaw = scalarQueries(req.query).lng;
      const lat = Number.parseFloat(latRaw ?? "");
      const lng = Number.parseFloat(lngRaw ?? "");
      if (
        (latRaw !== undefined) !== (lngRaw !== undefined) ||
        (latRaw !== undefined &&
          (!Number.isFinite(lat) ||
            !Number.isFinite(lng) ||
            lat < -90 ||
            lat > 90 ||
            lng < -180 ||
            lng > 180))
      ) {
        reply.status(400).send({ error: "lat and lng must both be valid coordinates" });
        return;
      }
      // An unusable zoom only drops the radius hint; the point bias still applies.
      const zoomValue = Number.parseFloat(scalarQueries(req.query).zoom ?? "");
      const zoom =
        Number.isFinite(zoomValue) && zoomValue >= 0 && zoomValue <= MAX_BIAS_ZOOM
          ? Math.floor(zoomValue)
          : undefined;
      // ~1 km cells: the upstream sees the rounded point, so every request that
      // shares a cache slot would have produced the same answer.
      const bias: GeocodingBias | undefined =
        latRaw !== undefined
          ? {
              proximity: [round(lng, 2), round(lat, 2)],
              ...(zoom !== undefined ? { zoom } : {}),
            }
          : undefined;

      const effectiveLang = lang ?? "en";
      try {
        const { rows, stale } = await autocomplete(q, effectiveLang, bias, req.signal);
        reply.header(
          "Cache-Control",
          usesGeorsSearch(ctx) ? "no-store" : stale ? "public, max-age=60" : "public, max-age=3600",
        );
        reply.send(rows);
      } catch (err) {
        ctx.log.error("autocomplete upstream failed", err);
        reply.header("Cache-Control", "no-cache");
        reply.send([]);
      }
    },
    { rateLimitTier: "typeahead" },
  );
}
