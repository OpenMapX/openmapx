"use client";
import type { AttributionPresentationGroup } from "@openmapx/core/attribution";
import { createContext, type ReactNode, useContext, useLayoutEffect, useState } from "react";
import { create, useStore } from "zustand";

const createCredits = () =>
  create<{ credits: AttributionPresentationGroup | null }>(() => ({ credits: null }));
export const useVisibleMapCredits = createCredits();
const PairedMap = createContext<ReturnType<typeof createCredits> | null>(null);

/** A public share owns its map and content. Never let a minimap cover another view. */
export function VisibleMapCreditsProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createCredits);
  return <PairedMap.Provider value={store}>{children}</PairedMap.Provider>;
}

export function useMatchingMapCredits(enabled: boolean) {
  const store = useContext(PairedMap) ?? useVisibleMapCredits;
  return useStore(store, (state) => (enabled ? state.credits : null));
}

export function usePublishVisibleMapCredits(
  scope: "main" | "paired" | null,
  credits: AttributionPresentationGroup,
) {
  const pair = useContext(PairedMap);
  const store = scope === "paired" ? pair : scope === "main" ? useVisibleMapCredits : null;
  const [strip, setStrip] = useState<HTMLElement | null>(null);
  const [visible, setVisible] = useState<HTMLElement | null>(null);
  const populated = credits.fullHtml.length > 0;
  useLayoutEffect(() => {
    if (!store || !populated || !strip || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry) return;
        setVisible(
          entry.isIntersecting &&
            entry.intersectionRatio >= 0.99 &&
            entry.intersectionRect.height > 0
            ? strip
            : null,
        );
      },
      { threshold: 0.99 },
    );
    observer.observe(strip);
    return () => {
      observer.disconnect();
      setVisible(null);
    };
  }, [store, populated, strip]);

  useLayoutEffect(() => {
    if (!strip || visible !== strip || !store || !populated) return;
    store.setState({ credits });
    return () => store.setState({ credits: null });
  }, [strip, visible, store, populated, credits]);
  return setStrip;
}
