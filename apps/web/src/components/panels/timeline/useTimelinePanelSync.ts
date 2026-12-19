"use client";

import { useSidebarStore } from "@openmapx/core";
import { useEffect } from "react";

/** Seeds the shared timeline store with today's date when none is selected yet. */
export function useDefaultTimelineDate(
  selectedDate: string | null,
  today: string,
  setSelectedDate: (date: string) => void,
) {
  useEffect(() => {
    if (selectedDate === null) setSelectedDate(today);
  }, [selectedDate, setSelectedDate, today]);
}

/** Closes the sidebar once session resolution confirms the user is signed out. */
export function useCloseTimelineWhenSignedOut(isPending: boolean, ownerId: string | null) {
  useEffect(() => {
    if (!isPending && !ownerId) useSidebarStore.getState().closeAll();
  }, [isPending, ownerId]);
}
