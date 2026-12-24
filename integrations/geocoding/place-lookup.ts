import { isDemoEngineUrl } from "@openmapx/core/utils/platform-endpoints";
import {
  GEORS_URL,
  getGeocoderJson,
  getGeorsJson,
  type HttpClient,
  httpError,
  isGeorsActive,
} from "@openmapx/integration-framework";
import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { snapshotContributors, withContributors } from "@openmapx/mobility-core/contributors";
import { LRUCache } from "lru-cache";
import { buildOsmFilterLookupQuery } from "./place-lookup-query.js";
/**
 * Nominatim place detail lookups.
 * Separate from nominatim geocoding (which handles geocoding/autocomplete)
 * because lookups and reverse-geocode require different endpoints and params.
 */

import {
  type AddressEvidence,
  type AreaGeometry,
  type Attribution,
  addressComponentsFromOsmTags,
  type BBox,
  beforeFirst,
  coordinateId,
  createPlace,
  haversineMeters,
  type OsmFilter,
  type OsmIdentity,
  type OverpassNode,
  type OverpassResponse,
  type OverpassWay,
  operatorName,
  overpassQuery,
  type Place,
  type PlaceAddressComponents,
  type PlaceIds,
  parseId,
  sanitizeAddressComponents,
  USER_AGENT,
} from "@openmapx/core";
import { getExactTagLabel, getTagLabel } from "@openmapx/presets";
import { formatAddress, formatStreetLine } from "@openmapx/provider-kit/geocoding";

function normalizeIdValue(s: string | undefined): string {
  return s?.trim().toLowerCase() ?? "";
}

/**
 * Corporate suffixes and country-of-incorporation suffixes that carry no
 * identity signal — stripped before token comparison so "Shell" matches
 * "Shell Deutschland Oil GmbH" and "Dott" matches "Dott Pay AB".
 */
const NAME_FILLER_TOKENS = new Set([
  "gmbh",
  "ag",
  "ltd",
  "inc",
  "llc",
  "plc",
  "se",
  "kg",
  "ohg",
  "ug",
  "ab",
  "sa",
  "srl",
  "bv",
  "co",
  "corp",
  "company",
  "holding",
  "holdings",
  "group",
  "international",
  "deutschland",
  "deutsche",
  "europe",
  "pay",
  "mobility",
]);

function nameTokens(value: string): string[] {
  return value
    .split(/[\s.,/_\-&]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !NAME_FILLER_TOKENS.has(t));
}

/** True when every non-empty token of `needle` appears in `haystack`. */
function nameMatches(needle: string, haystack: string): boolean {
  if (!needle || !haystack) return false;
  if (needle === haystack) return true;
  const needleTokens = nameTokens(needle);
  const haystackTokens = new Set(nameTokens(haystack));
  if (needleTokens.length === 0 || haystackTokens.size === 0) return false;
  return needleTokens.every((t) => haystackTokens.has(t));
}

function nameMatchesEitherWay(a: string, b: string): boolean {
  return nameMatches(a, b) || nameMatches(b, a);
}

/**
 * Decide whether an OSM element belongs to the data-source item we resolved
 * from. Match is intentionally loose — any single hit on ref/operator/network/
 * brand accepts the candidate — but constrained enough to stop a Dott
 * station from snapping to an optician kiosk that happens to be tagged
 * `amenity=bicycle_rental`. For name fields, the shorter side's tokens must
 * all appear in the longer side (case-insensitive, common corp suffixes
 * stripped).
 */
function osmMatchesIdentity(tags: Record<string, string>, identity: OsmIdentity): boolean {
  const refExp = normalizeIdValue(identity.ref);
  if (refExp) {
    const refTag = normalizeIdValue(tags.ref);
    if (refTag && refTag === refExp) return true;
    const gbfsRef = normalizeIdValue(tags["gbfs:station_id"]);
    if (gbfsRef && gbfsRef === refExp) return true;
  }

  const opExp = normalizeIdValue(identity.operator);
  const netExp = normalizeIdValue(identity.network);
  const brandExp = normalizeIdValue(identity.brand);
  const opTag = normalizeIdValue(tags.operator);
  const netTag = normalizeIdValue(tags.network);
  const brandTag = normalizeIdValue(tags.brand);

  for (const expected of [opExp, netExp, brandExp]) {
    if (!expected) continue;
    for (const candidate of [opTag, netTag, brandTag]) {
      if (!candidate) continue;
      if (nameMatchesEitherWay(expected, candidate)) return true;
    }
  }

  return false;
}

