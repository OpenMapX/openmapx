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
  formatResultLabel,
  formatStreetLine,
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

/** The town a match is in. */
function townOf(match: Match): string | undefined {
  return match.areas.find((area) => area.default)?.name;
}

function streetLineOf(match: Match): string {
  return formatStreetLine({
    road: match.street,
    house_number: match.houseNumber,
    country_code: match.country,
  });
}

/** MOTIS writes a dash after some addresses, as in "Avenida Paulista 1000,  - ". */
function nameOf(match: Match): string {
  return (match.type === "ADDRESS" && streetLineOf(match)) || match.name;
}

/** The name with the town: every town has a main street and a railway station. */
function labelOf(match: Match): string {
  const areaAt = (level: number) => match.areas.find((area) => area.adminLevel === level)?.name;
  return formatResultLabel({
    ...(match.type === "ADDRESS" && match.street
      ? { road: match.street, house_number: match.houseNumber }
      : { name: match.name }),
    city: townOf(match),
    postcode: match.zip,
    state: areaAt(4),
    country: areaAt(2),
    country_code: match.country,
  });
}

function matchToSearchResult(match: Match, instance: MotisInstance): SearchResult {
  const type: SearchResult["type"] = match.type === "ADDRESS" ? "address" : "poi";
  return {
    id: match.id,
    name: nameOf(match),
    label: labelOf(match),
    coordinates: [match.lon, match.lat],
    type,
    confidence: match.score / 100,
    rawCategory: match.category,
    sourceIds: sourceIdsFor(instance),
  };
}

function matchToAutocompleteResult(match: Match, instance: MotisInstance): AutocompleteResult {
  const sourceIds = sourceIdsFor(instance);
  const label = nameOf(match);
  const full = labelOf(match);
  const sublabel = full !== label ? full : undefined;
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
      label,
      sublabel,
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
    label,
    sublabel,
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
  // A local failure or empty response never expands the set of recipients.
  const selected = localUrl
    ? createInstance(http, localUrl, "ms")
    : transitousUrl
      ? createInstance(http, transitousUrl, "mo")
      : undefined;
  async function lookup<T>(run: (instance: MotisInstance) => Promise<T>): Promise<T> {
    if (!selected) throw new Error("No MOTIS geocoder available");
    return run(selected);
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
        const address = streetLineOf(match) || match.name;
        const city = townOf(match) ?? "";
        return { address, city, sourceIds: sourceIdsFor(instance) };
      });
    },
  };
}
