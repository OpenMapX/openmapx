"use client";
import { type RefObject, useEffect } from "react";

/** Recover focus when a result and its open credits dialog leave together. */
export function useCreditFocus(
  open: boolean,
  triggerRef: RefObject<HTMLButtonElement | null>,
  fallbackFocusTarget?: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (!open) return;
    const owner = fallbackFocusTarget?.current ?? triggerRef.current?.parentElement;
    const parent = owner?.parentElement;
    return () => {
      if (triggerRef.current?.isConnected) return;
      requestAnimationFrame(() => {
        if (
          document.activeElement !== document.body ||
          document.querySelector('[aria-modal="true"]')
        )
          return;
        const root = owner?.isConnected ? owner : parent;
        root
          ?.querySelector<HTMLElement>('button:not([disabled]),a[href],input,[tabindex="0"]')
          ?.focus({ preventScroll: true });
      });
    };
  }, [open, fallbackFocusTarget, triggerRef]);
}
