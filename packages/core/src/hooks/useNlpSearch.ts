import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../api/client";
import { API_ENDPOINTS } from "../api/endpoints";
import { apiQueryRequestOptions, RAPID_QUERY_POLICY } from "../api/queryPolicy";
import type { BoundingBox } from "../types/geometry";
import type { SearchIntent } from "../types/search";

export interface NlpParseResponse {
  intent: SearchIntent;
  resolvedBbox: BoundingBox;
  provider: string;
  providerLabel: string;
  /** False when the words were looked up rather than read by a language model. */
  ai: boolean;
  cloud: boolean;
  cloudAvailable: boolean;
  cloudConsentRequired: boolean;
  cloudProviderLabels: string[];
  cached: boolean;
}

/**
 * Explicit cloud authorization carried with every parse request.
 * Missing/unknown values are treated as "deny" by the server.
 */
export type NlpCloudAccess = "deny" | "consented" | "defer-to-server";

export function useNlpSearch(
  query: string,
  mapCenter: [number, number] | null,
  mapBbox: BoundingBox | null,
  enabled: boolean,
  lang?: string,
  requestedAccess: NlpCloudAccess = "deny",
  cloudScope?: string,
) {
  const cloudAccess = cloudScope ? requestedAccess : "deny";
  const centerKey = mapCenter ? `${mapCenter[0].toFixed(2)},${mapCenter[1].toFixed(2)}` : null;

  const boundsKey = mapBbox
    ? ([mapBbox.south, mapBbox.west, mapBbox.north, mapBbox.east] as const)
    : null;

  return useQuery<NlpParseResponse>({
    queryKey: ["nlp-search", query, lang, centerKey, boundsKey, cloudAccess, cloudScope],
    queryFn: ({ signal }) =>
      apiClient.post<NlpParseResponse>(
        API_ENDPOINTS.nlpParse,
        { query, mapCenter, mapBbox, lang, cloudAccess, cloudScope },
        apiQueryRequestOptions(signal, RAPID_QUERY_POLICY),
      ),
    enabled: enabled && query.trim().length >= 4 && !!mapCenter && !!mapBbox,
    staleTime: 60_000,
    gcTime: RAPID_QUERY_POLICY.gcTime,
  });
}
