import type { MobilityEnvelope } from "@openmapx/mobility-core/result";
import type { Facility } from "@openmapx/mobility-core/transit";
import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../../api/client";
import { API_ENDPOINTS, transitPath } from "../../api/endpoints";
import { type MobilityEnvelopeQueryResult, wrapMobilityEnvelope } from "./useMobilityEnvelope";

export function useStopFacilities(stopId: string | null): MobilityEnvelopeQueryResult<Facility[]> {
  const query = useQuery({
    queryKey: ["stop-facilities", stopId],
    queryFn: ({ signal }) =>
      apiClient.get<MobilityEnvelope<Facility[]>>(
        transitPath(API_ENDPOINTS.transitFacilities, stopId),
        undefined,
        { signal },
      ),
    enabled: stopId !== null,
    staleTime: 300_000,
  });
  return wrapMobilityEnvelope(query);
}
