import { createHash } from "node:crypto";
import {
  hasSpecialistSearchPrefix,
  isUppercaseAcronymIntent,
  type SearchSuggestionQuery,
} from "@openmapx/core";
import { type HostIntegrationContext, scalarQueries } from "@openmapx/integration-framework";
import {
  geocodingCacheIdentity,
  remoteSearch,
  usesGeorsSearch,
} from "../geocoding/cache-identity.js";
import { createSearchSuggestionsOrchestrator } from "./orchestrator.js";

export function setup(ctx: HostIntegrationContext): void {
  const orchestrator = createSearchSuggestionsOrchestrator(ctx);
  ctx.registerRoute(
    "GET",
    "/search",
    async (req, reply) => {
      const params = scalarQueries(req.query);
      const rawQuery = params.q?.trim() ?? "";
      if (rawQuery.length < 2 && !hasSpecialistSearchPrefix(rawQuery)) {
        reply.header("Cache-Control", "public, max-age=60");
        reply.send({ suggestions: [], attributions: [], partial: false });
        return;
      }

      const parsedLimit = Number.parseInt(params.limit ?? "", 10);
      const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(20, parsedLimit)) : 8;
      const latProvided = params.lat !== undefined;
      const lngProvided = params.lng !== undefined;
      const lat = Number.parseFloat(params.lat ?? "");
      const lng = Number.parseFloat(params.lng ?? "");
      if (
        latProvided !== lngProvided ||
        (latProvided &&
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

      const zoom = Number.parseFloat(params.zoom ?? "");
      const country = params.country?.toLowerCase();
      const query: SearchSuggestionQuery = {
        ...(country && /^[a-z]{2}$/.test(country) ? { country } : {}),
        ...(latProvided && zoom >= 0 && zoom <= 24 ? { zoom: Math.floor(zoom) } : {}),
        query: rawQuery,
        lang: params.lang || "en",
        limit,
        ...(latProvided ? { proximity: [lng, lat] as [number, number] } : {}),
      };
      const proximityKey = query.proximity
        ? query.proximity.map((value) => Math.round(value * 100) / 100).join(",")
        : "none";
      const disallowed = (await ctx.getDisallowedIntegrationIds?.()) ?? new Set<string>();
      // An aggregate hit bypasses the geocoder cache. A changed endpoint or
      // source catalogue must miss here too. Never put credentials in Redis keys.
      const key = [
        "aggregate:v3",
        [...disallowed].sort(),
        geocodingCacheIdentity(ctx),
        ctx.getProviderOrderFingerprint("search-suggestions"),
        rawQuery.toLowerCase().replace(/\s+/gu, " "),
        query.zoom ?? "-",
        query.country ?? "-",
        query.lang,
        proximityKey,
        isUppercaseAcronymIntent(rawQuery) ? "upper" : "lower",
        limit,
      ];
      const transient =
        usesGeorsSearch(ctx) || (ctx.getProviderOrder("geocoding").length > 0 && remoteSearch(ctx));
      const result = transient
        ? await orchestrator.search(query, req.signal, disallowed)
        : await ctx.cache.withCache(
            createHash("sha256").update(JSON.stringify(key)).digest("hex"),
            300,
            (operationSignal) => orchestrator.search(query, operationSignal, disallowed),
            req.signal,
            (value) => !value.partial,
          );
      reply.header(
        "Cache-Control",
        transient || result.partial ? "no-store" : "public, max-age=300",
      );
      reply.send(result);
    },
    { rateLimitTier: "typeahead" },
  );
}
