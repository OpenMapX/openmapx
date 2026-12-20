"use client";

import { useHotelSearchStore } from "@openmapx/core";
import { useEffect } from "react";

/**
 * Initialises default hotel check-in/check-out dates once on mount via
 * `getState()` so later store updates never overwrite user edits.
 */
export function useEnsureHotelSearchDefaults() {
  useEffect(() => {
    useHotelSearchStore.getState().ensureDefaults();
  }, []);
}