function buildIds(result: NominatimDetailResult, requestId: string): PlaceIds {
  const osmRef = `${result.osm_type}/${result.osm_id}`;
  const ids: PlaceIds = result.interpolated
    ? { coordinate: coordinateId([Number(result.lon), Number(result.lat)]) }
    : { osm: osmRef };
  // Carry any non-OSM scheme from the request forward — e.g. a `dataSource:`
  // item that maps to an OSM node still needs its original identity for
  // client-side dispatch (filter lookup, reviews, saved-places, etc.).
  const parsed = parseId(requestId);
  if (parsed && parsed.scheme !== "osm" && !ids[parsed.scheme]) {
    ids[parsed.scheme] = parsed.value;
  }
  return ids;
}

// Keep the resolver, not the URL from a possibly superseded activation.
let resolveLookupUrl: () => string | undefined = () => undefined;
let lookupHttp: HttpClient;
function lookupUrl(): string | undefined {
  const url = resolveLookupUrl();
  if (isGeorsActive()) return url === GEORS_URL ? url : undefined;
  return url && !isDemoEngineUrl(url) ? url : undefined;
}
export function setPlaceLookupNominatimUrl(
  value: string | undefined | (() => string | undefined),
  http: HttpClient,
): void {
  lookupHttp = http;
  resolveLookupUrl = typeof value === "function" ? value : () => value;
  clearPlaceLookupCaches(lookupCacheAvailable);
}

const DEFAULT_HEADERS = {
  "Accept-Language": "en",
};

function headersForLang(lang?: string): Record<string, string> {
  if (!lang) return DEFAULT_HEADERS;
  return { ...DEFAULT_HEADERS, "Accept-Language": lang };
}

interface NominatimAddress extends PlaceAddressComponents {}

function nominatimAddressEvidence(
  result: NominatimDetailResult,
  geors: boolean,
  method: "provider-address" | "reverse",
): AddressEvidence | undefined {
  const components = sanitizeAddressComponents(result.address);
  if (Object.keys(components).length === 0) return undefined;
  return {
    components,
    source: geors ? "geors" : "geocoding-nominatim",
    method,
    recordId: result.interpolated
      ? `coordinate:${coordinateId([Number(result.lon), Number(result.lat)])}`
      : `osm:${result.osm_type}/${result.osm_id}`,
  };
}

// Survives place spreads during enrichment without entering the public JSON response.
const georsDatabase = Symbol("georsDatabase");

/** The version of the local index a place was read from, where the index names one. */
export function placeIndexVersion(place: Place & { [georsDatabase]?: string }): string | undefined {
  return place[georsDatabase];
}

interface NominatimDetailResult {
  gol?: string;
  interpolated?: boolean;
  place_id: number;
  osm_type: string;
  osm_id: number;
  lat: string;
  lon: string;
  display_name: string;
  /** jsonv2 calls this `category`; older Nominatim builds returned `class`. */
  category?: string;
  class?: string;
  type: string;
  /** Single-name field returned when `addressdetails=1` is requested. */
  name?: string;
  address: NominatimAddress;
  extratags?: Record<string, string | undefined>;
  /** Returned when `namedetails=1` — contains `iata`, `icao`, `ref`, `name:*` localisations. */
  namedetails?: Record<string, string | undefined>;
}

/**
 * Keys from Nominatim's `namedetails` block that knowledge / matching layers
 * downstream may want as raw OSM tags. We deliberately exclude `name` and
 * `name:*` localisation variants — those are display-only and would clutter
 * the OSM-tag panel without adding matching value.
 */
const NAMEDETAILS_TAG_ALLOWLIST = new Set([
  "iata",
  "icao",
  "ref",
  "ref:iata",
  "ref:icao",
  "ref:faa",
  "faa",
  "gps_code",
  "local_code",
]);

