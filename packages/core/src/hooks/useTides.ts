import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../api/client";
import { API_ENDPOINTS } from "../api/endpoints";
import type { TidesResponse } from "../types/tides";

/**
 * Tides or water levels at the station nearest to a place, from whichever
 * enabled integration knows it best. `null` when no station is in reach: the
 * calling component hides itself then.
 */
export function useTides(lat: number | null, lng: number | null, enabled = true) {
  return useQuery<TidesResponse | null>({
    queryKey: ["tides", lat, lng],
    queryFn: ({ signal }) =>
      apiClient
        .getOptional<TidesResponse>(
          API_ENDPOINTS.tides,
          { lat: String(lat), lng: String(lng) },
          { signal },
        )
        .catch((error: unknown) => {
          signal.throwIfAborted();
          // Without an answer the section stays hidden, as it does without a station.
          if (error instanceof Error) return null;
          throw error;
        }),
    enabled: enabled && lat != null && lng != null,
    staleTime: 60 * 60 * 1000,
    refetchInterval: 6 * 60 * 60 * 1000,
    retry: false,
  });
}
