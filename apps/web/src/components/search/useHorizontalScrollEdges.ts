"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Tracks whether a horizontally scrollable strip has overflow past its left
 * and/or right edges, updating on scroll and ResizeObserver changes (including
 * its first child, which resizes as items arrive).
 */
export function useHorizontalScrollEdges(el: HTMLDivElement | null) {
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScrollState = useCallback(() => {
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 0);
    // Fractional scroll positions on zoomed or high-DPI screens stop a pixel short of the end.
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, [el]);

  useEffect(() => {
    if (!el) return;
    updateScrollState();
    el.addEventListener("scroll", updateScrollState, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateScrollState);
    observer?.observe(el);
    if (el.firstElementChild) observer?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", updateScrollState);
      observer?.disconnect();
    };
  }, [el, updateScrollState]);

  return { canScrollLeft, canScrollRight };
}
