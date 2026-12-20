"use client";

import { useEffect, useRef } from "react";
import { consumeContributeCallbackMarker } from "./OsmContributionDialog";

/**
 * Reopens the OSM contribution flow once on mount when returning from the
 * OAuth consent screen and strips the callback marker from `window.history`.
 */
export function useContributeCallbackMarker(onMarkerFound: () => void) {
  const onMarkerRef = useRef(onMarkerFound);
  onMarkerRef.current = onMarkerFound;

  useEffect(() => {
    if (consumeContributeCallbackMarker()) onMarkerRef.current();
  }, []);
}
