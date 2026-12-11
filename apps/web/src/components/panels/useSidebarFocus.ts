import { type KeyboardEvent, useLayoutEffect } from "react";

export function useSidebarFocus(panel: HTMLElement | null, onDismiss?: () => void) {
  useLayoutEffect(() => {
    if (!panel) return;
    const opener = document.activeElement;
    if (opener && panel.contains(opener)) return;
    panel.focus({ preventScroll: true });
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

  return (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || !onDismiss || !panel) return;
    event.preventDefault();
    event.stopPropagation();
    onDismiss();
  };
}
