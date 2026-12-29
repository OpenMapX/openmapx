import { ID_SCHEME_PATTERN, makeId, parseId, withId } from "./identified";
import type { Place, PlaceIds } from "./place";

export { ID_SCHEME_PATTERN, makeId, parseId, withId };

/**
 * Schemes the web client invents for one session: a basemap tile feature, a
 * saved or labelled row, a bare coordinate. They name no upstream record, so
 * they are never stored as a place's id.
 */
export const SESSION_LOCAL_PLACE_ID_SCHEMES = [
  "style-poi",
  "saved",
  "label",
  "coordinate",
] as const;
export type SessionLocalPlaceIdScheme = (typeof SESSION_LOCAL_PLACE_ID_SCHEMES)[number];

/** The longest place id the server stores. */
export const MAX_PERSISTED_PLACE_ID_LENGTH = 200;

export const MAX_SAVED_PLACE_IDS = 16;

const gersId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const stationId = /^[\w.:/-]+$/;
// Secondary references have a closed vocabulary. Providers can still register
// their own primary record schemes, including ones unknown to this client.
const referenceFormats = new Map<string, RegExp>([
  ["osm", /^(?:node|way|relation)[/:][1-9]\d{0,18}$/],
  ["overture", gersId],
  ["gers", gersId],
  ["wikidata", /^Q[1-9]\d*$/],
  ["eva", /^\d+$/],
  ["gtfs", stationId],
  ["nsr", stationId],
  ["entur", stationId],
  ["coops", stationId],
  ["pegel", stationId],
  ["ioc", stationId],
  ["ca-iwls", stationId],
  ["kartverket", stationId],
  ["oa", stationId],
  ["openseamap-harbour", /^\d+$/],
  ["instagram", /^@?[a-z0-9._]{1,30}$/i],
  ["facebook", /^[a-z0-9][a-z0-9._-]{2,99}$/i],
  ["google-maps", /^\d{5,30}$/],
  ["yelp", /^[a-z0-9][a-z0-9_-]*$/i],
  ["foursquare", /^[a-f0-9]{24}$/i],
  ["tripadvisor", /^(?:\d+|\/?[a-z]+_Review[-/]g\d+-d\d+-[\w.-]+\.html)$/i],
]);

function validValue(scheme: string, value: string) {
  return (
    scheme.length + 1 + value.length <= MAX_PERSISTED_PLACE_ID_LENGTH &&
    !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value) &&
    (referenceFormats.get(scheme)?.test(value) ?? !!value.trim())
  );
}

export function isSavedReference(scheme: string, value: string) {
  return referenceFormats.has(scheme) && validValue(scheme, value);
}

export function isPersistablePlaceId(id: string): boolean {
  const parsed = parseId(id);
  return (
    parsed !== null &&
    !(SESSION_LOCAL_PLACE_ID_SCHEMES as readonly string[]).includes(parsed.scheme) &&
    ![
      "instagram",
      "facebook",
      "website",
      "phone",
      "twitter",
      "url",
      "youtube",
      "linkedin",
      "telegram",
      "pinterest",
      "reddit",
      "social",
    ].includes(parsed.scheme) &&
    validValue(parsed.scheme, parsed.value)
  );
}

export function validSavedIdentity({
  placeId,
  ids,
}: {
  placeId?: string | null;
  ids?: PlaceIds | null;
}) {
  const primary = placeId && parseId(placeId);
  const gers = primary && primary.scheme === "gers" ? primary.value : ids?.gers;
  const overture = primary && primary.scheme === "overture" ? primary.value : ids?.overture;
  if (gers && overture && gers !== overture) return false;
  if (!primary) return !placeId;
  return Object.hasOwn(ids ?? {}, primary.scheme)
    ? ids?.[primary.scheme] === primary.value
    : Object.keys(ids ?? {}).length < MAX_SAVED_PLACE_IDS;
}

// A brand's Wikidata item, an account or a review profile can describe
// multiple outlets. Only an OSM element or a GERS feature bridges providers.
export const PLACE_ALIAS_SCHEMES: readonly string[] = ["osm", "overture", "gers"];

export function isPlaceAlias(scheme: string) {
  return PLACE_ALIAS_SCHEMES.includes(scheme);
}

export function savedMatchKeys(id: string | null | undefined, ids?: PlaceIds | null) {
  const primary = persistablePlaceId(id);
  const keys = new Set<string>(primary ? [primary] : []);
  for (const [scheme, value] of Object.entries({ ...ids, ...idsFromPrimary(primary)?.ids })) {
    if (!isPlaceAlias(scheme) || !isSavedReference(scheme, value)) continue;
    if (scheme === "osm") {
      keys.add(`osm:${value.replace(":", "/")}`);
      keys.add(`osm:${value.replace("/", ":")}`);
    } else {
      keys.add(`overture:${value}`);
      keys.add(`gers:${value}`);
    }
  }
  return [...keys];
}

