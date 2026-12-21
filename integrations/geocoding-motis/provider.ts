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
  prefix: string;
  provider: string;
}

const transitousInstance: MotisInstance = (() => {
  const client = createClient({
    baseUrl: "https://api.transitous.org",
    headers: { "User-Agent": USER_AGENT_TRANSIT },
    querySerializer: QUERY_SERIALIZER,
  });
  return { client, prefix: "mo:", provider: "mo" };
})();

let transport: HttpClient;
let motisLocalBaseUrl: string | undefined;

const motisLocalInstance: MotisInstance = (() => {
  const client = createClient({ querySerializer: QUERY_SERIALIZER });
  return { client, prefix: "ms:", provider: "ms" };
})();

/**
 * Set the self-hosted MOTIS base URL (called from setup()); undefined when the
 * deployment has none, so every lookup goes to Transitous directly.
 */
export function setMotisLocalUrl(url: string | undefined, http: HttpClient): void {
  transport = http;
  motisLocalBaseUrl = url;
  if (url) motisLocalInstance.client.setConfig({ fetch: motisFetch(transport), baseUrl: url });
}

/** Update the Transitous cloud base URL. */
export function setTransitousUrl(url: string): void {
  transitousInstance.client.setConfig({ fetch: motisFetch(transport), baseUrl: url });
}

/** Manifest sourceIds of the instance that answered. */
function sourceIdsFor(instance: MotisInstance): string[] {
  return instance === transitousInstance ? ["transitous"] : ["motis"];
}

async function isMotisLocalReachable(): Promise<boolean> {
  if (!motisLocalBaseUrl) return false;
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

async function preferredMotisClient() {
  return (await isMotisLocalReachable()) ? motisLocalInstance : transitousInstance;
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

export const motisGeocodingService: GeocodingProviderImpl = {
  async geocode(query: string, lang?: string): Promise<SearchResult[]> {
    const instance = await preferredMotisClient();
    try {
      const { data } = await motisGeocode({
        client: instance.client,
        query: {
          text: query,
          language: lang ? [lang] : undefined,
        },
        throwOnError: true,
      });
      const results = (data ?? []).map((m) => matchToSearchResult(m, instance));
      if (results.length > 0 || instance === transitousInstance) return results;
    } catch (error) {
      if (instance === transitousInstance) throw error;
    }
    // Fall back to Transitous; its failure is the caller's to see, not "no match".
    const { data } = await motisGeocode({
      client: transitousInstance.client,
      query: {
        text: query,
        language: lang ? [lang] : undefined,
      },
      throwOnError: true,
    });
    return (data ?? []).map((m) => matchToSearchResult(m, transitousInstance));
  },

  async autocomplete(
    query: string,
    lang?: string,
    bias?: GeocodingBias,
  ): Promise<AutocompleteResult[]> {
    const geocodeQuery = {
      text: query,
      language: lang ? [lang] : undefined,
      // MOTIS biases towards `place` ("lat,lon"); it has no zoom-scaled radius.
      place: bias ? `${bias.proximity[1]},${bias.proximity[0]}` : undefined,
    };
    const instance = await preferredMotisClient();
    try {
      const { data } = await motisGeocode({
        client: instance.client,
        query: geocodeQuery,
        throwOnError: true,
      });
      const results = (data ?? []).map((m) => matchToAutocompleteResult(m, instance));
      if (results.length > 0 || instance === transitousInstance) return results;
    } catch (error) {
      if (instance === transitousInstance) throw error;
    }
    // Fall back to Transitous; its failure is the caller's to see, not "no match".
    const { data } = await motisGeocode({
      client: transitousInstance.client,
      query: geocodeQuery,
      throwOnError: true,
    });
    return (data ?? []).map((m) => matchToAutocompleteResult(m, transitousInstance));
  },

  async reverseGeocode(
    lat: number,
    lng: number,
    _lang?: string,
  ): Promise<ReverseGeocodingResult | null> {
    const instances = (await isMotisLocalReachable())
      ? [motisLocalInstance, transitousInstance]
      : [transitousInstance];
    let failure: unknown;
    let failed = false;
    for (const inst of instances) {
      try {
        const { data } = await motisReverseGeocode({
          client: inst.client,
          query: { place: `${lat},${lng}` },
          throwOnError: true,
        });
        const match = data?.[0];
        if (!match) continue;

        const address =
          formatAddress(
            { road: match.street, house_number: match.houseNumber },
            { appendCountry: false },
          ) || match.name;
        const defaultArea = match.areas.find((a) => a.default === true);
        const city = defaultArea?.name ?? "";

        return { address, city, sourceIds: sourceIdsFor(inst) };
      } catch (error) {
        // Try the next instance; if none answers, the failure is reported.
        failure = error;
        failed = true;
      }
    }
    if (failed) throw failure;
    return null;
  },
};
