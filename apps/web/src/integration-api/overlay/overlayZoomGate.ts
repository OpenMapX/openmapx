"use client";

import { overlayIdOf, resolveOverlayOwners, useMapStore } from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useMemo } from "react";
import { useOptionalEnv } from "../runtime/EnvProvider";

/**
 * Zoom gating for overlays, declared per integration as
 * `frontend.overlay.minZoom` in its manifest.
 *
 * Below the threshold an overlay is treated as unusable: the layer selector
 * prevents new selections and shows a "Zoom N+" hint; active selections remain
 * removable. Overlays that fetch viewport-bbox
 * data skip fetching entirely — which is what keeps a country-sized view from
 * pulling (and painting) thousands of features.
 *
 * An absent or zero `minZoom` means the overlay is never gated. That is the
 * right default for raster/vector-tile overlays, whose tile pyramid already
 * handles zoom cheaply, and for global feeds meant to be read at world view.
 */

/** Manifest `minZoom` for an overlay; 0 when it isn't zoom-gated. */
export function useOverlayMinZoom(overlayId: string): number {
  const registry = useIntegrationRegistry();
  const env = useOptionalEnv();
  return useMemo(() => {
    if (overlayId === "traffic" && env?.trafficMinZoom !== undefined) return env.trafficMinZoom;
    const all = registry.getAll();
    // An integration that lost the id to another owner does not gate it.
    const { ignored } = resolveOverlayOwners(all);
    const match = all.find(
      (integration) => !ignored.has(integration.id) && overlayIdOf(integration) === overlayId,
    );
    return match?.frontend?.overlay?.minZoom ?? 0;
  }, [registry, overlayId, env?.trafficMinZoom]);
}

export interface OverlayZoomGate {
  /** Manifest threshold; 0 when ungated. */
  minZoom: number;
  /** True when the overlay is gated and the map is currently below it. */
  belowMinZoom: boolean;
}

/**
 * Resolve an overlay's gate against the live map zoom. Reads the shared map
 * store rather than subscribing each caller to map events, so the many layer
 * selector tiles don't each attach their own listener.
 */
export function useOverlayZoomGate(overlayId: string): OverlayZoomGate {
  const minZoom = useOverlayMinZoom(overlayId);
  const zoom = useMapStore((s) => s.zoom);
  return { minZoom, belowMinZoom: minZoom > 0 && zoom < minZoom };
}
