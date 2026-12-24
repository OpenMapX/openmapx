"use client";

import Icon from "@mui/material/Icon";
import { overlayIdOf } from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { createElement, type ReactNode, useMemo } from "react";
import { useIgnoredOverlayOwners } from "@/extension-runtime/IntegrationSlot";
import { useIntegrationLabel } from "@/extension-runtime/integrationLabels";
import { genericPreview, IntegrationLayerPreview } from "./IntegrationLayerPreview";

export interface GeneratedLayerEntry {
  id: string;
  /** The resolved `labelKey`: the integration's message, the host's, or its name. */
  label: string;
  overlayId: string;
  preview: ReactNode;
  icon: ReactNode;
  serviceId?: string;
}

export type DetailGroupId = "transport" | "outdoors" | "weatherEnvironment" | "otherDetails";

export interface DetailGroup {
  id: DetailGroupId;
  entries: GeneratedLayerEntry[];
}

const DETAIL_GROUPS: readonly DetailGroupId[] = [
  "transport",
  "outdoors",
  "weatherEnvironment",
  "otherDetails",
];

export function useLayerSelectorConfig() {
  const registry = useIntegrationRegistry();
  const label = useIntegrationLabel();
  const ignored = useIgnoredOverlayOwners();

  return useMemo(() => {
    const withLayerSelector = registry
      .getWithLayerSelector()
      .filter((integration) => !ignored.has(integration.id));

    const mapDetails: GeneratedLayerEntry[] = [];
    // A manifest without a section lands in the "other" group.
    const sections = new Map<string, DetailGroupId>();
    const mapTools: GeneratedLayerEntry[] = [];
    const quickDetails: GeneratedLayerEntry[] = [];

    // Several integrations can back one overlay (street-level imagery is served
    // by Panoramax, Mapillary and others). They must yield a single toggle —
    // entries are keyed by overlay id, so duplicates would also collide on the
    // React key. First in registry order wins, so provider priority decides.
    const claimedOverlayIds = new Set<string>();

    for (const integration of withLayerSelector) {
      const ls = integration.frontend?.layerSelector;
      if (!ls) continue;
      const overlayId = overlayIdOf(integration);
      if (claimedOverlayIds.has(overlayId)) continue;
      claimedOverlayIds.add(overlayId);
      sections.set(overlayId, ls.section ?? "otherDetails");
      const iconName = ls.icon;
      const entry: GeneratedLayerEntry = {
        id: overlayId,
        label: label(integration, ls.labelKey, "layers"),
        overlayId,
        serviceId: integration.id,
        preview:
          typeof ls.preview === "string" && ls.preview.length > 0
            ? createElement(IntegrationLayerPreview, {
                key: integration.id,
                integrationId: integration.id,
              })
            : genericPreview,
        icon: iconName
          ? createElement(Icon, { sx: { typography: "body2" } }, iconName)
          : createElement(Icon, { sx: { typography: "body2" } }, "layers"),
      };

      if (ls.group === "map-details") {
        mapDetails.push(entry);
        if (ls.quickSelector) {
          quickDetails.push(entry);
        }
      } else if (ls.group === "map-tools") {
        mapTools.push(entry);
      }
    }

    const detailGroups: DetailGroup[] = DETAIL_GROUPS.map((id) => ({
      id,
      entries: mapDetails.filter((entry) => sections.get(entry.overlayId) === id),
    })).filter((group) => group.entries.length > 0);

    return { mapDetails, mapTools, quickDetails, detailGroups };
  }, [registry, label, ignored]);
}
