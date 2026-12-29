import { useMutation } from "@tanstack/react-query";
import { apiClient } from "../api/client";
import {
  directionsQueryParameters,
  type FetchDirectionsParams,
  MAX_ROUTE_REPLY_BYTES,
} from "../api/directions";
import { API_ENDPOINTS } from "../api/endpoints";
import type { DirectionsResult, TravelMode } from "../types/routing";
import type { MutationHookOptions } from "./mutationErrorDisplay";

type OptimizeRouteParams = Omit<FetchDirectionsParams, "heading"> & { mode: TravelMode };

export function useOptimizeRoute(options: MutationHookOptions = {}) {
  return useMutation({
    ...options,
    mutationFn: (params: OptimizeRouteParams) =>
      apiClient.get<DirectionsResult>(
        API_ENDPOINTS.directionsOptimize,
        directionsQueryParameters(params),
        { maxBytes: MAX_ROUTE_REPLY_BYTES },
      ),
  });
}
