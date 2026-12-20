"use client";

import { useEffect } from "react";

/**
 * Tracks a floating card's bottom edge via `ResizeObserver` and publishes it
 * to a CSS custom property on `document.documentElement` so the mobile sheet
 * stops below the card when dragged fully open.
 */
export function useWaypointCardBottomVar(card: HTMLDivElement | null, cssVar: string) {
  useEffect(() => {
    if (!card) return;
    const root = document.documentElement;
    const update = () => root.style.setProperty(cssVar, `${card.getBoundingClientRect().bottom}px`);
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(card);
    return () => {
      observer?.disconnect();
      root.style.removeProperty(cssVar);
    };
  }, [card, cssVar]);
}