/** Between the languages of one `name` tag: "Arts-Loi - Kunst-Wet", "Biel/Bienne". */
const LANGUAGE_SEPARATOR = /\s+[-–]\s+|\s*\/\s*/;

/** The other names OSM has for the place beside its `name` tag (see `Place.localAliases`). */
function localAliases(names: Record<string, string | undefined>): string[] {
  const name = names.name?.trim() ?? "";
  const parts = name.split(LANGUAGE_SEPARATOR);
  const translations = new Set(
    Object.entries(names).flatMap(([key, value]) =>
      key.startsWith("name:") && value ? [value.trim()] : [],
    ),
  );
  const aliases = [
    ...(parts.length > 1 && parts.every((part) => translations.has(part)) ? parts : []),
    ...[names.short_name, names.official_name, names.alt_name].flatMap(
      (value) => value?.split(";").map((alias) => alias.trim()) ?? [],
    ),
  ];
  return [...new Set(aliases)].filter((alias) => alias && alias !== name);
}

/**
 * The keys of places that go by what they are when they have no name. A street
 * or a stop goes by its reference then, and a building by its address.
 */
const KIND_KEYS = new Set([
  "amenity",
  "craft",
  "emergency",
  "healthcare",
  "historic",
  "leisure",
  "man_made",
  "natural",
  "office",
  "shop",
  "tourism",
]);

/** Amenities whose reference is on their signs. */
const SIGNED_AMENITIES = new Set(["bus_station", "ferry_terminal", "parking", "parking_space"]);

/**
 * The name OpenStreetMap has for a place. Where it has none, the lookup answers
 * the `ref` instead, and nobody knows an ATM or a post box by that.
 */
function ownName(r: NominatimDetailResult, isKind: boolean, ref?: string): string | undefined {
  const name = r.name?.trim();
  const isReference = name === ref?.trim() && !r.namedetails?.name;
  return isKind && isReference && !SIGNED_AMENITIES.has(r.type) ? undefined : name;
}

function toPlace(
  r: NominatimDetailResult,
  id: string,
  geors: boolean,
  lang: string | undefined,
  method: "provider-address" | "reverse" = "provider-address",
): Place {
  const {
    opening_hours,
    phone,
    website,
    "contact:phone": contactPhone,
    "contact:website": contactWebsite,
    ...rest
  } = r.extratags ?? {};

  const osmTags: Record<string, string> = {};
  for (const [k, v] of Object.entries(rest)) {
    if (v !== undefined) osmTags[k] = v;
  }

  // The primary classification tag (e.g. `aeroway=aerodrome`, `amenity=restaurant`)
  // is not in Nominatim's `extratags` — it lives in `category`/`class` + `type`.
  // Without this, downstream knowledge providers can't gate on OSM tags.
  const osmClass = r.category ?? r.class;
  if (osmClass && r.type && !osmTags[osmClass]) {
    osmTags[osmClass] = r.type;
  }

  // Merge curated keys from `namedetails` — gives us IATA/ICAO/ref codes that
  // OSM stores under `name*` tags rather than `extratags`.
  if (r.namedetails) {
    for (const [k, v] of Object.entries(r.namedetails)) {
      if (v !== undefined && NAMEDETAILS_TAG_ALLOWLIST.has(k) && !osmTags[k]) {
        osmTags[k] = v;
      }
    }
  }

  const category = osmClass ? getTagLabel(osmClass, r.type) : r.type;
  const categoryLabel = osmClass ? getExactTagLabel(osmClass, r.type, osmTags, lang) : category;
  const isKind = osmClass !== undefined && KIND_KEYS.has(osmClass);

  const components = sanitizeAddressComponents(r.address);
  const address = formatAddress(components) || r.display_name;
  // Address-type places (buildings/house numbers) have no POI name. Derive a
  // proper street line ("Kinderhauser Straße 40") instead of falling back to
  // display_name's first segment, which is the bare house number in DE/AT/CH.
  const name =
    ownName(r, isKind, osmTags.ref) ||
    // The nearest thing to a point lends it an address, not what it is.
    (isKind && method !== "reverse" && (operatorName(osmTags) ?? categoryLabel)) ||
    formatStreetLine(components) ||
    beforeFirst(r.display_name, ",").trim();
  const city =
    components.city ??
    components.town ??
    components.village ??
    components.municipality ??
    components.county;

  const aliases = localAliases(r.namedetails ?? {});

  const place = createPlace({
    primaryScheme: r.interpolated ? "coordinate" : "osm",
    contributors: snapshotContributors([OPENSTREETMAP_ATTRIBUTION]),
    ids: buildIds(r, id),
    name,
    address,
    addressEvidence: nominatimAddressEvidence(r, geors, method),
    city,
    countryCode: components.country_code ?? undefined,
    coordinates: [Number.parseFloat(r.lon), Number.parseFloat(r.lat)],
    category,
    ...(categoryLabel !== category && { categoryLabel }),
    phone: phone ?? contactPhone,
    website: website ?? contactWebsite,
    openingHours: opening_hours,
    osmTags: Object.keys(osmTags).length > 0 ? osmTags : undefined,
    // Nominatim translates `name` for the requested language; OSM's own `name`
    // tag is the local one.
    ...(r.namedetails?.name?.trim() ? { localName: r.namedetails.name.trim() } : {}),
    ...(aliases.length > 0 ? { localAliases: aliases } : {}),
  });
  const resolved = geors && r.gol ? { ...place, [georsDatabase]: r.gol } : place;
  return resolved;
}

