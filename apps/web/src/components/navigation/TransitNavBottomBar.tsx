"use client";

import Box from "@mui/material/Box";
import { useVehicleJourney } from "@openmapx/core";
import { alightingStop, isTransitRide } from "@openmapx/core/navigation";
import type { TripItinerary, TripLeg, VehicleJourneyStop } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { useNavigationMutations } from "@/lib/mobile/useNavigationMutations";
import { transitClockText } from "@/lib/transitTime";
import { useNow } from "@/lib/useNow";
import { NavBottomBar } from "./NavBottomBar";

/** Seconds from `nowMs` until `arrivalMs`, clamped at zero (never negative). */
export function transitRemainingSeconds(arrivalMs: number, nowMs: number): number {
  if (Number.isNaN(arrivalMs)) return 0;
  return Math.max(0, (arrivalMs - nowMs) / 1000);
}

/** The realtime arrival fields of a live journey stop that the delay math reads. */
type JourneyStopArrival = Pick<
  VehicleJourneyStop,
  "stopId" | "scheduledDeparture" | "scheduledArrival" | "expectedArrival" | "delaySeconds"
>;

/**
 * Live arrival delay (ms) for a transit leg, relative to what the plan
 * assumed: the alight stop's realtime `expectedArrival` minus the leg's planned
 * `endTime`. Positive = running late, negative = ahead. Measuring against the
 * plan (not the GTFS schedule) means any delay already baked into the itinerary
 * at plan time isn't double-counted — this only reflects drift since then. Zero
 * when there's no live data, no matching stop, or unparseable times (e.g. on a
 * walking leg with no `tripId`/journey).
 */
export function liveArrivalDelayMs(
  stops: JourneyStopArrival[] | undefined,
  leg: Pick<TripLeg, "from" | "to" | "endTime" | "scheduledStartTime" | "scheduledEndTime">,
): number {
  const stop = stops && alightingStop(stops, leg);
  if (!stop) return 0;
  const expectedMs = stop.expectedArrival
    ? new Date(stop.expectedArrival).getTime()
    : stop.scheduledArrival
      ? new Date(stop.scheduledArrival).getTime() + (stop.delaySeconds ?? 0) * 1000
      : Number.NaN;
  const plannedMs = new Date(leg.endTime).getTime();
  if (Number.isNaN(expectedMs) || Number.isNaN(plannedMs)) return 0;
  return expectedMs - plannedMs;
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
  const { browserAuthority } = useMobileRuntime();
  // Not the last one with a trip ID: without live data for the last vehicle, the
  // delay of an earlier one says nothing about the arrival.
  const lastRide = itinerary.legs.findLast(isTransitRide);
  const { data: journey } = useVehicleJourney(browserAuthority ? (lastRide?.tripId ?? null) : null);

  const delayMs = lastRide ? liveArrivalDelayMs(journey?.stops, lastRide) : 0;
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
