"use client";

import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendKey } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useWinterSportsStore } from "./store";

const DIFFICULTY_ITEMS = [
  { key: "novice", color: "#4CAF50" },
  { key: "easy", color: "#2196F3" },
  { key: "intermediate", color: "#F44336" },
  { key: "advanced", color: "#212121" },
  { key: "expert", color: "#FF9800" },
  { key: "freeride", color: "#FFEB3B" },
] as const;

export function WinterSportsLegend() {
  const t = useTranslations("winterSports");
  const panelOpen = useWinterSportsStore((s) => s.panelOpen);
  const layerVisible = useWinterSportsStore((s) => s.layerVisible);
  const loading = useWinterSportsStore((s) => s.loading);
  const setLayerVisible = useOverlayVisibilitySetter("winter-sports");

  return (
    <OverlayLegend
      title={t("pisteDifficulty")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={loading}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendKey items={DIFFICULTY_ITEMS.map(({ key, color }) => ({ label: t(key), color }))} />
    </OverlayLegend>
  );
}