export function savedPlaceIds(place: Pick<Place, "id"> & { ids?: PlaceIds }) {
  const primary = persistablePlaceId(place.id);
  const ids = Object.fromEntries(
    Object.entries({ ...place.ids, ...idsFromPrimary(primary)?.ids }).filter(([scheme, value]) =>
      isSavedReference(scheme, value),
    ),
  );
  const first = Object.keys(ids).find(isPlaceAlias);
  return {
    placeId: primary ?? (first ? makeId(first, ids) : null),
    ...(Object.keys(ids).length ? { ids } : {}),
  };
}

export function matchesSavedPlace(
  place: Place,
  row: { placeId: string | null; ids?: PlaceIds | null; lat: number; lng: number },
) {
  const ids = savedMatchKeys(place.id, place.ids);
  const stored = savedMatchKeys(row.placeId, row.ids);
  return ids.length || stored.length
    ? ids.some((id) => stored.includes(id))
    : savedRowKey({ lat: row.lat, lng: row.lng, placeId: null }) === savedPlaceKey(place);
}

/** The id to store for a place: its own when durable, otherwise none. */
export function persistablePlaceId(id: string | null | undefined): string | null {
  return id && isPersistablePlaceId(id) ? id : null;
}

/**
 * The key that says whether a place is saved or labelled. A durable place is
 * matched by its id. A session-local place stores no id, so it is matched by
 * position: its coordinate id (`coordinate:<lat>,<lng>` at six decimals), which
 * a stored row without an id yields from its own coordinates. A map click, a
 * basemap POI, and the same place reopened from a list or a label therefore
 * all find the row that was saved for it.
 */
export function savedPlaceKey(place: {
  id: string;
  ids?: PlaceIds;
  coordinates: readonly [number, number];
}): string {
  return savedPlaceIds(place).placeId ?? `coordinate:${coordinateId(place.coordinates)}`;
}

/** The position a `coordinate:` id names, or null for any other id. */
export function coordinateIdPosition(id: string): { lat: number; lng: number } | null {
  const parsed = parseId(id);
  if (parsed?.scheme !== "coordinate") return null;
  const match = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(parsed.value);
  if (!match) return null;
  return { lat: Number(match[1]), lng: Number(match[2]) };
}

/** The {@link savedPlaceKey} of a stored saved or labelled row. */
export function savedRowKey(row: { placeId: string | null; lat: number; lng: number }): string {
  return row.placeId ?? `coordinate:${coordinateId([row.lng, row.lat])}`;
}

/**
 * Build a `Place` with its primary `id` computed from `primaryScheme` +
 * `ids`. Every producer (geocoders, transit, data sources, categories, …)
 * should use this helper rather than setting `id` by hand so the
 * derivation stays consistent and centralized.
 */
export function createPlace(place: Omit<Place, "id">): Place {
  return withId<Place>(place);
}

/**
 * Canonical coordinate-scheme id value, `<lat>,<lng>` at six decimals (the
 * axis order of `geo:` URIs): shared by the map-click fallback, search bar,
 * street-level card and deep-link handler so the same lat/lng always hashes
 * to the same primary id.
 */
export function coordinateId(coordinates: readonly [number, number]): string {
  const [lng, lat] = coordinates;
  return `${lat.toFixed(6)},${lng.toFixed(6)}`;
}

/**
 * Round-trip a canonical primary-id string (from a saved-places row, a
 * deep-link URL, or a route parameter) back into an identity pair suitable
 * for passing into {@link createPlace}. Returns `null` when the input
 * can't be parsed so callers can substitute a fallback.
 */
export function idsFromPrimary(
  primary: string | undefined | null,
): { primaryScheme: string; ids: PlaceIds } | null {
  const parsed = parseId(primary);
  if (!parsed) return null;
  return { primaryScheme: parsed.scheme, ids: { [parsed.scheme]: parsed.value } };
}

/**
 * Like {@link idsFromPrimary} but falls back to a coordinate-scheme id
 * when the input doesn't parse. Use from handlers that accept opaque
 * upstream ids (geocoder results, deep links) but always have coordinates
 * on hand.
 */
export function idsFromPrimaryOrCoords(
  primary: string | undefined | null,
  coordinates: readonly [number, number],
): { primaryScheme: string; ids: PlaceIds } {
  return (
    idsFromPrimary(primary) ?? {
      primaryScheme: "coordinate",
      ids: { coordinate: coordinateId(coordinates) },
    }
  );
}
