import type { HazardAlert } from "@openmapx/mobility-core/hazards";
import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../api/client";

/**
 * How long alerts are shown after their last successful load. MeteoAlarm's
 * terms allow a redistributor ten minutes behind its site: the provider
 * serves at most 300 s behind, the alert routes cache 60 s, and a view keeps
 * the remaining 240 s.
 */
export const ALERT_DISPLAY_MAX_AGE_MS = 240_000;

/** An alert whose area holds the place it was asked for. */
export type PlaceWeatherAlert = Omit<HazardAlert, "geometry">;

/**
 * The official weather and civil-protection alerts for a place. The caller
 * stops showing them `ALERT_DISPLAY_MAX_AGE_MS` after `dataUpdatedAt`.
 */
export function useWeatherAlertsAt(lat: number, lng: number, lang: string, enabled = true) {
  return useQuery({
    queryKey: ["weather-alerts", "at", lat, lng, lang],
    queryFn: async ({ signal }) => {
      const { alerts } = await apiClient.get<{ alerts: PlaceWeatherAlert[] }>(
        "/api/integrations/overlay-weather-alerts/at",
        { lat: String(lat), lng: String(lng), lang },
        { signal },
      );
      return alerts;
    },
    enabled,
    staleTime: 60_000,
    refetchInterval: 120_000,
    retry: false,
  });
}
