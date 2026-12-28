"use client";

import Typography from "@mui/material/Typography";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendChoice, LegendScale, LegendStatus } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { type EnvironmentSensorType, useEnvironmentStore } from "./store";

interface GradientDef {
  colors: string[];
  labels: string[];
}

const GRADIENTS: Record<EnvironmentSensorType, GradientDef> = {
  temperature: {
    colors: ["#2196F3", "#4FC3F7", "#66BB6A", "#FFA726", "#E53935"],
    labels: ["-10°C", "0°C", "15°C", "25°C", "35°C"],
  },
  humidity: {
    colors: ["#FDD835", "#66BB6A", "#1E88E5"],
    labels: ["20%", "50%", "90%"],
  },
  pm25: {
    colors: ["#66BB6A", "#FDD835", "#FF9800", "#E53935"],
    labels: ["0", "35", "75", "150+"],
  },
  pm10: {
    colors: ["#66BB6A", "#FDD835", "#FF9800", "#E53935"],
    labels: ["0", "50", "100", "250+"],
  },
  pressure: {
    colors: ["#42A5F5", "#66BB6A", "#A5D6A7", "#FFA726", "#FF7043"],
    labels: ["980", "1000", "1013", "1030", "1040+"],
  },
  uv: {
    colors: ["#66BB6A", "#FDD835", "#FF9800", "#E53935", "#7B1FA2"],
    labels: ["0", "250", "500", "1000", "2000+ µW/cm²"],
  },
  noise: {
    colors: ["#66BB6A", "#FDD835", "#FF9800", "#E53935"],
    labels: ["30 dB", "50 dB", "70 dB", "85+ dB"],
  },
};

const SENSOR_CHIPS: { key: EnvironmentSensorType }[] = [
  { key: "temperature" },
  { key: "humidity" },
  { key: "pm25" },
  { key: "pm10" },
  { key: "pressure" },
  { key: "uv" },
  { key: "noise" },
];

export function EnvironmentLegend() {
  const t = useTranslations("environment");
  const panelOpen = useEnvironmentStore((s) => s.panelOpen);
  const layerVisible = useEnvironmentStore((s) => s.layerVisible);
  const setLayerVisible = useOverlayVisibilitySetter("environment");
  const loading = useEnvironmentStore((s) => s.loading);
  const sensorType = useEnvironmentStore((s) => s.sensorType);
  const setSensorType = useEnvironmentStore((s) => s.setSensorType);
  const stationCount = useEnvironmentStore((s) => s.stationCount);

  const gradient = GRADIENTS[sensorType];
  const status = useEnvironmentStore((s) => s.status);

  return (
    <OverlayLegend
      title={t("environmentalSensors")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendChoice
        label={t("sensorType")}
        value={sensorType}
        options={SENSOR_CHIPS.map(({ key }) => ({ value: key, label: t(key) }))}
        onChange={setSensorType}
      />
      <LegendScale
        shape="gradient"
        stops={gradient.colors.map((color, i) => ({ color, label: gradient.labels[i] ?? "" }))}
      />
      {stationCount > 0 && (
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {t("stationsInView", { count: stationCount })}
        </Typography>
      )}
      {layerVisible &&
        (loading ? <LegendStatus state="loading" /> : status && <LegendStatus state={status} />)}
    </OverlayLegend>
  );
}
