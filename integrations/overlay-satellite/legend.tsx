"use client";

import Box from "@mui/material/Box";
import Slider from "@mui/material/Slider";
import TextField from "@mui/material/TextField";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { FilterChip } from "@/integration-api/components/FilterChip";
import { LegendChoice, LegendSection } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { RADIUS } from "@/integration-api/runtime/theme";
import { dayBefore, GIBS_LAYERS, shownDate, today, useSatelliteStore } from "./store";

export function SatelliteLegend() {
  const t = useTranslations("satelliteImagery");
  const env = useEnv();
  const panelOpen = useSatelliteStore((s) => s.panelOpen);
  const layerVisible = useSatelliteStore((s) => s.layerVisible);
  const setLayerVisible = useOverlayVisibilitySetter("satellite");
  const activeLayer = useSatelliteStore((s) => s.activeLayer);
  const setActiveLayer = useSatelliteStore((s) => s.setActiveLayer);
  const pickedDate = useSatelliteStore((s) => s.date);
  const setDate = useSatelliteStore((s) => s.setDate);
  const opacity = useSatelliteStore((s) => s.opacity);
  const setOpacity = useSatelliteStore((s) => s.setOpacity);
  const capabilities = useSatelliteStore((s) => s.capabilities);

  const layerCap = capabilities?.[activeLayer];
  const date = shownDate(pickedDate, layerCap);
  const maxDate = layerCap?.defaultDate ?? today();
  const minDate = layerCap?.startDate ?? "2000-01-01";
  const todayAvailable = maxDate === today();
  const yesterday = dayBefore(today());
  const yesterdayInRange = yesterday >= minDate && yesterday <= maxDate;

  return (
    <OverlayLegend
      title={t("satelliteImagery")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={false}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendChoice
        label={t("layer")}
        value={activeLayer}
        onChange={setActiveLayer}
        options={GIBS_LAYERS.map(({ id, labelKey }) => ({ value: id, label: t(labelKey) }))}
      />
      <LegendSection label={t("date")}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap", mb: 1 }}>
          {todayAvailable && (
            <FilterChip
              label={t("today")}
              size="small"
              selected={date === today()}
              onClick={() => setDate(today())}
            />
          )}
          {yesterdayInRange && (
            <FilterChip
              label={t("yesterday")}
              size="small"
              selected={date === yesterday}
              onClick={() => setDate(yesterday)}
            />
          )}
          <TextField
            type="date"
            size="small"
            value={date}
            onChange={(e) => {
              if (e.target.value) setDate(e.target.value);
            }}
            slotProps={{
              htmlInput: { max: maxDate, min: minDate, "aria-label": t("date") },
            }}
            sx={{ flex: 1, minWidth: 150 }}
          />
        </Box>
      </LegendSection>
      {/* Colorbar legend (data layers only) */}
      {layerCap?.legend && (
        <Box sx={{ mb: 1.5 }}>
          <Box
            component="img"
            src={`${env.apiUrl}/api/integrations/overlay-satellite/legends/${layerCap.legend}`}
            alt={t(GIBS_LAYERS.find((l) => l.id === activeLayer)?.labelKey ?? "layer")}
            sx={{ width: "100%", height: "auto", borderRadius: RADIUS.small }}
          />
        </Box>
      )}
      {/* Opacity slider */}
      <LegendSection label={`${t("opacity")} ${Math.round(opacity * 100)}%`}>
        <Slider
          size="small"
          min={0}
          max={1}
          step={0.05}
          value={opacity}
          onChange={(_, v) => setOpacity(v as number)}
          aria-label={t("opacity")}
        />
      </LegendSection>
    </OverlayLegend>
  );
}
