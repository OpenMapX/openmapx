"use client";

import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import IconButton from "@mui/material/IconButton";
import Slider from "@mui/material/Slider";
import { useTheme } from "@mui/material/styles";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { snapshotContributors } from "@openmapx/integration-framework";
import { useLocale, useTranslations } from "next-intl";
import { AttributionStrip } from "@/integration-api/components/AttributionStrip";
import { useWeatherCondition } from "@/integration-api/components/useWeatherCondition";
import { WeatherIcon } from "@/integration-api/components/WeatherIcon";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { effectiveWeatherSubLayer, useWeatherStore, WEATHER_SUB_LAYERS } from "./store";

/** Minutes or hours from now with their sign ("-10m", "+2h"), or null for the current frame. */
function formatFrameOffset(
  unix: number,
  pastCount: number,
  index: number,
  locale: string,
): string | null {
  const diffMin = Math.round((unix - Date.now() / 1000) / 60);
  if (index === pastCount - 1 || diffMin === 0) return null;
  const minutes = Math.abs(diffMin);
  const inHours = minutes >= 60;
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: inHours ? "hour" : "minute",
    unitDisplay: "narrow",
    signDisplay: "always",
  }).format(Math.sign(diffMin) * (inHours ? Math.round(minutes / 60) : minutes));
}

