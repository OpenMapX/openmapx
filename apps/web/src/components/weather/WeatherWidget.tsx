"use client";

import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import { useTheme } from "@mui/material/styles";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import { compassPoint, parseAttributionHtml } from "@openmapx/core";
import { CHIP_ROW_END } from "@/components/search/floatingChipSx";
import { AttributionStrip } from "@/integration-api/components/AttributionStrip";
import { useWeatherCondition } from "@/integration-api/components/useWeatherCondition";
import { WeatherIcon } from "@/integration-api/components/WeatherIcon";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { SEARCH_BAR_INSET, topInset } from "@/lib/layout";
import { useMapCenterWeather } from "./useMapCenterWeather";

export function WeatherWidget() {
  const condition = useWeatherCondition();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
  // Disabled on mobile, so nothing is fetched there.
  const { data, zoom } = useMapCenterWeather({ enabled: !isMobile });

  const resolve = useContributorResolver();
  if (isMobile || !data || zoom < 8) return null;

  const weatherAttributions = resolve({
    contributors: data.contributors,
    sourceIds: [data.source],
  });
  const attrText = weatherAttributions
    .map((attr) => parseAttributionHtml(attr.attributionText ?? attr.name).text)
    .join(" · ");

  const { current } = data;
  const readings: string[] = [];
  if (current.humidity != null) readings.push(`H:${current.humidity}%`);
  if (current.windSpeed != null) {
    readings.push(`W:${Math.round(current.windSpeed)}km/h`);
    const direction =
      current.windDirection == null ? undefined : compassPoint(current.windDirection);
    if (direction) readings.push(direction);
  }

  return (
    <Box
      sx={{
        position: "absolute",
        top: {
          xs: topInset(SEARCH_BAR_INSET, CHIP_ROW_END.xs + 8),
          sm: topInset(SEARCH_BAR_INSET, 62),
        },
        left: "calc(12px + var(--omx-safe-left))",
        zIndex: 9,
        width: { xs: "calc(100% - 110px)", sm: "auto" },
      }}
    >
      <Paper
        elevation={1}
        sx={{
          width: { xs: "100%", sm: 376 },
          px: 2,
          py: 0.75,
          borderRadius: "20px",
          bgcolor: "background.paper",
          cursor: "default",
          userSelect: "none",
          transition: "opacity 0.3s",
        }}
      >
        <Tooltip title={attrText} placement="bottom-start">
          <Box sx={{ display: "flex", alignItems: "center", gap: 0.75 }}>
            <WeatherIcon
              code={current.weatherCode}
              isDay={current.isDay}
              time={current.time}
              location={data.location}
              size={20}
            />
            <Typography sx={{ fontWeight: 600, fontSize: 14, lineHeight: 1 }}>
              {Math.round(current.temperature)}°C
            </Typography>
            <Typography
              sx={{
                fontSize: 13,
                color: "text.secondary",
                lineHeight: 1,
                display: { xs: "none", sm: "inline" },
                flex: 1,
                minWidth: 0,
              }}
            >
              {condition(current.weatherCode)}
            </Typography>
            <Typography
              sx={{
                fontSize: 12,
                color: "text.secondary",
                lineHeight: 1,
                display: { xs: "none", sm: "inline" },
                ml: "auto",
                textAlign: "right",
                whiteSpace: "nowrap",
              }}
            >
              {readings.join(" ")}
            </Typography>
          </Box>
        </Tooltip>
        <AttributionStrip
          keepVisibleWithContent
          variant="plain"
          attributions={weatherAttributions}
        />
      </Paper>
    </Box>
  );
}
