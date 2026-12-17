"use client";

import type { AutocompleteResult, LngLat } from "@openmapx/core";
import {
  brandSuggestionRows,
  CATEGORY_DEFINITIONS,
  compareSearchSuggestions,
  coordinateId,
  DEFAULT_AUTOCOMPLETE_ROW_LIMITS,
  decodeShortPlusCode,
  detectShortPlusCodeCity,
  enterAction,
  matchCategorySuggestions,
  matchRecentSearches,
  normalizeSearchTerm,
  parseCoordinateInput,
  parseDMSCoordinateInput,
  parsePlusCodeInput,
  presetSuggestionRows,
  rankAutocompleteRows,
  useAdaptiveDebounce,
  useAutocomplete,
  useBrandSuggest,
  useChipTranslations,
  useCountryFromCoordinates,
  useDataSources,
  useDebounce,
  useGeocoding,
  useLabeledPlaces,
  usePresetSuggest,
  useSearchSuggestions,
} from "@openmapx/core";
import { savedMatchKeys } from "@openmapx/core/place-ids";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { useRecentSearchStore } from "@/stores/recentSearchStore";
import { savedSuggestion, useCachedSavedPlaces } from "./localSuggestions";

/** A category an integration's data source answers, offered among the search rows. */
export interface DataSourceCategory {
  id: string;
  label: string;
  iconPath?: string;
  integrationId: string;
}

export interface SuggestionRowsInput {
  query: string;
  locale: string;
  /** Rows are fetched only while someone can see them or an Enter waits on them. */
  suggesting: boolean;
  /** Only a pending Enter can ask for a forward geocode. */
  submitted?: boolean;
  mapCenter: LngLat | null;
  mapZoom: number | undefined;
  /** A place anchors the search: the rows are categories to explore around it. */
  nearbyMode: boolean;
  /** Phone directions borrowed the search to choose a stop, so rows need a position. */
  stopSearch: boolean;
}

/**
 * The search box's rows for the typed text: saved, recent, category, preset,
 * brand and place rows ranked together, or a single row for coordinates and
 * plus codes, and the plain search of the visible area last. `settled` tells
 * when they describe the text as typed, so Enter can act on them.
 */
