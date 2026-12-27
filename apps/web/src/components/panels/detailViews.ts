"use client";

import { createContext, useContext, useEffect, useRef } from "react";

/** The side panel and the place card beside it, which can each show a detail view. */
type PanelSlot = "sidebar" | "detail";

export const PanelSlotContext = createContext<PanelSlot>("sidebar");

/** How to leave each detail view on show, the innermost last. */
const openViews: Record<PanelSlot, (() => void)[]> = { sidebar: [], detail: [] };

/** Lets Escape leave a detail view, which has to be done before its panel closes. */
export function useDetailView(active: boolean, onLeave: () => void): void {
  const slot = useContext(PanelSlotContext);
  const onLeaveRef = useRef(onLeave);
  useEffect(() => {
    onLeaveRef.current = onLeave;
  });
  useEffect(() => {
    if (!active) return;
    const views = openViews[slot];
    const leave = () => onLeaveRef.current();
    views.push(leave);
    return () => {
      views.splice(views.indexOf(leave), 1);
    };
  }, [active, slot]);
}

/** Leaves the innermost detail view of a panel. Returns false when it shows none. */
export function leaveDetailView(slot: PanelSlot): boolean {
  const leave = openViews[slot].at(-1);
  leave?.();
  return leave !== undefined;
}
