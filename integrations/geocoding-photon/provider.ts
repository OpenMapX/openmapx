/** Photon-compatible forward, autocomplete and reverse geocoding. */
import type {
  AutocompleteResult,
  LngLat,
  ReverseGeocodingResult,
  SearchResult,
} from "@openmapx/core";
import {
  configuredJsonMaxBytes,
  coordinateId,
  FetchJsonHttpError,
  normalizeSearchTerm,
  osmResultType,
  parseEngineJson,
  resolvePoiIconPath,
} from "@openmapx/core";
import { parseRetryAfterMs } from "@openmapx/core/retry-after";
import type { HttpClient, PhotonEndpoint } from "@openmapx/integration-framework";
import {
  boundingBoxOf,
  type GeocodingBias,
  type GeocodingProvider as GeocodingProviderImpl,
  lngLatOrNull,
  usableGeocoderRecords,
} from "@openmapx/provider-kit/geocoding";

// A search box needs both nearby places and famous far ones, and no single
// Photon bias returns both. Photon's location bias is a radius, set by a map
// zoom it takes as an integer, plus a weight for prominence against distance.
// With a tight radius at the default weight (0.2), "paris" from Berlin returned
// only Pariser Platz and "frankfurt" only Frankfurter Allee; with a wide radius
// and prominence weighted up, "fernsehturm" returned a dozen towers named
// exactly that and not the Berliner Fernsehturm next door. A biased lookup
// therefore asks both ways at once and merges them; the client ranks the
// mix for the actual zoom.
const LOCAL_BIAS = { maxZoom: 14, scale: 0.2, limit: 6 } as const;
const WIDE_BIAS = { maxZoom: 10, scale: 0.5, limit: 10 } as const;
const UNBIASED_LIMIT = "10";
/** Photon's language for each place's own name, as mapped locally. */
const NATIVE_LANG = "default";

function biasParams(
  bias: GeocodingBias,
  { maxZoom, scale, limit }: { maxZoom: number; scale: number; limit: number },
): Record<string, string> {
  return {
    lat: String(bias.proximity[1]),
    lon: String(bias.proximity[0]),
    zoom: String(Math.min(maxZoom, Math.max(0, Math.floor(bias.zoom ?? maxZoom)))),
    location_bias_scale: String(scale),
    limit: String(limit),
  };
}

interface PhotonProperties {
  osm_id?: number;
  osm_type?: string;
  osm_key: string;
  osm_value: string;
  name?: string;
  street?: string;
  housenumber?: string;
  district?: string;
  city?: string;
  state?: string;
  postcode?: string;
  country?: string;
  countrycode?: string;
  /** West, north, east, south; absent for what is mapped as a point. */
  extent?: number[];
}

interface PhotonFeature {
  geometry: { coordinates: [number, number] };
  properties: PhotonProperties;
}

interface PhotonResponse {
  features: PhotonFeature[];
}

function mapType({ osm_key: key, osm_value, name }: PhotonProperties): SearchResult["type"] {
  // Landmarks such as the Brandenburg Gate are known by their building tag. Only
  // a building without a name of its own stands for its address.
  if (key === "addr" || (key === "building" && !name)) return "address";
  return osmResultType(key, osm_value);
}

function extentOf({ extent }: PhotonProperties) {
  const [west, north, east, south] = extent ?? [];
  return boundingBoxOf([west, south, east, north]);
}

/**
 * Photon encodes the OSM element type as a single character (`N`, `W`,
 * `R`). Expand it to the canonical form so the id can round-trip through
 * the `osm:` place resolver.
 */
const OSM_TYPE_EXPANSIONS: Record<string, string> = { n: "node", w: "way", r: "relation" };

function makeId({ properties: p, geometry }: PhotonFeature, endpoint: PhotonEndpoint): string {
  if (!p.osm_type || p.osm_id == null) {
    if (endpoint.sourceId === "tachyon") return `coordinate:${coordinateId(geometry.coordinates)}`;
    throw new Error("Missing Photon OSM identity");
  }
  const short = p.osm_type.toLowerCase();
  const full = OSM_TYPE_EXPANSIONS[short] ?? short;
  return `osm:${full}/${p.osm_id}`;
}

