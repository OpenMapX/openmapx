"use client";
import type { AttributionPresentationGroup } from "@openmapx/core/attribution";
import { type RefObject, useLayoutEffect, useState } from "react";
import { create } from "zustand";

// The registry can outlive a hidden layer or an entire map. Only the main
// footer can confirm which notices and disclosure are actually on screen.
export const useVisibleMapCredits = create<{ credits: AttributionPresentationGroup | null }>(
  () => ({ credits: null }),
);

export function usePublishVisibleMapCredits(
  footer: HTMLElement | null,
  ref: RefObject<HTMLElement | null>,
  credits: AttributionPresentationGroup,
) {
  const [visible, setVisible] = useState(false);
  const populated = credits.fullHtml.length > 0;
  useLayoutEffect(() => {
    const strip = ref.current;
    if (!footer || !populated || !strip || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry || strip !== ref.current) return;
        setVisible(
          entry.isIntersecting &&
            entry.intersectionRatio >= 0.99 &&
            entry.intersectionRect.height > 0,
        );
      },
      { threshold: 0.99 },
    );
    observer.observe(strip);
    return () => {
      observer.disconnect();
      setVisible(false);
    };
  }, [footer, populated, ref]);

  useLayoutEffect(() => {
    if (!visible || !footer || !populated) return;
    useVisibleMapCredits.setState({ credits });
    return () => useVisibleMapCredits.setState({ credits: null });
  }, [visible, footer, populated, credits]);
}
