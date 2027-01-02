"use client";

import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMap } from "@/integration-api/map/MapContext";

const overlap = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** The card open on the map, whichever layer opened it: MapLibre puts each straight into the map's element. */
function useOpenCard(): Element | null {
  const { mapRef, mapReady } = useMap();
  const [card, setCard] = useState<Element | null>(null);
  useEffect(() => {
    const container = mapReady ? mapRef.current?.getContainer() : undefined;
    if (!container) return;
    const read = () => setCard([...container.children].findLast(isCard) ?? null);
    read();
    const observer = new MutationObserver(read);
    observer.observe(container, { childList: true });
    return () => observer.disconnect();
  }, [mapRef, mapReady]);
  return card;
}
const isCard = (element: Element) => element.classList.contains("maplibregl-popup");

/**
 * Whether the legend makes room for a card that opened underneath it. It does
 * until the card closes, or until the reader asks for the legend again.
 */
export function useCardUnderLegend(legendRef: RefObject<HTMLElement | null>): {
  folded: boolean;
  unfold: () => void;
} {
  const card = useOpenCard();
  const [foldedFor, setFoldedFor] = useState<Element | null>(null);
  const unfoldedOver = useRef<Element | null>(null);

  useLayoutEffect(() => {
    if (!card) return;
    const look = () => {
      const legend = legendRef.current;
      if (!legend || unfoldedOver.current === card) return;
      const content = card.querySelector(".maplibregl-popup-content") ?? card;
      if (overlap(content.getBoundingClientRect(), legend.getBoundingClientRect()))
        setFoldedFor(card);
    };
    look();
    // Some cards get their content, and so their size, a moment later.
    const observer = new ResizeObserver(look);
    observer.observe(card.querySelector(".maplibregl-popup-content") ?? card);
    return () => observer.disconnect();
  }, [card, legendRef]);

  return {
    folded: card !== null && foldedFor === card,
    unfold: () => {
      unfoldedOver.current = card;
      setFoldedFor(null);
    },
  };
}
