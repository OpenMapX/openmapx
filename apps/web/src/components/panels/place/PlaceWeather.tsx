"use client";

import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import { useCurrentWeather } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { QueryState } from "@/components/ui/QueryState";
import { useWindDirection } from "@/components/weather/useWindDirection";
import { AttributionStrip } from "@/integration-api/components/AttributionStrip";
import { useWeatherCondition } from "@/integration-api/components/useWeatherCondition";
import { WeatherIcon } from "@/integration-api/components/WeatherIcon";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";

interface Props {
  lat: number;
  lng: number;
}

export function PlaceWeather({ lat, lng }: Props) {
  const condition = useWeatherCondition();
  const windDirection = useWindDirection();
  const t = useTranslations("weather");
  const query = useCurrentWeather(lat, lng);
  const resolve = useContributorResolver();

  return (
    <QueryState
      query={query}
      errorMessage={t("noData")}
      loading={
        <Box sx={{ py: 1 }}>
          <Skeleton variant="text" width="70%" />
          <Skeleton variant="text" width="50%" />
        </Box>
      }
    >
      {(data) => {
        if (!data) return <Typography variant="body2">{t("noData")}</Typography>;

        const { current } = data;
        const direction = windDirection(current.windDirection);

        return (
          <Box sx={{ py: 1 }}>
            <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
              <WeatherIcon
                code={current.weatherCode}
                isDay={current.isDay}
                time={current.time}
                location={[lng, lat]}
                size={28}
              />
              <Typography component="p" variant="h6">
                {Math.round(current.temperature)}°C
              </Typography>
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {condition(current.weatherCode)}
              </Typography>
            </Box>
            <Box sx={{ display: "flex", gap: 2, mt: 0.5 }}>
              {current.feelsLike != null && (
                <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                  {t("feelsLike")} {Math.round(current.feelsLike)}°C
                </Typography>
              )}
              {current.windSpeed != null && (
                <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                  {t("windSpeed")}: {Math.round(current.windSpeed)} km/h
                  {direction && ` ${direction}`}
                </Typography>
              )}
            </Box>
            <Box sx={{ display: "flex", gap: 2 }}>
              {current.humidity != null && (
                <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                  {t("humidity")}: {current.humidity}%
                </Typography>
              )}
              {current.pressure != null && (
                <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                  {t("pressure")}: {current.pressure} hPa
                </Typography>
              )}
            </Box>
            {/* Weather providers can require a source link directly beside their readings. */}
            <AttributionStrip
              keepVisibleWithContent
              variant="plain"
              attributions={resolve({ contributors: data.contributors, sourceIds: [data.source] })}
            />
          </Box>
        );
      }}
    </QueryState>
  );
}
