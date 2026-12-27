"use client";

import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendKey } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { ROUTE_COLORS, SHELTER_COLORS } from "./colors";
import { useHikingStore } from "./store";

const ROUTE_ITEMS = ["international", "national", "regional", "local", "pathNetwork"] as const;

const SHELTER_ITEMS = [
  { labelKey: "refuge", color: SHELTER_COLORS.refuge },
  { labelKey: "cabin", color: SHELTER_COLORS.cabane },
  { labelKey: "guesthouse", color: SHELTER_COLORS.gite },
  { labelKey: "naturalShelter", color: SHELTER_COLORS.abri },
  { labelKey: "waterPoint", color: SHELTER_COLORS.pt_eau },
  { labelKey: "difficultPassage", color: SHELTER_COLORS.pt_passage },
  { labelKey: "closed", color: SHELTER_COLORS.closed },
] as const;

export function HikingTrailsLegend() {
  const t = useTranslations("hiking");
  const panelOpen = useHikingStore((s) => s.panelOpen);
  const layerVisible = useHikingStore((s) => s.layerVisible);
  const loading = useHikingStore((s) => s.loading);
  const setLayerVisible = useOverlayVisibilitySetter("hiking");

  return (
    <OverlayLegend
      title={t("hikingRoutes")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendKey
        items={ROUTE_ITEMS.map((network) => ({
          label: t(network),
          color: ROUTE_COLORS[network],
          shape: "line",
        }))}
      />
      <LegendKey
        items={SHELTER_ITEMS.map(({ labelKey, color }) => ({ label: t(labelKey), color }))}
      />
    </OverlayLegend>
  );
}
