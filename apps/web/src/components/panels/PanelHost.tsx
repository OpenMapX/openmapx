"use client";

import { PANEL, useNavigationStore, useSidebarStore } from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useTranslations } from "next-intl";
import { Suspense } from "react";
import { HideDuringNavigation } from "@/components/navigation/HideDuringNavigation";
import { IntegrationPanelHost } from "@/extension-runtime/IntegrationPanelHost";
import { hasSlotCode, useIgnoredOverlayOwners } from "@/extension-runtime/IntegrationSlot";
import { integrationIdOfPanel } from "@/extension-runtime/integrationPanels";
import { hasSlotFailed, slotKey } from "@/extension-runtime/slotFailures";
import { closePlaceSelection } from "@/lib/closeSurfaces";
import { DetailShell } from "./DetailShell";
import { DETAIL_PANELS, SIDEBAR_PANELS } from "./panel-map";
import { SidebarShell } from "./SidebarShell";
import { usePanelHostSync } from "./usePanelHostSync";

export function PanelHost() {
  const t = useTranslations("common");
  const activeSidebarId = useSidebarStore((s) => s.activeSidebarId);
  const activeDetailId = useSidebarStore((s) => s.activeDetailId);
  const registry = useIntegrationRegistry();
  const ignored = useIgnoredOverlayOwners();

  const navigating = useNavigationStore((s) => s.status !== "idle");

  const sidebarEntry = activeSidebarId ? SIDEBAR_PANELS[activeSidebarId] : null;
  const panelIntegrationId =
    activeSidebarId && !sidebarEntry ? integrationIdOfPanel(activeSidebarId) : null;
  const panelIntegration = panelIntegrationId
    ? registry
        .getWithPanel()
        .find(
          (integration) =>
            integration.id === panelIntegrationId &&
            hasSlotCode(integration) &&
            !ignored.has(integration.id) &&
            !hasSlotFailed(slotKey(integration.id, integration.files?.digest, "panel")),
        )
    : undefined;
  const DetailContent = activeDetailId ? DETAIL_PANELS[activeDetailId] : null;

  const unresolved = activeSidebarId !== null && !sidebarEntry && !panelIntegration;
  usePanelHostSync(navigating, unresolved);

  return (
    <>
      {/* The route-planning sidebar is hidden during turn-by-turn navigation
          (both the desktop rail and the mobile bottom sheet), so the nav overlay
          owns the screen. It restores when navigation ends. */}
      <HideDuringNavigation>
        {sidebarEntry && (
          // Both panels sit side by side on desktop, but stack as bottom sheets
          // on mobile, where only the top one is reachable — so tell the lower
          // one to step aside while a detail panel is open.
          <SidebarShell
            ariaLabel={t(`sidebarTitles.${activeSidebarId}`)}
            searchBarClearance={sidebarEntry.searchBarClearance}
            detents={sidebarEntry.detents}
            obscured={Boolean(DetailContent)}
            // A place swipes away like a card in a native map app; lists and
            // directions stop at their lowest detent and close explicitly.
            onDismiss={activeSidebarId === PANEL.PLACE ? closePlaceSelection : undefined}
          >
            <Suspense fallback={null}>
              <sidebarEntry.component />
            </Suspense>
          </SidebarShell>
        )}
        {panelIntegration && (
          <IntegrationPanelHost
            key={panelIntegration.id}
            integration={panelIntegration}
            obscured={Boolean(DetailContent)}
          />
        )}
      </HideDuringNavigation>
      {/* A place tapped mid-route still opens its card over the nav overlay. */}
      {DetailContent && (
        <DetailShell onDismiss={closePlaceSelection}>
          <Suspense fallback={null}>
            <DetailContent />
          </Suspense>
        </DetailShell>
      )}
    </>
  );
}
