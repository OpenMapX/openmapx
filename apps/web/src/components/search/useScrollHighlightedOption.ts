"use client";

import { type RefObject, useEffect } from "react";

/** Scrolls the currently highlighted listbox option into view when keyboard navigation moves it. */
export function useScrollHighlightedOption(
  activeRef: RefObject<HTMLLIElement | null>,
  highlightedIndex: number,
): void {
  useEffect(() => {
    if (highlightedIndex >= 0) {
      activeRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [activeRef, highlightedIndex]);
}
