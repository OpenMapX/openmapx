"use client";

import Typography from "@mui/material/Typography";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendFilters, LegendStatus } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { SEVERITY_COLORS } from "./map-layer";
import { ALL_SEVERITIES, useWeatherAlertStore } from "./store";

export function WeatherAlertLegend() {
  const t = useTranslations("weatherAlerts");

  const panelOpen = useWeatherAlertStore((s) => s.panelOpen);
  const layerVisible = useWeatherAlertStore((s) => s.layerVisible);
  const setLayerVisible = useOverlayVisibilitySetter("weather-alerts");
  const loading = useWeatherAlertStore((s) => s.loading);
  const activeSeverities = useWeatherAlertStore((s) => s.activeSeverities);
  const toggleSeverity = useWeatherAlertStore((s) => s.toggleSeverity);
  const alertCount = useWeatherAlertStore((s) => s.alertCount);
  const lastUpdated = useWeatherAlertStore((s) => s.lastUpdated);
  const unavailable = useWeatherAlertStore((s) => s.unavailable);
  const partial = useWeatherAlertStore((s) => s.partial);

  return (
    <OverlayLegend
      title={t("weatherAlerts")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendFilters
        label={t("severity")}
        selected={[...activeSeverities]}
        onToggle={toggleSeverity}
        options={ALL_SEVERITIES.map((value) => ({
          value,
          label: t(value),
          color: SEVERITY_COLORS[value],
        }))}
      />
      {alertCount > 0 && (
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {t("alertsShowing", { count: alertCount })}
        </Typography>
      )}
      {/* A hidden layer has no count to report. */}
      {layerVisible && (
        <>
          {loading ? (
            <LegendStatus state="loading" />
          ) : unavailable ? (
            <LegendStatus state="unavailable" />
          ) : partial ? (
            <LegendStatus state="partial" />
          ) : (
            alertCount === 0 && lastUpdated != null && <LegendStatus state="empty" />
          )}
          <LegendStatus state="updated" at={lastUpdated} />
        </>
      )}
    </OverlayLegend>
  );
}
