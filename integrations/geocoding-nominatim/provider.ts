import { isDemoEngineUrl } from "@openmapx/core/utils/platform-endpoints";
import {
  getGeocoderJson,
  getGeorsJson,
  type HttpClient,
  isGeorsActive,
} from "@openmapx/integration-framework";
/**
 * Nominatim geocoding client.
 * Requires a resolved local or operator-controlled instance.
 * Rate limit: 1 req/s on the public instance.
 * https://nominatim.org/release-docs/latest/api/Search/
 */

import {
  type AutocompleteResult,
  beforeFirst,
  coordinateId,
  type LngLat,
  osmResultType,
  type PlaceAddressComponents,
  type ReverseGeocodingResult,
  resolvePoiIconPath,
  type SearchResult,
  sanitizeAddressComponents,
  USER_AGENT,
} from "@openmapx/core";
import {
  boundingBoxOf,
  formatAddress,
  formatResultLabel,
  formatStreetLine,
  type GeocodingBias,
  type GeocodingProvider as GeocodingProviderImpl,
  lngLatOrNull,
  usableGeocoderRecords,
} from "@openmapx/provider-kit/geocoding";

interface NominatimResult {
  interpolated?: boolean;
  place_id: number;
  osm_type: string;
  osm_id: number;
  lat: string;
  lon: string;
  /** South, north, west, east. */
  boundingbox?: string[];
  display_name: string;
  /** Empty for unnamed address/building features; a POI name otherwise. */
  name?: string;
  /** The OSM key, e.g. "boundary" (jsonv2 calls it `category`; json called it `class`). */
  category: string;
  type: string;
  /** The place's rank as an address part ("city", "town", "village", "suburb"). */
  addresstype?: string;
  /** Wikipedia-based for places with an article, else derived from the place's rank. */
  importance: number;
  address?: PlaceAddressComponents & {
    suburb?: string;
    city_district?: string;
    quarter?: string;
    neighbourhood?: string;
  };
}

/** What a result is called: its name, else its address. */
function titleOf({ name, address, display_name }: NominatimResult): string {
  const components = sanitizeAddressComponents(address);
  return (
    name?.trim() ||
    components.house ||
    // Unnamed address/building features lead display_name with the bare house
    // number in DE/AT/CH, so derive a proper street line ("Kinderhauser
    // Straße 40") instead of splitting off "40".
    formatStreetLine(components) ||
    beforeFirst(display_name, ",").trim()
  );
}

/**
 * The result's name and address. `display_name` lists every area around it and
 * sets the house number apart: "80, Prinzenallee, Soldiner Kiez, …". Where there
 * is no street it says where a town or a mountain is, so it stays.
 */
function labelOf({ name, address, display_name }: NominatimResult): string {
  const components = sanitizeAddressComponents(address);
  if (!components.road) return display_name;
  return formatResultLabel({
    ...components,
    name: name?.trim() || components.house,
    district:
      address?.suburb ?? address?.city_district ?? address?.quarter ?? address?.neighbourhood,
  });
}

function mapType(record: NominatimResult): SearchResult["type"] {
  const { category: cls, type } = record;
  // Only an unnamed building returned as a house can be an address.
  // Shops at the same street and number retain their own identities.
  if (cls === "building" && record.addresstype === "house" && !record.name?.trim()) {
    const { road, house_number } = sanitizeAddressComponents(record.address);
    if (road && house_number) return "address";
  }
  return osmResultType(cls, type);
}

function extentOf({ boundingbox }: NominatimResult) {
  const [south, north, west, east] = boundingbox?.map(Number) ?? [];
  return boundingBoxOf([west, south, east, north]);
}

