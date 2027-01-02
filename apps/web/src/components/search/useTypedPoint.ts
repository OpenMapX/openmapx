import type { AutocompleteResult, LngLat, Place } from "@openmapx/core";
import {
  ApiClientError,
  coordinateId,
  decodeShortPlusCode,
  detectShortPlusCodeCity,
  parseCoordinateInput,
  parseMapLink,
  parsePlusCodeInput,
  useAutocomplete,
  useDebounce,
  usePlaceDetails,
} from "@openmapx/core";
import { requestOutcome, type SearchOutcome } from "./searchShortfall";

/** What to search for: the text itself, or the name in a pasted link that has no position. */
export function searchTextOf(text: string): string {
  const link = parseMapLink(text);
  return link && !link.lngLat && link.name ? link.name : text;
}

function pointRow(lngLat: LngLat, label: string, name?: string): AutocompleteResult {
  const id = `coordinate:${coordinateId(lngLat)}`;
  return name
    ? { id, label: name, sublabel: label, coordinates: lngLat, type: "poi" }
    : { id, label, coordinates: lngLat, type: "address" };
}

function placeRow(place: Place): AutocompleteResult {
  return {
    id: place.id,
    ids: place.ids,
    label: place.name || place.address,
    sublabel: place.address,
    address: place.address,
    addressEvidence: place.addressEvidence,
    coordinates: place.coordinates,
    type: "poi",
    rawCategory: place.rawCategory,
    contributors: place.contributors,
  };
}

/**
 * The single place a text names outright: coordinates, a Plus Code or a link
 * from another map. A short Plus Code with a town and a link to an
 * OpenStreetMap element are looked up first.
 */
export function useTypedPoint({
  text,
  locale,
  enabled,
  mapCenter,
}: {
  text: string;
  locale: string;
  /** Lookups run only while someone can see the row or an Enter waits on it. */
  enabled: boolean;
  /** Where a short Plus Code without a town is looked for. */
  mapCenter: LngLat | null;
}) {
  const shortPlusCity = detectShortPlusCodeCity(text);
  const debouncedCity = useDebounce(shortPlusCity?.city ?? "", 400);
  const city = useAutocomplete(
    enabled && debouncedCity === shortPlusCity?.city ? debouncedCity : "",
    locale,
  );
  const cityReady =
    !shortPlusCity ||
    (debouncedCity === shortPlusCity.city && !city.isFetching && !city.isPlaceholderData);
  const link = parseMapLink(text);
  const element = usePlaceDetails(
    enabled ? (link?.osmId ?? null) : null,
    undefined,
    undefined,
    locale,
  );

  const read = (): AutocompleteResult | null => {
    const typed = parseCoordinateInput(text, locale);
    if (typed) return pointRow(typed.lngLat, typed.label);
    if (link?.osmId) return element.data ? placeRow(element.data) : null;
    if (link?.lngLat) {
      const [lng, lat] = link.lngLat;
      return pointRow(link.lngLat, `${lat}, ${lng}`, link.name);
    }
    const near = cityReady ? city.data?.[0]?.coordinates : undefined;
    if (shortPlusCity && near) {
      const lngLat = decodeShortPlusCode(shortPlusCity.code, near);
      if (lngLat) return pointRow(lngLat, `${shortPlusCity.code} ${shortPlusCity.city}`);
    }
    // A full plus code, or a short one without a city, decodes against the map centre.
    const code = parsePlusCodeInput(text, mapCenter ?? undefined);
    return code && pointRow(code.lngLat, code.label);
  };
  const row = text.length >= 2 ? read() : null;
  const elementReady = element.data !== undefined || (!element.isPending && !element.isFetching);
  const ready = cityReady && (!link?.osmId || elementReady);
  const fetching = city.isFetching || element.isLoading;
  const outcome = (): SearchOutcome | undefined => {
    if (row) return "found";
    if (!link?.osmId) return ready && shortPlusCity ? requestOutcome(city, false) : undefined;
    // An object that waits for the connection is not ready, and will not be until it returns.
    if (!elementReady && !element.isPaused) return undefined;
    const missing = element.error instanceof ApiClientError && element.error.status === 404;
    return missing ? "none" : requestOutcome(element, false);
  };

  return {
    row,
    /** Whether the text is such a point, so searching for it as words would find nothing. */
    isPoint: row !== null || shortPlusCity !== null || link?.osmId !== undefined,
    /** Whether every lookup the row depends on has answered. */
    ready,
    fetching,
    /** Whether the lookups found the point, undefined until they have answered. */
    outcome: outcome(),
    /** Looks the point up again. */
    retry: () => {
      void (link?.osmId ? element : city).refetch();
    },
  };
}
