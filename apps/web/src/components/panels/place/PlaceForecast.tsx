"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { localDateInZone, timeZoneAt, tzOffsetLabel, type WeatherForecast } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { useWeatherCondition } from "@/integration-api/components/useWeatherCondition";
import { WeatherIcon } from "@/integration-api/components/WeatherIcon";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { useWeatherFormat } from "@/integration-api/runtime/useWeatherFormat";
import { useNow } from "@/lib/useNow";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";

interface Props {
  lat: number;
  lng: number;
  forecast: WeatherForecast;
}

/** The coming hours as a strip and the coming days as rows, in the place's own time. */
export function PlaceForecast({ lat, lng, forecast }: Props) {
  const t = useTranslations("weather");
  const locale = useLocale();
  const condition = useWeatherCondition();
  const reading = useWeatherFormat();
  const fmt = useDateTimeFormat();
  const now = useNow(60_000);
  const lookedUpZone = useMemo(() => timeZoneAt(lat, lng), [lat, lng]);
  // The provider's days follow its own zone. An older browser may not know a new zone.
  const timeZone = [forecast.daily.points[0]?.timeZone, lookedUpZone].find(
    (zone): zone is string => !!zone && tzOffsetLabel(new Date(now), zone) !== null,
  );
  const today = timeZone && localDateInZone(new Date(now), timeZone);

  const hours = timeZone ? forecast.hourly.points.filter(({ time }) => Date.parse(time) > now) : [];
  const days = forecast.daily.points.filter(({ date }) => !today || date >= today);
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
  const hidden = (text: string) => (
    <Box component="span" sx={VISUALLY_HIDDEN}>
      {text}
    </Box>
  );

  return (
    <>
      {hours.length > 0 && (
        <Box
          component="ul"
          aria-label={t("nextHours")}
          tabIndex={0}
          sx={{
            display: "flex",
            listStyle: "none",
            m: 0,
            p: 0,
            pb: 0.5,
            overflowX: "auto",
            scrollbarWidth: "thin",
          }}
        >
          {hours.map((hour) => (
            <Box
              key={hour.time}
              component="li"
              sx={{
                position: "relative",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                flex: "0 0 68px",
              }}
            >
              <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "nowrap" }}>
                {fmt.time(hour.time, { timeZone })}
              </Typography>
              <WeatherIcon
                code={hour.weatherCode}
                time={hour.time}
                location={[lng, lat]}
                size={32}
              />
              {hidden(condition(hour.weatherCode))}
              <Typography variant="body2">{reading.shortTemperature(hour.temperature)}</Typography>
              {hour.precipitationProbability != null && (
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {hidden(`${t("precipitationProbability")}: `)}
                  {reading.percent(hour.precipitationProbability)}
                </Typography>
              )}
            </Box>
          ))}
        </Box>
      )}
      {days.length > 0 && (
        <Box component="ul" aria-label={t("nextDays")} sx={{ listStyle: "none", m: 0, p: 0 }}>
          {days.map((day) => (
            <Typography
              key={day.date}
              component="li"
              variant="body2"
              sx={{
                position: "relative",
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) auto 28px 40px 40px",
                alignItems: "center",
                columnGap: 1,
                minHeight: 36,
              }}
            >
              <span>{day.date === today ? t("today") : weekday.format(new Date(day.date))}</span>
              <Box component="span" sx={{ color: "text.secondary" }}>
                {day.precipitationSum != null && (
                  <>
                    {hidden(`${t("precipitation")}: `)}
                    {reading.precipitation(day.precipitationSum)}
                  </>
                )}
              </Box>
              <span>
                <WeatherIcon code={day.weatherCode} isDay time={day.date} size={28} />
                {hidden(condition(day.weatherCode))}
              </span>
              <Box component="span" sx={{ textAlign: "right" }}>
                {hidden(`${t("high")}: `)}
                {reading.shortTemperature(day.temperatureMax)}
              </Box>
              <Box component="span" sx={{ textAlign: "right", color: "text.secondary" }}>
                {hidden(`${t("low")}: `)}
                {reading.shortTemperature(day.temperatureMin)}
              </Box>
            </Typography>
          ))}
        </Box>
      )}
    </>
  );
}
