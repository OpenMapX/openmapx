"use client";

import { useTravelTimeStore } from "@integrations/overlay-tool-travel-time/store";
import type { LngLat } from "@openmapx/core";
import { useEffect } from "react";

/**
 * Keeps the anchored travel-time overlay pinned to the Explore anchor and
 * deactivates it when leaving the Explore panel.
 */
export function useExploreTravelTimeSync(anchor: { coordinates: LngLat } | null) {
  // Keep the origin pinned to the anchor when Explore re-anchors to a new place.
  useEffect(() => {
    const tt = useTravelTimeStore.getState();
    if (tt.isActive && tt.anchored && anchor) tt.setOrigin(anchor.coordinates);
  }, [anchor]);

  // Turn the floating tool off when leaving Explore (panel unmounts).
  useEffect(() => {
    return () => {
      const tt = useTravelTimeStore.getState();
      if (tt.anchored) tt.deactivate();
    };
  }, []);
}
