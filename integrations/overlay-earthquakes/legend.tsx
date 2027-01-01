"use client";

import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import {
  LegendChoice,
  LegendKey,
  LegendScale,
  LegendStatus,
  LegendSwitch,
} from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { useEarthquakeStore } from "./store";

const TIME_RANGES = ["hour", "day", "week", "month"] as const;
const MAG_PRESETS = [
  { label: "M2.5+", value: 2.5 },
  { label: "M4.5+", value: 4.5 },
  { label: "M6+", value: 6.0 },
  { label: "All", value: 0 },
] as const;

const DEPTH_LEGEND = [
  { label: "0–33 km", color: "#ff4500" },
  { label: "33–70", color: "#ff8c00" },
  { label: "70–150", color: "#ffd700" },
  { label: "150–300", color: "#32cd32" },
  { label: "300–500", color: "#1e90ff" },
  { label: "500+", color: "#8b00ff" },
] as const;

const RECENCY_LEGEND = [
  { labelKey: "lessThan1h", color: "#ef4444" },
  { labelKey: "1to24h", color: "#f97316" },
  { labelKey: "1to7d", color: "#eab308" },
  { labelKey: "7to30d", color: "#94a3b8" },
] as const;

const MAG_SIZES = [
  { label: "M2", size: 6 },
  { label: "M5", size: 16 },
  { label: "M7+", size: 30 },
] as const;

export function EarthquakeLegend() {
  const t = useTranslations("earthquakes");
  const panelOpen = useEarthquakeStore((s) => s.panelOpen);
  const layerVisible = useEarthquakeStore((s) => s.layerVisible);
  const loading = useEarthquakeStore((s) => s.loading);
  const timeRange = useEarthquakeStore((s) => s.timeRange);
  const minMagnitude = useEarthquakeStore((s) => s.minMagnitude);
  const colorMode = useEarthquakeStore((s) => s.colorMode);
  const showHeatmap = useEarthquakeStore((s) => s.showHeatmap);
  const lastUpdated = useEarthquakeStore((s) => s.lastUpdated);
  const unavailable = useEarthquakeStore((s) => s.unavailable);
  const partial = useEarthquakeStore((s) => s.partial);
  const setLayerVisible = useOverlayVisibilitySetter("earthquakes");
  const setTimeRange = useEarthquakeStore((s) => s.setTimeRange);
  const setMinMagnitude = useEarthquakeStore((s) => s.setMinMagnitude);
  const setColorMode = useEarthquakeStore((s) => s.setColorMode);
  const setShowHeatmap = useEarthquakeStore((s) => s.setShowHeatmap);

  return (
    <OverlayLegend
      title={t("earthquakes")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendChoice
        label={t("timeRange")}
        value={timeRange}
        options={TIME_RANGES.map((value) => ({ value, label: t(value) }))}
        onChange={setTimeRange}
      />
      <LegendChoice
        label={t("magnitude")}
        value={minMagnitude}
        options={MAG_PRESETS.map(({ label, value }) => ({
          value,
          label: value === 0 ? t("all") : label,
        }))}
        onChange={setMinMagnitude}
      />
      <LegendChoice
        label={t("colorBy")}
        value={colorMode}
        options={[
          { value: "depth", label: t("depth") },
          { value: "recency", label: t("recency") },
        ]}
        onChange={setColorMode}
      />
      <LegendSwitch label={t("heatmap")} checked={showHeatmap} onChange={setShowHeatmap} />
      <LegendScale
        label={colorMode === "depth" ? t("depthScale") : t("recencyScale")}
        stops={
          colorMode === "depth"
            ? DEPTH_LEGEND
            : RECENCY_LEGEND.map(({ color, labelKey }) => ({ color, label: t(labelKey) }))
        }
      />
      <LegendKey
        label={t("magnitudeSize")}
        items={MAG_SIZES.map((item) => ({ ...item, color: RECENCY_LEGEND[0].color }))}
      />
      {unavailable && !loading && <LegendStatus state="unavailable" />}
      {partial && !unavailable && !loading && <LegendStatus state="partial" />}
      <LegendStatus state="updated" at={lastUpdated} />
    </OverlayLegend>
  );
}
