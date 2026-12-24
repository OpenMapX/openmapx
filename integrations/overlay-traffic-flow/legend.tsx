"use client";

import Typography from "@mui/material/Typography";
import { TRAFFIC_BAND_COLORS, type TrafficBand, useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendKey, LegendScale, LegendStatus } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { TrafficOverlayContext } from "@/integration-api/overlay/TrafficOverlayContext";
import { useTrafficFlowStore } from "./store";
import { TRAFFIC_FLOW_CONFIDENCE_STEPS } from "./visual-style";

/** The five colour-gradient stops (green→dark-red); the key is also the i18n key. */
export const BANDS: { color: string; key: TrafficBand }[] = (
  ["freeFlow", "light", "moderate", "heavy", "severe"] as const
).map((key) => ({ key, color: TRAFFIC_BAND_COLORS[key] }));

export function TrafficFlowLegend() {
  const t = useTranslations("trafficFlow");
  const ts = useTranslations("trafficStatus.overlay");
  const panelOpen = useTrafficFlowStore((s) => s.panelOpen);
  const layerVisible = useTrafficFlowStore((s) => s.layerVisible);
  const unavailable = useTrafficFlowStore((s) => s.unavailable);
  const setLayerVisible = useOverlayVisibilitySetter("traffic-flow");

  return (
    <OverlayLegend
      title={t("trafficFlow")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={false}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      {unavailable && layerVisible && <LegendStatus state="unavailable" />}
      <LegendScale
        stops={BANDS.map(({ color }, i) => ({
          color,
          label: i === 0 ? ts("fast") : i === BANDS.length - 1 ? ts("slow") : "",
        }))}
      />
      <Typography component="p" variant="caption" sx={{ color: "text.secondary", mt: 0.5 }}>
        {t("dataOnly")}
      </Typography>
      <TrafficOverlayContext hosted={false} visible={layerVisible}>
        <LegendKey
          label={t("confidence.label")}
          items={TRAFFIC_FLOW_CONFIDENCE_STEPS.map(({ key, opacity }) => ({
            testId: `traffic-flow-confidence-${key}`,
            label: t(`confidence.${key}`),
            color: TRAFFIC_BAND_COLORS.freeFlow,
            opacity,
          }))}
        />
      </TrafficOverlayContext>
    </OverlayLegend>
  );
}
