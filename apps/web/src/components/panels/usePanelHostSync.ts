"use client";

import { PANEL, useSidebarStore } from "@openmapx/core";
import { useEffect, useRef } from "react";
import { integrationIdOfPanel } from "@/extension-runtime/integrationPanels";

/**
 * Keeps the sidebar and detail stores aligned with navigation mode transitions
 * and closes any stranded sidebar whose integration is no longer resolvable.
 */
export function usePanelHostSync(navigating: boolean, unresolved: boolean) {
  // A card left open while planning must not pop up over the guidance. One
  // opened mid-route is re-opened through openDetail once guidance ends, so it
  // lands in whichever panel the restored layout gives it. An integration's
  // panel goes the same way: unlike the host's own sidebars it is not part of
  // the plan being navigated, and it cannot be reopened while navigating.
  const wasNavigating = useRef(navigating);
  useEffect(() => {
    if (wasNavigating.current === navigating) return;
    wasNavigating.current = navigating;
    const sidebar = useSidebarStore.getState();
    const placeCardOpen = sidebar.activeDetailId === PANEL.PLACE_CARD;
    sidebar.closeDetail();
    if (
      navigating &&
      sidebar.activeSidebarId !== null &&
      integrationIdOfPanel(sidebar.activeSidebarId) !== null
    ) {
      sidebar.closeSidebar();
    }
    if (!navigating && placeCardOpen) sidebar.openDetail(PANEL.PLACE_CARD);
  }, [navigating]);

  // A panel id left over after its integration was disabled, uninstalled or
  // failed must not strand an empty rail, which on desktop has no close control.
  useEffect(() => {
    if (unresolved) useSidebarStore.getState().closeSidebar();
  }, [unresolved]);
}
