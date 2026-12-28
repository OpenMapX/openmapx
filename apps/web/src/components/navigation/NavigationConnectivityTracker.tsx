"use client";

import { useNavigationConnectivity } from "@/lib/navigation/navigationConnectivity";

/**
 * Keeps `navigationStore.connectivity` in step for the whole life of the map
 * page: the resume prompt and the planning screens read it before a trip runs.
 * Mounted as its own leaf (rather than inside the gate component body) so its
 * rare online/offline re-renders never cascade into the cold controls tree the
 * way a subscription in the gate itself would.
 */
export function NavigationConnectivityTracker() {
  useNavigationConnectivity();
  return null;
}
