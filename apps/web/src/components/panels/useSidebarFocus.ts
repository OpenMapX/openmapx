import { useSidebarStore } from "@openmapx/core";
import { type KeyboardEvent, useLayoutEffect } from "react";

export function useSidebarFocus(
  panel: HTMLElement | null,
  onDismiss?: () => void,
  obscured = false,
  detail = false,
) {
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

  return (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || !onDismiss || !panel) return;
    event.preventDefault();
    event.stopPropagation();
    onDismiss();
  };
}
