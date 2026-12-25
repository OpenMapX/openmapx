"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { timeZoneAt, tzOffsetLabel, useCurrentWeather } from "@openmapx/core";
import { useMemo, useState } from "react";
import { useInterval } from "@/hooks/useTimers";
import { AttributionStrip } from "@/integration-api/components/AttributionStrip";
import { useWeatherCondition } from "@/integration-api/components/useWeatherCondition";
import { WeatherIcon } from "@/integration-api/components/WeatherIcon";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { useWeatherFormat } from "@/integration-api/runtime/useWeatherFormat";

interface Props {
  lat: number;
  lng: number;
  clearCloseButton?: boolean;
}

/**
 * Compact weather + local-time readout shown in the header of a city place
 * panel (sun icon, "Clear, 14°C", local time). Renders
 * nothing until weather data is available, so it never reserves empty space.
 * The parent header grid places the readings beside the title and the credit
 * across both columns, so provider wording cannot squeeze the title/category.
 */
export function PlaceHeaderWeather({ lat, lng, clearCloseButton = false }: Props) {
  const condition = useWeatherCondition();
  const fmt = useDateTimeFormat();
  const reading = useWeatherFormat();
  const { data } = useCurrentWeather(lat, lng);
  const resolve = useContributorResolver();
  const [now, setNow] = useState(() => new Date());

  // Re-render every minute so the displayed local time stays current.
  useInterval(() => setNow(new Date()), 60_000);

  // Memoize the offline lookup so it isn't recomputed on
  // every render (notably the once-a-minute clock tick).
  const timeZone = useMemo(() => timeZoneAt(lat, lng), [lat, lng]);

  if (!data) return null;

  const { current } = data;
  // Older browsers may not recognize newly introduced IANA zone IDs.
  const localTime =
    timeZone && tzOffsetLabel(now, timeZone) === null
      ? null
      : fmt.time(now, { timeZone: timeZone ?? undefined });

  return (
    <>
      <Box
        sx={{
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-end",
          textAlign: "right",
          minWidth: 0,
          ml: 1,
          // Keep the icon below the header's absolute close button.
          mt: clearCloseButton ? 4 : 0,
        }}
      >
        <WeatherIcon
          code={current.weatherCode}
          isDay={current.isDay}
          time={current.time}
          location={[lng, lat]}
          size={40}
        />
        <Typography variant="body2" sx={{ color: "text.secondary", mt: 0.25 }}>
          {condition(current.weatherCode)}, {reading.temperature(current.temperature)}
        </Typography>
        {localTime !== null && (
          <Typography variant="body2" sx={{ color: "text.secondary", whiteSpace: "nowrap" }}>
            {localTime}
          </Typography>
        )}
      </Box>
      {/* Keep the complete source and branding adjacent, outside the reading column. */}
      <Box
        sx={{
          gridColumn: "1 / -1",
          minWidth: 0,
          display: "flex",
          justifyContent: "flex-end",
          textAlign: "right",
        }}
      >
        <AttributionStrip
          keepVisibleWithContent
          variant="plain"
          attributions={resolve({ contributors: data.contributors, sourceIds: [data.source] })}
        />
      </Box>
    </>
  );
}
