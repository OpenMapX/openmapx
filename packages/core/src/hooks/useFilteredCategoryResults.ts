import { useMemo } from "react";
import { presentCategoryOpeningHours } from "../opening-hours/openingHoursClient";
import { applyHoursFilter } from "../places/categoryFilter";
import type { TagPredicate } from "../places/overpassFilter";
import { useCategorySearchStore } from "../stores/categorySearchStore";
import { useOpeningHoursStore } from "../stores/openingHoursStore";
import { useCategorySearch } from "./useCategorySearch";
import { useExploreFilters } from "./useExploreFilters";
import { useFilterSearch } from "./useFilterSearch";
import { useOpeningHoursClock } from "./useOpeningHoursClock";

/**
 * Returns category search results filtered by the active opening-hours filter.
 * Shared between CategoryResultMarkers and CategoryResultsContent so both
 * consume the same filtered list (single source of truth).
 *
 * When an ad-hoc OverpassFilter is active (set via setAdHocFilter), results
 * come from useFilterSearch instead of useCategorySearch. In ad-hoc mode only
 * the opening-hours filter is applied client-side — tag/facet narrowing was
 * already done server-side in the Overpass QL.
 */
export function useFilteredCategoryResults(lang?: string) {
  const activeCategory = useCategorySearchStore((s) => s.activeCategory);
  const searchBbox = useCategorySearchStore((s) => s.searchBbox);
  const adHocFilter = useCategorySearchStore((s) => s.adHocFilter);

  const isAdHoc = adHocFilter !== null;
  const isTransitCategory = activeCategory === "transit";

  const {
    data: categoryResponse,
    isLoading: categoryLoading,
    isError: categoryIsError,
    error: categoryError,
    refetch: refetchCategory,
  } = useCategorySearch(
    isAdHoc || isTransitCategory ? null : activeCategory,
    searchBbox,
    lang,
    "explore",
  );

  const {
    data: filterResponse,
    isLoading: filterLoading,
    isError: filterIsError,
    error: filterError,
    refetch: refetchFilter,
  } = useFilterSearch(isAdHoc ? adHocFilter : null, searchBbox, lang, "explore");

  const openingHoursFilter = useOpeningHoursStore((s) => s.openingHoursFilter);
  const openAtDay = useOpeningHoursStore((s) => s.openAtDay);
  const openAtHour = useOpeningHoursStore((s) => s.openAtHour);
  const now = useOpeningHoursClock();

  const adHocRaw = filterResponse?.results;
  const adHocPartial = filterResponse?.partial ?? false;
  const adHocRelaxed = (filterResponse?.relaxed ?? []) as TagPredicate[];

  const adHocFiltered = useMemo(() => {
    if (!adHocRaw) return adHocRaw;
    const current = presentCategoryOpeningHours(adHocRaw, now);
    return applyHoursFilter(current, openingHoursFilter, openAtDay, openAtHour);
  }, [adHocRaw, openingHoursFilter, openAtDay, openAtHour, now]);

  const categoryRaw = categoryResponse?.results;
  const categoryPartial = categoryResponse?.partial ?? false;
  const categoryFiltered = useExploreFilters(isAdHoc ? undefined : categoryRaw);

  if (isAdHoc) {
    return {
      rawResults: adHocRaw,
      filtered: adHocFiltered,
      isLoading: filterLoading,
      isError: filterIsError,
      error: filterError,
      refetch: refetchFilter,
      partial: adHocPartial,
      truncated: filterResponse?.truncated ?? false,
      total: filterResponse?.total,
      relaxed: adHocRelaxed,
      isTransitCategory: false,
    };
  }

  return {
    rawResults: categoryRaw,
    filtered: categoryFiltered,
    isLoading: categoryLoading,
    isError: categoryIsError,
    error: categoryError,
    refetch: refetchCategory,
    partial: categoryPartial,
    truncated: categoryResponse?.truncated ?? false,
    total: categoryResponse?.total,
    relaxed: [] as TagPredicate[],
    isTransitCategory,
  };
}
