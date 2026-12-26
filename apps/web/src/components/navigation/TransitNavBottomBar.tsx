"use client";

import Box from "@mui/material/Box";
import { useNavigationStore } from "@openmapx/core";
import { expectedArrivalMs, isTransitRide } from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { useNavigationMutations } from "@/lib/navigation/trip/useNavigationMutations";
import { transitClockText } from "@/lib/transitTime";
import { useNow } from "@/lib/useNow";
import { NavBottomBar } from "./NavBottomBar";

/** Seconds from `nowMs` until `arrivalMs`, clamped at zero (never negative). */
export function transitRemainingSeconds(arrivalMs: number, nowMs: number): number {
  if (Number.isNaN(arrivalMs)) return 0;
  return Math.max(0, (arrivalMs - nowMs) / 1000);
}

/**
 * Transit follow-along bottom bar. Reuses the driving {@link NavBottomBar} with
 * transit content: a live arrival countdown (instead of a static trip duration),
 * the scheduled arrival time, keep-screen-on, and End. Distance / voice /
 * overview are omitted — they don't apply to transit.
 *
 * The arrival is delay-aware: it tracks the realtime delay of the last vehicle
 * of the trip, with a "+N min" chip on the arrival line. A delay before a change
 * does not move the arrival while the connection holds, and
 * {@link TransitConnectionRisk} warns when it does not.
 */
export function TransitNavBottomBar({
  itinerary,
  menuToggle,
}: {
  itinerary: TripItinerary;
  /** Trailing control that reveals the menu (a chevron on desktop; omitted on
   * mobile, where the sheet is dragged up instead). */
  menuToggle?: ReactNode;
}) {
  const t = useTranslations("navigation");
  const fmt = useDateTimeFormat();
  const { endNavigation } = useNavigationMutations();
  const now = useNow(1000);
  const captures = useNavigationStore((s) => s.transitCaptures);
  // Not the last one with a trip ID: without live data for the last vehicle, the
  // delay of an earlier one says nothing about the arrival.
  const lastRideIndex = itinerary.legs.findLastIndex(isTransitRide);
  const lastRide = itinerary.legs[lastRideIndex];

  // Against the plan, not the timetable: the plan's times already hold what was
  // late when it was made.
  const expectedMs = expectedArrivalMs(itinerary, captures, lastRideIndex);
  const delayMs = expectedMs === null ? 0 : expectedMs - Date.parse(lastRide?.endTime ?? "") || 0;
  const arrivalMs = new Date(itinerary.endTime).getTime() + delayMs;
  const durationRemaining = transitRemainingSeconds(arrivalMs, now);
  const delayMinutes = delayMs >= 60_000 ? Math.round(delayMs / 60_000) : 0;

  return (
    <NavBottomBar
      durationRemaining={durationRemaining}
      etaEpochMs={arrivalMs}
      onEnd={() => void endNavigation()}
      menuToggle={menuToggle}
      secondary={
        <>
          {t("arriveAt", {
            time: transitClockText(fmt.time, arrivalMs, itinerary.legs.at(-1)?.to),
          })}
          {delayMinutes >= 1 && (
            <Box component="span" sx={{ ml: 1, color: "error.main", fontWeight: 700 }}>
              {t("delayMinutes", { minutes: delayMinutes })}
            </Box>
          )}
        </>
      }
    />
  );
}
