import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { apiClient } from "../api/client";
import { API_ENDPOINTS } from "../api/endpoints";
import { MAP_QUERY_POLICY } from "../api/queryPolicy";
import { detectDominantCategory } from "../places/categoryFacets";
import { useCategorySearchStore } from "../stores/categorySearchStore";
import type { CategorySearchResponse } from "../types/category";
import { poiRefreshInterval, textSearchPolicy } from "./useCategorySearch";
import { useExploreFilters } from "./useExploreFilters";

/**
 * Free-text POI search scoped to the active `searchBbox`. Mirrors
 * `useFilteredCategoryResults`: returns the raw Overpass results plus the
 * hours/facet-filtered list, and infers the dominant category so the filter
 * bar can show the right facets. Only fetches in text mode.
 */
export function useTextSearchResults(lang?: string) {
  const mode = useCategorySearchStore((s) => s.mode);
  const textQuery = useCategorySearchStore((s) => s.textQuery);
  const anchored = useCategorySearchStore((s) => s.anchor !== null);
  const searchBbox = useCategorySearchStore((s) => s.searchBbox);

  const enabled = mode === "text" && textQuery.trim().length >= 2 && searchBbox !== null;

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["text-search", textQuery, searchBbox, lang],
    queryFn: ({ signal }) => {
      const bbox = searchBbox;
      if (!bbox) return { results: [], partial: false } satisfies CategorySearchResponse;
      return apiClient.get<CategorySearchResponse>(
        API_ENDPOINTS.textSearch,
        {
          q: textQuery,
          south: String(bbox.south),
          west: String(bbox.west),
          north: String(bbox.north),
          east: String(bbox.east),
          ...(lang && { lang }),
        },
        textSearchPolicy.request(signal),
      );
    },
    enabled,
    staleTime: 30_000,
    retry: textSearchPolicy.retry,
    // A nearby search stays fixed to its anchor even when the map moves.
    refetchInterval: anchored ? 60_000 : poiRefreshInterval,
    gcTime: MAP_QUERY_POLICY.gcTime,
  });

  const rawResults = data?.results;
  const partial = data?.partial ?? false;
  const dominantCategory = useMemo(
    () => (rawResults ? detectDominantCategory(rawResults) : null),
    [rawResults],
  );
  const filtered = useExploreFilters(rawResults);

  return {
    rawResults,
    filtered,
    isLoading,
    isError,
    error,
    refetch,
    partial,
    truncated: data?.truncated ?? false,
    total: data?.total,
    dominantCategory,
  };
}
