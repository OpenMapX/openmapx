"use client";

import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendChoice, LegendKey } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useAirportsOverlayStore } from "./store";

const TYPE_SWATCHES: Array<{ key: string; color: string }> = [
  { key: "large", color: "#0ea5e9" },
  { key: "medium", color: "#3b82f6" },
  { key: "small", color: "#6366f1" },
  { key: "seaplane", color: "#0891b2" },
  { key: "heliport", color: "#f97316" },
];

export function AirportsOverlayLegend() {
  const t = useTranslations("airportsOverlay");
  const panelOpen = useAirportsOverlayStore((s) => s.panelOpen);
  const layerVisible = useAirportsOverlayStore((s) => s.layerVisible);
  const loading = useAirportsOverlayStore((s) => s.loading);
  const filter = useAirportsOverlayStore((s) => s.filter);
  const setLayerVisible = useOverlayVisibilitySetter("ourairports");
  const setFilter = useAirportsOverlayStore((s) => s.setFilter);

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
        label={t("filterLabel")}
        value={filter}
        onChange={setFilter}
        options={[
          { value: "scheduled", label: t("filterScheduled") },
          { value: "ifr", label: t("filterIfr") },
          { value: "all", label: t("filterAll") },
        ]}
      />
      <LegendKey
        label={t("typesLabel")}
        items={TYPE_SWATCHES.map(({ key, color }) => ({ label: t(`type_${key}`), color }))}
      />
    </OverlayLegend>
  );
}

export default AirportsOverlayLegend;
