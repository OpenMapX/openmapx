"use client";

import { type RefObject, useEffect, useRef } from "react";
import type { Detent } from "@/components/panels/sheet/detents";
import { createManagedAnimationFrame } from "@/lib/timers";

/**
 * Scrolls the selected route stop row into view on the next animation frame
 * once a map pin tap occurs (waiting for a mobile sheet to reach `"full"`).
 */
export function useScrollSelectedRouteStop({
  scrollRequest,
  inSheet,
  detent,
  rowRef,
}: {
  scrollRequest: number;
  inSheet: boolean;
  detent: Detent;
  rowRef: RefObject<HTMLDivElement | null>;
}) {
  const scrolledFor = useRef(0);

  useEffect(() => {
    if (scrollRequest === 0 || scrolledFor.current === scrollRequest) return;
    if (inSheet && detent !== "full") return;
    const frame = createManagedAnimationFrame();
    frame.schedule(() => {
      scrolledFor.current = scrollRequest;
      rowRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    });
    return () => frame.cancel();
  }, [scrollRequest, inSheet, detent, rowRef]);
}
