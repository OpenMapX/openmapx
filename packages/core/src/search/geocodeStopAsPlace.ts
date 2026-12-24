import {
  contributorsForField,
  type FieldContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { TransitStop } from "@openmapx/mobility-core/transit";
import { apiClient } from "../api/client";
import { API_ENDPOINTS } from "../api/endpoints";
import { isTransitRawCategory } from "../hooks/transit/transitEligibility";
import type { SearchResult } from "../types/geocoding";
import type { LngLat } from "../types/geometry";
import { parseId } from "../types/identified";
import type { Place, PlaceIds } from "../types/place";
import { createPlace } from "../types/placeIds";
import { haversineDistance } from "../utils/coordinates";
import { matchKey } from "./searchSuggestion";

/**
 * Collect every identifier a transit stop carries — its explicit `ids`
 * map when the producer populated one, plus the primary scheme/value
 * derived from the canonical `scheme:value` id string. Transit providers
 * namespace their stop ids in that form (see `integrations/transit-*`),
 * so parsing `stop.id` is the natural fallback when no map is present.
 */
function collectStopIdentity(stop: TransitStop): {
  primaryScheme: string;
  ids: PlaceIds;
} {
  const parsed = parseId(stop.id);
  const primaryScheme = stop.primaryScheme ?? parsed?.scheme ?? stop.provider;
  const ids: PlaceIds = { ...(stop.ids ?? {}) };
  if (parsed && !ids[parsed.scheme]) ids[parsed.scheme] = parsed.value;
  if (!ids[primaryScheme]) {
    ids[primaryScheme] = parsed?.value ?? stop.id;
  }
  return { primaryScheme, ids };
}

/** The stop a place is opened for; a stop known only by name has no id. */
function transitStopOf(stop: TransitStop): NonNullable<Place["transitStop"]> {
  return stop.id ? { id: stop.id, name: stop.name } : { name: stop.name };
}

/** Builds a minimal synthetic Place for a transit stop (used when geocoding finds no match). */
export function makeSyntheticStopPlace(stop: TransitStop): Place {
  const { primaryScheme, ids } = collectStopIdentity(stop);
  return createPlace({
    primaryScheme,
    ids,
    contributors: snapshotContributors(stop.contributors ?? []),
    fieldContributors: {
      name: contributorsForField(stop, "name"),
      address: contributorsForField(stop, "name"),
      coordinates: snapshotContributors(
        contributorsForField(stop, "lat"),
        contributorsForField(stop, "lng"),
      ),
      ids: snapshotContributors(
        contributorsForField(stop, "id"),
        contributorsForField(stop, "ids"),
      ),
    },
    name: stop.name,
    address: stop.name,
    coordinates: [stop.lng, stop.lat],
    category: "station",
    rawCategory: "transit_stop",
    transitStop: transitStopOf(stop),
  });
}

/**
 * Resolves a transit stop to a Place: tries geocoding first, falls back to a synthetic place.
 * Always returns a Place (never null).
 */
export async function resolveStopAsPlace(stop: TransitStop): Promise<Place> {
  const place = await geocodeStopAsPlace(stop);
  return place ?? makeSyntheticStopPlace(stop);
}

/** Words that say something is a stop, not which one. */
const GENERIC_STOP_WORDS = new Set([
  "bahnhof",
  "bf",
  "gare",
  "halt",
  "rail",
  "station",
  "stop",
  "underground",
]);

/**
 * The words that tell a stop from others, in order. Notes in brackets are left
 * out, and so are "S" and "U" where they name the mode of the word after them.
 * A slash counts as a word, since it joins a stop to the street beside it.
 */
function stopWords(name: string): string[] {
  return name
    .replace(/\([^()]*\)|\[[^[\]]*\]/gu, " ")
    .split("/")
    .flatMap((part, index) => [
      ...(index > 0 ? ["/"] : []),
      ...matchKey(part)
        .split(" ")
        .filter((word) => word !== "" && !GENERIC_STOP_WORDS.has(word))
        .filter((word, at, words) => !/^[su]$/u.test(word) || at === words.length - 1),
    ]);
}

/**
 * Whether a geocoder's label names the stop itself. At an interchange other
 * stops share most of the name: "S+U Alexanderplatz/Grunerstraße" is not
 * "S+U Alexanderplatz Bhf (Berlin)". Only a leading town may be missing from
 * either name: one the label's address has, or that a comma sets apart in the
 * stop's name, as in "Potsdam, Bassinplatz".
 */
function namesStop(label: string, stopName: string): boolean {
  const parts = label.split(",");
  const wanted = stopWords(stopName);
  const [stopTown = ""] = stopName.includes(",") ? stopName.split(",") : [];
  // The name can hold a comma itself, as in "Zürich, Paradeplatz".
  return [1, 2].some((nameParts) => {
    const named = stopWords(parts.slice(0, nameParts).join(" "));
    // An address part can put a postcode before the town.
    const towns = [stopTown, ...parts.slice(nameParts)].map((part) =>
      stopWords(part.replace(/\d+/gu, " ")).join(" "),
    );
    const [shorter, longer] = named.length < wanted.length ? [named, wanted] : [wanted, named];
    const lead = longer.length - shorter.length;
    return (
      (shorter.length > 0 || lead === 0) &&
      shorter.every((word, index) => word === longer[lead + index]) &&
      (lead === 0 || towns.includes(longer.slice(0, lead).join(" ")))
    );
  });
}

/**
 * Tries to resolve a transit stop to a matching OSM place by geocoding the stop
 * name and taking the nearest result within 500 m that names the same stop.
 * Results with a known non-transit category are excluded.
 *
 * Returns the matched Place or null if no match is found or the request fails.
 */
export async function geocodeStopAsPlace(stop: TransitStop): Promise<Place | null> {
  try {
    const results = await apiClient.get<SearchResult[]>(API_ENDPOINTS.geocode, {
      q: stop.name,
      lat: String(stop.lat),
      lng: String(stop.lng),
    });
    const stopCoords: LngLat = [stop.lng, stop.lat];
    let match: SearchResult | undefined;
    let matchMetres = 500;
    for (const result of results) {
      // Reject results with a known category that is not transit-related.
      // Results without a rawCategory (e.g. Pelias, or uncategorised OSM features) are accepted.
      if (result.rawCategory && !isTransitRawCategory(result.rawCategory)) continue;
      const metres = haversineDistance(result.coordinates, stopCoords);
      if (metres > matchMetres || !namesStop(result.label, stop.name)) continue;
      match = result;
      matchMetres = metres;
    }
    if (!match) return null;
    // When the geocoder matches an OSM feature, promote `osm` to primary —
    // either way we keep every known id from the stop so downstream panels
    // can dispatch to the transit provider even after matching OSM.
    const stopIdentity = collectStopIdentity(stop);
    const ids: PlaceIds = { ...stopIdentity.ids };
    let primaryScheme = stopIdentity.primaryScheme;
    const osmParsed = parseId(match.id);
    if (osmParsed?.scheme === "osm") {
      ids.osm = osmParsed.value;
      primaryScheme = "osm";
    }
    return createPlace({
      primaryScheme,
      ids,
      contributors: snapshotContributors(stop.contributors ?? [], match.contributors ?? []),
      fieldContributors: {
        name: contributorsForField(
          match as SearchResult & { fieldContributors?: FieldContributors },
          "label",
        ),
        address: contributorsForField(
          match as SearchResult & { fieldContributors?: FieldContributors },
          "label",
        ),
        coordinates: contributorsForField(
          match as SearchResult & { fieldContributors?: FieldContributors },
          "coordinates",
        ),
        ids: snapshotContributors(
          contributorsForField(stop, "id"),
          contributorsForField(stop, "ids"),
          contributorsForField(
            match as SearchResult & { fieldContributors?: FieldContributors },
            "id",
          ),
        ),
      },
      name: match.label,
      address: match.label,
      coordinates: match.coordinates,
      category: match.type ?? "station",
      // Always mark the Place as a transit stop, even when the geocoder
      // reported a more specific rawCategory — downstream UI uses this
      // marker to decide whether to render the stop panel, and every
      // Place reaching this function came through an explicit transit-stop
      // click/search flow.
      rawCategory: "transit_stop",
      // The geocoded name can be a different one ("Bahnhof Köln Messe/Deutz");
      // the board still treats the chosen stop as the main one.
      transitStop: transitStopOf(stop),
    });
  } catch {
    return null;
  }
}
