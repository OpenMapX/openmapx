"use client";

import { type Place, useLinkedTransitStops, usePlaceStore } from "@openmapx/core";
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
  place: Place,
) {
  const setActiveTripDep = usePlaceStore((s) => s.setActiveTripDep);
  const setActiveRouteId = usePlaceStore((s) => s.setActiveRouteId);

  // Share the exact stop sequence query between the panel and the map. Some
  // providers need a stop to find a departure and derive the line from its trip.
  const line = activeTripDep ? null : selectedRoute;
  const { data: linkedStops } = useLinkedTransitStops(line && !line.hintStopId ? place : null);
  const hintStopId = line
    ? line.hintStopId ||
      linkedStops?.find((stop) => stop.provider === line.providers[0])?.id ||
      linkedStops?.[0]?.id
    : undefined;
  const routeId = activeTripDep?.route.id ?? line?.id ?? null;

  useEffect(() => {
    setActiveRouteId(routeId, hintStopId);
  }, [routeId, hintStopId, setActiveRouteId]);

  // A new selection remounts this detail session; identity enrichment does not.
  // The selected trip lives in an external store and needs an explicit reset.
  useEffect(() => {
    setActiveTripDep(null);
  }, [setActiveTripDep]);

  return hintStopId;
}
