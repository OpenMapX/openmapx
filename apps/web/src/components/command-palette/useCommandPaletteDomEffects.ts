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
  visible,
  highlight,
}: {
  isOpen: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  visible: readonly { id: string }[];
  highlight: number;
}): void {
  const selectInputFrame = useAnimationFrame();

  useEffect(() => {
    if (!isOpen) return;
    // Auto-select existing text on re-open
    selectInputFrame.schedule(() => inputRef.current?.select());
    return () => selectInputFrame.cancel();
  }, [isOpen, inputRef, selectInputFrame]);

  useEffect(() => {
    const item = visible[highlight];
    if (!item) return;
    const el = document.getElementById(`command-row-${item.id}`);
    el?.scrollIntoView({ block: "nearest" });
  }, [highlight, visible]);
}
