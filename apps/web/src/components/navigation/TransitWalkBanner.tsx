"use client";

import type { TransitProgress } from "@openmapx/core";
import {
  composeWalkInstruction,
  nextWalkManeuver,
  walkLegStepProgress,
  walkStepInfo,
} from "@openmapx/core/navigation";
import type { TripLeg } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { tripPlaceName } from "@/components/panels/directions/transitSummary";
import { useTripEndLabels } from "@/lib/navigation/useTripEndLabels";
import { ManeuverBanner } from "./ManeuverBanner";

/**
 * Turn-by-turn guidance for a transit WALK leg (access to the first stop, egress,
 * or a transfer walk). Reuses the driving {@link ManeuverBanner} — same card,
 * icons, "In {distance}" countdown and "Then…" preview — by mapping the MOTIS
 * walk steps onto its maneuver/instruction props. Tracks which step you're on
 * from the leg progress.
 */
export function TransitWalkBanner({
  leg,
  transitProgress,
  units,
}: {
  leg: TripLeg;
  transitProgress: TransitProgress | null;
  units: "metric" | "imperial";
}) {
  const t = useTranslations("navigation");

  const destination = tripPlaceName(leg.to, useTripEndLabels().destination);
  const steps = leg.steps ?? [];
  const fraction = transitProgress?.fractionAlongLeg ?? 0;
  const fallback = walkLegStepProgress(steps, fraction);
  const currentStepIndex = transitProgress?.currentWalkStepIndex ?? fallback.currentStepIndex;
  const distanceToNextStepMeters =
    transitProgress?.distanceToNextStepMeters ?? fallback.distanceToNextStepMeters;

  // What the banner shows skips the planner's bare "continue" steps, so it
  // counts down to the next real turn (or the stop) rather than to a
  // "Continue, then continue".
  const shown = nextWalkManeuver(steps, currentStepIndex, distanceToNextStepMeters);
  const then = shown.index === null ? null : nextWalkManeuver(steps, shown.index, 0);
  const shownStep = shown.index === null ? undefined : steps[shown.index];
  const shownInfo = shownStep ? walkStepInfo(shownStep) : null;
  const maneuver = shownInfo ? shownInfo.maneuver : { type: "arrive" };
  const shownInstruction = shownInfo
    ? composeWalkInstruction(shownInfo, t)
    : t("walkDir.arrive", { place: destination });
  const thenStep = then?.index != null ? steps[then.index] : undefined;
  const nextInfo = thenStep ? walkStepInfo(thenStep) : null;
  const nextInstruction = nextInfo
    ? composeWalkInstruction(nextInfo, t)
    : then
      ? t("walkDir.arrive", { place: destination })
      : undefined;
  return (
    <ManeuverBanner
      instruction={shownInstruction}
      distanceToManeuver={shown.distanceMeters}
      maneuver={maneuver}
      nextInstruction={nextInstruction}
      nextManeuver={nextInfo?.maneuver ?? (then ? { type: "arrive" } : undefined)}
      units={units}
    />
  );
}
