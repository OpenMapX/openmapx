import { getGeocoderJson } from "@openmapx/integration-framework";
/**
 * MapTiler Geocoding API client.
 * Requires an API key: the integration's `apiKey`, else MAPTILER_API_KEY.
 * https://docs.maptiler.com/cloud/geocoding/
 */

import type {
  AddressEvidence,
  AutocompleteResult,
  LngLat,
  PlaceAddressComponents,
  ReverseGeocodingResult,
  SearchResult,
} from "@openmapx/core";
import {
  addressComponentsFromOsmTags,
  beforeFirst,
  resolvePoiIconPath,
  sanitizeAddressComponents,
} from "@openmapx/core";
import type { HttpClient, Logger } from "@openmapx/integration-framework";
import type { ProviderDailyBudget } from "@openmapx/integration-framework/provider-daily-budget";
import {
  boundingBoxOf,
  formatAddress,
  formatStreetLine,
  type GeocodingBias,
  type GeocodingProvider as GeocodingProviderImpl,
  lngLatOrNull,
  usableGeocoderRecords,
} from "@openmapx/provider-kit/geocoding";

const BASE_URL = "https://api.maptiler.com/geocoding";

// MapTiler omits POIs from its default geocoding response, so a query like
// "Köln Hbf" returns only addresses (Düren Hbf, …) and never the station POI.
// Requesting an explicit `types` whitelist that includes `poi` surfaces it
// ("Köln Hauptbahnhof" at relevance 1.0) while keeping addresses, places, and
// admin areas. Every name here is a valid MapTiler feature type — an unknown
// one makes the API return 400.
const SEARCH_TYPES =
  "poi,address,street,neighbourhood,municipality,municipal_district,locality,subregion,region,county,country,postal_code,place";

/**
 * The integration's own `apiKey`, or else the deployment-wide `MAPTILER_API_KEY`
 * the tile proxy uses, so one key set in `.env` serves both maps and search.
 * `shared` tells whether it is the deployment's key: only that key spends the
 * deployment's MapTiler daily budget. A map key saved in the admin settings is
 * not visible here, so an own key equal to it is not charged to the budget the
 * tile proxy spends for that key.
 */