/** Features with coordinates in range and something to call them by. */
function usable(features: readonly PhotonFeature[]) {
  return usableGeocoderRecords(
    features,
    (f) => ({
      coordinates: lngLatOrNull(f.geometry?.coordinates?.[0], f.geometry?.coordinates?.[1]),
      label: f.properties ? buildLabel(f.properties) : undefined,
    }),
    "Photon features",
  );
}

/** Countries whose addresses name the state even beside a postcode. */
const STATE_IN_ADDRESS = new Set(["AU", "BR", "CA", "IN", "MX", "US"]);

function streetAddress({ street, housenumber }: PhotonProperties): string | undefined {
  return street && housenumber ? `${street} ${housenumber}` : street;
}

/**
 * Everything the place can be told apart by, since both people and the ranking
 * read it: ten streets in Berlin are called Hauptstraße, so the postcode or the
 * district typed has to be there to match. Beside a postcode the state adds
 * nothing in most countries; without one it tells Neustadt from Neustadt.
 */
function buildLabel(p: PhotonProperties): string {
  const street = streetAddress(p);
  // On its own a postcode names nothing: it completes a street or a town.
  const postcode = (p.street || p.city) && p.postcode !== p.name ? p.postcode : undefined;
  const statePlaced = !postcode || STATE_IN_ADDRESS.has(p.countrycode?.toUpperCase() ?? "");
  const parts = [
    p.name,
    // A square or a station entrance is often named after the street it is in.
    street !== p.name && street,
    p.district !== p.name && p.district !== p.city && p.district,
    [postcode, p.city].filter(Boolean).join(" "),
    statePlaced && p.state !== p.city && p.state !== p.name && p.state,
    p.country,
  ];
  return parts.filter(Boolean).join(", ") || "Unknown location";
}

