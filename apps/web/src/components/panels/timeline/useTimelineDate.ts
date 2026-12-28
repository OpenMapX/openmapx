"use client";

import { usePersonalTimelineStore } from "@openmapx/core";
import { useEffect } from "react";
import { create } from "zustand";
import { useNow } from "@/lib/useNow";
import { calendarDateInTimeZone } from "./TimelineDayHeader";

/** One time for the panel and the map, so that both turn to the next day together. */
const useSharedNow = create<{ now: number | null }>(() => ({ now: null }));

/** The day the timeline shows: the chosen one, or else today in the connection's time zone. */
export function useTimelineDate(timeZone: string): { date: string; today: string } {
  const selectedDate = usePersonalTimelineStore((state) => state.selectedDate);
  const ownNow = useNow(30_000);
  const now = useSharedNow((state) => state.now) ?? ownNow;
  useEffect(() => useSharedNow.setState({ now: ownNow }), [ownNow]);
  // Else the timeline could open again with the day on which it was closed.
  useEffect(() => () => useSharedNow.setState({ now: null }), []);

  const today = calendarDateInTimeZone(new Date(now), timeZone);
  return { date: selectedDate ?? today, today };
}