async function fetchNominatim<T>(url: URL, lang?: string, signal?: AbortSignal): Promise<T> {
  const options = {
    headers: { "User-Agent": USER_AGENT, ...headersForLang(lang) },
    signal,
  };
  const generation = lookupGeneration;
  const selected = lookupUrl();
  const response = await (isGeorsActive()
    ? getGeorsJson<T>(lookupHttp, url.toString(), options)
    : getGeocoderJson<T>(lookupHttp, url.toString(), options));
  if (generation !== lookupGeneration || selected !== lookupUrl())
    throw new Error("Place lookup service changed");
  return response;
}

const OSM_TYPE_PREFIX: Record<string, string> = {
  node: "N",
  way: "W",
  relation: "R",
};

/**
 * Fetch place details by OSM type + ID using Nominatim /lookup.
 * e.g. lookupByOsmRef("node", "12345"), or null when the service does not have
 * the object, for example outside the region it covers.
 */
export async function lookupByOsmRef(
  osmType: string,
  osmId: string,
  originalId: string,
  lang?: string,
): Promise<Place | null> {
  const prefix = OSM_TYPE_PREFIX[osmType];
  if (!prefix) throw new Error(`Unknown OSM type: ${osmType}`);

  const endpoint = lookupUrl();
  if (!endpoint) throw httpError(503, "Place lookup service unavailable");
  const url = new URL(`${endpoint}/lookup`);
  url.searchParams.set("osm_ids", `${prefix}${osmId}`);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("extratags", "1");
  url.searchParams.set("namedetails", "1");

  // /lookup returns an array; we asked for exactly one ID
  const data = await fetchNominatim<NominatimDetailResult[]>(url, lang);
  if (!Array.isArray(data)) throw new Error("Place lookup answered without a list");
  if (!data[0]) return null;
  if (
    url.origin === GEORS_URL &&
    (data[0].interpolated || data[0].osm_type !== osmType || String(data[0].osm_id) !== osmId)
  )
    throw new Error(`Nominatim found no result for ${prefix}${osmId}`);
  return toPlace(data[0], originalId, url.origin === GEORS_URL, lang);
}

interface NominatimBoundaryResult {
  gol?: string;
  osm_type: string;
  osm_id: number;
  /** [minlat, maxlat, minlon, maxlon] as strings. */
  boundingbox?: [string, string, string, string];
  geojson?: { type: string; coordinates: unknown };
}

/**
 * Fetch the administrative-boundary outline for an OSM element via Nominatim
 * `/lookup?polygon_geojson=1`. Returns the boundary polygon plus its extent,
 * or null when the element has no area geometry (e.g. a point/way that isn't a
 * boundary, or Nominatim is unreachable).
 *
 * `polygon_threshold` applies a small Douglas-Peucker
 * simplification (~50 m) to keep city/region payloads reasonable.
 */
