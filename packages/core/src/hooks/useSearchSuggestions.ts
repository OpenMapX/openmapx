import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../api/client";
import { API_ENDPOINTS } from "../api/endpoints";
import { apiQueryRequestOptions, RAPID_QUERY_POLICY } from "../api/queryPolicy";
import { isUppercaseAcronymIntent, normalizeSearchTerm } from "../search/searchSuggestion";
import type { LngLat } from "../types/geometry";
import type { SearchSuggestionsResponse } from "../types/searchSuggestion";
import { usePrefixPlaceholder } from "./usePrefixPlaceholder";

export function useSearchSuggestions(
  query: string,
  lang: string,
  proximity: LngLat | null | undefined,
  limit = 8,
  zoom?: number,
  country?: string,
) {
  const normalizedQuery = normalizeSearchTerm(query);
  const searchableLength = normalizedQuery.replace(/[^\p{L}\p{N}]/gu, "").length;
  const lng = proximity?.[0].toFixed(2);
  const lat = proximity?.[1].toFixed(2);
  const level =
    proximity && zoom !== undefined && Number.isFinite(zoom) ? Math.floor(zoom) : undefined;
  const text = query.trim().toLowerCase().replace(/\s+/gu, " ");
  const hints = [isUppercaseAcronymIntent(query), lang, lng, lat, level, country, limit];
  const placeholder = usePrefixPlaceholder<SearchSuggestionsResponse>(
    "search-suggestions",
    text,
    ...hints,
  );

  return useQuery<SearchSuggestionsResponse>({
    queryKey: ["search-suggestions", text, ...hints],
    queryFn: ({ signal }) =>
      apiClient.get<SearchSuggestionsResponse>(
        API_ENDPOINTS.searchSuggestions,
        {
          q: query.trim(),
          lang,
          ...(lng && lat && { lng, lat }),
          ...(level !== undefined && { zoom: String(level) }),
          ...(country && { country }),
          limit: String(limit),
        },
        apiQueryRequestOptions(signal, RAPID_QUERY_POLICY),
      ),
    enabled: searchableLength >= 2,
    staleTime: (result) => (result.state.data?.partial ? 0 : 5 * 60_000),
    gcTime: RAPID_QUERY_POLICY.gcTime,
    placeholderData: searchableLength >= 2 ? placeholder : undefined,
  });
}