export function useSuggestionRows({
  query,
  locale,
  suggesting,
  submitted = false,
  mapCenter,
  mapZoom,
  nearbyMode,
  stopSearch,
}: SuggestionRowsInput) {
  const t = useTranslations("search");
  const tSaved = useTranslations("saved");
  // A short plus code with a city decodes against the city suggestion.
  const q = query.trim();
  const shortPlusCity = detectShortPlusCodeCity(q);
  const debouncedCity = useDebounce(shortPlusCity?.city ?? "", 400);
  const {
    data: cityRefData,
    isFetching: cityFetching,
    isPlaceholderData: cityPlaceholder,
  } = useAutocomplete(
    suggesting && !nearbyMode && debouncedCity === shortPlusCity?.city ? debouncedCity : "",
    locale,
  );
  const cityReady =
    !shortPlusCity || (debouncedCity === shortPlusCity.city && !cityFetching && !cityPlaceholder);

  // Coordinates and plus codes name one point, shown as a single row.
  let syntheticResult: AutocompleteResult | null = null;
  if (q.length >= 2) {
    let parsed = parseCoordinateInput(q) ?? parseDMSCoordinateInput(q);
    if (!parsed && shortPlusCity && cityReady && cityRefData?.[0]?.coordinates) {
      const lngLat = decodeShortPlusCode(shortPlusCity.code, cityRefData[0].coordinates);
      if (lngLat) parsed = { lngLat, label: `${shortPlusCity.code} ${shortPlusCity.city}` };
    }
    // A full plus code, or a short one without a city, decodes against the map centre.
    if (!parsed) parsed = parsePlusCodeInput(q, mapCenter ?? undefined);
    if (parsed) {
      syntheticResult = {
        id: `coordinate:${coordinateId(parsed.lngLat)}`,
        label: parsed.label,
        coordinates: parsed.lngLat,
        type: "address",
      };
    }
  }

  // Nearby rows and local coordinates never use provider suggestions. Leave
  // city-qualified codes eligible for the ordinary fallback while resolving.
  const localOnly = nearbyMode || (syntheticResult !== null && !shortPlusCity);
  const remoteQuery = localOnly ? "" : query;
  const debouncedQuery = useAdaptiveDebounce(remoteQuery, 150, 50);
  // Drop the previous query key immediately, before the next debounce.
  // All four query functions pass TanStack's abort signal to the transport.
  // Detaching the last observer cancels the request without cancelling a
  // second surface that still needs the same answer.
  const suggestQuery = suggesting && debouncedQuery === remoteQuery ? remoteQuery : "";
  const suggestionBias = useMemo(
    () => (mapCenter ? { proximity: mapCenter, zoom: mapZoom } : null),
    [mapCenter, mapZoom],
  );

  const {
    data: autocompleteData,
    isFetching: autocompleteFetching,
    isPlaceholderData: autocompletePlaceholder,
  } = useAutocomplete(suggestQuery, locale, suggestionBias);
  const catalogQuery = stopSearch ? "" : suggestQuery;
  const { data: presetData } = usePresetSuggest(catalogQuery, locale);
  // A known map country helps rank brands. Never request it just for typing.
  const { data: viewportCountry } = useCountryFromCoordinates(mapCenter, false);
  // Chains only: operators such as police forces or transit authorities are
  // catalogued too, but nobody types their name to find a shop.
  const { data: brandData } = useBrandSuggest(catalogQuery, viewportCountry ?? undefined, {
    kind: "brand",
  });
  const { data: chipTranslations = {} } = useChipTranslations(locale);
  const {
    data: aggregateSearchData,
    isFetching: aggregateSearchFetching,
    isPlaceholderData: aggregateSearchPlaceholder,
  } = useSearchSuggestions(suggestQuery, locale, mapCenter, 8);
  const recentSearches = useRecentSearchStore((s) => s.entries);
  const destinations = useRecentSearchStore((s) => s.destinations);
  const savedPlaces = useCachedSavedPlaces();
  const { data: labeledPlaces } = useLabeledPlaces();

  // Data source categories from integration manifests, offered only while the
  // API lists the source: an unlisted one would answer every search empty.
  // Until the list arrives, or when it cannot be read, every one is offered.
  const registry = useIntegrationRegistry();
  const { data: listedDataSources } = useDataSources();
  const dataSourceCategories = useMemo<DataSourceCategory[]>(() => {
    const listed = listedDataSources && new Set(listedDataSources.sources.map((s) => s.id));
    return registry
      .getWithSearchCategory()
      .filter((i) => listed === undefined || listed.has(i.id))
      .flatMap((i) => {
        const sc = i.frontend?.searchCategory as
          | { id: string; label?: string; iconPath?: string }
          | undefined;
        return sc
          ? [{ id: sc.id, label: sc.label ?? sc.id, iconPath: sc.iconPath, integrationId: i.id }]
          : [];
      });
  }, [registry, listedDataSources]);

  // Built-in POI categories plus the ones integrations register for search.
  const categorySuggestions = useMemo<AutocompleteResult[]>(
    () =>
      matchCategorySuggestions({
        query: q,
        categories: CATEGORY_DEFINITIONS,
        integrationCategories: dataSourceCategories,
        chipTranslations,
        sublabel: t("searchCategory"),
      }),
    [q, t, dataSourceCategories, chipTranslations],
  );
  const brandSuggestions = useMemo(
    () => brandSuggestionRows(brandData?.matches ?? [], t("searchBrand")),
    [brandData, t],
  );
  const presetSuggestions = useMemo(
    () => presetSuggestionRows(presetData?.matches ?? [], t("searchCategory")),
    [presetData, t],
  );
  const saved = useMemo(() => {
    const term = normalizeSearchTerm(q);
    if (!term) return [];
    const labels = (labeledPlaces ?? []).flatMap((lp) =>
      savedSuggestion(
        lp,
        lp.label === "home" || lp.label === "work" ? tSaved(lp.label) : lp.label,
        term,
      ),
    );
    return [
      ...labels,
      ...savedPlaces.flatMap((place) =>
        savedSuggestion(place, place.name || place.address || "", term),
      ),
    ];
  }, [q, labeledPlaces, savedPlaces, tSaved]);

  const rankedSuggestions = useMemo(() => {
    const context = { query: q, proximity: mapCenter ?? undefined, zoom: mapZoom };
    const keys = new Set<string>();
    const matchesLocal = (row: AutocompleteResult) =>
      savedMatchKeys(row.placeId ?? row.id, row.ids).some((key) => keys.has(key));
    const uniqueLocal = (row: AutocompleteResult) => {
      const identity = savedMatchKeys(row.placeId ?? row.id, row.ids);
      const duplicate = identity.some((key) => keys.has(key));
      for (const key of identity) keys.add(key);
      return !duplicate;
    };
    const local = saved
      .filter(uniqueLocal)
      .sort((a, b) => compareSearchSuggestions(a, b, context))
      .slice(0, DEFAULT_AUTOCOMPLETE_ROW_LIMITS.total);
    const term = normalizeSearchTerm(q);
    const recent: AutocompleteResult[] = term
      ? destinations
          .filter((d) => normalizeSearchTerm(d.label).includes(term))
          .map((d) => ({
            ...d,
            type: "recent_search" as const,
          }))
          .filter(uniqueLocal)
      : [];
    const texts = matchRecentSearches(recentSearches, q).filter(
      (row) => !recent.some((d) => normalizeSearchTerm(d.label) === normalizeSearchTerm(row.label)),
    );
    return rankAutocompleteRows(
      {
        saved: local,
        recents: [...recent, ...texts],
        categories: categorySuggestions,
        presets: presetSuggestions,
        brands: brandSuggestions,
        places: [
          ...(aggregateSearchData?.suggestions ?? []),
          ...(q.length >= 2 ? (autocompleteData ?? []) : []),
        ].filter((row) => !matchesLocal(row)),
      },
      context,
    );
  }, [
    q,
    saved,
    destinations,
    recentSearches,
    categorySuggestions,
    presetSuggestions,
    brandSuggestions,
    aggregateSearchData,
    autocompleteData,
    mapCenter,
    mapZoom,
  ]);
  // Otherwise the plain search of the visible area comes last, for a word that
  // names a kind of place rather than one of the rows above.
  const displaySuggestions: AutocompleteResult[] = syntheticResult
    ? [syntheticResult]
    : q.length >= 2 && mapCenter
      ? [
          ...rankedSuggestions,
          { id: "text-search", label: t("searchQueryInArea", { query: q }), type: "text_search" },
        ]
      : rankedSuggestions;

  // Nearby mode lists the chip categories to explore around the place, and a
  // free-text row once something is typed.
  const nearbySuggestions = useMemo<AutocompleteResult[]>(() => {
    if (!nearbyMode) return [];
    const lower = q.toLowerCase();
    const categories = CATEGORY_DEFINITIONS.filter(
      (cat) => cat.showInChipBar && (q === "" || cat.label.toLowerCase().includes(lower)),
    ).map((cat) => ({
      id: `nearby-cat-${cat.id}`,
      label: cat.label,
      type: "category" as const,
      iconPath: cat.iconPath,
      rawCategory: cat.id,
    }));
    if (q === "") return categories;
    return [
      { id: "nearby-freetext", label: t("searchFreeText", { query: q }), type: "poi" as const },
      ...categories,
    ];
  }, [nearbyMode, q, t]);

  const settled =
    suggesting &&
    debouncedQuery === remoteQuery &&
    cityReady &&
    !autocompleteFetching &&
    !autocompletePlaceholder &&
    !aggregateSearchFetching &&
    !aggregateSearchPlaceholder;
  // Only an explicit submission with weak suggestion evidence needs a full
  // forward lookup. Wait for it inside the existing bounded Enter lifetime.
  const decision =
    settled &&
    !stopSearch &&
    !syntheticResult &&
    q.length >= 3 &&
    enterAction(rankedSuggestions, { query: q, proximity: mapCenter ?? undefined, zoom: mapZoom });
  const needsGeocode = decision && decision.kind === "search" && decision.weak;
  const geocodeQuery = submitted && needsGeocode ? query : "";
  const geocode = useGeocoding(geocodeQuery, locale, mapCenter);
  // A highlighted row or a tap must not pick a coordinate from an older query.
  // Local coordinates and fully resolved Plus Codes need no remote suggestion.
  // A stop needs a position: category, brand and AI rows have none to give.
  const rows = nearbyMode
    ? nearbySuggestions
    : stopSearch
      ? displaySuggestions.filter(
          (row) =>
            row.coordinates &&
            (settled ||
              syntheticResult ||
              row.type === "labeled_place" ||
              row.type === "recent_search"),
        )
      : displaySuggestions;

  return {
    rows,
    rankedSuggestions,
    syntheticResult,
    dataSourceCategories,
    /** Whether any place-row request is in flight. */
    fetching: autocompleteFetching || aggregateSearchFetching,
    /** Whether the rows describe the text as typed: debounced and answered, not stand-ins. */
    settled,
    submitReady: settled && (!needsGeocode || (submitted && !geocode.isFetching)),
    geocodeQuery,
    geocodeResults: geocode.data,
  };
}