export async function fetchOsmBoundary(
  place: Pick<Place, "ids"> & { [georsDatabase]?: string },
  lang?: string,
  signal?: AbortSignal,
  /** Told when the lookup failed, as opposed to finding no boundary. */
  onError?: (error: unknown) => void,
): Promise<{ boundary: AreaGeometry; boundingBox?: BBox; contributors: Attribution[] } | null> {
  const [osmType, osmId] = place.ids?.osm?.split("/") ?? [];
  const prefix = osmType === undefined ? undefined : OSM_TYPE_PREFIX[osmType];
  if (!prefix || !osmId) return null;

  const endpoint = lookupUrl();
  if (!endpoint) return null;
  const expected = place[georsDatabase];
  if (expected && endpoint !== GEORS_URL) return null;
  const url = new URL(`${endpoint}/lookup`);
  url.searchParams.set("osm_ids", `${prefix}${osmId}`);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("polygon_geojson", "1");
  url.searchParams.set("polygon_threshold", "0.0005");

  try {
    const data = await fetchNominatim<NominatimBoundaryResult[]>(url, lang, signal);
    const result = data[0];
    if (expected && result?.gol !== expected) return null;
    if (
      url.origin === GEORS_URL &&
      (result?.osm_type !== osmType || String(result?.osm_id) !== osmId)
    )
      return null;
    const geojson = result?.geojson;
    if (!geojson || (geojson.type !== "Polygon" && geojson.type !== "MultiPolygon")) {
      return null;
    }
    const boundary = geojson as AreaGeometry;

    let boundingBox: BBox | undefined;
    if (result.boundingbox?.length === 4) {
      const [south, north, west, east] = result.boundingbox.map(Number);
      if (
        south !== undefined &&
        north !== undefined &&
        west !== undefined &&
        east !== undefined &&
        [south, north, west, east].every(Number.isFinite)
      ) {
        boundingBox = [west, south, east, north];
      }
    }

    return {
      boundary,
      boundingBox,
      contributors: snapshotContributors([OPENSTREETMAP_ATTRIBUTION]),
    };
  } catch (error) {
    onError?.(error);
    return null;
  }
}

/**
 * Reverse-geocode by coordinates to find the nearest OSM element.
 * Returns a Place with address, opening hours, phone, etc. from the closest
 * OSM node/way. Unlike lookupByNameAndCoords, this always succeeds if there's
 * any OSM data near the coordinates -- no name matching required.
 */
export async function lookupByCoords(
  lat: number,
  lng: number,
  originalId: string,
  lang?: string,
): Promise<Place | null> {
  const endpoint = lookupUrl();
  if (!endpoint) return null;
  const url = new URL(`${endpoint}/reverse`);
  url.searchParams.set("lat", String(lat));
  url.searchParams.set("lon", String(lng));
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("extratags", "1");
  url.searchParams.set("namedetails", "1");
  url.searchParams.set("zoom", "18"); // Building-level precision

  try {
    const result = await fetchNominatim<NominatimDetailResult>(url, lang);
    if (!result?.osm_id) return null;
    return toPlace(result, originalId, url.origin === GEORS_URL, lang, "reverse");
  } catch {
    return null;
  }
}

/**
 * Search Nominatim by name within a bounding box around the given coordinates,
 * then return the closest matching result.
 *
 * This is the correct fallback for non-OSM IDs (e.g. MapTiler): a reverse
 * geocode by coordinates alone returns whatever element is geometrically
 * closest, which is often a completely different place. Searching by name
 * + proximity correctly disambiguates "school" from "pitch next door".
 *
 * Returns null if no result is found within MAX_DISTANCE_M metres.
 */
const BBOX_DEGREES = 0.015; // ~1.5 km half-width
const MAX_DISTANCE_M = 500;

// Cache city names by rounded coordinates (~11km grid)
const cityNameCache = new Map<string, { city: string | null; expiresAt: number }>();
const CITY_NAME_TTL_MS = 3_600_000; // 1h

