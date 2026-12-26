"use client";

import { useSidebarStore } from "@openmapx/core";
import { useEffect } from "react";

/** Closes the sidebar once session resolution confirms the user is signed out. */
export function useCloseTimelineWhenSignedOut(isPending: boolean, ownerId: string | null) {
  useEffect(() => {
    if (!isPending && !ownerId) useSidebarStore.getState().closeAll();
  }, [isPending, ownerId]);
}
