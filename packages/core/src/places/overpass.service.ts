import {
  type ContributingRecord,
  type FieldContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { openingHoursSourceFromOsm } from "../opening-hours/openingHoursSource";
import type { PlaceAddressComponents } from "../types/address";
import type { PoiSearchOutcome } from "../types/category";
import type { BoundingBox } from "../types/geometry";
import type { PlaceProvenance } from "../types/place";
import { addressComponentsFromOsmTags } from "./addressEvidence";
import { contactsFromOsmTags } from "./contacts";
import { anySpelling } from "./nameSpellings";
import { CATEGORY_FILTERS, type CategoryFilter, type OsmFilter } from "./osmCategoryFilters";
import { isOverpassRuntimeLimit, OverpassTimeoutError, overpassQuery } from "./overpass";
import type { OverpassElement } from "./overpass/types";
import { stationPlugs } from "./stationTags";

export type { OsmFilter } from "./osmCategoryFilters";
export { CATEGORY_FILTERS };

/**
 * How many elements a POI query asks Overpass for.
 *
 * Overpass evaluates the whole statement regardless of the `out` limit (the
 * limit only bounds serialization) so a wide ceiling costs transfer, not query
 * time. It has to be wide, because `out` truncates in element order (nodes
 * before ways, ascending OSM id), which is uncorrelated with location: a low
 * ceiling silently returns the oldest matches in the bbox and drops the rest.
 * Callers narrow this candidate pool to the display cap themselves, by
 * relevance and spatial spread.
 *
 * Kept several times the display cap on purpose. The surplus is what lets the
 * spatial selection choose, and what keeps the reported match total exact:
 * once this ceiling is hit the total degrades to a lower bound and is withheld.
 */
export const OVERPASS_FETCH_LIMIT = 1000;

/**
 * Longest place query sent to Overpass. A builder repeats the caller's text or
 * tags in every clause, so a short request can grow into a far larger query.
 */
export const OVERPASS_QUERY_MAX_LENGTH = 16_000;

export type { BoundingBox };

export interface CategoryPlaceResult extends ContributingRecord {
  fieldContributors?: FieldContributors;
  id: string;
  name: string;
  coordinates: [number, number];
  category?: string;
  /** The parts of the address as mapped; their order depends on the country. */
  addressComponents?: PlaceAddressComponents;
  phone?: string;
  website?: string;
  openingHours?: string;
  openingHoursSource?: import("../opening-hours/openingHoursSource").OpeningHoursSource;
  countryCode?: string;
  isOpen?: boolean;
  provenance?: PlaceProvenance[];
  /** Curated subset of OSM tags surfaced for client-side facet filters (see FILTERABLE_TAG_KEYS). */
  osmTags?: Record<string, string>;
}

export interface OverpassPoiOutcome extends PoiSearchOutcome {
  results: CategoryPlaceResult[];
}

/**
 * The trailing `out` statement shared by every POI query. One element beyond
 * {@link OVERPASS_FETCH_LIMIT} is requested so that hitting the ceiling is
 * detectable rather than silent: see {@link overpassPoiSearch}.
 */
export function overpassOutStatement(): string {
  return `out center ${OVERPASS_FETCH_LIMIT + 1};`;
}

/**
 * Run a POI query and map it to results, reporting whether the fetch ceiling
 * cut the set. The sentinel element beyond the ceiling is dropped rather than
 * returned, so `results` never exceeds {@link OVERPASS_FETCH_LIMIT}.
 */
export async function overpassPoiSearch(
  query: string,
  signal?: AbortSignal,
  bbox?: BoundingBox,
  dispatch: typeof overpassQuery = overpassQuery,
): Promise<OverpassPoiOutcome> {
  if (query.length > OVERPASS_QUERY_MAX_LENGTH) {
    throw Object.assign(new Error("The search is too complex"), { statusCode: 400 });
  }
  const data = await dispatch(query, { signal, ...(bbox ? { area: bbox } : {}) });
  // Elements cut short by the query's own time or memory limit would pass
  // for every match in the area; a smaller area can be asked instead.
  if (isOverpassRuntimeLimit(data.remark)) throw new OverpassTimeoutError();
  const truncated = data.elements.length > OVERPASS_FETCH_LIMIT;
  const elements = truncated ? data.elements.slice(0, OVERPASS_FETCH_LIMIT) : data.elements;
  const baseContributors = snapshotContributors(data.contributors ?? []);
  const results = mapOverpassElements(elements, data.contributors);
  for (const result of results) {
    result.contributors = baseContributors.slice();
  }
  return {
    results,
    truncated,
    ...(data.partial ? { partial: true } : {}),
  };
}

const kindOf = ({ key, value }: OsmFilter): string => `${key}=${value}`;

const CATEGORY_KINDS: ReadonlySet<string> = new Set(
  Object.values(CATEGORY_FILTERS).flat().map(kindOf),
);

/** Kinds that are looked for although most of their places have no name. */
const OFTEN_UNNAMED: ReadonlySet<string> = new Set([
  "aeroway=aerodrome",
  "aeroway=terminal",
  "amenity=atm",
  "amenity=bicycle_rental",
  "amenity=car_sharing",
  "amenity=car_wash",
  "amenity=charging_station",
  "amenity=drinking_water",
  "amenity=fuel",
  "amenity=parking",
  "amenity=recycling",
  "amenity=toilets",
  "emergency=defibrillator",
  "healthcare=blood_donation",
  "leisure=dog_park",
  "leisure=playground",
  "natural=beach",
  "tourism=viewpoint",
]);

/**
 * Whether only the named places of a kind are worth listing. Without a name, a
 * restaurant is an unfinished entry and a park or garden any patch of green.
 * The kinds no category has, such as benches, are asked for by themselves.
 */
export function needsName(kind: OsmFilter): boolean {
  return CATEGORY_KINDS.has(kindOf(kind)) && !OFTEN_UNNAMED.has(kindOf(kind));
}

/** One selector for each kind of a category; only its first kind may do without names. */
function categorySelectors(filters: CategoryFilter[], attributes: string, bbox: string): string {
  return filters
    .map((filter, index) => {
      const further = buildAttributePredicates(filter.tags ?? {});
      const named = index > 0 || needsName(filter) ? '["name"]' : "";
      return `nwr["${filter.key}"="${filter.value}"]${further}${attributes}${named}(${bbox});`;
    })
    .join("\n  ");
}

/**
 * Like every place query, this asks for relations too: many parks, hospitals and
 * museums with several buildings or an inner courtyard are mapped as one.
 */
export function buildCategoryQuery(filters: CategoryFilter[], bbox: BoundingBox): string {
  const { south, west, north, east } = bbox;
  const bboxStr = `${south},${west},${north},${east}`;
  const lines = categorySelectors(filters, "", bboxStr);
  return `[out:json][timeout:15];\n(\n  ${lines}\n);\n${overpassOutStatement()}`;
}

/**
 * Build an Overpass query for a single tag-set. All tag pairs are ANDed onto
 * one element selector (unlike `buildCategoryQuery`, where each filter is an
 * independent OR alternative). Wildcard values (`"*"`) become key-existence
 * predicates (`["key"]`) instead of literal-string matches. Such a tag-set
 * takes in every shop or building, of which only the named ones are asked for.
 */
export function buildPresetQuery(tags: Record<string, string>, bbox: BoundingBox): string {
  const { south, west, north, east } = bbox;
  const bboxStr = `${south},${west},${north},${east}`;
  const tagPredicates = Object.entries(tags)
    .map(([key, value]) => (value === "*" ? `["${key}"]` : tagPredicate(key, value)))
    .join("");
  if (tagPredicates.length === 0) {
    // Defensive: empty tag-set would otherwise match every node/way in the bbox.
    return `[out:json][timeout:15];\n(\n);\n${overpassOutStatement()}`;
  }
  const named = Object.values(tags).includes("*") ? '["name"]' : "";
  return `[out:json][timeout:15];\n(\n  nwr${tagPredicates}${named}(${bboxStr});\n);\n${overpassOutStatement()}`;
}

// OSM tag keys surfaced on results for client-side facet filters (wheelchair,
// the food/drink facets, etc.). Kept to a small allowlist so the payload stays
// lean: add a key here when introducing a new facet filter (see CATEGORY_FACETS).
const FILTERABLE_TAG_KEYS = [
  "wheelchair",
  // Who may use a place and whether it costs: the arrival card's parking
  // suggestions leave out private and reserved spaces and show the fee.
  "access",
  "fee",
  "parking_space",
  // What a car park, sports pitch, vending machine, information point or
  // recycling place is exactly.
  "parking",
  "sport",
  "vending",
  "information",
  "recycling_type",
  "religion",
  "outdoor_seating",
  "takeaway",
  "delivery",
  "delivery:partner",
  "delivery:website",
  "website:orders",
  "takeaway:website",
  "contact:website",
  "contact:ubereats",
  "contact:wolt",
  "contact:lieferando",
  "internet_access",
  "diet:vegetarian",
  "diet:vegan",
  "diet:halal",
  "diet:kosher",
  "diet:gluten_free",
  "cuisine",
  "healthcare:speciality",
  "sport",
  "brand",
  "operator",
  "brand:wikidata",
  "operator:wikidata",
  "network:wikidata",
  "image",
  "image:0",
  "image:1",
  "wikimedia_commons",
  "wikidata",
  "wikipedia",
] as const;

const EMPTY_TAGS: Readonly<Record<string, string>> = Object.freeze({});
const DEFAULT_OPERATOR_KEYS: readonly string[] = ["brand"];

/** The tag a category comes from travels along: "kitchen" alone is an amenity and a shop. */
function pickFilterableTags(
  tags: Readonly<Record<string, string>>,
  category: CategoryTag | undefined,
): Record<string, string> | undefined {
  let picked: Record<string, string> | undefined;
  if (category) {
    picked = { [category.key]: category.value };
  }
  for (const key of FILTERABLE_TAG_KEYS) {
    const value = tags[key];
    if (value) {
      picked ??= {};
      picked[key] = value;
    }
  }
  // The plugs a charging station's row shows.
  const plugs = stationPlugs(tags);
  if (plugs.length > 0) {
    picked ??= {};
    for (const plug of plugs) {
      for (const key of plug.tags) picked[key] = tags[key] ?? "";
    }
  }
  return picked;
}

/** The keys a result's category comes from, most telling first. */
export const POI_CATEGORY_KEYS = [
  "amenity",
  "tourism",
  "leisure",
  "railway",
  "highway",
  "public_transport",
  "emergency",
  "shop",
  "sport",
  "natural",
  "aeroway",
  "healthcare",
  "historic",
  "man_made",
  "office",
  "craft",
  "power",
  "waterway",
  "barrier",
  "landuse",
  "building",
] as const;

type CategoryTag = { key: string; value: string };

function getCategoryTag(tags: Readonly<Record<string, string>>): CategoryTag | undefined {
  for (const key of POI_CATEGORY_KEYS) {
    const value = tags[key];
    if (value !== undefined) return { key, value };
  }
  return undefined;
}

/** Amenities that people know by who runs them, and the tags that say so. Others only go by a brand. */
const OPERATOR_KEYS: Readonly<Record<string, readonly string[] | undefined>> = {
  atm: ["brand", "operator"],
  bicycle_rental: ["brand", "operator", "network"],
  car_sharing: ["brand", "operator", "network"],
  charging_station: ["brand", "operator", "network"],
  fuel: ["brand", "operator"],
  parcel_locker: ["brand", "operator"],
};

/** What a place without `name` is called when people know it by who runs it. */
export function operatorName(tags: Readonly<Record<string, string>>): string | undefined {
  const keys =
    (tags.amenity && Object.hasOwn(OPERATOR_KEYS, tags.amenity)
      ? OPERATOR_KEYS[tags.amenity]
      : undefined) ?? DEFAULT_OPERATOR_KEYS;
  for (const candidate of keys) {
    const value = tags[candidate];
    if (value) return value;
  }
  return undefined;
}

function hasAddressTags(tags: Readonly<Record<string, string>>): boolean {
  return (
    tags["addr:housenumber"] !== undefined ||
    tags["addr:housename"] !== undefined ||
    tags["addr:street"] !== undefined ||
    tags["addr:place"] !== undefined ||
    tags["addr:full"] !== undefined ||
    tags["addr:postcode"] !== undefined ||
    tags["addr:city"] !== undefined ||
    tags["addr:town"] !== undefined ||
    tags["addr:state"] !== undefined ||
    tags["addr:country"] !== undefined
  );
}

function hasContactTags(tags: Readonly<Record<string, string>>): boolean {
  return (
    tags.phone !== undefined ||
    tags["contact:phone"] !== undefined ||
    tags["contact:mobile"] !== undefined ||
    tags.mobile !== undefined ||
    tags.website !== undefined ||
    tags["contact:website"] !== undefined
  );
}

/**
 * A result without a name has an empty one, and goes by its kind when it is
 * shown. `contributors` is the Overpass answer's credit: each result's provenance
 * names the source that answered (`overpass`, `overpass-kumi` or, for a
 * self-hosted engine, `openstreetmap`). Without it, `overpass` as before.
 */
export function mapOverpassElements(
  elements: readonly OverpassElement[],
  contributors?: ContributingRecord["contributors"],
): CategoryPlaceResult[] {
  const provenanceSourceIds =
    contributors && contributors.length > 0
      ? contributors.map((receipt) => receipt.sourceId)
      : undefined;
  const singleSourceId =
    provenanceSourceIds === undefined
      ? "overpass"
      : provenanceSourceIds.length === 1
        ? provenanceSourceIds[0]
        : undefined;
  const results: CategoryPlaceResult[] = [];
  for (const el of elements) {
    const tags = el.tags ?? EMPTY_TAGS;
    // Nobody looks for a private place that has no name, except in an emergency.
    const isPrivate = tags.access === "private" || tags.access === "no";
    if (isPrivate && !tags.name && (tags.emergency ?? "no") === "no") continue;

    let lat: number;
    let lon: number;
    if (el.type === "node") {
      lat = el.lat;
      lon = el.lon;
    } else if (el.center) {
      lat = el.center.lat;
      lon = el.center.lon;
    } else {
      continue;
    }

    const id = `osm:${el.type}/${el.id}`;
    const category = getCategoryTag(tags);
    const contacts = hasContactTags(tags) ? contactsFromOsmTags(tags) : undefined;
    const provenance: PlaceProvenance[] =
      singleSourceId !== undefined
        ? [{ sourceId: singleSourceId, dataset: "OpenStreetMap" }]
        : (provenanceSourceIds ?? []).map((sourceId) => ({
            sourceId,
            dataset: "OpenStreetMap",
          }));
    results.push({
      id,
      name: tags.name ?? operatorName(tags) ?? "",
      coordinates: [lon, lat],
      category: category?.value,
      addressComponents: hasAddressTags(tags) ? addressComponentsFromOsmTags(tags) : {},
      phone: contacts?.phone,
      website: contacts?.website,
      openingHours: tags.opening_hours ?? undefined,
      openingHoursSource: tags.opening_hours ? openingHoursSourceFromOsm(id, tags) : undefined,
      countryCode: tags["addr:country"] ?? undefined,
      osmTags: pickFilterableTags(tags, category),
      provenance,
    });
  }
  return results;
}

export async function searchByCategory(
  filters: CategoryFilter[],
  bbox: BoundingBox,
  signal?: AbortSignal,
  dispatch?: typeof overpassQuery,
): Promise<OverpassPoiOutcome> {
  // An empty union matches nothing, and regol-server refuses it outright.
  if (filters.length === 0) return { results: [], truncated: false };
  return overpassPoiSearch(buildCategoryQuery(filters, bbox), signal, bbox, dispatch);
}

/**
 * Search Overpass for OSM features whose tags match every entry in the supplied
 * tag-set (AND semantics). Wildcard values (`"*"`) match any value for the key.
 * Used for iD-preset-driven queries; for chip categories that union multiple
 * alternatives, use `searchByCategory` instead.
 */
export async function searchByOsmTags(
  tags: Record<string, string>,
  bbox: BoundingBox,
  signal?: AbortSignal,
  dispatch?: typeof overpassQuery,
): Promise<OverpassPoiOutcome> {
  // An empty tag-set would match every element in the area; ask nothing.
  if (Object.keys(tags).length === 0) return { results: [], truncated: false };
  return overpassPoiSearch(buildPresetQuery(tags, bbox), signal, bbox, dispatch);
}

/** Escape backslash and double-quote so a literal value can be safely embedded inside `"..."`. */
export function escapeOverpassLiteral(s: string): string {
  return s.replace(/[\\"]/g, "\\$&");
}

/** Tags that often name several things at once, such as `cuisine=pizza;italian`. */
const LIST_TAG_KEYS: ReadonlySet<string> = new Set([
  "athletics",
  "beauty",
  "clothes",
  "cuisine",
  "fitness_station",
  "healthcare:speciality",
  "museum",
  "piste:type",
  "produce",
  "product",
  "social_facility:for",
  "sport",
  "studio",
  "vending",
  "waste",
]);

/**
 * The Overpass QL condition for a tag with this value. A tag that may hold a
 * `;`-separated list also matches when the value is one of several.
 */
export function tagPredicate(key: string, value: string, negate = false): string {
  const k = escapeOverpassLiteral(key);
  return LIST_TAG_KEYS.has(key)
    ? `["${k}"${negate ? "!~" : "~"}"(^|;) *${escapeOverpassRegex(value)} *(;|$)"]`
    : `["${k}"${negate ? "!=" : "="}"${escapeOverpassLiteral(value)}"]`;
}

function buildAttributePredicates(attributes: Readonly<Record<string, string>>): string {
  return Object.entries(attributes)
    .map(([key, value]) =>
      key === "cuisine"
        ? `["${escapeOverpassLiteral(key)}"~"${escapeOverpassRegex(value)}"]`
        : tagPredicate(key, value),
    )
    .join("");
}

export function buildCategoryWithAttributesQuery(
  filters: CategoryFilter[],
  attributes: Record<string, string>,
  bbox: BoundingBox,
): string {
  const { south, west, north, east } = bbox;
  const bboxStr = `${south},${west},${north},${east}`;
  const lines = categorySelectors(filters, buildAttributePredicates(attributes), bboxStr);
  return `[out:json][timeout:15];\n(\n  ${lines}\n);\n${overpassOutStatement()}`;
}

export async function searchByCategoryWithAttributes(
  filters: CategoryFilter[],
  attributes: Record<string, string>,
  bbox: BoundingBox,
  signal?: AbortSignal,
  dispatch?: typeof overpassQuery,
): Promise<OverpassPoiOutcome> {
  return overpassPoiSearch(
    buildCategoryWithAttributesQuery(filters, attributes, bbox),
    signal,
    bbox,
    dispatch,
  );
}

// POI tag keys a free-text name search is scoped to, so we match named places
// (shops, venues, …) rather than streets, boundaries or address-only nodes.
const TEXT_SEARCH_KEYS = ["amenity", "shop", "tourism", "leisure", "office", "healthcare"] as const;

/**
 * Escape text so it matches literally inside `~"..."`. Overpass decodes the string's
 * own backslashes before it reads the pattern, so a pattern escape is written twice.
 * All metacharacters including `|` are escaped: callers that need alternation must
 * use their own escaper.
 */
export function escapeOverpassRegex(value: string): string {
  return escapeOverpassLiteral(value.replace(/[\\.*+?()[\]{}^$|]/g, "\\$&"));
}

export function buildTextQuery(query: string, bbox: BoundingBox): string {
  const { south, west, north, east } = bbox;
  const bboxStr = `${south},${west},${north},${east}`;
  const search = (name: string) => {
    const lines = TEXT_SEARCH_KEYS.map(
      (key) => `nwr["name"~"${name}",i]["${key}"](${bboxStr});`,
    ).join("\n  ");
    return `[out:json][timeout:25];\n(\n  ${lines}\n);\n${overpassOutStatement()}`;
  };
  const literal = escapeOverpassRegex(query.trim());
  const anySpelled = search(anySpelling(literal));
  // The other spellings multiply the length, so a very long name is looked up as typed.
  return anySpelled.length > OVERPASS_QUERY_MAX_LENGTH ? search(literal) : anySpelled;
}

/**
 * Free-text POI search: matches OSM features whose `name` contains `query`
 * (regardless of case and accents) within the bbox, scoped to {@link TEXT_SEARCH_KEYS}.
 * Returns the same rich shape as {@link searchByCategory} so the results panel
 * and facet filters work identically for text and category searches.
 */
export async function searchByText(
  query: string,
  bbox: BoundingBox,
  signal?: AbortSignal,
  dispatch?: typeof overpassQuery,
): Promise<OverpassPoiOutcome> {
  if (query.trim().length === 0) return { results: [], truncated: false };
  return overpassPoiSearch(buildTextQuery(query, bbox), signal, bbox, dispatch);
}
