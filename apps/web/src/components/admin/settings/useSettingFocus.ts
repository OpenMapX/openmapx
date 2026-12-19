"use client";

import { useEffect } from "react";
import { createManagedTimeout } from "@/lib/timers";

export function useSettingFocus(focusKey: string | undefined, enabled: boolean): void {
  useEffect(() => {
    if (!focusKey || !enabled) return;
    const timer = createManagedTimeout();
    timer.schedule(() => {
      const element = document.getElementById(`setting-${focusKey}`);
      if (!element) return;
      element.scrollIntoView?.({ block: "center" });
      // Environment-managed inputs are disabled. Focus their explanation instead.
      element
        .querySelector<HTMLElement>(
          "input:enabled, textarea:enabled, button:enabled, [role=combobox]:not([aria-disabled=true]), [role=note]",
        )
        ?.focus();
    }, 0);
    return () => timer.cancel();
  }, [focusKey, enabled]);
}
