"use client";

import { useEffect } from "react";

/** Keyboard navigation (`ArrowLeft`, `ArrowRight`, `Escape`) while the photo gallery is open. */
export function usePhotoGalleryKeyboard({
  open,
  onNext,
  onPrev,
  onClose,
}: {
  open: boolean;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") onNext();
      else if (e.key === "ArrowLeft") onPrev();
      else if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, onNext, onPrev, onClose]);
}
