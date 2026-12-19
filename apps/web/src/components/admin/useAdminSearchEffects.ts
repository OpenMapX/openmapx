"use client";

import { useEffect, useRef } from "react";

export function useAdminSearchShortcut(
  enabled: boolean,
  open: boolean,
  onToggle: () => void,
): void {
  const onToggleRef = useRef(onToggle);
  onToggleRef.current = onToggle;

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        enabled &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        // Keep the focus trap and dismissal history of an open drawer or confirmation intact.
        if (!open && document.querySelector('[aria-modal="true"]')) return;
        onToggleRef.current();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [enabled, open]);
}

export function useAdminSearchScrollSelected(open: boolean, selected: number): void {
  useEffect(() => {
    if (open) {
      document.getElementById(`admin-search-${selected}`)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [open, selected]);
}
