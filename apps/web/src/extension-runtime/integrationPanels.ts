"use client";

import { useNavigationStore, useSidebarStore } from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import type { PanelControls } from "@openmapx/web-sdk";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { clientLog } from "@/lib/clientLog";
import { useIntegrationSlot } from "./slotContext";
import { hasSlotFailed, slotKey } from "./slotFailures";

/** An integration's panel is the sidebar panel `integration:<id>`. */
export const INTEGRATION_PANEL_PREFIX = "integration:";

export function integrationPanelId(integrationId: string): string {
  return `${INTEGRATION_PANEL_PREFIX}${integrationId}`;
}

export function integrationIdOfPanel(panelId: string): string | null {
  if (!panelId.startsWith(INTEGRATION_PANEL_PREFIX)) return null;
  const id = panelId.slice(INTEGRATION_PANEL_PREFIX.length);
  return id === "" ? null : id;
}

/** The value each open panel was last opened with; the host never reads into it. */
const panelParams = new Map<string, unknown>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// However a panel stops being the active sidebar (its own close, another
// sidebar replacing it, a swipe on the phone sheet), its params go with it.
useSidebarStore.subscribe((state, previous) => {
  if (state.activeSidebarId === previous.activeSidebarId || !previous.activeSidebarId) return;
  const id = integrationIdOfPanel(previous.activeSidebarId);
  if (id !== null && panelParams.delete(id)) changed();
});

export function openIntegrationPanel(integrationId: string, params?: unknown): void {
  panelParams.set(integrationId, params);
  changed();
  useSidebarStore.getState().openSidebar(integrationPanelId(integrationId));
}

export function closeIntegrationPanel(integrationId: string): void {
  const sidebar = useSidebarStore.getState();
  if (sidebar.activeSidebarId === integrationPanelId(integrationId)) sidebar.closeSidebar();
}

export function readIntegrationPanelParams(integrationId: string): unknown {
  return panelParams.get(integrationId);
}

export function useIntegrationPanelParams(integrationId: string): unknown {
  return useSyncExternalStore(
    subscribe,
    () => panelParams.get(integrationId),
    () => undefined,
  );
}

/** Integrations already told that their failed panel stays closed. */
const refusedOpens = new Set<string>();
/** Integrations already told that they declare no panel to open. */
const undeclaredOpens = new Set<string>();
/** Integrations already told that panels do not open while navigating. */
const navigatingOpens = new Set<string>();

/**
 * The open and close controls of the panel of the integration whose slot
 * component calls it. A panel that crashed earlier in the session stays
 * closed: opening it would show an empty rail with no way to close it. An
 * integration that declares no panel opens nothing, so the user's current
 * sidebar is not replaced by one that closes at once. While the user
 * navigates the panel host is hidden, so a panel opened then would pop up
 * unasked after arrival: it is not opened, and `isOpen` stays false.
 */
export function usePanel(): PanelControls {
  const { integrationId } = useIntegrationSlot();
  const integration = useIntegrationRegistry().get(integrationId);
  const digest = integration?.files?.digest;
  const declared = integration?.frontend?.panel !== undefined;
  const navigating = useNavigationStore((s) => s.status !== "idle");
  const active = useSidebarStore((s) => s.activeSidebarId === integrationPanelId(integrationId));
  const isOpen = active && !navigating;
  const open = useCallback(
    (params?: unknown) => {
      if (!declared) {
        if (!undeclaredOpens.has(integrationId)) {
          undeclaredOpens.add(integrationId);
          clientLog.warn(`[integration] ${integrationId} declares no panel, so none is opened`);
        }
        return;
      }
      const key = slotKey(integrationId, digest, "panel");
      if (hasSlotFailed(key)) {
        if (!refusedOpens.has(key)) {
          refusedOpens.add(key);
          clientLog.warn(`[integration] ${integrationId} panel failed earlier and stays closed`);
        }
        return;
      }
      if (useNavigationStore.getState().status !== "idle") {
        if (!navigatingOpens.has(integrationId)) {
          navigatingOpens.add(integrationId);
          clientLog.warn(`[integration] ${integrationId} panel does not open while navigating`);
        }
        return;
      }
      openIntegrationPanel(integrationId, params);
    },
    [integrationId, digest, declared],
  );
  const close = useCallback(() => closeIntegrationPanel(integrationId), [integrationId]);
  return useMemo(() => ({ isOpen, open, close }), [isOpen, open, close]);
}