// The country is cached per 0.01° cell (about 1.1 km north–south) for 24h. A
// whole-degree cell merged towns on both sides of a border (Aachen and
// Maastricht share one). The entry bound keeps memory fixed while the finer
// cell lowers the hit rate.
// An entry budget for small country-code results, not an estimated heap-byte limit.
const countryCodeCache = new LRUCache<string, { countryCode: string | null; expiresAt: number }>({
  max: 4096,
  ttlResolution: 0,
  perf: { now: () => Date.now() },
});
const COUNTRY_CODE_TTL_MS = 24 * 60 * 60 * 1000;

/** Snap a coordinate to the 0.01° country-cache cell. */
function countryCell(degrees: number): number {
  return Math.round(degrees * 100) / 100;
}
let lookupGeneration = 0;
let lookupCacheAvailable = true;

export function clearPlaceLookupCaches(available = true): void {
  lookupGeneration++;
  lookupCacheAvailable = available;
  countryCodeCache.clear();
  cityNameCache.clear();
}

/**
 * Reverse-geocode coordinates to a city name (city-level zoom).
 * Cached aggressively since the same viewport area maps to the same city.
 */
export async function reverseGeocodeCity(
  lat: number,
  lng: number,
  lang?: string,
): Promise<string | null> {
  const effectiveLang = lang ?? "en";
  const endpoint = lookupUrl();
  if (!endpoint) return null;
  const local = isGeorsActive();
  const key = `${endpoint}:${Math.round(lat * 10) / 10},${Math.round(lng * 10) / 10}:${effectiveLang}`;
  const generation = lookupGeneration;
  const cached = !local && lookupCacheAvailable ? cityNameCache.get(key) : undefined;
  if (cached && cached.expiresAt > Date.now()) return cached.city;

  try {
    const url = new URL(`${endpoint}/reverse`);
    url.searchParams.set("lat", String(lat));
    url.searchParams.set("lon", String(lng));
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");
    url.searchParams.set("zoom", "10");

    const result = await fetchNominatim<NominatimDetailResult>(url, lang);
    const city = result?.address?.city ?? result?.address?.town ?? result?.address?.village ?? null;

    if (!local && lookupCacheAvailable && generation === lookupGeneration) {
      cityNameCache.set(key, { city, expiresAt: Date.now() + CITY_NAME_TTL_MS });
    }
    return city;
  } catch {
    return null;
  }
}

/**
 * Reverse-geocode coordinates to a lowercase ISO 3166-1 alpha-2 country code.
 * Returns `null` when the upstream answered without a country (open sea, for
 * example), which is cached. Returns `undefined` when the lookup failed, which
 * is not cached so the next request retries.
 */
export async function reverseGeocodeCountry(
  lat: number,
  lng: number,
): Promise<string | null | undefined> {
  const endpoint = lookupUrl();
  if (!endpoint) return undefined;
  const local = isGeorsActive();
  const generation = lookupGeneration;
  const cellLat = local ? lat : countryCell(lat);
  const cellLng = local ? lng : countryCell(lng);
  const key = `${endpoint}:${cellLat},${cellLng}`;
  const cached = !local && lookupCacheAvailable ? countryCodeCache.get(key) : undefined;
  if (cached && cached.expiresAt > Date.now()) return cached.countryCode;

  try {
    const url = new URL(`${endpoint}/reverse`);
    url.searchParams.set("lat", String(cellLat));
    url.searchParams.set("lon", String(cellLng));
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");
    url.searchParams.set("zoom", "3");

    const result = await fetchNominatim<NominatimDetailResult>(url);
    const countryCode = result?.address?.country_code?.toLowerCase() ?? null;

    if (!local && lookupCacheAvailable && generation === lookupGeneration) {
      countryCodeCache.set(
        key,
        {
          countryCode,
          expiresAt: Date.now() + COUNTRY_CODE_TTL_MS,
        },
        { ttl: COUNTRY_CODE_TTL_MS },
      );
    }
    return countryCode;
  } catch {
    return undefined;
  }
}

