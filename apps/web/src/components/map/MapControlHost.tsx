"use client";

import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import {
  hasSlotCode,
  IntegrationSlot,
  useIgnoredOverlayOwners,
} from "@/extension-runtime/IntegrationSlot";

/**
 * The map controls of enabled integrations, in registry order, each its own
 * slot. Renders no element of its own, so the stack's layout and measurement
 * see only the controls' buttons.
 */
export function MapControlHost() {
  const registry = useIntegrationRegistry();
  const ignored = useIgnoredOverlayOwners();
  const controls = registry
    .getWithMapControl()
    .filter((integration) => hasSlotCode(integration) && !ignored.has(integration.id));

  if (controls.length === 0) return null;

  return (
    <>
      {controls.map((integration) => (
        <IntegrationSlot
          key={integration.id}
          integration={integration}
          slot="mapControl"
          loadBuiltIn={() =>
            import(
              /* webpackChunkName: "integration-[request]" */
              `@integrations/${integration.id}/map-control`
            )
          }
        />
      ))}
    </>
  );
}
