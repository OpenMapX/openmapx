"use client";

import {
  buildGroundNavigationPackage,
  encodeJourneyIntent,
  type GroundNavigationSettings,
  type JourneyIntent,
  journeyDraft,
  type LandmarkReference,
  type LngLat,
  type NavigationRouteOptions,
  type RoadConditionRouteImpact,
  type Route,
  sessionOwner,
  type TransitReplanOptions,
  type TravelMode,
  useDirectionsStore,
  useNavigationStore,
  useSession,
  useSettingsStore,
} from "@openmapx/core";
import type { ApiClient } from "@openmapx/core/navigation/api";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { useCallback } from "react";
import { useNavigationViewReady } from "../navigation/navigationViewLoaders";
import { useMobileRuntimeContext } from "./MobileRuntimeProvider";
import { degradedLegIndices, prepareTransitStart } from "./transitCapture";

/**
 * Starting a trip under whichever authority is actually in charge.
 *
 * Browser starts update the store directly. In the shell, native start handles
 * permissions and the first authoritative snapshot makes navigation visible.
 */

export type StartFailure =
  | "aborted"
  | "invalid-route"
  | "route-too-large"
  | "permission-denied"
  | "unavailable"
  | "incompatible"
  | "timeout"
  | "rejected";

export interface StartGroundInput {
  journey?: JourneyIntent;
  parkingLeg?: boolean;
  /** Keep the original browser owner across legs, including anonymous or unknown. */
  continuationOwnerId?: string | null | undefined;
  route: Route;
  alternatives?: readonly Route[];
  mode: TravelMode;
  destinationWaypoints: readonly LngLat[];
  routeProvider?: string;
  routeSelectionIntent: "automatic" | "userSelected";
  routeOptions: NavigationRouteOptions;
  roadConditionImpact?: RoadConditionRouteImpact;
  locale: "en" | "de";
  units: "metric" | "imperial";
}

export interface StartTransitInput {
  itinerary: TripItinerary;
  /** Used to capture each ridden leg's stops before the session starts. */
  client: ApiClient;
  replanOptions?: TransitReplanOptions;
  locale: "en" | "de";
  units: "metric" | "imperial";
  signal?: AbortSignal;
  /** Reports which legs will run on schedule data alone. */
  onCaptured?: (degradedLegIndices: readonly number[]) => void;
}

export type StartResult = { ok: true } | { ok: false; code: StartFailure };

/** The start package's bounds for voice-reference evidence. */
const MAX_PACKAGE_SIGNALS = 2_000;
const MAX_PACKAGE_SIGNAL_SPANS = 100;
const MAX_PACKAGE_LANDMARKS = 400;

/**
 * The traffic signals and landmarks this page already knows for `route`, for
 * the native session's voice prompts. Usually nothing on a fresh start; the
 * native session then fetches its own. Evidence beyond the package bounds is
 * left out whole: half a signal list would make traffic-light counts wrong.
 */
function referencesFor(route: Route): {
  signalsAlong?: number[];
  signalSpans?: { from: number; to: number }[];
  landmarkReferences?: LandmarkReference[];
} {
  const {
    route: active,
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
    ...(landmarks.length > 0 && { landmarkReferences: landmarks.slice(0, MAX_PACKAGE_LANDMARKS) }),
  };
}

