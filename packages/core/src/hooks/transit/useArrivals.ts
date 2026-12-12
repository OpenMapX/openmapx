import type { MobilityEnvelope } from "@openmapx/mobility-core/result";
import type { Departure } from "@openmapx/mobility-core/transit";
import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../../api/client";
import { API_ENDPOINTS, transitPath } from "../../api/endpoints";
import { type MobilityEnvelopeQueryResult, wrapMobilityEnvelope } from "./useMobilityEnvelope";

export function useArrivals(
  stopId: string | null,
  minutes = 60,
): MobilityEnvelopeQueryResult<Departure[]> {
  const query = useQuery({
    queryKey: ["arrivals", stopId, minutes],
    queryFn: ({ signal }) =>
      apiClient.get<MobilityEnvelope<Departure[]>>(
        transitPath(API_ENDPOINTS.transitArrivals, stopId),
        {
          minutes: String(minutes),
        },
        { signal },
      ),
    enabled: stopId !== null,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  return wrapMobilityEnvelope(query);
}
