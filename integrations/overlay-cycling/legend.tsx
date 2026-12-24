"use client";

import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { CYCLING_COLORS } from "@/integration-api/map/cyclingConfig";
import { LegendKey } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useCyclingStore } from "./store";

const LINE_ITEMS = [
  { colorKey: "track" as const, labelKey: "dedicatedCycleway", style: "solid" },
  { colorKey: "lane" as const, labelKey: "bikeLane", style: "dashed" },
  { colorKey: "designated" as const, labelKey: "bicycleDesignated", style: "solid" },
  { colorKey: "permitted" as const, labelKey: "bicyclePermitted", style: "dashdot" },
] as const;

const POI_ITEMS = [
  { colorKey: "parking" as const, labelKey: "bikeParking" },
  { colorKey: "shop" as const, labelKey: "bikeShop" },
  { colorKey: "repair" as const, labelKey: "repairStation" },
  { colorKey: "rental" as const, labelKey: "bikeRental" },
] as const;

export function CyclingLegend() {
  const t = useTranslations("cycling");
  const panelOpen = useCyclingStore((s) => s.panelOpen);
  const layerVisible = useCyclingStore((s) => s.layerVisible);
  const setLayerVisible = useOverlayVisibilitySetter("cycling");

  return (
    <OverlayLegend
      title={t("cyclingInfrastructure")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      // The overlay restyles source-layers the basemap already loads, so there
      // is nothing to fetch and no credit of its own to show.
      loading={false}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendKey
        items={LINE_ITEMS.map(({ labelKey, colorKey, style }) => ({
          label: t(labelKey),
          color: CYCLING_COLORS[colorKey],
          shape: style === "solid" ? "line" : style,
        }))}
      />
      <LegendKey
        items={POI_ITEMS.map(({ labelKey, colorKey }) => ({
          label: t(labelKey),
          color: CYCLING_COLORS[colorKey],
        }))}
      />
    </OverlayLegend>
  );
}