export function useStartNavigation() {
  const runtime = useMobileRuntimeContext();
  const ownerId = sessionOwner(useSession());
  const viewReady = useNavigationViewReady();

  const startGround = useCallback(
    async (input: StartGroundInput): Promise<StartResult> => {
      const store = useNavigationStore.getState();

      if (runtime.browserAuthority) {
        // Without its screen a started trip would leave a bare map.
        if (!(await viewReady("ground"))) return { ok: false, code: "unavailable" };
        store.startGroundNavigation(
          input.route,
          input.mode,
          [...input.destinationWaypoints],
          [...(input.alternatives ?? [])],
          input.routeProvider,
          {
            ownerId: "continuationOwnerId" in input ? input.continuationOwnerId : ownerId,
            journey: input.journey,
            parkingLeg: input.parkingLeg,
            routeIntent: input.routeSelectionIntent,
            routeOptions: input.routeOptions,
            roadConditionImpact: input.roadConditionImpact,
          },
        );
        return { ok: true };
      }

      if (!runtime.commands || runtime.state !== "native-compatible") {
        // Negotiating, incompatible, or errored. None of them is permission to
        // start a second engine here.
        return {
          ok: false,
          code: runtime.state === "native-incompatible" ? "incompatible" : "unavailable",
        };
      }

      const settings: GroundNavigationSettings = {
        voiceEnabled: store.voiceEnabled,
        keepScreenOn: store.keepScreenOn,
        voiceTiming: useSettingsStore.getState().voiceGuidanceTiming,
      };

      const built = buildGroundNavigationPackage({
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
        settings,
        ...referencesFor(input.route),
      });
      if (!built.ok) {
        return {
          ok: false,
          code: built.code === "route-too-large" ? "route-too-large" : "invalid-route",
        };
      }

      try {
        // Nothing is written to the store here: the authoritative snapshot that
        // follows `session.started` is what makes the session visible, so there
        // is no half-started state to undo if any of this fails.
        await runtime.commands.start(built.startPackage);
        return { ok: true };
      } catch (error) {
        const code = (error as { code?: StartFailure }).code;
        return { ok: false, code: code ?? "rejected" };
      }
    },
    [runtime, ownerId, viewReady],
  );

  const startTransit = useCallback(
    async (input: StartTransitInput): Promise<StartResult> => {
      const store = useNavigationStore.getState();

      const directions = useDirectionsStore.getState();
      const draft = journeyDraft(directions);
      if (directions.transitSelection) {
        // Imported stations complete missing ends only for this navigation session.
        // Empty intermediate slots have no stop to visit.
        const first = input.itinerary.legs[0]?.from;
        const last = input.itinerary.legs.at(-1)?.to;
        draft.waypoints = draft.waypoints
          .map((stop, i) => {
            if (stop.coords) return stop;
            const endpoint = i === 0 ? first : i === draft.waypoints.length - 1 ? last : undefined;
            return endpoint
              ? { ...stop, coords: [endpoint.lng, endpoint.lat] as LngLat, label: endpoint.name }
              : stop;
          })
          .filter((stop) => stop.coords);
      }
      const journey =
        draft.mode === "transit" ? (encodeJourneyIntent(draft) ?? undefined) : undefined;
      if (runtime.browserAuthority) {
        if (!(await viewReady("transit"))) return { ok: false, code: "unavailable" };
        store.startTransitNavigation(input.itinerary, input.replanOptions, journey);
        return { ok: true };
      }

      if (!runtime.commands || runtime.state !== "native-compatible") {
        return {
          ok: false,
          code: runtime.state === "native-incompatible" ? "incompatible" : "unavailable",
        };
      }

      // Captured while the connection still works. Underground, the stop count
      // this produces is the only thing the rider has.
      const prepared = await prepareTransitStart({
        journey,
        itinerary: input.itinerary,
        client: input.client,
        locale: input.locale,
        units: input.units,
        settings: {
          voiceEnabled: store.voiceEnabled,
          keepScreenOn: store.keepScreenOn,
          alightAlertsEnabled: true,
        },
        replanOptions: input.replanOptions as unknown as Record<string, unknown> | undefined,
        capturedAtMs: Date.now(),
        signal: input.signal,
      });
      if (!prepared.ok) {
        return { ok: false, code: prepared.code === "aborted" ? "aborted" : "invalid-route" };
      }
      input.onCaptured?.(degradedLegIndices(input.itinerary, prepared.outcomes));

      try {
        await runtime.commands.start(prepared.startPackage);
        return { ok: true };
      } catch (error) {
        const code = (error as { code?: StartFailure }).code;
        return { ok: false, code: code ?? "rejected" };
      }
    },
    [runtime, viewReady],
  );

  return { startGround, startTransit, browserAuthority: runtime.browserAuthority } as const;
}
