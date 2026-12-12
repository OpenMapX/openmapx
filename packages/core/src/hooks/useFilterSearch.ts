import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../api/client";
import { API_ENDPOINTS } from "../api/endpoints";
import { MAP_QUERY_POLICY } from "../api/queryPolicy";
import { normalizeFilter, type OverpassFilter, type TagPredicate } from "../places/overpassFilter";
import type { CategorySearchResponse } from "../types/category";
import type { BoundingBox } from "../types/geometry";
import { categorySearchPolicy, poiRefreshInterval } from "./useCategorySearch";

/**
 * Key, request and retry rule of one chain/filter search over one box, shared
 * by {@link useFilterSearch} and callers that search several boxes at once.
 */
export function filterSearchQueryOptions(filter: OverpassFilter, bbox: BoundingBox, lang?: string) {
  return {
    queryKey: ["filter-search", JSON.stringify(normalizeFilter(filter)), bbox, lang] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      apiClient.post<CategorySearchResponse & { relaxed?: TagPredicate[] }>(
        API_ENDPOINTS.poiFilter,
        {
          filter,
          south: bbox.south,
          west: bbox.west,
          north: bbox.north,
          east: bbox.east,
          ...(lang && { lang }),
        },
        categorySearchPolicy.request(signal),
      ),
    gcTime: MAP_QUERY_POLICY.gcTime,
    retry: categorySearchPolicy.retry,
  };
}

/** Never requested: the query stays disabled until a real box is known. */
const DISABLED_BBOX: BoundingBox = { south: 0, west: 0, north: 0, east: 0 };
const NO_FILTER: OverpassFilter = { selectors: [] };

export function useFilterSearch(
  filter: OverpassFilter | null,
  bbox: BoundingBox | null,
  lang?: string,
  surface: "explore" | "background" = "background",
) {
  return useQuery({
    ...filterSearchQueryOptions(filter ?? NO_FILTER, bbox ?? DISABLED_BBOX, lang),
    queryKey: [
      "filter-search",
      filter !== null ? JSON.stringify(normalizeFilter(filter)) : null,
      bbox,
      lang,
    ],
    enabled: filter !== null && filter.selectors.length > 0 && bbox !== null,
    staleTime: 30_000,
    // Background consumers such as navigation have no smaller-area action.
    refetchInterval: surface === "explore" ? poiRefreshInterval : 60_000,
  });
}
