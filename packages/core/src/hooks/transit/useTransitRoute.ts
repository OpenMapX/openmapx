import type { MobilityEnvelope } from "@openmapx/mobility-core/result";
import type { TransitRoute } from "@openmapx/mobility-core/transit";
import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../../api/client";
import { API_ENDPOINTS, transitPath } from "../../api/endpoints";
import { type MobilityEnvelopeQueryResult, wrapMobilityEnvelope } from "./useMobilityEnvelope";

export function useTransitRoute(routeId: string | null): MobilityEnvelopeQueryResult<TransitRoute> {
  const query = useQuery({
    queryKey: ["transit-route", routeId],
    queryFn: ({ signal }) =>
      apiClient.get<MobilityEnvelope<TransitRoute>>(
        transitPath(API_ENDPOINTS.transitRoute, routeId),
        undefined,
        { signal },
      ),
    enabled: routeId !== null,
    staleTime: 300_000,
  });
  return wrapMobilityEnvelope(query);
}
