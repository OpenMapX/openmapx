"use client";

import type { AutocompleteResult, LngLat } from "@openmapx/core";
import {
  CATEGORY_DEFINITIONS,
  categoryNamed,
  DEFAULT_AUTOCOMPLETE_ROW_LIMITS,
  enterAction,
  findWhere,
  matchCategorySuggestions,
  matchRecentSearches,
  normalizeSearchTerm,
  placeCategoryAnswer,
  rankAutocompleteRows,
  sharesPrefix,
  splitWhatAndWhere,
  useAdaptiveDebounce,
  useChipTranslations,
  useCountryFromCoordinates,
  useDataSources,
  useGeocoding,
  useLabeledPlaces,
  useSearchSuggestions,
} from "@openmapx/core";
import { savedMatchKeys } from "@openmapx/core/place-ids";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { useOfflineSuggestions } from "@/hooks/useOfflineSuggestions";
import { isUnanswered } from "@/lib/navigation/navigationConnectivity";
import { OFFLINE_CATEGORIES } from "@/lib/offlineSearch";
import { useCategoryName, useSearchCategoryName } from "@/lib/useCategoryNames";
import { useNetworkStatus } from "@/lib/useNetworkStatus";
import { useRecentSearchStore } from "@/stores/recentSearchStore";
import { categoryAnswerRow } from "./categoryAnswer";
import { useCachedSavedPlaces } from "./localSuggestions";
import {
  buildLabeledPlaceIndex,
  buildSavedPlaceIndex,
  matchIndexedSavedPlaces,
  selectTopSavedRows,
} from "./savedPlaceIndex";
import { requestOutcome, type SearchOutcome, useSearchShortfall } from "./searchShortfall";
import { useTypedPoint } from "./useTypedPoint";