async function fetchPhoton(
  http: Pick<HttpClient, "getText">,
  params: Record<string, string>,
  path: string,
  lang: string,
  endpoint: PhotonEndpoint,
): Promise<PhotonResponse> {
  const url = new URL(`${endpoint.url}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const options = { timeoutMs: 4000, headers: { "Accept-Language": lang } };
  const response = await http.getText(url.toString(), {
    ...options,
    redirect: "error",
    discardErrorBody: true,
    maxBytes: configuredJsonMaxBytes(),
    responseHeaders: ["retry-after"],
    contentTypes: ["application/json", "application/geo+json"],
  });
  if (response.status < 200 || response.status >= 300)
    throw new FetchJsonHttpError(
      `Photon error ${response.status}`,
      response.status,
      parseRetryAfterMs(response.headers["retry-after"]) ?? undefined,
    );
  return parseEngineJson<PhotonResponse>(response.body);
}

function language(endpoint: PhotonEndpoint, lang?: string): string {
  if (endpoint.sourceId !== "tachyon") return lang ?? "en";
  const base = (lang ?? "en").toLowerCase().split(/[-_]/)[0];
  return base && ["local", "en", "de", "fr", "it"].includes(base) ? base : NATIVE_LANG;
}

// A proxy outage is distinct from an application error, rate limit, deliberate
// rejection, invalid response or cancellation. Never reinterpret the latter.
function outage(error: unknown) {
  return (
    error instanceof FetchJsonHttpError &&
    [502, 503, 504].includes(error.status) &&
    error.retryAfterMs === undefined
  );
}

// A single request deadline includes every local refinement and admission wait.
// A backup only follows a verified outage of *every* selected local engine.
export function createPhotonService(
  http: Pick<HttpClient, "getText">,
  endpoints: () => readonly PhotonEndpoint[],
  request?: { signal?: AbortSignal; backup?: () => PhotonEndpoint | undefined },
): GeocodingProviderImpl {
  async function first<T>(
    attempt: (client: Pick<HttpClient, "getText">, endpoint: PhotonEndpoint) => Promise<T>,
    empty: T,
    caller?: AbortSignal,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(4_000);
    const signal = AbortSignal.any([
      deadline,
      ...(caller ? [caller] : []),
      ...(request?.signal ? [request.signal] : []),
    ]);
    const client: Pick<HttpClient, "getText"> = {
      getText: (url, options) => http.getText(url, { ...options, signal }),
    };
    let failure: { error: unknown } | undefined;
    let allUnavailable = true;
    const choices = endpoints();
    if (!choices.length) throw new Error("Photon unavailable");
    for (const endpoint of choices) {
      signal.throwIfAborted();
      if (endpoint.source !== "service" && endpoint !== choices[0]) break;
      try {
        const answer = await attempt(client, endpoint);
        signal.throwIfAborted();
        if (
          endpoint.source !== "service" ||
          (Array.isArray(answer) ? answer.length > 0 : answer !== null)
        )
          return answer;
        allUnavailable = false;
      } catch (error) {
        signal.throwIfAborted();
        if (
          endpoint.source !== "service" ||
          !(error instanceof FetchJsonHttpError && error.status >= 500)
        )
          throw error;
        if (!outage(error)) allUnavailable = false;
        failure = { error };
      }
    }
    if (failure && allUnavailable && choices.every((e) => e.source === "service")) {
      signal.throwIfAborted();
      const backup = request?.backup?.();
      if (backup) {
        const answer = await attempt(client, backup);
        signal.throwIfAborted();
        return answer;
      }
    }
    if (failure) throw failure.error;
    return empty;
  }
  return {
    geocode: (q, lang, proximity) =>
      first((client, e) => single.geocode(client, e, q, language(e, lang), proximity), []),
    reverseGeocode: (lat, lng, lang) =>
      first((client, e) => single.reverseGeocode(client, e, lat, lng, language(e, lang)), null),
    autocomplete: (q, lang, bias, context) =>
      first(
        (client, e) => single.autocomplete(client, e, q, language(e, lang), bias),
        [],
        context?.signal,
      ),
  };
}

const single = {
  async geocode(
    http: Pick<HttpClient, "getText">,
    endpoint: PhotonEndpoint,
    query: string,
    lang: string,
    proximity?: LngLat,
  ): Promise<SearchResult[]> {
    const params: Record<string, string> = { q: query, limit: "10", lang };
    if (proximity) {
      params.lat = String(proximity[1]);
      params.lon = String(proximity[0]);
    }
    const data = await fetchPhoton(http, params, "/api", lang, endpoint);
    const sourceIds = [endpoint.sourceId];
    return usable(data.features).map(({ record: f, coordinates }) => ({
      id: makeId(f, endpoint),
      label: buildLabel(f.properties),
      coordinates,
      boundingBox: extentOf(f.properties),
      type: mapType(f.properties),
      confidence: 1,
      rawCategory: `${f.properties.osm_key}/${f.properties.osm_value}`,
      sourceIds,
    }));
  },

  async reverseGeocode(
    http: Pick<HttpClient, "getText">,
    endpoint: PhotonEndpoint,
    lat: number,
    lng: number,
    lang: string,
  ): Promise<ReverseGeocodingResult | null> {
    const data = await fetchPhoton(
      http,
      {
        lat: String(lat),
        lon: String(lng),
        limit: "1",
        ...(endpoint.sourceId === "tachyon" ? { lang } : {}),
      },
      "/reverse",
      lang,
      endpoint,
    );
    const f = data.features[0];
    if (!f) return null;

    const p = f.properties;
    const city = [p.city, p.state].filter(Boolean).join(", ");
    // A postal address: `city` already carries the state, and nothing is searched for here.
    const address = buildLabel({ ...p, district: undefined, state: undefined });
    return { address, city, sourceIds: [endpoint.sourceId] };
  },

  async autocomplete(
    http: Pick<HttpClient, "getText">,
    endpoint: PhotonEndpoint,
    query: string,
    lang: string,
    bias?: GeocodingBias,
  ): Promise<AutocompleteResult[]> {
    const base = { q: query, lang };
    let features: PhotonFeature[];
    if (endpoint.source !== "service") {
      if (query.trim().length < 3) return [];
      features = (
        await fetchPhoton(
          http,
          { ...base, ...(bias ? biasParams(bias, WIDE_BIAS) : { limit: UNBIASED_LIMIT }) },
          "/api",
          lang,
          endpoint,
        )
      ).features;
    } else if (bias) {
      const lookups = await Promise.allSettled([
        fetchPhoton(http, { ...base, ...biasParams(bias, LOCAL_BIAS) }, "/api", lang, endpoint),
        fetchPhoton(http, { ...base, ...biasParams(bias, WIDE_BIAS) }, "/api", lang, endpoint),
      ]);
      const answered = lookups.flatMap((lookup) =>
        lookup.status === "fulfilled" ? [lookup.value] : [],
      );
      // One lookup failing still leaves a useful answer; only both failing is an error.
      if (answered.length === 0) {
        // A simultaneous refusal on either bias vetoes a recipient change.
        const failures = lookups.flatMap((lookup) =>
          lookup.status === "rejected" ? [lookup.reason] : [],
        );
        for (const error of failures) if (!outage(error)) throw error;
        throw failures[0];
      }
      features = answered.flatMap((data) => data.features);
    } else {
      features = (
        await fetchPhoton(http, { ...base, limit: UNBIASED_LIMIT }, "/api", lang, endpoint)
      ).features;
    }
    const seen = new Set<string>();
    const rows = usable(features).filter(({ record }) => {
      if (!bias) return true;
      const id = makeId(record, endpoint);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const nativeNames = await nativeNamesFor(
      http,
      rows.map(({ record }) => record),
      query,
      {
        ...base,
        ...(bias ? biasParams(bias, WIDE_BIAS) : { limit: UNBIASED_LIMIT }),
      },
      endpoint,
    );
    const sourceIds = [endpoint.sourceId];
    return rows.map(({ record: f, coordinates }) => {
      const full = buildLabel(f.properties);
      const short = f.properties.name ?? streetAddress(f.properties) ?? full;
      const id = makeId(f, endpoint);
      const native = nativeNames.get(id);
      return {
        id,
        label: short,
        sublabel: short !== full ? full : undefined,
        coordinates,
        boundingBox: extentOf(f.properties),
        type: mapType(f.properties),
        iconPath: resolvePoiIconPath(f.properties.osm_value),
        rawCategory: `${f.properties.osm_key}/${f.properties.osm_value}`,
        sourceIds,
        ...(native
          ? {
              searchMatch: { kind: "name", value: native, normalized: normalizeSearchTerm(native) },
            }
          : {}),
      } satisfies AutocompleteResult;
    });
  },
};

/** Whether every word typed starts a word of `name`, ignoring case and accents. */
function nameStartsWith(name: string | undefined, query: string): boolean {
  const nameWords = normalizeSearchTerm(name ?? "").split(" ");
  return normalizeSearchTerm(query)
    .split(" ")
    .every((token) => nameWords.some((word) => word.startsWith(token)));
}

/**
 * Photon matches every name a place has but answers in the language asked
 * for: "köln" finds the city labelled "Cologne", "münchen" the one labelled
 * "Munich", and nothing in the answer says why. When some answer does not
 * carry the words typed, ask once more for places' own names and keep, by
 * place, the native name that does: the match the ranking can see.
 */
async function nativeNamesFor(
  http: Pick<HttpClient, "getText">,
  features: readonly PhotonFeature[],
  query: string,
  params: Record<string, string>,
  endpoint: PhotonEndpoint,
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (endpoint.source !== "service" || params.lang === NATIVE_LANG) return names;
  if (features.every((f) => nameStartsWith(f.properties.name, query))) return names;
  try {
    const native = await fetchPhoton(
      http,
      { ...params, lang: NATIVE_LANG },
      "/api",
      NATIVE_LANG,
      endpoint,
    );
    for (const f of native.features) {
      if (f.properties.name && nameStartsWith(f.properties.name, query)) {
        names.set(makeId(f, endpoint), f.properties.name);
      }
    }
  } catch {
    // The labels still stand; only the evidence of an exonym match is lost.
  }
  return names;
}
