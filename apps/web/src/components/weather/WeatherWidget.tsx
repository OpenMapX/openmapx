"use client";

import AirIcon from "@mui/icons-material/Air";
import WaterDropOutlinedIcon from "@mui/icons-material/WaterDropOutlined";
import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import { useTheme } from "@mui/material/styles";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import { parseAttributionHtml, useSettingsStore } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { CHIP_ROW_END } from "@/components/search/floatingChipSx";
import { AttributionStrip } from "@/integration-api/components/AttributionStrip";
import { useWeatherCondition } from "@/integration-api/components/useWeatherCondition";
import { WeatherIcon } from "@/integration-api/components/WeatherIcon";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { ICON_SIZE, RADIUS, transitionFor } from "@/integration-api/runtime/theme";
import { SEARCH_BAR_INSET, topInset } from "@/lib/layout";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";
import { useMapCenterWeather } from "./useMapCenterWeather";
import { useWindDirection } from "./useWindDirection";

/** One reading: the icon says what it is to the eye, the label to a screen reader. */
function Reading({
  icon,
  label,
  children,
}: {
  icon: ReactNode;
  label: string;
  children: ReactNode;
}) {
  return (
    <Box
      component="span"
      sx={{
        display: "inline-flex",
        alignItems: "center",
        gap: 0.25,
        "& svg": { fontSize: ICON_SIZE.inline },
      }}
    >
      {icon}
      <Box component="span" sx={VISUALLY_HIDDEN}>{`${label}: `}</Box>
      {children}
    </Box>
  );
}

export function WeatherWidget() {
  const condition = useWeatherCondition();
  const windDirection = useWindDirection();
  const locale = useLocale();
  const t = useTranslations("weather");
  const imperial = useSettingsStore((s) => s.units === "imperial");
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
  const direction = windDirection(current.windDirection);
  const unit = (value: number, name: string) =>
    new Intl.NumberFormat(locale, {
      style: "unit",
      unit: name,
      unitDisplay: "short",
      maximumFractionDigits: 0,
    }).format(value);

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
          borderRadius: RADIUS.full,
          bgcolor: "background.paper",
          cursor: "default",
          userSelect: "none",
          transition: transitionFor("opacity", "panel"),
        }}
      >
        <Tooltip title={attrText} placement="bottom-start" describeChild>
          <Box sx={{ display: "flex", alignItems: "center", gap: 0.75 }}>
            <WeatherIcon
              code={current.weatherCode}
              isDay={current.isDay}
              time={current.time}
              location={data.location}
              size={20}
            />
            <Typography component="p" variant="subtitle2" sx={{ lineHeight: 1 }}>
              {unit(
                imperial ? current.temperature * 1.8 + 32 : current.temperature,
                imperial ? "fahrenheit" : "celsius",
              )}
            </Typography>
            <Typography
              variant="body2"
              sx={{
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
              component="p"
              variant="caption"
              sx={{
                color: "text.secondary",
                lineHeight: 1,
                display: { xs: "none", sm: "inline-flex" },
                gap: 1,
                ml: "auto",
                whiteSpace: "nowrap",
              }}
            >
              {current.humidity != null && (
                <Reading icon={<WaterDropOutlinedIcon />} label={t("humidity")}>
                  {new Intl.NumberFormat(locale, { style: "percent" }).format(
                    current.humidity / 100,
                  )}
                </Reading>
              )}
              {current.windSpeed != null && (
                <Reading icon={<AirIcon />} label={t("windSpeed")}>
                  {unit(
                    imperial ? current.windSpeed / 1.609344 : current.windSpeed,
                    imperial ? "mile-per-hour" : "kilometer-per-hour",
                  )}
                  {direction && ` ${direction}`}
                </Reading>
              )}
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
