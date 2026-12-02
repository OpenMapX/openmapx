"use client";

import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { type ReactNode, useCallback, useMemo } from "react";
import { SidebarShell } from "@/components/panels/SidebarShell";
import { LIST_DETENTS, PLACE_DETENTS } from "@/components/panels/sheet/detents";
import { useBackDismiss } from "@/lib/useBackDismiss";
import { IntegrationSlot } from "./IntegrationSlot";
import { closeIntegrationPanel, useIntegrationPanelParams } from "./integrationPanels";

/**
 * The shell of an integration's panel: the standard desktop rail, or on a
 * phone the bottom sheet, with the panel component inside. The component gets
 * the params it was opened with and a `close` for this panel; it never sizes
 * or positions itself.
 */
export function IntegrationPanelHost({
  integration,
  obscured,
}: {
  integration: IntegrationMetadata;
  obscured?: boolean;
}): ReactNode {
  const { id } = integration;
  const params = useIntegrationPanelParams(id);
  const close = useCallback(() => closeIntegrationPanel(id), [id]);
  // The panel is left out of the URL, so it needs its own entry for the
  // system Back gesture to close it rather than leave the page or the app.
  useBackDismiss(true, close);
  const componentProps = useMemo(() => ({ params, close }), [params, close]);
  const detents = integration.frontend?.panel?.detents === "place" ? PLACE_DETENTS : LIST_DETENTS;
  return (
    <SidebarShell
      searchBarClearance="shell"
      detents={detents}
      obscured={obscured}
      onDismiss={close}
      ariaLabel={integration.name}
    >
      <IntegrationSlot
        integration={integration}
        slot="panel"
        loadBuiltIn={() =>
          import(
            /* webpackChunkName: "integration-panel-[request]" */
            `@integrations/${id}/panel`
          )
        }
        componentProps={componentProps}
        onFailed={close}
      />
    </SidebarShell>
  );
}
