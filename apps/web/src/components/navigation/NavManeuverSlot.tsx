"use client";

import {
  countryAtMeters,
  guidanceApproachMeters,
  guidanceLanesForStep,
  maneuverStartMeters,
  shouldPreviewNextStep,
  upcomingManeuverIndex,
  useCountryFromCoordinates,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { useMemo } from "react";
import { useMapAttributions } from "@/integration-api/overlay/useMapAttributions";
import { OSM_ATTRIBUTION } from "@/lib/map";
import { useNavLaneGuidanceStore } from "@/lib/navigation/laneGuidanceStore";
import { stepManeuver } from "@/lib/navigation/maneuverIcon";
import { ManeuverBanner } from "./ManeuverBanner";

const OSM_CREDIT = [OSM_ATTRIBUTION];
const NO_CREDIT: typeof OSM_CREDIT = [];

/**
 * The only piece of nav chrome that needs the upcoming-maneuver arithmetic on
 * every accepted fix. Subscribes to `progress` directly so re-computing it
 * re-renders just this banner, not the cold controls around it.
 */
export function NavManeuverSlot() {
  const route = useNavigationStore((s) => s.route);
  const progress = useNavigationStore((s) => s.progress);
  const mode = useNavigationStore((s) => s.mode);
  const units = useSettingsStore((s) => s.units);
  const routeCountries = useNavigationStore((s) => s.routeCountries);
  const guidanceByStep = useNavLaneGuidanceStore((s) => s.guidanceByStep);
  const guidanceRoute = useNavLaneGuidanceStore((s) => s.routeIdentity);

  // Show the nav chrome from the static route immediately on Start; live
  // position (progress) refines it once GPS fixes arrive. Without this, the
  // overlay is blank until the first fix — which never comes on devices that
  // deny or can't provide geolocation, so Start would appear to do nothing.
  const stepIndex = progress?.currentStepIndex ?? 0;
  // Surface the UPCOMING maneuver (at the end of the step you're driving), which
  // is what distanceToNextManeuver counts down to — not the one already done at
  // the start of the current step. Only the first step is shown itself, where it
  // says which way to set off, or where no other follows. `nextStep` is the one after
  // the shown one ("Then …").
  const firstStep = route?.steps[0];
  const settingOff =
    firstStep?.maneuver?.type === "depart" &&
    !!firstStep.instruction &&
    (route?.steps.length === 1 || (progress ? progress.atStart === true : mode === "walking"));
  const upcomingIndex =
    route && !settingOff ? upcomingManeuverIndex(stepIndex, route.steps.length) : 0;
  const step = route ? route.steps[upcomingIndex] : null;
  const nextStep = route ? route.steps[upcomingIndex + 1] : undefined;
  // Before the first fix, the maneuver is the whole current step away: a step's
  // distance is the road after its own maneuver, up to the next one.
  const distanceToManeuver =
    progress?.distanceToNextManeuver ?? route?.steps[stepIndex]?.distance ?? 0;
  const speedMps = progress?.speedMps ?? 0;
  // Detailed guidance becomes relevant only inside the approach window (a lead
  // time before the maneuver that stretches on the motorway) — so on a long
  // stretch neither the lanes nor the "Then …" preview clutter the banner.
  const approaching = distanceToManeuver <= guidanceApproachMeters(mode, speedMps);
  const lanesFor = (index: number) =>
    (guidanceRoute === route ? guidanceByStep.get(index)?.lanes : undefined) ??
    route?.steps[index]?.lanes;
  // Narrowed for a close second maneuver, exactly as the car card does.
  const resolvedLanes = route
    ? guidanceLanesForStep(
        route.steps,
        upcomingIndex,
        lanesFor(upcomingIndex),
        lanesFor(upcomingIndex + 1),
      )
    : step?.lanes;
  const showLanes = !!resolvedLanes?.length && approaching && !settingOff;
  // Preview the maneuver after this one only when it's both relevant (approaching)
  // and follows closely (a short gap), so back-to-back turns chain but far-apart
  // ones don't. At a stop on the way it is the way to go on from there.
  const showNextStep =
    !!nextStep &&
    (settingOff ||
      (approaching && step?.maneuver?.type === "arrive") ||
      shouldPreviewNextStep(
        mode,
        speedMps,
        distanceToManeuver,
        nextStep.duration,
        nextStep.distance,
      ));

  // Signs take the colours of the country they stand in: the countries along
  // the route come from its map-match, and one reverse geocode of the origin
  // covers engines without them. A route without signage never pays it.
  const hasSign = !!step?.sign;
  const signCountry = useMemo(
    () =>
      route && routeCountries && hasSign
        ? countryAtMeters(routeCountries, maneuverStartMeters(route, upcomingIndex))
        : undefined,
    [route, routeCountries, hasSign, upcomingIndex],
  );
  const { data: originCountry } = useCountryFromCoordinates(route?.geometry[0] ?? null, hasSign);
  const country = signCountry ?? originCountry;

  const usesOsmLanes =
    guidanceRoute === route && showLanes && guidanceByStep.get(upcomingIndex)?.source === "osm";
  useMapAttributions("nav-lane-guidance", usesOsmLanes ? OSM_CREDIT : NO_CREDIT);

  if (!step) return null;

  return (
    <ManeuverBanner
      instruction={step.instruction}
      distanceToManeuver={settingOff ? undefined : distanceToManeuver}
      maneuver={stepManeuver(route?.steps ?? [], upcomingIndex)}
      nextInstruction={showNextStep ? nextStep?.instruction : undefined}
      nextManeuver={showNextStep ? stepManeuver(route?.steps ?? [], upcomingIndex + 1) : undefined}
      lanes={showLanes ? resolvedLanes : undefined}
      laneSource={usesOsmLanes ? "osm" : "engine"}
      sign={step.sign}
      country={country}
      units={units}
      roadNames={step.roadNames}
    />
  );
}
