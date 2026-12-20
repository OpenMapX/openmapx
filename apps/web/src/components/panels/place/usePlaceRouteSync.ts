"use client";

import { usePlaceStore } from "@openmapx/core";
import type { Departure, MergedRoute } from "@openmapx/mobility-core/transit";
import { useEffect } from "react";

/**
 * Keeps `usePlaceStore.activeRouteId` aligned with whichever transit detail
 * sub-view is open and clears any stale trip departure when a new place detail
 * session mounts.
 */
export function usePlaceRouteSync(
  activeTripDep: Departure | null,
  selectedRoute: MergedRoute | null,
) {
  const setActiveTripDep = usePlaceStore((s) => s.setActiveTripDep);
  const setActiveRouteId = usePlaceStore((s) => s.setActiveRouteId);

  // Sync active route into the store: TripDetailView takes priority over LineDetail
  useEffect(() => {
    if (activeTripDep) {
      setActiveRouteId(activeTripDep.route.id);
    } else {
      setActiveRouteId(selectedRoute?.id ?? null);
    }
  }, [activeTripDep, selectedRoute, setActiveRouteId]);

  // A new selection remounts this detail session; identity enrichment does not.
  // The selected trip lives in an external store and needs an explicit reset.
  useEffect(() => {
    setActiveTripDep(null);
  }, [setActiveTripDep]);
}
