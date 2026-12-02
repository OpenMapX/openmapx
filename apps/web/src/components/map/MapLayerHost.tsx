"use client";

import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import {
  hasSlotCode,
  IntegrationSlot,
  useIgnoredOverlayOwners,
} from "@/extension-runtime/IntegrationSlot";
import { dedupeSharedMapLayers } from "./sharedIntegrationLayer";

export function MapLayerHost() {
  const registry = useIntegrationRegistry();
  const ignored = useIgnoredOverlayOwners();
  const layers = dedupeSharedMapLayers(
    registry
      .getWithMapLayer()
      .filter((integration) => hasSlotCode(integration) && !ignored.has(integration.id)),
  );

  if (layers.length === 0) return null;

  return (
    <>
      {layers.map((integration) => (
        <IntegrationSlot
          key={integration.id}
          integration={integration}
          slot="mapLayer"
          loadBuiltIn={() =>
            import(
              /* webpackChunkName: "integration-[request]" */
              `@integrations/${integration.id}/map-layer`
            )
          }
        />
      ))}
    </>
  );
}
