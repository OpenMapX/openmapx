"use client";

import { useEffect } from "react";

/** Keyboard navigation (`ArrowLeft`, `ArrowRight`) while the photo gallery is open. */
export function usePhotoGalleryKeyboard({
  open,
  onNext,
  onPrev,
}: {
  open: boolean;
  onNext: () => void;
  onPrev: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") onNext();
      else if (e.key === "ArrowLeft") onPrev();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, onNext, onPrev]);
}
