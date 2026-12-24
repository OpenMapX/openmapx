"use client";

import Typography from "@mui/material/Typography";
import { useOverlayVisibilitySetter } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { LegendChoice } from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { SCHEMATIC_LAYOUTS, SCHEMATIC_NETWORKS, useSchematicTransitStore } from "./store";

export function SchematicTransitLegend() {
  const t = useTranslations("schematicTransit");
  const panelOpen = useSchematicTransitStore((s) => s.panelOpen);
  const layerVisible = useSchematicTransitStore((s) => s.layerVisible);
  const setLayerVisible = useOverlayVisibilitySetter("schematic-transit");
  const network = useSchematicTransitStore((s) => s.network);
  const setNetwork = useSchematicTransitStore((s) => s.setNetwork);
  const layout = useSchematicTransitStore((s) => s.layout);
  const setLayout = useSchematicTransitStore((s) => s.setLayout);

  return (
    <OverlayLegend
      title={t("title")}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={false}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={t("toggleOverlay")}
    >
      <LegendChoice
        label={t("networkLabel")}
        value={network}
        onChange={setNetwork}
        options={SCHEMATIC_NETWORKS.map(({ id, labelKey }) => ({ value: id, label: t(labelKey) }))}
      />
      <LegendChoice
        label={t("layoutLabel")}
        value={layout}
        onChange={setLayout}
        options={SCHEMATIC_LAYOUTS.map(({ id, labelKey }) => ({ value: id, label: t(labelKey) }))}
      />
      <Typography component="p" variant="caption" sx={{ color: "text.secondary", mt: 1 }}>
        {t("coverageNote")}
      </Typography>
    </OverlayLegend>
  );
}

export default SchematicTransitLegend;
