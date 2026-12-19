"use client";

import { type RefObject, useEffect } from "react";

/**
 * Scrolls the selected timeline row into view when selection originates
 * outside the list (for example from clicking a segment on the map).
 */
export function useTimelineEntryScroll(
  selectedEntryId: string | null,
  entryElements: RefObject<Map<string, HTMLButtonElement>>,
  selectionFromList: RefObject<string | null>,
) {
  useEffect(() => {
    if (!selectedEntryId) return;
    if (selectionFromList.current === selectedEntryId) {
      selectionFromList.current = null;
      return;
    }
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    entryElements.current.get(selectedEntryId)?.scrollIntoView({
      behavior: reduced ? "auto" : "smooth",
      block: "nearest",
    });
  }, [selectedEntryId, entryElements, selectionFromList]);
}
