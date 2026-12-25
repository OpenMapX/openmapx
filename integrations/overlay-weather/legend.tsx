"use client";

import Box from "@mui/material/Box";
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
import { LegendChoice, LegendStatus } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useWeatherFormat } from "@/integration-api/runtime/useWeatherFormat";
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
  const reading = useWeatherFormat();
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
  const weatherFailed = useWeatherStore((s) => s.currentWeatherFailed);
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
            `${t("windSpeed")}: ${reading.windSpeed(currentWeather.windSpeed)}`,
          currentWeather.humidity != null &&
            `${t("humidity")}: ${reading.percent(currentWeather.humidity)}`,
        ],
        [
          currentWeather.pressure != null &&
            `${t("pressure")}: ${reading.pressure(currentWeather.pressure)}`,
          currentWeather.cloudCover != null &&
            `${t("cloudCover")}: ${reading.percent(currentWeather.cloudCover)}`,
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
              <Typography component="p" variant="h6" sx={{ lineHeight: 1 }}>
                {reading.temperature(currentWeather.temperature)}
              </Typography>
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {condition(currentWeather.weatherCode)}
              </Typography>
            </Box>
            {/* Detail lines — hidden on mobile for compact mode */}
            <Box sx={{ display: { xs: "none", sm: "block" } }}>
              {currentWeather.feelsLike != null && (
                <Typography
                  component="p"
                  variant="caption"
                  sx={{ color: "text.secondary", mt: 0.25 }}
                >
                  {t("feelsLike")} {reading.temperature(currentWeather.feelsLike)}
                </Typography>
              )}
              {detailLines.map((line) => (
                <Typography
                  key={line}
                  component="p"
                  variant="caption"
                  sx={{ color: "text.secondary" }}
                >
                  {line}
                </Typography>
              ))}
            </Box>
          </Box>
        </Box>
      ) : (
        layerVisible && <LegendStatus state={weatherFailed ? "unavailable" : "loading"} />
      )}
      <AttributionStrip
        keepVisibleWithContent
        variant="plain"
        attributions={snapshotContributors(
          currentWeather ? weatherContributors : [],
          locationName ? locationContributors : [],
        )}
      />
      {availableSubLayers.length > 1 && (
        <LegendChoice
          label={t("layer")}
          value={activeSubLayer}
          options={availableSubLayers.map(({ key }) => ({ value: key, label: t(key) }))}
          onChange={setActiveSubLayer}
        />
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
            aria-label={t("radar")}
            valueLabelDisplay="auto"
            valueLabelFormat={(v) => frameLabel(v)}
            sx={{ flex: 1 }}
          />
          <Typography
            component="p"
            variant="caption"
            sx={{ color: "text.secondary", minWidth: 36, textAlign: "right" }}
          >
            {allFrames[radarFrameIndex] ? frameLabel(radarFrameIndex) : ""}
          </Typography>
        </Box>
      )}
      {/* Radar unavailable message */}
      {activeSubLayer === "radar" && radarUnavailable && (
        <LegendStatus state="unavailable">{t("radarUnavailable")}</LegendStatus>
      )}
    </OverlayLegend>
  );
}