export function resolveMaptilerApiKey(
  configured: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { key: string; shared: boolean } | undefined {
  const own = configured?.trim();
  const shared = env.MAPTILER_API_KEY?.trim() || undefined;
  if (own) return { key: own, shared: own === shared };
  return shared ? { key: shared, shared: true } : undefined;
}

interface MaptilerFeature {
  id: string;
  text: string;
  matching_text?: string;
  place_name: string;
  place_type: string[];
  relevance: number;
  bbox?: number[];
  geometry: { coordinates: [number, number] };
  address?: string;
  context?: Array<{ id: string; text: string; place_designation?: string; country_code?: string }>;
  properties?: {
    ref?: unknown;
    country_code?: string;
    categories?: string[];
    /** Settlement rank of an area ("city", "town", "hamlet"), when MapTiler knows it. */
    place_designation?: string;
    /** Wikidata item of the place, e.g. "Q243" for the Eiffel Tower. */
    wikidata?: string;
    /** A selection of the place's OSM tags. */
    feature_tags?: Record<string, unknown>;
  };
}

/** Only a root feature reference identifies this result; context refers to its hierarchy. */
function osmReferenceOf(f: MaptilerFeature): string | undefined {
  const ref = f.properties?.ref;
  if (typeof ref !== "string") return undefined;
  const match = /^osm:([nwr])([1-9]\d*)$/.exec(ref);
  if (!match || match[0] !== ref) return undefined;
  const [, kind, id] = match;
  const type = kind && OSM_ELEMENT_TYPES[kind];
  return type && id ? `${type}/${id}` : undefined;
}

const OSM_ELEMENT_TYPES: Record<string, string> = { n: "node", w: "way", r: "relation" };

function identityOf(f: MaptilerFeature) {
  const osm = osmReferenceOf(f);
  const wikidata = f.properties?.wikidata;
  const ids = {
    ...(osm ? { osm } : {}),
    ...(wikidata && /^Q\d+$/.test(wikidata) ? { wikidata } : {}),
  };
  return {
    ...(Object.keys(ids).length ? { ids } : {}),
    ...(osm
      ? {
          directOsmReference: {
            source: "geocoding-maptiler" as const,
            recordId: `maptiler:${f.id}`,
            osmRef: osm,
          },
        }
      : {}),
  };
}

function addressEvidenceOf(f: MaptilerFeature, reverse = false): AddressEvidence {
  const own = addressComponentsFromOsmTags(f.properties?.feature_tags ?? {});
  const osm = osmReferenceOf(f);
  if (!reverse && osm && (own.road || own.place || own.house || own.full)) {
    return {
      components: own,
      source: "geocoding-maptiler",
      method: "osm-tags",
      recordId: `osm:${osm}`,
    };
  }
  const context: PlaceAddressComponents = {};
  for (const c of f.context ?? []) {
    // A context id starts with its kind: `municipality` for `municipality.123`.
    const type = beforeFirst(c.id, ".");
    const key = {
      municipality: "municipality",
      region: "state",
      state: "state",
      county: "county",
      country: "country",
      postal_code: "postcode",
    }[type] as keyof PlaceAddressComponents | undefined;
    if (key) context[key] ??= c.text;
    if (
      ["place", "locality", "county"].includes(type) &&
      ["city", "town", "village"].includes(c.place_designation ?? "")
    ) {
      context[c.place_designation as "city" | "town" | "village"] ??= c.text;
    }
    if (type === "country" && c.country_code) context.country_code ??= c.country_code;
  }
  const components = {
    ...sanitizeAddressComponents({
      ...context,
      country_code: f.properties?.country_code ?? context.country_code,
    }),
    ...own,
  };
  return {
    components,
    source: "geocoding-maptiler",
    method: reverse
      ? "reverse"
      : Object.keys(components).length
        ? "provider-address"
        : "provider-label",
    recordId: `maptiler:${f.id}`,
  };
}

/** A geographic country hint selects the template without changing raw tag evidence. */
function formatOwnAddress(f: MaptilerFeature, evidence: AddressEvidence): string {
  return formatAddress({
    ...evidence.components,
    country_code:
      evidence.components.country_code ??
      f.properties?.country_code ??
      f.context?.find((context) => context.id.startsWith("country."))?.country_code,
  });
}

/** Address features split the localized street and house number into separate fields. */
function autocompleteLabel(f: MaptilerFeature): string {
  const number = f.address?.trim();
  if (f.place_type[0] !== "address" || !number) return f.text;
  // Compare complete tokens, while treating a separated suffix ("45 b") as "45b".
  const normalize = (value: string) =>
    value.toLocaleLowerCase().replace(/(\d)\s+(?=\p{L}(?![\p{L}\p{N}]))/gu, "$1");
  const text = normalize(f.text);
  const houseNumber = normalize(number);
  // The full display label disambiguates numbered streets ("Route 66", house "66").
  const fullStreetLine = normalize(f.place_name.replace(/,.*$/s, "").trim());
  if (text === fullStreetLine && ` ${text} `.includes(` ${houseNumber} `)) return f.text;
  return (
    formatStreetLine({
      road: f.text,
      house_number: number,
      country_code:
        f.properties?.country_code ??
        f.context?.find((context) => context.id.startsWith("country."))?.country_code,
    }) || f.text
  );
}

/** OSM `importance=*`: how far a place's significance reaches. */
const IMPORTANCE_TAG_FAME: Record<string, number> = {
  international: 0.85,
  national: 0.65,
  regional: 0.45,
};

/** OSM `heritage=*`: 1 is World Heritage, 2 national heritage. */
const HERITAGE_TAG_FAME: Record<string, number> = { "1": 0.8, "2": 0.5 };

/**
 * How widely known the place is, from the OSM tags MapTiler passes along:
 * `importance=international` on the Louvre and the Colosseum, World Heritage
 * on the Sagrada Família. Undefined when the tags say nothing, which is most
 * places: fame is evidence, not a default.
 */
export function fameOf(f: MaptilerFeature): number | undefined {
  const tags = f.properties?.feature_tags ?? {};
  const fame = Math.max(
    IMPORTANCE_TAG_FAME[String(tags.importance)] ?? 0,
    HERITAGE_TAG_FAME[String(tags.heritage)] ?? 0,
  );
  return fame > 0 ? fame : undefined;
}

/**
 * The raw category the ranking reads: a POI's category, or an area's rank as
 * `place/<rank>` — the settlement designation when present, else the place
 * type. Without it Munich (a "county" to MapTiler) and a hamlet named Coffee
 * would look equally prominent.
 */
function rawCategoryOf(f: MaptilerFeature): string | undefined {
  const category = f.properties?.categories?.[0];
  if (category) return category;
  const placeType = f.place_type[0];
  if (!placeType || placeType === "poi" || placeType === "address") return undefined;
  return `place/${f.properties?.place_designation ?? placeType}`;
}

interface MaptilerResponse {
  features: MaptilerFeature[];
}

/** MapTiler also represents independent cities as counties (e.g. Düsseldorf). */
function localitiesOf(f: MaptilerFeature): string[] {
  return [
    ...new Set(
      (f.context ?? [])
        .filter(
          (c) =>
            c.id.startsWith("municipality.") ||
            (["place", "county", "locality"].includes(beforeFirst(c.id, ".")) &&
              ["city", "town", "village", "hamlet"].includes(c.place_designation ?? "")),
        )
        .map((c) => c.text),
    ),
  ];
}

function mapType(placeType: string[]): SearchResult["type"] {
  const t = placeType[0] ?? "";
  if (t === "address") return "address";
  if (t === "poi") return "poi";
  if (t === "street" || t === "neighbourhood") return "street";
  return "region";
}

/** A feature's display label: its full place name, else its own name. */
function displayLabel(f: MaptilerFeature): string {
  return f.place_name || f.text;
}

/** Features with coordinates in range and a display label. */
function usable(features: readonly MaptilerFeature[]) {
  return usableGeocoderRecords(
    features,
    (f) => ({
      coordinates: lngLatOrNull(f.geometry?.coordinates?.[0], f.geometry?.coordinates?.[1]),
      label: displayLabel(f),
    }),
    "MapTiler features",
  );
}

/** The MapTiler key's shared daily budget is spent; search degrades until it resets. */
export class MaptilerBudgetSpentError extends Error {
  readonly code = "quota_exhausted";
  readonly status = 429;
  constructor(readonly retryAfterSeconds: number) {
    super("MapTiler has used its daily request budget");
    this.name = "MaptilerBudgetSpentError";
  }
}

export interface MaptilerGeocodingOptions {
  http: HttpClient;
  /** The key of the current generation, resolved when the integration activates. */
  apiKey: () => string | undefined;
  /**
   * The daily budget the current key spends: the deployment's MapTiler budget,
   * shared with the tile proxy, when geocoding uses the shared key; null for
   * the integration's own key or when no budget is set.
   */
  budget: () => ProviderDailyBudget | null;
  log: Logger;
}

export function createMaptilerGeocodingService(
  options: MaptilerGeocodingOptions,
): GeocodingProviderImpl {
  const request = async (
    path: string,
    params: Record<string, string>,
    lang: string | undefined,
  ): Promise<MaptilerResponse> => {
    const key = options.apiKey();
    if (!key)
      throw new Error(
        "MapTiler geocoding requires an API key (config `apiKey` or MAPTILER_API_KEY)",
      );
    const admission = await options.budget()?.admit();
    if (admission && !admission.allowed) {
      if (admission.firstRefusalInWindow) {
        options.log.warn(
          "MapTiler daily request budget is spent; geocoding is refused until it resets",
        );
      }
      throw new MaptilerBudgetSpentError(admission.retryAfterSeconds);
    }
    return getGeocoderJson<MaptilerResponse>(options.http, `${BASE_URL}/${path}.json`, {
      params: { ...params, key, language: lang ?? "en" },
      timeoutMs: 4_000,
    });
  };
  const fetchMaptiler = (query: string, params: Record<string, string>, lang?: string) =>
    request(encodeURIComponent(query), params, lang);
  const fetchMaptilerReverse = (lng: number, lat: number, lang?: string) =>
    request(`${lng},${lat}`, { limit: "1" }, lang);

  return {
    async geocode(query: string, lang?: string, proximity?: LngLat): Promise<SearchResult[]> {
      const params: Record<string, string> = { limit: "10", types: SEARCH_TYPES };
      if (proximity) params.proximity = `${proximity[0]},${proximity[1]}`;
      const data = await fetchMaptiler(query, params, lang);
      return usable(data.features).map(({ record: f, coordinates }) => {
        const localities = localitiesOf(f);
        const addressEvidence = addressEvidenceOf(f);
        return {
          id: `maptiler:${f.id}`,
          ...identityOf(f),
          addressEvidence,
          ...(addressEvidence.method === "osm-tags"
            ? { address: formatOwnAddress(f, addressEvidence) }
            : {}),
          label: displayLabel(f),
          name: f.text,
          ...(f.matching_text ? { aliases: [f.matching_text] } : {}),
          ...(localities.length ? { localities } : {}),
          coordinates,
          boundingBox: boundingBoxOf(f.bbox),
          type: mapType(f.place_type),
          confidence: f.relevance,
          rawCategory: f.properties?.categories?.[0],
        };
      });
    },

    async reverseGeocode(
      lat: number,
      lng: number,
      lang?: string,
    ): Promise<ReverseGeocodingResult | null> {
      const data = await fetchMaptilerReverse(lng, lat, lang);
      const feature = data.features[0];
      if (!feature) return null;

      const ctx = feature.context ?? [];
      const cityName =
        ctx.find((c) => c.id.startsWith("municipality") || c.id.startsWith("place"))?.text ?? "";
      const region =
        ctx.find((c) => c.id.startsWith("region") || c.id.startsWith("state"))?.text ?? "";
      return {
        address: feature.place_name,
        city: [cityName, region].filter(Boolean).join(", "),
        addressEvidence: addressEvidenceOf(feature, true),
      };
    },

    async autocomplete(
      query: string,
      lang?: string,
      bias?: GeocodingBias,
    ): Promise<AutocompleteResult[]> {
      const params: Record<string, string> = {
        limit: "6",
        autocomplete: "true",
        types: SEARCH_TYPES,
      };
      if (bias) params.proximity = `${bias.proximity[0]},${bias.proximity[1]}`;
      const data = await fetchMaptiler(query, params, lang);
      return usable(data.features).map(({ record: f, coordinates }) => {
        const category = f.properties?.categories?.[0];
        const fame = fameOf(f);
        const addressEvidence = addressEvidenceOf(f);
        return {
          id: `maptiler:${f.id}`,
          ...identityOf(f),
          addressEvidence,
          ...(addressEvidence.method === "osm-tags"
            ? { address: formatOwnAddress(f, addressEvidence) }
            : {}),
          label: autocompleteLabel(f) || displayLabel(f),
          sublabel: f.place_name,
          coordinates,
          boundingBox: boundingBoxOf(f.bbox),
          type: mapType(f.place_type),
          iconPath: category ? resolvePoiIconPath(category) : undefined,
          rawCategory: rawCategoryOf(f),
          ...(fame !== undefined ? { fame } : {}),
        };
      });
    },
  };
}
