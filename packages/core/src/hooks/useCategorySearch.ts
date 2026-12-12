import { useQuery } from "@tanstack/react-query";
import {
  ApiRequestAbortedError,
  apiClient,
  isApiClientError,
  isApiRequestAbortedError,
} from "../api/client";
import { API_ENDPOINTS } from "../api/endpoints";
import { MAP_QUERY_POLICY } from "../api/queryPolicy";
import type { CategoryId, CategorySearchResponse } from "../types/category";
import type { BoundingBox } from "../types/geometry";

// A caller timeout cancels the last waiter's acquisition. Allow the
// Overpass primary and mirror (35s each) plus 5s for the API round trip.
// Bound the entire search including ordinary retries and backoff.
const POI_TIMEOUT_MS = 75_000;
function poiPolicy(retries: number) {
  // TanStack reuses the fetch signal across retries and replaces it on
  // refetch. No query keys or completed requests are retained here.
  const deadlines = new WeakMap<AbortSignal, number>();
  return {
    request(signal: AbortSignal) {
      const now = performance.now();
      const deadline = deadlines.get(signal) ?? now + POI_TIMEOUT_MS;
      deadlines.set(signal, deadline);
      const remaining = Math.ceil(deadline - now);
      if (remaining <= 0) throw new ApiRequestAbortedError("timeout");
      return { signal, timeoutMs: remaining };
    },
    retry: (count: number, error: unknown) =>
      count < retries && !isApiRequestAbortedError(error) && !isAreaTooLarge(error),
  };
}
export const categorySearchPolicy = poiPolicy(2);
export const textSearchPolicy = poiPolicy(1);

/**
 * Key, request and retry rule of one category search over one box. Shared by
 * {@link useCategorySearch} and callers that search several boxes at once, so
 * the same area is cached once whichever surface asked for it.
 */
export function categorySearchQueryOptions(category: string, bbox: BoundingBox, lang?: string) {
  return {
    queryKey: ["category-search", category, bbox, lang] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      apiClient.get<CategorySearchResponse>(
        API_ENDPOINTS.categorySearch,
        {
          category,
          south: String(bbox.south),
          west: String(bbox.west),
          north: String(bbox.north),
          east: String(bbox.east),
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

export function useCategorySearch(
  category: CategoryId | null,
  bbox: BoundingBox | null,
  lang?: string,
  surface: "explore" | "background" = "background",
) {
  return useQuery({
    ...categorySearchQueryOptions(category as string, bbox ?? DISABLED_BBOX, lang),
    queryKey: ["category-search", category, bbox, lang],
    enabled: category !== null && bbox !== null,
    staleTime: 30_000,
    // Background consumers such as navigation have no smaller-area action.
    refetchInterval: surface === "explore" ? poiRefreshInterval : 60_000,
  });
}

/** A timeout can reject a formerly viable area. Keep refreshing displayed results. */
export function poiRefreshInterval({ state }: { state: { data: unknown; error: unknown } }) {
  return state.data === undefined && isAreaTooLarge(state.error) ? false : 60_000;
}

export function isAreaTooLarge(error: unknown): boolean {
  if (isApiClientError(error)) {
    const payload = error.payload;
    return (
      typeof payload === "object" &&
      payload !== null &&
      (payload as { code?: unknown }).code === "AREA_TOO_LARGE"
    );
  }
  return false;
}
