"use client";

import { type RefObject, useCallback, useEffect, useState } from "react";
import { useAnimationFrame } from "@/hooks/useTimers";

export interface LegalScrollSection {
  id: string;
}

/**
 * Tracks the active legal section as the document container scrolls, scrolls to
 * an initial URL hash on mount, and exposes a smooth-scroll handler for nav links.
 */
export function useLegalSectionScroll(
  contentRef: RefObject<HTMLDivElement | null>,
  sections: readonly LegalScrollSection[],
) {
  const hashScrollFrame = useAnimationFrame();
  const [activeId, setActiveId] = useState(sections[0]?.id ?? "");

  useEffect(() => {
    const container = contentRef.current;
    if (!container || sections.length === 0) return;

    const handleScroll = () => {
      let current = sections[0]?.id ?? "";
      for (const s of sections) {
        const el = container.querySelector(`#${CSS.escape(s.id)}`);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const containerRect = container.getBoundingClientRect();
        if (rect.top - containerRect.top <= 80) current = s.id;
      }
      setActiveId(current);
    };

    container.addEventListener("scroll", handleScroll, { passive: true });
    handleScroll();
    return () => container.removeEventListener("scroll", handleScroll);
  }, [contentRef, sections]);

  // Handle hash navigation (e.g. /terms#data-sources)
  useEffect(() => {
    const hash = window.location.hash.slice(1);
    if (!hash) return;
    hashScrollFrame.schedule(() => {
      const el = contentRef.current?.querySelector(`#${CSS.escape(hash)}`);
      if (el) el.scrollIntoView({ block: "start" });
    });
    return () => hashScrollFrame.cancel();
  }, [contentRef, hashScrollFrame]);

  const scrollToSection = useCallback(
    (id: string) => {
      const el = contentRef.current?.querySelector(`#${CSS.escape(id)}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        setActiveId(id);
        window.history.replaceState(null, "", `#${id}`);
      }
    },
    [contentRef],
  );

  return { activeId, scrollToSection };
}
