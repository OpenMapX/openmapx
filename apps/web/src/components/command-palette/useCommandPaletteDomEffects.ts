"use client";

import { type RefObject, useEffect } from "react";
import { useAnimationFrame } from "@/hooks/useTimers";

/**
 * Selects the command palette input text on re-open and keeps the highlighted
 * command row scrolled into view during keyboard navigation.
 */
export function useCommandPaletteDomEffects({
  isOpen,
  inputRef,
  highlightedCommandId,
}: {
  isOpen: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  highlightedCommandId: string | undefined;
}): void {
  const selectInputFrame = useAnimationFrame();

  useEffect(() => {
    if (!isOpen) return;
    // Auto-select existing text on re-open
    selectInputFrame.schedule(() => inputRef.current?.select());
    return () => selectInputFrame.cancel();
  }, [isOpen, inputRef, selectInputFrame]);

  useEffect(() => {
    if (!highlightedCommandId) return;
    const el = document.getElementById(`command-row-${highlightedCommandId}`);
    el?.scrollIntoView({ block: "nearest" });
  }, [highlightedCommandId]);
}
