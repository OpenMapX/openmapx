"use client";

import { useSidebarStore } from "@openmapx/core";
import { useEffect } from "react";

/**
 * Defense-in-depth: closes the Saved sidebar once session resolution confirms
 * the user is not signed in (e.g. via a deep link like `?panel=saved`).
 */
export function useCloseSavedWhenSignedOut(isPending: boolean, userId: string | undefined) {
  useEffect(() => {
    if (isPending) return;
    if (!userId) {
      useSidebarStore.getState().closeAll();
    }
  }, [isPending, userId]);
}