export async function lookupByNameAndCoords(
  name: string,
  lat: number,
  lng: number,
  originalId: string,
  lang?: string,
): Promise<Place | null> {
  // Nominatim viewbox: left,top,right,bottom = minLng,maxLat,maxLng,minLat
  const viewbox = [
    lng - BBOX_DEGREES,
    lat + BBOX_DEGREES,
    lng + BBOX_DEGREES,
    lat - BBOX_DEGREES,
  ].join(",");

  const endpoint = lookupUrl();
  if (!endpoint) return null;
  const url = new URL(`${endpoint}/search`);
  url.searchParams.set("q", name);
  url.searchParams.set("viewbox", viewbox);
  url.searchParams.set("bounded", "1");
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("extratags", "1");
  url.searchParams.set("namedetails", "1");
  url.searchParams.set("limit", "5");

  const results = await fetchNominatim<NominatimDetailResult[]>(url, lang);

  // A Wikidata place prefers the objects tagged as that item, so Leipzig
  // Hauptbahnhof resolves to its station rather than a nearer stop position.
  // Among the rest, the result closest to the geocoder's coordinates wins.
  const qid = originalId.startsWith("wikidata:") ? originalId.slice("wikidata:".length) : null;
  const isItem = (r: NominatimDetailResult) => qid !== null && r.extratags?.wikidata === qid;
  const best = results
    .map((r) => ({
      r,
      item: isItem(r),
      dist: haversineMeters(lat, lng, Number.parseFloat(r.lat), Number.parseFloat(r.lon)),
    }))
    .sort((a, b) => Number(b.item) - Number(a.item) || a.dist - b.dist)[0];

  if (!best || best.dist > MAX_DISTANCE_M) return null;

  return toPlace(best.r, originalId, url.origin === GEORS_URL, lang);
}

/**
 * Reverse-geocode coordinates to a structured street address (zoom=18, building level).
 * Returns address components as contextual reverse evidence, without borrowing
 * a nearby building's house number or other POI details.
 */
export async function lookupAddressByCoords(
  lat: number,
  lng: number,
  lang?: string,
): Promise<{
  address: string;
  city?: string;
  countryCode?: string;
  addressEvidence: AddressEvidence;
} | null> {
  const endpoint = lookupUrl();
  if (!endpoint) return null;
  const url = new URL(`${endpoint}/reverse`);
  url.searchParams.set("lat", String(lat));
  url.searchParams.set("lon", String(lng));
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("zoom", "18");

  try {
    const result = await fetchNominatim<NominatimDetailResult>(url, lang);
    return reverseAddress(result, url.origin === GEORS_URL);
  } catch {
    return null;
  }
}

function reverseAddress(result: NominatimDetailResult | undefined, geors: boolean) {
  if (!result?.osm_id) return null;
  const evidence = nominatimAddressEvidence(result, geors, "reverse");
  if (!evidence) return null;
  const addr = evidence.components;
  if (!addr.road && !addr.place && !addr.house && !addr.full) return null;
  const address = formatAddress(addr);
  if (!address) return null;
  return {
    address,
    city: addr.city ?? addr.town ?? addr.village ?? addr.municipality ?? addr.county,
    countryCode: addr.country_code,
    addressEvidence: evidence,
  };
}

const OVERPASS_MAX_DISTANCE_M = 150;

async function nearby(lat: number, lng: number, filters: OsmFilter[], lang?: string) {
  const endpoint = lookupUrl();
  if (!endpoint) throw new Error("Local place lookup unavailable");
  const url = new URL(`${endpoint}/nearby`);
  url.searchParams.set("lat", String(lat));
  url.searchParams.set("lon", String(lng));
  url.searchParams.set("filters", JSON.stringify(filters.map(({ key, value }) => [key, value])));
  return fetchNominatim<OverpassResponse & { reverse?: NominatimDetailResult }>(url, lang);
}

/**
 * Find the OSM element nearest to [lat, lng] that matches one of the given
 * tag filters, using the paired local index or Overpass. Returns null if nothing
 * is found within OVERPASS_MAX_DISTANCE_M metres or the service is unavailable.
 *
 * Used to enrich data-source items (fuel, EV, bike sharing, parking, car sharing)
 * with the correct OSM node/way rather than a plain reverse geocode which returns
 * whatever element is geometrically closest regardless of type.
 *
 * When `identity` is provided, candidates must match at least one identity
 * field (ref, operator, network, brand — case-insensitive). This stops a Dott
 * bike station from snapping to a co-located optician kiosk whose OSM node
 * happens to carry `amenity=bicycle_rental`. Without an identity hint, the
 * closest matching feature is selected.
 */
