import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../api/client";
import type { WeatherForecast } from "../types/weather";

/** The next 24 hours and 7 days at a place. */
export function useWeatherForecast(lat: number, lng: number) {
  return useQuery({
    queryKey: ["weather", "forecast", lat, lng],
    queryFn: ({ signal }) =>
      apiClient.get<WeatherForecast>(
        "/api/integrations/weather/forecast",
        { lat: String(lat), lng: String(lng), hours: "24", days: "7" },
        { signal },
      ),
    staleTime: 10 * 60 * 1000,
    refetchInterval: 30 * 60 * 1000,
  });
}
