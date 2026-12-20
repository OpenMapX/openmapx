"use client";

import type { ElevationPoint } from "@openmapx/core";
import { useEffect } from "react";
import { useElevationHover } from "./ElevationHoverContext";

const EMPTY_POINTS: ElevationPoint[] = [];

/**
 * Publishes the active elevation profile points to `ElevationHoverContext`
 * and clears them when the profile unmounts.
 */
export function useSyncElevationHoverPoints(points: ElevationPoint[] | undefined): void {
  const { setPoints } = useElevationHover();

  useEffect(() => {
    setPoints(points ?? EMPTY_POINTS);
    return () => setPoints(EMPTY_POINTS);
  }, [points, setPoints]);
}
