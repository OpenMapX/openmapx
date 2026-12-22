import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../api/client";
import {
  MARINE_REVISION,
  type MarineWeatherResponse,
  parseMarineWeather,
} from "../utils/marineWeather";

export type {
  DouglasSeaState,
  MarineCurrent,
  MarineHourlyPoint,
  MarineWeatherResponse,
} from "../utils/marineWeather";

/** Inland points return 204. Unverifiable older responses are not reusable negative results. */
export function useMarineWeather(lat: number | null, lng: number | null, enabled = true) {
  return useQuery<MarineWeatherResponse | null>({
    queryKey: ["marine-weather", MARINE_REVISION, lat, lng],
    queryFn: async ({ signal }) => {
      const body = await apiClient.getOptional<unknown>(
        "/api/integrations/knowledge-marine-weather/marine",
        { lat: String(lat), lng: String(lng), marineRevision: MARINE_REVISION },
        { signal },
      );
      if (body === null) return null;
      const data = parseMarineWeather(body);
      if (!data || data.location.lat !== lat || data.location.lng !== lng)
        throw new Error("Unverified marine forecast");
      return data;
    },
    enabled: enabled && lat != null && lng != null,
    staleTime: 30 * 60 * 1000,
    refetchInterval: 60 * 60 * 1000,
    retry: false,
  });
}
