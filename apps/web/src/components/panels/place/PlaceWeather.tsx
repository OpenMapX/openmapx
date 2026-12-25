"use client";

import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import { useCurrentWeather, useWeatherForecast } from "@openmapx/core";
import { snapshotContributors } from "@openmapx/integration-framework";
import { useTranslations } from "next-intl";
import { QueryState } from "@/components/ui/QueryState";
import { useWindDirection } from "@/components/weather/useWindDirection";
import { AttributionStrip } from "@/integration-api/components/AttributionStrip";
import { useWeatherCondition } from "@/integration-api/components/useWeatherCondition";
import { WeatherIcon } from "@/integration-api/components/WeatherIcon";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { useWeatherFormat } from "@/integration-api/runtime/useWeatherFormat";
import { PlaceForecast } from "./PlaceForecast";

interface Props {
  lat: number;
  lng: number;
}

export function PlaceWeather({ lat, lng }: Props) {
  const condition = useWeatherCondition();
  const windDirection = useWindDirection();
  const reading = useWeatherFormat();
  const t = useTranslations("weather");
  const query = useCurrentWeather(lat, lng);
  const forecast = useWeatherForecast(lat, lng);
  const resolve = useContributorResolver();
  const nothingLoaded = query.isError && forecast.isError && !query.data && !forecast.data;
  const retryFailed = () => {
    if (query.isError) void query.refetch();
    if (forecast.isError) void forecast.refetch();
  };

  const attributions = snapshotContributors(
    ...[query.data, forecast.data?.hourly, forecast.data?.daily].map((answer) =>
      answer?.source
        ? resolve({ contributors: answer.contributors, sourceIds: [answer.source] })
        : [],
    ),
  );

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 1, py: 1 }}>
      <QueryState
        query={{ ...query, refetch: retryFailed }}
        errorMessage={forecast.data ? t("currentUnavailable") : t("noData")}
        loading={
          <Box>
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
            <Box>
              <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                <WeatherIcon
                  code={current.weatherCode}
                  isDay={current.isDay}
                  time={current.time}
                  location={[lng, lat]}
                  size={28}
                />
                <Typography component="p" variant="h6">
                  {reading.temperature(current.temperature)}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {condition(current.weatherCode)}
                </Typography>
              </Box>
              <Box sx={{ display: "flex", gap: 2, mt: 0.5 }}>
                {current.feelsLike != null && (
                  <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                    {t("feelsLike")} {reading.temperature(current.feelsLike)}
                  </Typography>
                )}
                {current.windSpeed != null && (
                  <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                    {t("windSpeed")}: {reading.windSpeed(current.windSpeed)}
                    {direction && ` ${direction}`}
                  </Typography>
                )}
              </Box>
              <Box sx={{ display: "flex", gap: 2 }}>
                {current.humidity != null && (
                  <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                    {t("humidity")}: {reading.percent(current.humidity)}
                  </Typography>
                )}
                {current.pressure != null && (
                  <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
                    {t("pressure")}: {reading.pressure(current.pressure)}
                  </Typography>
                )}
              </Box>
            </Box>
          );
        }}
      </QueryState>
      {/* One notice, which retries both, is enough when neither answered. */}
      {!nothingLoaded && (
        <QueryState
          query={forecast}
          errorMessage={t("forecastUnavailable")}
          loading={<Skeleton variant="rounded" height={88} />}
        >
          {(data) => <PlaceForecast lat={lat} lng={lng} forecast={data} />}
        </QueryState>
      )}
      {/* Weather providers can require a source link directly beside their readings. */}
      <AttributionStrip keepVisibleWithContent variant="plain" attributions={attributions} />
    </Box>
  );
}
