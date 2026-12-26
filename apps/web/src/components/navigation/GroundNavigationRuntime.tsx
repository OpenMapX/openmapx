"use client";

import { useNavigationStore } from "@openmapx/core";
import { useMapAttributions } from "@/integration-api/overlay/useMapAttributions";
import { OSM_ATTRIBUTION } from "@/lib/map";
import { useTripHaptics } from "@/lib/navigation/trip/useTripHaptics";
import { useNavCamera } from "@/lib/navigation/useNavCamera";
import { useNavLaneGuidance } from "@/lib/navigation/useNavLaneGuidance";
import { PageTripRuntime } from "./PageTripRuntime";

const OSM_CREDIT = [OSM_ATTRIBUTION];
const NO_CREDIT: typeof OSM_CREDIT = [];

/**
 * Every side effect a live ground trip needs, with no visual output of its
 * own. Mounted only while ground navigation is active (`status !== "idle" &&
 * kind === "ground"`, the same predicate the gate uses to decide whether to
 * render the chrome at all), so starting/ending a trip cleanly starts/tears
 * down GPS watching, the camera loop, and the wake lock instead of running
 * them self-gated for the whole life of the map page.
 */
export function GroundNavigationRuntime() {
  useNavCamera();
  useNavLaneGuidance();
  useTripHaptics();
  // A landmark is only heard, so its source is credited on the map.
  const namesLandmarks = useNavigationStore((s) => s.namesLandmarks);
  useMapAttributions("nav-landmark-references", namesLandmarks ? OSM_CREDIT : NO_CREDIT);
  return <PageTripRuntime />;
}
