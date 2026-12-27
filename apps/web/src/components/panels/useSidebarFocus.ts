import { useSidebarStore } from "@openmapx/core";
import { useLayoutEffect } from "react";

/** Moves the focus into a panel that opens and back to its opener when it closes. */
export function useSidebarFocus(panel: HTMLElement | null, obscured = false, detail = false): void {
  const panelId = useSidebarStore((s) => (detail ? s.activeDetailId : s.activeSidebarId));
  useLayoutEffect(() => {
    if (!panel) return;
    const opener = document.activeElement;
    if (opener && panel.contains(opener)) return;
    return () => {
      if (
        opener instanceof HTMLElement &&
        opener.isConnected &&
        (panel.contains(document.activeElement) || document.activeElement === document.body)
      ) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [panel]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new panel shares the same shell and opener
  useLayoutEffect(() => {
    if (panel && !obscured && !panel.contains(document.activeElement)) {
      panel.focus({ preventScroll: true });
    }
  }, [panel, panelId, obscured]);
}
