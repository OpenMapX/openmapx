"use client";

import { AD_HOC_CATEGORY_ID, type BoundingBox, useCategorySearchStore } from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { type RefObject, useEffect, useRef } from "react";

interface CategoryMapSyncOptions {
  activeCategory: string | null;
  isViewportText: boolean;
  autoRefresh: boolean;
  mapRef: RefObject<maplibregl.Map | null>;
  mapReady: boolean;
  setSearchBbox: (bbox: BoundingBox) => void;
  setMapMoved: (moved: boolean) => void;
}

/**
 * Triggers initial bounds search when a category becomes active and subscribes
 * to MapLibre `moveend` events to auto-refresh or reveal the "Search this area"
 * affordance.
 */
export function useCategoryMapSync({
  activeCategory,
  isViewportText,
  autoRefresh,
  mapRef,
  mapReady,
  setSearchBbox,
  setMapMoved,
}: CategoryMapSyncOptions) {
  const prevCategoryRef = useRef<string | null>(null);

  // Auto-search when category becomes active or changes
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional trigger on activeCategory change
  useEffect(() => {
    if (!activeCategory || !mapRef.current || !mapReady) return;
    if (activeCategory === prevCategoryRef.current) return;
    prevCategoryRef.current = activeCategory;

    const search = useCategorySearchStore.getState();
    if (
      activeCategory === AD_HOC_CATEGORY_ID &&
      search.searchBbox !== null &&
      search.nlpSearchRevision === search.searchRevision
    ) {
      setMapMoved(false);
      return;
    }

    const bounds = mapRef.current.getBounds();
    setSearchBbox({
      west: bounds.getWest(),
      south: bounds.getSouth(),
      east: bounds.getEast(),
      north: bounds.getNorth(),
    });
    setMapMoved(false);
  }, [activeCategory, mapReady]);

  // Clear prev category ref when category is cleared
  useEffect(() => {
    if (!activeCategory) {
      prevCategoryRef.current = null;
      setMapMoved(false);
    }
  }, [activeCategory, setMapMoved]);

  // Map movement: auto-refresh the search when enabled, otherwise show the
  // manual "Search this area" chip.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || (!activeCategory && !isViewportText)) return;

    const onMoveEnd = (e: maplibregl.MapLibreEvent) => {
      // Ignore app-driven camera moves (flyTo on result select, fitBounds on
      // launch — tagged with `programmatic`). Only react to real user pan/zoom.
      if ((e as { programmatic?: boolean }).programmatic) return;
      if (autoRefresh) {
        const b = map.getBounds();
        setSearchBbox({
          west: b.getWest(),
          south: b.getSouth(),
          east: b.getEast(),
          north: b.getNorth(),
        });
        setMapMoved(false);
      } else {
        setMapMoved(true);
      }
    };
    map.on("moveend", onMoveEnd);
    return () => {
      map.off("moveend", onMoveEnd);
    };
  }, [mapRef, mapReady, activeCategory, isViewportText, autoRefresh, setSearchBbox, setMapMoved]);
}
