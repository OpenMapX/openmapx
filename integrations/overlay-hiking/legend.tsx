"use client";

import { SAC_GRADES, useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendKey, LegendScale } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useHikingStore } from "./store";

const GRADES = [
  "hiking",
  "mountain_hiking",
  "demanding_mountain_hiking",
  "alpine_hiking",
  "demanding_alpine_hiking",
  "difficult_alpine_hiking",
] as const;

const SHELTER_ITEMS = [
  { labelKey: "refuge", color: "#D84315" },
  { labelKey: "cabin", color: "#795548" },
  { labelKey: "guesthouse", color: "#5D4037" },
  { labelKey: "waterPoint", color: "#0288D1" },
] as const;

export function HikingTrailsLegend() {
  const t = useTranslations("hiking");
  const panelOpen = useHikingStore((s) => s.panelOpen);
  const layerVisible = useHikingStore((s) => s.layerVisible);
  const loading = useHikingStore((s) => s.loading);
  const setLayerVisible = useOverlayVisibilitySetter("hiking");

  return (
    <OverlayLegend
      title={t("trailDifficulty")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendScale
        stops={GRADES.map((key) => ({
          label: SAC_GRADES[key].grade,
          color: SAC_GRADES[key].color,
        }))}
      />
      <LegendKey
        items={SHELTER_ITEMS.map(({ labelKey, color }) => ({ label: t(labelKey), color }))}
      />
    </OverlayLegend>
  );
}
