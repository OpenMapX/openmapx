"use client";

import {
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";

interface PanelScroll {
  el: HTMLElement;
  /** Where the panel was last seen scrolled to. A shorter view moves `el` before anyone can ask it. */
  top: number;
  /** Where each opener of the detail views on show was scrolled to, outermost first. */
  openers: number[];
  /** The view that appears now was already open: it is returned to, not opened. */
  returning: boolean;
}

export const PanelScrollContext = createContext<RefObject<PanelScroll | null> | null>(null);

/** Follows `el`, the element a panel shell scrolls its content in. For `PanelScrollContext`. */
export function usePanelScroll(el: HTMLElement | null): RefObject<PanelScroll | null> {
  const ref = useRef<PanelScroll | null>(null);
  useEffect(() => {
    if (!el) return;
    const scroll: PanelScroll = { el, top: el.scrollTop, openers: [], returning: false };
    ref.current = scroll;
    const follow = () => {
      scroll.top = el.scrollTop;
    };
    el.addEventListener("scroll", follow, { passive: true });
    return () => {
      el.removeEventListener("scroll", follow);
      ref.current = null;
    };
  }, [el]);
  return ref;
}

/**
 * Shows a detail view from its top, although it takes the place of a view that
 * may be scrolled far down, and returns there when the view is left. The
 * returned function announces that: call it before closing the view.
 */
export function useDetailScroll(active: boolean): () => void {
  const panel = useContext(PanelScrollContext);
  const shown = useRef(false);
  const leaving = useRef(false);
  useLayoutEffect(() => {
    const scroll = panel?.current;
    if (!active || !scroll) return;
    // Strict Mode runs the effect of one view twice.
    if (!scroll.returning && !shown.current) {
      scroll.openers.push(scroll.top);
      scroll.el.scrollTop = 0;
    }
    shown.current = true;
    return () => {
      if (!leaving.current) return;
      const top = scroll.openers.pop() ?? 0;
      scroll.returning = true;
      // The opener takes its place back in this same commit.
      queueMicrotask(() => {
        scroll.returning = false;
        scroll.el.scrollTop = top;
      });
    };
  }, [active, panel]);
  return useCallback(() => {
    leaving.current = true;
  }, []);
}
