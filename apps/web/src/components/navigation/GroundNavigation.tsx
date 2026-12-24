"use client";

import type { OfflineRouteCoverage } from "@/lib/navigation/offlineRouteCoverage";
import { GroundNavigationChrome } from "./GroundNavigationChrome";
import { GroundNavigationRuntime } from "./GroundNavigationRuntime";

/** Everything a live ground trip runs and shows. */
export function GroundNavigation({ coverage }: { coverage: OfflineRouteCoverage }) {
  return (
    <>
      <GroundNavigationRuntime />
      <GroundNavigationChrome coverage={coverage} />
    </>
  );
}
