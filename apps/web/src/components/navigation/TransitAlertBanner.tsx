"use client";

import Box from "@mui/material/Box";
import { type TransitProgress, useNavigationStore } from "@openmapx/core";
import {
  collectActiveAlerts,
  isTransitRide,
  selectLegPlatform,
  skippedRideStop,
  upcomingSkippedRide,
} from "@openmapx/core/navigation";
import type { ServiceAlert, TripItinerary } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { AlertCard } from "@/components/panels/transit/AlertCard";
import { useMapAttributions } from "@/integration-api/overlay/useMapAttributions";
import { RADIUS } from "@/integration-api/runtime/theme";

/** Cap so a noisy feed can't push the banner over the map. */
const MAX_CARDS = 2;

/**
 * Surfaces service alerts/disruptions for the rest of the trip during transit
 * navigation — reusing the planning {@link AlertCard} — plus a prominent
 * cancellation card when a current/upcoming ride is cancelled. Shows the most
 * severe alerts first, capped. Renders nothing when there's nothing to say.
 */
export function TransitAlertBanner({
  itinerary,
  currentLegIndex,
  transitProgress,
}: {
  itinerary: TripItinerary;
  currentLegIndex: number;
  transitProgress: TransitProgress | null;
}) {
  const t = useTranslations("navigation");
  const captures = useNavigationStore((s) => s.transitCaptures);
  const legs = itinerary.legs;

  const cards: ServiceAlert[] = [];

  // A cancelled ride is the most urgent thing to say — synthesize a severe card
  // when the feed doesn't already carry an explicit alert for it.
  const cancelledLeg = legs.slice(Math.max(0, currentLegIndex)).find((l) => l.cancelled && l.route);
  if (cancelledLeg?.route) {
    cards.push({
      id: `cancel:${cancelledLeg.tripId ?? cancelledLeg.route.shortName}`,
      providers: [],
      severity: "severe",
      title: t("legCancelled", {
        line: cancelledLeg.route.shortName || cancelledLeg.route.longName || "",
      }),
      affectedRouteIds: [],
      affectedStopIds: [],
      activePeriods: [],
    });
  }

  // The leg banner covers the current ride. During access, the controls cover the next one.
  const currentLeg = legs[currentLegIndex];
  const skipped = upcomingSkippedRide(
    itinerary,
    captures,
    isTransitRide(currentLeg) ? currentLegIndex : currentLegIndex + 1,
  );
  useMapAttributions("nav-upcoming-skip", skipped?.contributors ?? []);
  if (skipped) {
    cards.push({
      id: `skip:${skipped.legIndex}:${skipped.event}`,
      providers: [],
      severity: "severe",
      title: t("rideStopSkipped", { line: skipped.line || t("thisService"), stop: skipped.stop }),
      affectedRouteIds: [],
      affectedStopIds: [],
      activePeriods: [],
    });
  }

  // Boarding platform changed for the ride you're about to catch: prominent while
  // you haven't boarded yet (it's moot once under way).
  const departed = transitProgress?.phase === "riding";
  const boarding =
    currentLeg?.route && !departed
      ? selectLegPlatform(itinerary, currentLeg, currentLegIndex, captures, "departure")
      : undefined;
  if (
    currentLeg?.route &&
    boarding?.changed &&
    boarding.code &&
    boarding.scheduledCode &&
    !skippedRideStop(itinerary, currentLegIndex, captures)
  ) {
    cards.push({
      id: `platform:${currentLeg.tripId ?? currentLeg.route.shortName}`,
      providers: [],
      severity: "warning",
      title: t("platformChanged", {
        line: currentLeg.route.shortName || currentLeg.route.longName || "",
        platform: boarding.code,
        scheduled: boarding.scheduledCode,
      }),
      affectedRouteIds: [],
      affectedStopIds: [],
      activePeriods: [],
    });
  }

  cards.push(...collectActiveAlerts(legs, currentLegIndex).map(({ alert }) => alert));

  const shown = cards.slice(0, MAX_CARDS);

  if (shown.length === 0) return null;

  return (
    <Box
      sx={{
        pointerEvents: "auto",
        display: "flex",
        flexDirection: "column",
        gap: 0.5,
        borderRadius: RADIUS.card,
        overflow: "hidden",
      }}
    >
      {shown.map((alert) => (
        <AlertCard key={alert.id} alert={alert} expandable={false} />
      ))}
    </Box>
  );
}