interface NominatimReverseResult {
  interpolated?: boolean;
  lat?: string;
  lon?: string;
  osm_type?: string;
  osm_id?: number;
  display_name: string;
  name?: string;
  error?: string;
  address?: PlaceAddressComponents & {
    road?: string;
    house_number?: string;
    neighbourhood?: string;
    suburb?: string;
    city?: string;
    town?: string;
    village?: string;
    state?: string;
    county?: string;
    postcode?: string;
    country?: string;
    country_code?: string;
    // POI / landmark categories that Nominatim returns when the matched
    // feature is a named place (Brandenburg Gate, a museum, a park, …).
    // @fragaria/address-formatter understands these aliases and places them
    // correctly per country template.
    attraction?: string;
    tourism?: string;
    historic?: string;
    amenity?: string;
    leisure?: string;
    building?: string;
    shop?: string;
  };
}

// Nominatim has no point bias, only a viewbox; size it from the map zoom.
const DEFAULT_BIAS_ZOOM = 12;
const MIN_VIEWBOX_HALF_DEG = 0.01;
const MAX_VIEWBOX_HALF_DEG = 45;

/** Results with coordinates in range and a display name; Nominatim sends coordinates as strings. */
function usable(records: readonly NominatimResult[]) {
  return usableGeocoderRecords(
    records,
    (r) => ({
      coordinates: lngLatOrNull(Number.parseFloat(r.lon), Number.parseFloat(r.lat)),
      label: r.display_name,
    }),
    "Nominatim results",
  );
}

/**
 * Viewbox (lon1,lat1,lon2,lat2) centred on the bias point, roughly one screen
 * wide at the given zoom and square on the ground. Sent without `bounded`, so
 * it only ranks nearby matches higher and never filters farther ones out.
 */
function biasViewbox({ proximity: [lng, lat], zoom }: GeocodingBias): string {
  const halfLng = Math.min(
    MAX_VIEWBOX_HALF_DEG,
    Math.max(MIN_VIEWBOX_HALF_DEG, 360 / 2 ** (zoom ?? DEFAULT_BIAS_ZOOM)),
  );
  const halfLat = Math.max(MIN_VIEWBOX_HALF_DEG, halfLng * Math.cos((lat * Math.PI) / 180));
  const west = Math.max(-180, lng - halfLng);
  const east = Math.min(180, lng + halfLng);
  const south = Math.max(-90, lat - halfLat);
  const north = Math.min(90, lat + halfLat);
  return `${west},${south},${east},${north}`;
}

function makeId(r: NominatimResult): string {
  if (r.interpolated) return `coordinate:${coordinateId([Number(r.lon), Number(r.lat)])}`;
  return `osm:${r.osm_type}/${r.osm_id}`;
}

/**
 * The raw category ranking reads: `class/value`, except that a city mapped as
 * its boundary ("boundary/administrative", Köln) reports its rank as
 * `place/<addresstype>`, so it ranks as the city it is.
 */
function rawCategoryOf(r: NominatimResult): string {
  if (r.category === "boundary" && r.type === "administrative" && r.addresstype) {
    return `place/${r.addresstype}`;
  }
  return `${r.category}/${r.type}`;
}

