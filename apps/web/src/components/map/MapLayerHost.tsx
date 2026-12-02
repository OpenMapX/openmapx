"use client";

import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { hasSlotCode, IntegrationSlot } from "@/extension-runtime/IntegrationSlot";
import { dedupeSharedMapLayers } from "./sharedIntegrationLayer";

export function MapLayerHost() {
  const registry = useIntegrationRegistry();
  const layers = dedupeSharedMapLayers(registry.getWithMapLayer().filter(hasSlotCode));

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
