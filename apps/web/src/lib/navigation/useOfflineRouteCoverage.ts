"use client";

import { type LngLat, travellerPosition, useNavigationStore } from "@openmapx/core";
import { useEffect, useState } from "react";
import { OFFLINE_PACKAGE_CHANGED_EVENT } from "../offlineAreas/packageDownload";
import type { OfflinePackageResolver } from "../offlineAreas/packageResolver";
import { ensureOfflinePackageRuntime } from "../offlineAreas/runtime";
import {
  getOfflineRouteCoverage,
  type OfflineRouteCoverage,
  sameOfflineRouteCoverage,
} from "./offlineRouteCoverage";

export interface RoutePosition {
  geometry: LngLat[];
  /** The last position on the route; its start before there is one. */
  position: LngLat | undefined;
}

const NO_COVERAGE: OfflineRouteCoverage = { kind: "not-downloaded", packageIds: [] };

/**
 * Whether downloaded maps cover the road trip under way, or `saved` while that
 * waits to be resumed. It follows the position and the downloaded maps, and
 * renders anew only when the answer changes.
 */
export function useOfflineRouteCoverage(saved: RoutePosition | null): OfflineRouteCoverage {
  const [packages, setPackages] = useState<{ resolver?: OfflinePackageResolver }>({});
  const [coverage, setCoverage] = useState(NO_COVERAGE);

  useEffect(() => {
    let latest = 0;
    const discover = () => {
      latest += 1;
      const discovery = latest;
      void ensureOfflinePackageRuntime().then((resolver) => {
        if (discovery === latest) setPackages({ resolver });
      });
    };
    discover();
    window.addEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, discover);
    return () => {
      latest = -1;
      window.removeEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, discover);
    };
  }, []);

  useEffect(() => {
    const { resolver } = packages;
    const publish = (next: OfflineRouteCoverage) =>
      setCoverage((previous) => (sameOfflineRouteCoverage(previous, next) ? previous : next));
    if (!resolver) {
      publish(NO_COVERAGE);
      return;
    }
    let route: { geometry: LngLat[]; packageIds: string[] } | null = null;
    const update = ({ geometry, position = geometry[0] }: RoutePosition) => {
      if (!position) return;
      if (route?.geometry !== geometry) {
        route = { geometry, packageIds: resolver.packageIdsForGeometry(geometry) };
      }
      publish(
        getOfflineRouteCoverage({
          coordinate: position,
          routePackageIds: route.packageIds,
          resolver,
        }),
      );
    };
    if (saved) {
      update(saved);
      return;
    }
    const follow = ({ route, progress }: ReturnType<typeof useNavigationStore.getState>) => {
      if (route)
        update({
          geometry: route.geometry,
          position: progress ? travellerPosition(progress) : undefined,
        });
    };
    follow(useNavigationStore.getState());
    return useNavigationStore.subscribe(follow);
  }, [packages, saved]);

  return coverage;
}
