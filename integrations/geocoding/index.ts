import { createHash, randomUUID } from "node:crypto";
import { type AutocompleteResult, getOsmQueryEngineState } from "@openmapx/core";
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
import { geocodingCacheIdentity, remoteSearch, usesGeorsSearch } from "./cache-identity.js";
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
// Managed indices can be reimported in place without an endpoint change.
const TTL_MANAGED_REVERSE = 60;
const TTL_AUTOCOMPLETE = 3600;
// Deepest map zoom accepted as an autocomplete bias hint.
const MAX_BIAS_ZOOM = 24;

// L1 in-memory cache: sub-millisecond reads for hot autocomplete queries.
// Soft TTL 5 min (serve stale + background refresh), hard TTL 2 h (evict).
const MEM_SOFT_MS = 5 * 60_000;
const MEM_HARD_MS = 2 * 3600_000;
export function setup(ctx: HostIntegrationContext): void {
  const memCache = new MemCache<AutocompleteResult[]>(1000);
  let generation = randomUUID();
  let cacheAvailable = !ctx.cache.onInvalidate;
  let active = false;
  const unsubscribe = ctx.cache.onInvalidate?.(({ available }) => {
    generation = randomUUID();
    cacheAvailable = available;
    memCache.clear();
    if (active) clearPlaceLookupCaches(available);
  });
  ctx.onShutdown(async () => {
    generation = randomUUID();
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

  function guard() {
    const started = generation;
    const identity = geocodingCacheIdentity(ctx);
    return () => {
      if (started !== generation || identity !== geocodingCacheIdentity(ctx))
        throw new Error("Geocoder selection changed");
    };
  }

  // GET /geocode
  ctx.registerRoute(
    "GET",
    "/geocode",
    async (req, reply) => {
      const { q, lang, online } = scalarQueries(req.query);
      if (online !== undefined && online !== "overpass.ch") {
        reply.status(400).send({ error: "Unknown online search provider" });
        return;
      }

      if (!q || typeof q !== "string" || q.trim().length === 0) {
        reply.status(400).send({ error: "Query parameter 'q' is required" });
        return;
      }

      const lat = Number.parseFloat(scalarQueries(req.query).lat ?? "");
      const lng = Number.parseFloat(scalarQueries(req.query).lng ?? "");
      const proximity: [number, number] | undefined =
        !online && Number.isFinite(lat) && Number.isFinite(lng) ? [lng, lat] : undefined;

      const effectiveLang = lang ?? "en";
      const expandedQ = expandSearchQuery(q);
      const normalizedQ = expandedQ.trim().toLowerCase();
      // ~1 km rounding so nearby anchors share a cache slot; unbiased queries keep a distinct key.
      const proxKey = proximity ? `${round(proximity[0], 2)},${round(proximity[1], 2)}` : "none";

      try {
        const current = guard();
        const provider = getGeocodingProvider(ctx, await ctx.getDisallowedIntegrationIds?.(), {
          signal: req.signal,
          online: !!online,
          current,
        });
        const remote = !!online || remoteSearch(ctx);
        current();
        const local = usesGeorsSearch(ctx);
        const load = async () => {
          current();
          if (remote)
            return rankForwardResults(q, await provider.geocode(q, effectiveLang, proximity));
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
        const result =
          local || remote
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
        current();
        reply.header("Cache-Control", "no-store");
        reply.send(result);
      } catch {
        reply.header("Cache-Control", "no-store");
        reply.status(503);
        reply.send({ error: "Geocoding unavailable", code: "GEOCODING_UNAVAILABLE" });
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

      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        Math.abs(lat) > 90 ||
        Math.abs(lng) > 180
      ) {
        reply.status(400).send({ error: "lat and lng must be valid numbers" });
        return;
      }

      const effectiveLang = lang ?? "en";
      try {
        const current = guard();
        const excluded = await ctx.getDisallowedIntegrationIds?.();
        const lookup = prepareReverseLookup(ctx, lat, lng, effectiveLang, excluded, {
          signal: req.signal,
          current,
        });
        current();
        const verified = () => !lookup.managedIndex || getOsmQueryEngineState().selectionVerified;
        const uncacheable =
          !cacheAvailable ||
          !verified() ||
          usesGeorsSearch(ctx) ||
          remoteSearch(ctx) ||
          ctx.getProviderOrder("geocoding").some((id) => excluded?.has(id));
        // A rounded cell can straddle the index boundary. Only reuse exact
        // managed matches within this activation and permission revision.
        const result = uncacheable
          ? await lookup.run()
          : await ctx.cache.withCache(
              hashKey("cache:geocode:rev", {
                identity: geocodingCacheIdentity(ctx),
                lang: effectiveLang,
                ...(lookup.managedIndex
                  ? { generation, lat, lng }
                  : { lat: round(lat, 4), lng: round(lng, 4) }),
              }),
              lookup.managedIndex ? TTL_MANAGED_REVERSE : TTL_REVERSE,
              async () => {
                current();
                const match = await lookup.run();
                current();
                return match;
              },
              req.signal,
              (match) => match !== null && verified(),
            );
        current();
        reply.header("Cache-Control", "no-store");
        reply.send(result);
      } catch {
        reply.header("Cache-Control", "no-store");
        reply.status(503);
        reply.send({ error: "Geocoding unavailable", code: "GEOCODING_UNAVAILABLE" });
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
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        Math.abs(lat) > 90 ||
        Math.abs(lng) > 180
      ) {
        reply.status(400).send({ error: "lat and lng must be valid numbers" });
        return;
      }
      const countryCode = await reverseGeocodeCountry(lat, lng);
      reply.header("Cache-Control", "no-store");
      if (countryCode === undefined) {
        reply.status(503);
        reply.send({ error: "Country lookup unavailable", code: "GEOCODING_UNAVAILABLE" });
        return;
      }
      reply.send({ countryCode });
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
    const current = guard();
    const disallowed = await ctx.getDisallowedIntegrationIds?.();
    current();
    const key = hashKey("cache:autocomplete", {
      excluded: disallowed && ctx.getProviderOrder("geocoding").filter((id) => disallowed.has(id)),
      identity: geocodingCacheIdentity(ctx),
      q: normalizedQ,
      lang: effectiveLang,
      prox: bias ? bias.proximity.join(",") : "none",
      zoom: bias?.zoom ?? "none",
    });
    const provider = getGeocodingProvider(ctx, disallowed, { signal: caller, current });
    const requestGeneration = generation;
    if (remoteSearch(ctx)) {
      const rows = await provider.autocomplete(q, effectiveLang, bias, {
        signal: caller ?? new AbortController().signal,
      });
      current();
      return { rows, stale: false };
    }
    const load = (signal: AbortSignal) =>
      fetchWithVariants(q, (v) => {
        current();
        signal.throwIfAborted();
        return provider.autocomplete(v, effectiveLang, bias, { signal });
      });
    if (usesGeorsSearch(ctx)) {
      const rows = await load(caller ?? new AbortController().signal);
      current();
      return { rows, stale: false };
    }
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
      current();
      remember(rows);
      return { rows, stale: false };
    } catch (err) {
      caller?.throwIfAborted();
      const stale = await ctx.cache.get<AutocompleteResult[]>(key);
      current();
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
        const { rows } = await autocomplete(q, effectiveLang, bias, req.signal);
        reply.header("Cache-Control", "no-store");
        reply.send(rows);
      } catch {
        reply.header("Cache-Control", "no-store");
        reply.status(503);
        reply.send({ error: "Geocoding unavailable", code: "GEOCODING_UNAVAILABLE" });
      }
    },
    { rateLimitTier: "typeahead" },
  );
}
