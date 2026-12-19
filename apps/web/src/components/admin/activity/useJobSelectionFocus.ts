"use client";

import { type RefObject, useEffect } from "react";

export function revealJob(element: HTMLElement | null): void {
  element?.focus({ preventScroll: true });
  element?.scrollIntoView?.({ block: "start" });
}

export function useJobSelectionFocus(
  selectedKey: string | null,
  detail: RefObject<HTMLElement | null>,
  opener: RefObject<HTMLButtonElement | null>,
): void {
  useEffect(() => {
    if (!opener.current) return;
    if (selectedKey) {
      revealJob(detail.current);
    } else {
      opener.current.focus();
      opener.current = null;
    }
  }, [selectedKey, detail, opener]);
}
