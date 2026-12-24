"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { overlayIdOf } from "@openmapx/core";
import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import type { IntegrationOverlayLegend } from "@openmapx/integration-framework";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useIntegrationLabel } from "@/extension-runtime/integrationLabels";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import {
  useOverlayLayerVisible,
  useOverlayPanelOpen,
  useOverlaySetLayerVisible,
} from "@/integration-api/overlay/useOverlayStoreState";
import { RADIUS } from "@/integration-api/runtime/theme";

/**
 * Renders an overlay legend entirely from its manifest `frontend.overlay.legend`
 * spec (categorical swatches or a value→color ramp) — no integration-shipped
 * legend code. Reuses the shared OverlayLegend chrome (title, toggle) so it
 * looks identical to built-in legends.
 *
 * Credits are not shown here: like every other legend, they belong to the map
 * credits strip, which the integration's own map layer registers into. A legend
 * is the wrong surface for them anyway — legends can be collapsed away entirely
 * from `LegendHost`, while the strip is always on.
 */
export function DeclarativeLegend({ integration }: { integration: IntegrationMetadata }) {
  const legend = integration.frontend?.overlay?.legend;
  if (!legend) return null;
  return <DeclarativeLegendInner integration={integration} legend={legend} />;
}

function DeclarativeLegendInner({
  integration,
  legend,
}: {
  integration: IntegrationMetadata;
  legend: IntegrationOverlayLegend;
}) {
  const label = useIntegrationLabel();
  const registry = useIntegrationRegistry();
  const meta = registry.get(integration.id);
  const overlayId = overlayIdOf(integration);
  const panelOpen = useOverlayPanelOpen(overlayId);
  const layerVisible = useOverlayLayerVisible(overlayId);
  const setLayerVisible = useOverlaySetLayerVisible(overlayId);

  // Keys resolve against the integration's messages, then the host catalogue's
  // root; the literal text the manifest gives is the last resort.
  const title = label(
    { id: integration.id, name: legend.title ?? meta?.name ?? integration.id },
    legend.titleKey,
    null,
  );

  return (
    <OverlayLegend
      title={title}
      panelOpen={panelOpen}
      layerVisible={layerVisible}
      loading={false}
      setLayerVisible={setLayerVisible}
      toggleAriaLabel={title}
      paperSx={{ whiteSpace: "nowrap" }}
      headerSx={{ mb: 1 }}
    >
      {legend.kind === "ramp" ? (
        <RampSwatches legend={legend} />
      ) : (
        <CategoricalSwatches
          legend={legend}
          resolveLabel={(item) =>
            label(
              { id: integration.id, name: item.label ?? meta?.name ?? integration.id },
              item.labelKey,
              null,
            )
          }
        />
      )}
    </OverlayLegend>
  );
}

type LegendItem = NonNullable<IntegrationOverlayLegend["items"]>[number];

function CategoricalSwatches({
  legend,
  resolveLabel,
}: {
  legend: IntegrationOverlayLegend;
  resolveLabel: (item: LegendItem) => string;
}) {
  return (
    <Box sx={{ display: "flex", flexDirection: "row", gap: 1.5, flexWrap: "wrap" }}>
      {(legend.items ?? []).map((item) => (
        <Box
          key={`${item.color}-${item.labelKey ?? item.label ?? ""}`}
          sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 0.5 }}
        >
          <Box sx={{ width: 32, height: 16, borderRadius: RADIUS.small, bgcolor: item.color }} />
          <Typography component="p" variant="caption" sx={{ textAlign: "center" }}>
            {item.labelKey ? resolveLabel(item) : (item.label ?? "")}
          </Typography>
        </Box>
      ))}
    </Box>
  );
}

function RampSwatches({ legend }: { legend: IntegrationOverlayLegend }) {
  const stops = legend.stops ?? [];
  const gradient = `linear-gradient(to right, ${stops.map((s) => s.color).join(", ")})`;
  return (
    <Box sx={{ minWidth: 180 }}>
      <Box sx={{ height: 12, borderRadius: RADIUS.small, background: gradient }} />
      <Box sx={{ display: "flex", justifyContent: "space-between", mt: 0.5 }}>
        {stops.map((s) => (
          <Typography key={`${s.value}-${s.color}`} component="p" variant="caption">
            {s.value}
          </Typography>
        ))}
      </Box>
    </Box>
  );
}
