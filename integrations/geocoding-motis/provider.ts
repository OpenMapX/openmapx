import { type Client, createClient } from "@hey-api/client-fetch";
import type { Match } from "@motis-project/motis-client";
import {
  geocode as motisGeocode,
  reverseGeocode as motisReverseGeocode,
} from "@motis-project/motis-client";
import type { AutocompleteResult, ReverseGeocodingResult, SearchResult } from "@openmapx/core";
import { USER_AGENT_TRANSIT } from "@openmapx/core/http/userAgent";
import { type HttpClient, motisFetch } from "@openmapx/integration-framework";
import {
  formatAddress,
  type GeocodingBias,
  type GeocodingProvider as GeocodingProviderImpl,
} from "@openmapx/provider-kit/geocoding";
import { uniqueModes } from "./mode-map.js";

// MOTIS declares array query params (here the geocode `language` list) as
// `explode: false` — comma-joined in one param — and honours only the FIRST
// occurrence of a repeated param. The client-fetch default (`explode: true`)
// would collapse a multi-value list to its first entry, so serialise arrays
// comma-joined to match the spec.
const QUERY_SERIALIZER = { array: { explode: false, style: "form" } } as const;

interface MotisInstance {
  client: Client;
  provider: "ms" | "mo";
}

function createInstance(http: HttpClient, baseUrl: string, provider: "ms" | "mo"): MotisInstance {
  const client = createClient({
    baseUrl,
    fetch: motisFetch(http),
    headers: { "User-Agent": USER_AGENT_TRANSIT },
    querySerializer: QUERY_SERIALIZER,
  });
  return { client, provider };
}

/** Manifest sourceIds of the instance that answered. */
function sourceIdsFor(instance: MotisInstance): string[] {
  return instance.provider === "mo" ? ["transitous"] : ["motis"];
}

async function isMotisLocalReachable(
  transport: HttpClient,
  motisLocalBaseUrl: string,
): Promise<boolean> {
  try {
    const res = await transport.getText(`${motisLocalBaseUrl}/api/v1/health`, {
      timeoutMs: 2000,
      contentTypes: ["application/json", "text/plain"],
      maxBytes: 65536,
      redirect: "error",
      discardErrorBody: true,
    });
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}

function matchToSearchResult(match: Match, instance: MotisInstance): SearchResult {
  const type: SearchResult["type"] = match.type === "ADDRESS" ? "address" : "poi";
  return {
    id: match.id,
    label: match.name,
    coordinates: [match.lon, match.lat],
    type,
    confidence: match.score / 100,
    rawCategory: match.category,
    sourceIds: sourceIdsFor(instance),
  };
}

function matchToAutocompleteResult(match: Match, instance: MotisInstance): AutocompleteResult {
  const sourceIds = sourceIdsFor(instance);
  if (match.type === "STOP") {
    const stop = {
      id: match.id,
      name: match.name,
      lat: match.lat,
      lng: match.lon,
      modes: uniqueModes(match.modes ?? []),
      provider: instance.provider,
    };
    return {
      id: match.id,
      label: match.name,
      coordinates: [match.lon, match.lat],
      type: "transit_stop",
      transitStop: stop,
      rawCategory: match.category,
      sourceIds,
    };
  }

  const type: AutocompleteResult["type"] = match.type === "ADDRESS" ? "address" : "poi";
  return {
    id: match.id,
    label: match.name,
    coordinates: [match.lon, match.lat],
    type,
    rawCategory: match.category,
    sourceIds,
  };
}

/** Clients belong to this generation. A missing hosted endpoint is final. */
export function createMotisGeocodingService(
  http: HttpClient,
  localUrl: string | undefined,
  transitousUrl: string | undefined,
): GeocodingProviderImpl {
  const local = localUrl ? createInstance(http, localUrl, "ms") : undefined;
  const hosted = transitousUrl ? createInstance(http, transitousUrl, "mo") : undefined;

  async function lookup<T>(run: (instance: MotisInstance) => Promise<T>): Promise<T> {
    if (local && localUrl && (!hosted || (await isMotisLocalReachable(http, localUrl)))) {
      try {
        const results = await run(local);
        if (!hosted || (Array.isArray(results) ? results.length : results)) return results;
      } catch (error) {
        if (!hosted) throw error;
        const fallback = await run(hosted);
        // A reverse lookup miss must not turn a local failure into a
        // cacheable answer that no address exists at the requested point.
        if (fallback === null) throw error;
        return fallback;
      }
    }
    if (!hosted) throw new Error("No MOTIS geocoder available");
    return run(hosted);
  }

  return {
    geocode(query: string, lang?: string): Promise<SearchResult[]> {
      return lookup(async (instance) => {
        const { data } = await motisGeocode({
          client: instance.client,
          query: { text: query, language: lang ? [lang] : undefined },
          throwOnError: true,
        });
        return (data ?? []).map((m) => matchToSearchResult(m, instance));
      });
    },

    autocomplete(
      query: string,
      lang?: string,
      bias?: GeocodingBias,
    ): Promise<AutocompleteResult[]> {
      return lookup(async (instance) => {
        const { data } = await motisGeocode({
          client: instance.client,
          query: {
            text: query,
            language: lang ? [lang] : undefined,
            // MOTIS biases towards `place` ("lat,lon"); it has no zoom-scaled radius.
            place: bias ? `${bias.proximity[1]},${bias.proximity[0]}` : undefined,
          },
          throwOnError: true,
        });
        return (data ?? []).map((m) => matchToAutocompleteResult(m, instance));
      });
    },

    async reverseGeocode(lat: number, lng: number): Promise<ReverseGeocodingResult | null> {
      return lookup(async (instance) => {
        const { data } = await motisReverseGeocode({
          client: instance.client,
          query: { place: `${lat},${lng}` },
          throwOnError: true,
        });
        const match = data?.[0];
        if (!match) return null;
        const address =
          formatAddress(
            { road: match.street, house_number: match.houseNumber },
            { appendCountry: false },
          ) || match.name;
        const city = match.areas.find((a) => a.default === true)?.name ?? "";
        return { address, city, sourceIds: sourceIdsFor(instance) };
      });
    },
  };
}