/** A category an integration's data source answers, offered among the search rows. */
export interface DataSourceCategory {
  id: string;
  label: string;
  /** `label` in the app's language. */
  name: string;
  iconPath?: string;
  integrationId: string;
  /** Map zoom below which the source answers nothing. */
  minZoom?: number;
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
 * brand and place rows ranked together, or a single row for coordinates, plus
 * codes and map links, and the plain search of the visible area last. `settled` tells
 * when they describe the text as typed, so Enter can act on them. Without a
 * connection the place rows come from the areas downloaded to this device.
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
  const categoryName = useCategoryName();
  const searchCategoryName = useSearchCategoryName();
  const { online } = useNetworkStatus();
  const q = query.trim();
  // Coordinates, plus codes and map links name one point, shown as a single row.
  const typedPoint = useTypedPoint({
    text: nearbyMode ? "" : q,
    locale,
    enabled: online && suggesting,
    mapCenter,
  });
  const syntheticResult = typedPoint.row;
  const remoteQuery = nearbyMode || typedPoint.isPoint ? "" : query;
  const debouncedQuery = useAdaptiveDebounce(remoteQuery, 150, 50);
  // Drop the previous key immediately so TanStack cancels unobserved work.
  const suggestQuery = online && suggesting && debouncedQuery === remoteQuery ? remoteQuery : "";
  const { data: viewportCountry } = useCountryFromCoordinates(mapCenter, false);
  const { data: chipTranslations = {} } = useChipTranslations(locale);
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
        const sc = i.frontend?.searchCategory;
        return sc
          ? [
              {
                id: sc.id,
                label: sc.label ?? sc.id,
                name: searchCategoryName(i),
                iconPath: sc.iconPath,
                integrationId: i.id,
                minZoom: listedDataSources?.sources.find((s) => s.id === i.id)?.minZoom,
              },
            ]
          : [];
      });
  }, [registry, listedDataSources, searchCategoryName]);

  // Built-in POI categories plus the ones integrations register for search.
  const builtInCategories = useMemo(
    () => CATEGORY_DEFINITIONS.map((cat) => ({ ...cat, name: categoryName(cat.id) })),
    [categoryName],
  );
  const offlineCategories = useMemo(
    () => OFFLINE_CATEGORIES.map((cat) => ({ ...cat, name: categoryName(cat.id) })),
    [categoryName],
  );

  // "Apotheke in Köln" names a category and a place. The place is looked up on
  // its own, so the row for it is only offered when there is such a place.
  const allCategories = useMemo(
    () => [...dataSourceCategories, ...builtInCategories],
    [dataSourceCategories, builtInCategories],
  );
  const asked = useMemo(
    () =>
      remoteQuery && !stopSearch
        ? splitWhatAndWhere(remoteQuery, (phrase) => categoryNamed(phrase, allCategories))
        : null,
    [remoteQuery, stopSearch, allCategories],
  );
  const {
    data: whereData,
    isError: whereFailed,
    refetch: refetchWhere,
    isFetching: whereFetching,
    isPlaceholderData: wherePlaceholder,
  } = useSearchSuggestions(
    suggestQuery ? (asked?.where ?? "") : "",
    locale,
    mapCenter,
    20,
    mapZoom,
    viewportCountry ?? undefined,
  );
  const {
    data: aggregateSearchData,
    error: aggregateSearchError,
    isError: aggregateSearchFailed,
    isPaused: aggregateSearchPaused,
    refetch: refetchAggregateSearch,
    isFetching: aggregateSearchFetching,
    isPlaceholderData: aggregateSearchPlaceholder,
  } = useSearchSuggestions(
    suggestQuery,
    locale,
    mapCenter,
    20,
    mapZoom,
    viewportCountry ?? undefined,
  );
  // Within one search the server stays out of reach until it answers again: the
  // next letter does not wait for another failed request, and the rows of this
  // device stay when the connection returns. It has not answered when it reached
  // too few of its sources to find anything.
  const [unanswered, setUnanswered] = useState(false);
  const searching = suggesting && remoteQuery !== "";
  const failed = searching && (!online || isUnanswered(aggregateSearchError));
  const answered =
    aggregateSearchData !== undefined &&
    !aggregateSearchPlaceholder &&
    !(aggregateSearchData.partial && aggregateSearchData.suggestions.length === 0);
  if (failed !== unanswered && (failed || answered || !searching)) setUnanswered(failed);
  const serverReachable = online && !unanswered;
  const deviceSearch = useOfflineSuggestions({
    query: searching && !serverReachable ? debouncedQuery : "",
    locale,
    proximity: mapCenter,
    zoom: mapZoom,
  });
  // A server that does not answer leaves everything as it is unless this device can stand in.
  const hasAreas = deviceSearch.status.kind !== "no-areas";
  const offline = !online || (!serverReachable && hasAreas);
  // Without the server the downloaded maps answer the categories they show, and no data source any.
  const categorySuggestions = useMemo<AutocompleteResult[]>(
    () =>
      matchCategorySuggestions({
        query: q,
        categories: offline
          ? hasAreas && !stopSearch
            ? offlineCategories
            : []
          : builtInCategories,
        integrationCategories: offline ? [] : dataSourceCategories,
        chipTranslations,
        sublabel: t("searchCategory"),
      }),
    [
      q,
      t,
      offline,
      hasAreas,
      stopSearch,
      offlineCategories,
      builtInCategories,
      dataSourceCategories,
      chipTranslations,
    ],
  );
  // Until the typing pauses, the rows of this device still answer the text before it.
  const devicePlaces = sharesPrefix(debouncedQuery, remoteQuery)
    ? deviceSearch.suggestions
    : undefined;
  const foundPlaces = offline ? devicePlaces : aggregateSearchData?.suggestions;
  const categoryAnswer = useMemo<AutocompleteResult | null>(() => {
    const category = asked && allCategories.find(({ id }) => id === asked.categoryId);
    // Rows still shown for an earlier text may hold a place that only starts like this one.
    if (!category || wherePlaceholder) return null;
    const row = { query: q, category, sublabel: t("searchCategory") };
    if (asked.where === null)
      return categoryAnswerRow({ ...row, found: null, label: category.name });
    const found = findWhere(
      whereData?.suggestions ?? [],
      { where: asked.where, article: asked.article, explicit: asked.explicit },
      { proximity: mapCenter ?? undefined, zoom: mapZoom },
    );
    if (!found) return null;
    const names = { category: category.name, place: found.row.label };
    const label = t(found.area ? "categoryInPlace" : "categoryNearPlace", names);
    return categoryAnswerRow({ ...row, found, label });
  }, [asked, allCategories, q, t, whereData, wherePlaceholder, mapCenter, mapZoom]);
  const savedPlaceIndex = useMemo(() => buildSavedPlaceIndex(savedPlaces), [savedPlaces]);
  const homeLabel = tSaved("home");
  const workLabel = tSaved("work");
  const labeledPlaceIndex = useMemo(
    () => buildLabeledPlaceIndex(labeledPlaces ?? [], homeLabel, workLabel),
    [labeledPlaces, homeLabel, workLabel],
  );
  const matchedSaved = useMemo(
    () =>
      matchIndexedSavedPlaces(
        labeledPlaceIndex,
        savedPlaceIndex,
        q,
        DEFAULT_AUTOCOMPLETE_ROW_LIMITS.total,
      ),
    [labeledPlaceIndex, savedPlaceIndex, q],
  );
  const localSaved = useMemo(
    () =>
      selectTopSavedRows(
        matchedSaved,
        mapCenter ?? undefined,
        DEFAULT_AUTOCOMPLETE_ROW_LIMITS.total,
      ),
    [matchedSaved, mapCenter],
  );

  const rankedSuggestions = useMemo(() => {
    const context = { query: q, proximity: mapCenter ?? undefined, zoom: mapZoom };
    const recentKeys = new Set<string>();
    const hasLocalKey = (key: string) => recentKeys.has(key) || matchedSaved.hasMatchKey(key);
    const matchesLocal = (row: AutocompleteResult) =>
      savedMatchKeys(row.placeId ?? row.id, row.ids).some(hasLocalKey);
    const uniqueRecent = (row: AutocompleteResult) => {
      const identity = savedMatchKeys(row.placeId ?? row.id, row.ids);
      const duplicate = identity.some(hasLocalKey);
      for (const key of identity) recentKeys.add(key);
      return !duplicate;
    };
    const term = normalizeSearchTerm(q);
    const recent: AutocompleteResult[] = term
      ? destinations
          .filter((d) => normalizeSearchTerm(d.label).includes(term))
          .map((d) => ({
            ...d,
            type: "recent_search" as const,
          }))
          .filter(uniqueRecent)
      : [];
    const texts = matchRecentSearches(recentSearches, q).filter(
      (row) => !recent.some((d) => normalizeSearchTerm(d.label) === normalizeSearchTerm(row.label)),
    );
    const ranked = rankAutocompleteRows(
      {
        saved: localSaved,
        recents: [...recent, ...texts],
        categories: categorySuggestions,
        places: (foundPlaces ?? [])
          .filter((row) => !matchesLocal(row) && (!stopSearch || row.coordinates))
          .map((row) => {
            if (row.type === "category") return { ...row, sublabel: t("searchCategory") };
            if (row.type === "brand" && !row.sublabel)
              return { ...row, sublabel: t("searchBrand") };
            return row;
          }),
      },
      context,
    );
    return categoryAnswer && !offline
      ? placeCategoryAnswer(ranked, categoryAnswer, context, allCategories).slice(
          0,
          DEFAULT_AUTOCOMPLETE_ROW_LIMITS.total,
        )
      : ranked;
  }, [
    q,
    matchedSaved,
    localSaved,
    destinations,
    recentSearches,
    categorySuggestions,
    stopSearch,
    t,
    offline,
    foundPlaces,
    mapCenter,
    mapZoom,
    categoryAnswer,
    allCategories,
  ]);
  // Otherwise the plain search of the visible area comes last, for a word that
  // names a kind of place rather than one of the rows above.
  const displaySuggestions: AutocompleteResult[] = syntheticResult
    ? [syntheticResult]
    : q.length >= 2 && mapCenter && !offline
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
    // The English word finds a category in every language, as in the search box.
    const matches = (name: string) => name.toLowerCase().includes(lower);
    const categories = (offline ? offlineCategories : builtInCategories)
      .filter((cat) => cat.showInChipBar && (matches(cat.name) || matches(cat.label)))
      .map((cat) => ({
        id: `nearby-cat-${cat.id}`,
        label: cat.name,
        type: "category" as const,
        iconPath: cat.iconPath,
        rawCategory: cat.id,
      }));
    // Only the server can search for any text.
    if (q === "" || offline) return categories;
    return [
      { id: "nearby-freetext", label: t("searchFreeText", { query: q }), type: "poi" as const },
      ...categories,
    ];
  }, [nearbyMode, q, t, offline, offlineCategories, builtInCategories]);

  const settled =
    suggesting &&
    debouncedQuery === remoteQuery &&
    (typedPoint.ready || !online) &&
    (offline
      ? !remoteQuery || deviceSearch.settled
      : !aggregateSearchFetching &&
        !aggregateSearchPlaceholder &&
        !whereFetching &&
        !wherePlaceholder);
  // Only an explicit submission with weak suggestion evidence needs a full
  // forward lookup. Wait for it inside the existing bounded Enter lifetime.
  const decision =
    settled &&
    !offline &&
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

  // A list without places can mean that there are none or that nobody could say.
  const outcome = (): SearchOutcome | undefined => {
    if (typedPoint.isPoint) return typedPoint.outcome;
    if (!settled) return undefined;
    const answer = requestOutcome(
      {
        data: aggregateSearchData,
        isError: aggregateSearchFailed,
        isPaused: aggregateSearchPaused,
      },
      rows.some((row) => row.type !== "text_search"),
    );
    if (!aggregateSearchData || categoryAnswer) return answer;
    const placeFound = aggregateSearchData.suggestions.some(
      (row) => row.type !== "category" && row.type !== "brand" && (!stopSearch || row.coordinates),
    );
    const whereUnknown = Boolean(asked?.where) && (whereFailed || whereData?.partial === true);
    return !placeFound && (aggregateSearchData.partial || whereUnknown) ? "incomplete" : answer;
  };
  const shortfall = useSearchShortfall(suggesting && !nearbyMode && !offline ? q : "", outcome());
  const retry = () => {
    if (typedPoint.isPoint) return typedPoint.retry();
    void refetchAggregateSearch();
    if (asked?.where) void refetchWhere();
  };

  return {
    rows,
    /** Why there is no place among the rows, once the server's answer or failure tells. */
    shortfall: shortfall && { kind: shortfall, pending: !settled, retry },
    rankedSuggestions,
    syntheticResult,
    namesPoint: typedPoint.isPoint,
    /** Whose category rows a data source answers. */
    dataSourceCategories: offline ? [] : dataSourceCategories,
    /** What this device can search, while it stands in for the server. */
    offline: offline
      ? {
          status: deviceSearch.status,
          // Whether nothing matches is known once the rows answer the text.
          hasResults: !settled || Boolean(devicePlaces?.length) || categorySuggestions.length > 0,
          // An area that cannot be read ends the search as well, but can have what is missing.
          complete: settled && deviceSearch.status.kind !== "incomplete",
        }
      : undefined,
    /** Whether any place-row request is in flight whose answer the rows wait for. */
    fetching: typedPoint.fetching || (!offline && (aggregateSearchFetching || whereFetching)),
    /** Whether the rows describe the text as typed: debounced and answered, not stand-ins. */
    settled,
    submitReady: settled && (!needsGeocode || (submitted && !geocode.isFetching)),
    geocodeQuery,
    geocodeResults: geocode.data,
  };
}
