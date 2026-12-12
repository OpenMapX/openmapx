import type { MobilityEnvelope } from "@openmapx/mobility-core/result";
import type { ServiceAlert } from "@openmapx/mobility-core/transit";
import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../../api/client";
import { API_ENDPOINTS, transitPath } from "../../api/endpoints";
import { type MobilityEnvelopeQueryResult, wrapMobilityEnvelope } from "./useMobilityEnvelope";

export function useRouteAlerts(
  routeId: string | null,
): MobilityEnvelopeQueryResult<ServiceAlert[]> {
  const query = useQuery({
    queryKey: ["route-alerts", routeId],
    queryFn: ({ signal }) =>
      apiClient.get<MobilityEnvelope<ServiceAlert[]>>(
        transitPath(API_ENDPOINTS.transitRouteAlerts, routeId),
        undefined,
        { signal },
      ),
    enabled: routeId !== null && routeId !== "",
    staleTime: 60_000,
  });
  return wrapMobilityEnvelope(query);
}
