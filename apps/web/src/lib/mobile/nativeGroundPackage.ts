import {
  type BuildGroundPackageResult,
  buildGroundNavigationPackage,
  type LandmarkReference,
  type Route,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import type { StartGroundInput } from "./useStartNavigation";

/** The start package's bounds for voice-reference evidence. */
const MAX_PACKAGE_SIGNALS = 2_000;
const MAX_PACKAGE_SIGNAL_SPANS = 100;
const MAX_PACKAGE_LANDMARKS = 400;

/**
 * The traffic signals, landmarks and speed limits this page already knows for
 * `route`, for the native session's voice prompts and speed limit sign. Usually
 * nothing on a fresh start; the native session then fetches its own. Evidence
 * beyond the package bounds is left out whole: half a signal list would make
 * traffic-light counts wrong.
 */
function referencesFor(route: Route): {
  signalsAlong?: number[];
  signalSpans?: { from: number; to: number }[];
  landmarkReferences?: LandmarkReference[];
  capturedLiveSpeedLimits?: (number | null)[];
} {
  const {
    route: active,
    liveSpeedLimits,
    signalsAlong,
    signalSpans,
    landmarkReferences,
  } = useNavigationStore.getState();
  if (active !== route) return {};
  const signalsFit =
    signalsAlong !== null &&
    signalSpans.length > 0 &&
    signalsAlong.length <= MAX_PACKAGE_SIGNALS &&
    signalSpans.length <= MAX_PACKAGE_SIGNAL_SPANS;
  const landmarks =
    landmarkReferences?.route === route ? Object.values(landmarkReferences.byStep) : [];
  return {
    ...(signalsFit && { signalsAlong, signalSpans }),
    // The page keeps one limit per point, the package one per segment.
    ...(liveSpeedLimits && {
      capturedLiveSpeedLimits: liveSpeedLimits.slice(0, route.geometry.length - 1),
    }),
    ...(landmarks.length > 0 && { landmarkReferences: landmarks.slice(0, MAX_PACKAGE_LANDMARKS) }),
  };
}

/** The ground trip as the installed app takes it, to start or to follow from now on. */
export function nativeGroundPackage(input: StartGroundInput): BuildGroundPackageResult {
  const { voiceEnabled, keepScreenOn } = useNavigationStore.getState();
  return buildGroundNavigationPackage({
    journey: input.journey,
    parkingLeg: input.parkingLeg,
    route: input.route,
    alternatives: input.alternatives,
    mode: input.mode,
    destinationWaypoints: input.destinationWaypoints,
    routeProvider: input.routeProvider,
    routeSelectionIntent: input.routeSelectionIntent,
    routeOptions: input.routeOptions as unknown as Record<string, unknown>,
    locale: input.locale,
    units: input.units,
    settings: {
      voiceEnabled,
      keepScreenOn,
      voiceTiming: useSettingsStore.getState().voiceGuidanceTiming,
    },
    ...referencesFor(input.route),
  });
}