export async function lookupByOsmFilters(
  lat: number,
  lng: number,
  filters: OsmFilter[],
  originalId: string,
  identity?: OsmIdentity,
  needAddress = false,
  lang?: string,
): Promise<Place | null> {
  const hasIdentity =
    identity !== undefined &&
    Boolean(identity.ref || identity.operator || identity.network || identity.brand);

  try {
    const local = isGeorsActive();
    const data: OverpassResponse & { reverse?: NominatimDetailResult } = local
      ? await nearby(lat, lng, filters, lang)
      : await overpassQuery(buildOsmFilterLookupQuery(lat, lng, filters), { area: [lng, lat] });
    if (!data.elements.length) return null;

    const candidates = data.elements
      .filter((el): el is OverpassNode | OverpassWay => el.type === "node" || el.type === "way")
      .map((el) => {
        let elLat: number;
        let elLon: number;
        if (el.type === "node") {
          elLat = el.lat;
          elLon = el.lon;
        } else if (el.center) {
          elLat = el.center.lat;
          elLon = el.center.lon;
        } else {
          return null;
        }
        return { el, elLat, elLon, dist: haversineMeters(lat, lng, elLat, elLon) };
      })
      .filter((c): c is NonNullable<typeof c> => c !== null)
      .filter((c) => c.dist <= OVERPASS_MAX_DISTANCE_M)
      .sort((a, b) => a.dist - b.dist);

    let best = candidates[0];
    if (!best) return null;
    if (hasIdentity && identity) {
      const matched = candidates.find((c) => osmMatchesIdentity(c.el.tags ?? {}, identity));
      if (!matched) return null;
      best = matched;
    }

    const place = overpassElementToPlace(best.el, best.elLat, best.elLon, originalId, local);
    if (!place) return null;
    // A matched object and its address must come from the same serving pair.
    if (!place.address && needAddress) {
      const fallback = local
        ? reverseAddress(data.reverse, true)
        : await lookupAddressByCoords(lat, lng, lang);
      if (fallback) Object.assign(place, { ...fallback, city: fallback.city ?? place.city });
    }
    return withContributors(place, data.contributors ?? [OPENSTREETMAP_ATTRIBUTION]);
  } catch {
    return null;
  }
}

function overpassElementToPlace(
  el: OverpassNode | OverpassWay,
  lat: number,
  lng: number,
  originalId: string,
  local: boolean,
): Place | null {
  const tags = el.tags ?? {};
  const name = tags.name ?? "";
  const phone = tags.phone ?? tags["contact:phone"];
  const website = tags.website ?? tags["contact:website"];
  const openingHours = tags.opening_hours;

  const components = addressComponentsFromOsmTags(tags);
  const city = components.city ?? components.town;
  const countryCode = components.country_code;
  // Address from structured addr:* tags only — don't fall back to the element name
  // because data source items use selectedPlace.name for identity already.
  const hasPremises = Boolean(
    components.road || components.place || components.house || components.full,
  );
  const address = hasPremises ? formatAddress(components, { appendCountry: false }) : "";

  const osmTags: Record<string, string> = { ...tags };

  const osmRef = `${el.type}/${el.id}`;
  const ids: PlaceIds = { osm: osmRef };
  const parsed = parseId(originalId);
  if (parsed && parsed.scheme !== "osm" && !ids[parsed.scheme]) {
    ids[parsed.scheme] = parsed.value;
  }

  return createPlace({
    primaryScheme: "osm",
    contributors: snapshotContributors([OPENSTREETMAP_ATTRIBUTION]),
    ids,
    name,
    address,
    addressEvidence: address
      ? {
          components,
          source: local ? "geors" : "overpass",
          method: "osm-tags",
          recordId: `osm:${osmRef}`,
        }
      : undefined,
    city,
    countryCode,
    coordinates: [lng, lat],
    phone,
    website,
    openingHours,
    osmTags: Object.keys(osmTags).length > 0 ? osmTags : undefined,
  });
}
