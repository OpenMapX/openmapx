"use client";

import { useOverlayVisibilitySetter, useStreetLevelStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendKey } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useStreetLevelProviders } from "./useStreetLevelProviders";

/**
 * One legend for every street-level-imagery provider. Colours come from each provider's
 * capabilities so the swatches match what the coverage layer actually draws.
 */
export function StreetLevelLegend() {
  const t = useTranslations("streetLevel");
  const panelOpen = useStreetLevelStore((s) => s.panelOpen);
  const layerVisible = useStreetLevelStore((s) => s.layerVisible);
  const setLayerVisible = useOverlayVisibilitySetter("street-level-imagery");
  const { providers, isLoading } = useStreetLevelProviders();

  return (
    <OverlayLegend
      title={t("coverage")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleCoverage")}
      loading={isLoading}
    >
      {providers.map(({ id, color, name }) => (
        <LegendKey
          key={id}
          items={[
            { label: name, color, shape: "line" },
            { label: t("photoSequence"), color },
            { label: t("photo360"), color, shape: "ring" },
          ]}
        />
      ))}
    </OverlayLegend>
  );
}
