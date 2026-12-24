"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import type { Pollutant } from "@openmapx/air-quality";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendChoice, LegendScale, LegendStatus } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useAirQualityStore } from "./store";

export const CONCENTRATION_LEVELS = [
  { label: "0", color: "#00204c" },
  { label: "10", color: "#193f63" },
  { label: "25", color: "#4f5f6d" },
  { label: "50", color: "#8d8567" },
  { label: "75", color: "#c8ad53" },
  { label: "100+", color: "#fee838" },
] as const;

const POLLUTANTS: readonly Pollutant[] = ["pm25", "pm10", "o3", "no2", "so2", "co", "nh3", "no"];

const POLLUTANT_KEYS: Record<Pollutant, string> = {
  pm25: "pollutant.pm25",
  pm10: "pollutant.pm10",
  o3: "pollutant.o3",
  no2: "pollutant.no2",
  so2: "pollutant.so2",
  co: "pollutant.co",
  nh3: "pollutant.nh3",
  no: "pollutant.no",
};

export function AirQualityLegend() {
  const t = useTranslations("airQualityMap");
  const panelOpen = useAirQualityStore((state) => state.panelOpen);
  const layerVisible = useAirQualityStore((state) => state.layerVisible);
  const mode = useAirQualityStore((state) => state.mode);
  const loading = useAirQualityStore((state) => state.loading);
  const error = useAirQualityStore((state) => state.error);
  const warnings = useAirQualityStore((state) => state.warnings);
  const truncated = useAirQualityStore((state) => state.truncated);
  const hasData = useAirQualityStore((state) => state.hasData);
  const stationCount = useAirQualityStore((state) => state.stationCount);
  const setMode = useAirQualityStore((state) => state.setMode);
  const setMonitorPollutant = useAirQualityStore((state) => state.setMonitorPollutant);
  const setLayerVisible = useOverlayVisibilitySetter("air-quality");

  let status = null;
  if (loading) status = <LegendStatus state="loading" />;
  else if (error === "quota")
    status = <LegendStatus state="unavailable">{t("status.quota")}</LegendStatus>;
  else if (error === "unavailable")
    status = (
      <LegendStatus state="unavailable">
        {hasData ? t("status.refreshFailedRetained") : undefined}
      </LegendStatus>
    );
  else if (warnings.some((w) => w === "stale_cache" || w === "stale_evidence"))
    status = <LegendStatus state="stale" />;
  else if (truncated || warnings.includes("quota_truncated"))
    status = <LegendStatus state="partial">{t("status.truncated")}</LegendStatus>;
  else if (warnings.some((w) => w === "partial_providers" || w === "policy_excluded"))
    status = <LegendStatus state="partial" />;
  else if (hasData)
    status =
      stationCount === 0 ? (
        <LegendStatus state="empty" />
      ) : (
        <Typography variant="caption" role="status">
          {t("status.stationCount", { count: stationCount })}
        </Typography>
      );

  const pollutant = mode.kind === "monitors" ? mode.pollutant : "pm25";

  return (
    <OverlayLegend
      title={t("title")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendChoice
        menu
        label={t("mode.label")}
        value={mode.kind}
        onChange={setMode}
        options={[
          { value: "monitors", label: t("mode.monitors") },
          { value: "eea-raster", label: t("mode.eeaRaster"), disabled: true },
        ]}
      />
      <LegendChoice
        label={t("pollutant.label")}
        value={pollutant}
        disabled={mode.kind !== "monitors"}
        onChange={setMonitorPollutant}
        options={POLLUTANTS.map((value) => ({ value, label: t(POLLUTANT_KEYS[value]) }))}
      />
      <Box data-testid="air-quality-concentration-scale">
        <LegendScale
          testIdPrefix="air-quality-level"
          label={t("unit.ugm3")}
          stops={CONCENTRATION_LEVELS}
        />
      </Box>
      {status}
      <Typography component="p" variant="caption" sx={{ mt: 0.5, color: "text.secondary" }}>
        {t("rawConcentrationNotice")}
      </Typography>
    </OverlayLegend>
  );
}

export default AirQualityLegend;