export function WeatherLegend() {
  const t = useTranslations("weather");
  const locale = useLocale();
  const condition = useWeatherCondition();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
  const panelOpen = useWeatherStore((s) => s.panelOpen);
  const layerVisible = useWeatherStore((s) => s.layerVisible);
  const setLayerVisible = useOverlayVisibilitySetter("weather");
  const loading = useWeatherStore((s) => s.loading);
  const radarLoading = useWeatherStore((s) => s.radarLoading);

  const activeSubLayer = useWeatherStore(effectiveWeatherSubLayer);
  const setActiveSubLayer = useWeatherStore((s) => s.setActiveSubLayer);
  const owmAvailable = useWeatherStore((s) => s.owmAvailable);

  const radarPlaying = useWeatherStore((s) => s.radarPlaying);
  const setRadarPlaying = useWeatherStore((s) => s.setRadarPlaying);
  const radarFrameIndex = useWeatherStore((s) => s.radarFrameIndex);
  const setRadarFrameIndex = useWeatherStore((s) => s.setRadarFrameIndex);
  const radarPastFrames = useWeatherStore((s) => s.radarPastFrames);
  const radarNowcastFrames = useWeatherStore((s) => s.radarNowcastFrames);
  const currentWeather = useWeatherStore((s) => s.currentWeather);
  const currentWeatherLocation = useWeatherStore((s) => s.currentWeatherLocation);
  const locationName = useWeatherStore((s) => s.locationName);
  const weatherContributors = useWeatherStore((s) => s.currentWeatherContributors);
  const locationContributors = useWeatherStore((s) => s.locationNameContributors);
  const radarUnavailable = useWeatherStore((s) => s.radarUnavailable);

  const allFrames = [...radarPastFrames, ...radarNowcastFrames];
  const frameLabel = (index: number) =>
    formatFrameOffset(allFrames[index]?.time ?? 0, radarPastFrames.length, index, locale) ??
    t("now");
  const availableSubLayers = WEATHER_SUB_LAYERS.filter(({ needsOwm }) => !needsOwm || owmAvailable);
  const showRadarControls = activeSubLayer === "radar" && allFrames.length > 0 && !radarUnavailable;
  // Providers omit readings they do not report; a line shows only those present.
  const detailLines = currentWeather
    ? [
        [
          currentWeather.windSpeed != null &&
            `${t("windSpeed")}: ${Math.round(currentWeather.windSpeed)} km/h`,
          currentWeather.humidity != null && `${t("humidity")}: ${currentWeather.humidity}%`,
        ],
        [
          currentWeather.pressure != null &&
            `${t("pressure")}: ${new Intl.NumberFormat(locale, { useGrouping: false }).format(currentWeather.pressure)} hPa`,
          currentWeather.cloudCover != null && `${t("cloudCover")}: ${currentWeather.cloudCover}%`,
        ],
      ]
        .map((readings) => readings.filter(Boolean).join(" · "))
        .filter(Boolean)
    : [];

  return (
    <OverlayLegend
      title={locationName ? t("weatherAt", { location: locationName }) : t("weather")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading || radarLoading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
      paperSx={{ maxWidth: { xs: "90vw", sm: 440 }, minWidth: 280 }}
      headerSx={{ mb: 1 }}
      // The title interpolates a place name, so it has to truncate.
      titleSx={{
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        maxWidth: 300,
      }}
    >
      {/* Current weather conditions */}
      {currentWeather ? (
        <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 1.5 }}>
          <WeatherIcon
            code={currentWeather.weatherCode}
            isDay={currentWeather.isDay}
            time={currentWeather.time}
            location={currentWeatherLocation}
            size={28}
          />
          <Box sx={{ minWidth: 0 }}>
            <Box sx={{ display: "flex", alignItems: "baseline", gap: 0.75 }}>
              <Typography sx={{ fontWeight: 600, fontSize: 18, lineHeight: 1 }}>
                {Math.round(currentWeather.temperature)}°C
              </Typography>
              <Typography sx={{ fontSize: 13, color: "text.secondary" }}>
                {condition(currentWeather.weatherCode)}
              </Typography>
            </Box>
            {/* Detail lines — hidden on mobile for compact mode */}
            <Box sx={{ display: { xs: "none", sm: "block" } }}>
              {currentWeather.feelsLike != null && (
                <Typography sx={{ fontSize: 11.5, color: "text.secondary", mt: 0.25 }}>
                  {t("feelsLike")} {Math.round(currentWeather.feelsLike)}°C
                </Typography>
              )}
              {detailLines.map((line) => (
                <Typography key={line} sx={{ fontSize: 11.5, color: "text.secondary" }}>
                  {line}
                </Typography>
              ))}
            </Box>
          </Box>
        </Box>
      ) : !loading ? (
        <Typography sx={{ fontSize: 12, color: "text.secondary", mb: 1.5 }}>
          {t("noData")}
        </Typography>
      ) : null}
      <AttributionStrip
        keepVisibleWithContent
        variant="plain"
        attributions={snapshotContributors(
          currentWeather ? weatherContributors : [],
          locationName ? locationContributors : [],
        )}
      />
      {/* Sub-layer chips — hidden when only one option available */}
      {availableSubLayers.length > 1 && (
        <Box
          sx={{
            display: "flex",
            gap: 0.75,
            flexWrap: { xs: "nowrap", sm: "wrap" },
            overflowX: { xs: "auto", sm: "visible" },
            mb: 1.5,
            pb: 0.5,
            "&::-webkit-scrollbar": { height: 0 },
          }}
        >
          {availableSubLayers.map(({ key }) => (
            <Chip
              key={key}
              label={t(key)}
              size="small"
              variant={activeSubLayer === key ? "filled" : "outlined"}
              color={activeSubLayer === key ? "primary" : "default"}
              onClick={() => setActiveSubLayer(key)}
              sx={{ fontSize: 12 }}
            />
          ))}
        </Box>
      )}
      {/* Radar time slider + play button */}
      {showRadarControls && (
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          {/* Play button — hidden on mobile to save battery */}
          {!isMobile && (
            <IconButton
              size="small"
              onClick={() => setRadarPlaying(!radarPlaying)}
              aria-label={radarPlaying ? t("radarPause") : t("radarPlay")}
              sx={{ minWidth: 44, minHeight: 44 }}
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                {radarPlaying ? (
                  <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
                ) : (
                  <path d="M8 5v14l11-7z" />
                )}
              </svg>
            </IconButton>
          )}
          <Slider
            size="small"
            min={0}
            max={allFrames.length - 1}
            value={radarFrameIndex}
            onChange={(_, v) => {
              setRadarPlaying(false);
              setRadarFrameIndex(v as number);
            }}
            valueLabelDisplay="auto"
            valueLabelFormat={(v) => frameLabel(v)}
            sx={{ flex: 1 }}
          />
          <Typography
            sx={{ fontSize: 11, color: "text.secondary", minWidth: 36, textAlign: "right" }}
          >
            {allFrames[radarFrameIndex] ? frameLabel(radarFrameIndex) : ""}
          </Typography>
        </Box>
      )}
      {/* Radar unavailable message */}
      {activeSubLayer === "radar" && radarUnavailable && (
        <Typography sx={{ fontSize: 12, color: "error.main", mb: 0.75 }}>
          {t("radarUnavailable")}
        </Typography>
      )}
    </OverlayLegend>
  );
}