export function createNominatimService(http: HttpClient, endpoint?: string | (() => string)) {
  function baseUrl() {
    const url = typeof endpoint === "function" ? endpoint() : endpoint;
    if (!url || isDemoEngineUrl(url)) throw new Error("Nominatim unavailable");
    return url;
  }
  function request<T>(url: URL, lang?: string, signal?: AbortSignal) {
    const options = {
      timeoutMs: 4_000,
      headers: { "User-Agent": USER_AGENT, "Accept-Language": lang ?? "en" },
      signal,
    };
    return isGeorsActive()
      ? getGeorsJson<T>(http, url.toString(), options)
      : getGeocoderJson<T>(http, url.toString(), options);
  }
  async function fetchNominatim(
    params: Record<string, string>,
    lang?: string,
    signal?: AbortSignal,
  ): Promise<NominatimResult[]> {
    const url = new URL(`${baseUrl()}/search`);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

    return request<NominatimResult[]>(url, lang, signal);
  }
  return {
    async geocode(query: string, lang?: string, proximity?: LngLat): Promise<SearchResult[]> {
      const params: Record<string, string> = { q: query, limit: "10" };
      if (proximity) {
        const [lng, lat] = proximity;
        const d = 0.18;
        // viewbox is x1,y1,x2,y2 = lon1,lat1,lon2,lat2; without `bounded` it only biases.
        params.viewbox = `${lng - d},${lat - d},${lng + d},${lat + d}`;
      }
      const geors = isGeorsActive();
      const data = await fetchNominatim(params, lang);
      return usable(data).map(({ record: r, coordinates }) => ({
        id: makeId(r),
        sourceIds: [geors ? "geors" : "nominatim"],
        addressEvidence: {
          components: sanitizeAddressComponents(r.address),
          source: geors ? "geors" : "geocoding-nominatim",
          method: "provider-address",
          recordId: makeId(r),
        },
        label: labelOf(r),
        coordinates,
        boundingBox: extentOf(r),
        type: mapType(r),
        confidence: r.importance,
        rawCategory: rawCategoryOf(r),
      }));
    },

    async reverseGeocode(
      lat: number,
      lng: number,
      lang?: string,
      inExtract = false,
    ): Promise<ReverseGeocodingResult | null> {
      const url = new URL(`${baseUrl()}/reverse`);
      url.searchParams.set("format", "jsonv2");
      url.searchParams.set("addressdetails", "1");
      url.searchParams.set("lat", String(lat));
      url.searchParams.set("lon", String(lng));

      const geors = isGeorsActive();
      const data = await request<NominatimReverseResult>(url, lang);
      // JSONv2 reports a genuine miss as HTTP 200 with this specific error.
      if (data?.error === "Unable to geocode") return null;
      if (inExtract && (data?.error || !data?.address)) {
        throw new Error("Nominatim reverse lookup failed");
      }
      if (data === null || data.error) return null;

      const a = sanitizeAddressComponents(data.address);
      const cityName = a.city ?? a.town ?? a.village ?? a.municipality ?? "";
      const address = formatAddress(a);
      const city = [cityName, a.state ?? a.county ?? ""].filter(Boolean).join(", ");
      return {
        address,
        city,
        sourceIds: [geors ? "geors" : "nominatim"],
        addressEvidence: {
          components: a,
          source: geors ? "geors" : "geocoding-nominatim",
          method: "reverse",
          ...(data.interpolated
            ? { recordId: `coordinate:${coordinateId([Number(data.lon), Number(data.lat)])}` }
            : data.osm_type && data.osm_id
              ? { recordId: `osm:${data.osm_type}/${data.osm_id}` }
              : {}),
        },
      };
    },

    async autocomplete(
      query: string,
      lang?: string,
      bias?: GeocodingBias,
      context?: { signal: AbortSignal },
    ): Promise<AutocompleteResult[]> {
      const params: Record<string, string> = { q: query, limit: "6", dedupe: "1" };
      if (bias) params.viewbox = biasViewbox(bias);
      const geors = isGeorsActive();
      const data = await fetchNominatim(params, lang, context?.signal);
      return usable(data).map(({ record: r, coordinates }) => {
        const short = titleOf(r);
        const full = labelOf(r);
        return {
          id: makeId(r),
          sourceIds: [geors ? "geors" : "nominatim"],
          addressEvidence: {
            components: sanitizeAddressComponents(r.address),
            source: geors ? "geors" : "geocoding-nominatim",
            method: "provider-address",
            recordId: makeId(r),
          },
          label: short,
          sublabel: full !== short ? full : undefined,
          coordinates,
          boundingBox: extentOf(r),
          type: mapType(r),
          iconPath: resolvePoiIconPath(r.type),
          rawCategory: rawCategoryOf(r),
          ...(Number.isFinite(r.importance) ? { importance: r.importance } : {}),
        };
      });
    },
  } satisfies GeocodingProviderImpl;
}
