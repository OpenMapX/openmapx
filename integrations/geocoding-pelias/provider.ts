import type { HttpClient } from "@openmapx/integration-framework";
import { getGeocoderJson } from "@openmapx/integration-framework";
/**
 * Pelias geocoding client (self-hosted).
 * Set PELIAS_URL to your Pelias instance (e.g. http://localhost:4300).
 * https://github.com/pelias/pelias
 */

import type { AutocompleteResult, ReverseGeocodingResult, SearchResult } from "@openmapx/core";
import {
  boundingBoxOf,
  type GeocodingBias,
  type GeocodingProvider as GeocodingProviderImpl,
  lngLatOrNull,
  usableGeocoderRecords,
} from "@openmapx/provider-kit/geocoding";

interface PeliasGeometry {
  coordinates: [number, number];
}

interface PeliasProperties {
  gid: string;
  label: string;
  name: string;
  layer: string;
  confidence: number;
  locality?: string;
  region?: string;
  country?: string;
}

interface PeliasFeature {
  geometry: PeliasGeometry;
  /** Only for areas. */
  bbox?: number[];
  properties: PeliasProperties;
}

/** Features with coordinates in range and the label the caller shows. */
function usable(
  features: readonly PeliasFeature[],
  label: (properties: PeliasProperties) => string | undefined,
) {
  return usableGeocoderRecords(
    features,
    (f) => ({
      coordinates: lngLatOrNull(f.geometry?.coordinates?.[0], f.geometry?.coordinates?.[1]),
      label: f.properties ? label(f.properties) : undefined,
    }),
    "Pelias features",
  );
}

interface PeliasResponse {
  geocoding?: { errors?: string[] };
  features: PeliasFeature[];
}

/**
 * Convert a Pelias gid to a canonical `scheme:value` place id.
 *
 * Pelias gids look like `<source>:<layer>:<id>` — e.g.
 * `openstreetmap:venue:node/123456` or `whosonfirst:locality:85682183`.
 * When the source is openstreetmap and the inner id is a canonical OSM
 * ref, emit `osm:<ref>` so the place route's OSM resolver can enrich it;
 * otherwise wrap under a `pelias-<source>:` scheme so the id still round-
 * trips through `parseId` without colliding with other schemes.
 */
export function makeIdFromGid(gid: string): string {
  const [source, _layer, ...rest] = gid.split(":");
  const inner = rest.join(":");
  if (source === "openstreetmap" && /^(node|way|relation)\/\d+/.test(inner)) {
    return `osm:${inner}`;
  }
  return `pelias-${source}:${inner || gid}`;
}

export function mapLayer(layer: string): SearchResult["type"] {
  if (layer === "venue") return "poi";
  if (layer === "address") return "address";
  if (layer === "street") return "street";
  if (
    layer === "locality" ||
    layer === "localadmin" ||
    layer === "county" ||
    layer === "region" ||
    layer === "country" ||
    layer === "continent"
  )
    return "region";
  return "poi";
}

export function createPeliasService(http: HttpClient, PELIAS_URL?: string) {
  async function fetchPelias(
    path: string,
    params: Record<string, string>,
  ): Promise<PeliasResponse> {
    if (!PELIAS_URL) throw new Error("Pelias unavailable");
    const url = new URL(`${PELIAS_URL}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

    return getGeocoderJson<PeliasResponse>(http, url.toString(), {
      timeoutMs: 4_000,
    });
  }
  return {
    async geocode(query: string, lang?: string): Promise<SearchResult[]> {
      const params: Record<string, string> = { text: query, size: "10" };
      if (lang) params.lang = lang;
      const data = await fetchPelias("/v1/search", params);
      return usable(data.features, (p) => p.label).map(({ record: f, coordinates }) => ({
        id: makeIdFromGid(f.properties.gid),
        label: f.properties.label,
        coordinates,
        boundingBox: boundingBoxOf(f.bbox),
        type: mapLayer(f.properties.layer),
        confidence: f.properties.confidence,
      }));
    },

    async reverseGeocode(
      lat: number,
      lng: number,
      lang?: string,
      inExtract = false,
    ): Promise<ReverseGeocodingResult | null> {
      const params: Record<string, string> = {
        "point.lat": String(lat),
        "point.lon": String(lng),
        size: "1",
      };
      if (lang) params.lang = lang;
      const data = await fetchPelias("/v1/reverse", params);
      if (
        inExtract &&
        (data.geocoding?.errors?.length ||
          !Array.isArray(data.features) ||
          (data.features.length && !data.features[0]?.properties?.label))
      ) {
        throw new Error("Pelias reverse lookup failed");
      }
      const f = data.features[0];
      if (!f) return null;

      const p = f.properties;
      const city = [p.locality, p.region].filter(Boolean).join(", ");
      return { address: p.label, city };
    },

    async autocomplete(
      query: string,
      lang?: string,
      bias?: GeocodingBias,
    ): Promise<AutocompleteResult[]> {
      const params: Record<string, string> = { text: query, size: "6" };
      if (lang) params.lang = lang;
      if (bias) {
        params["focus.point.lat"] = String(bias.proximity[1]);
        params["focus.point.lon"] = String(bias.proximity[0]);
      }
      const data = await fetchPelias("/v1/autocomplete", params);
      return usable(data.features, (p) => p.name).map(({ record: f, coordinates }) => {
        const p = f.properties;
        const sublabelParts = [p.locality, p.region, p.country].filter(Boolean);
        const sublabel = sublabelParts.length > 0 ? sublabelParts.join(", ") : undefined;
        return {
          id: makeIdFromGid(p.gid),
          label: p.name,
          sublabel,
          coordinates,
          boundingBox: boundingBoxOf(f.bbox),
          type: mapLayer(p.layer),
        };
      });
    },
  } satisfies GeocodingProviderImpl;
}
