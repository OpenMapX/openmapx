"use client";

import { useDataSourceStore } from "@openmapx/core";
import { type RefObject, useEffect } from "react";
import type { Detent } from "../sheet/detents";

/**
 * Reveals an area row when its zone is selected from the map, snapping a
 * mobile sheet to `mid` and acknowledging the map-originated inspection flag.
 */
export function useInspectedAreaScroll({
  id,
  expanded,
  fromMap,
  inSheet,
  snapTo,
  rowRef,
}: {
  id: string;
  expanded: boolean;
  fromMap: boolean;
  inSheet: boolean;
  snapTo: (detent: Detent) => void;
  rowRef: RefObject<HTMLDivElement | null>;
}) {
  useEffect(() => {
    if (!expanded || !fromMap) return;
    if (inSheet) snapTo("mid");
    // Reveal the full rule without moving an already-visible selection.
    rowRef.current?.scrollIntoView?.({ block: "nearest" });
    useDataSourceStore.getState().inspectArea(id);
  }, [expanded, fromMap, inSheet, snapTo, id, rowRef]);
}
