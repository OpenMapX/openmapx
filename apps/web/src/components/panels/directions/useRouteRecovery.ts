import type { TravelMode } from "@openmapx/core";
import {
  useCapabilities,
  useDirectionsStore,
  useSettingsStore,
  useTransitPlanningCapabilities,
} from "@openmapx/core";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  type RoutingEngine,
  useRoutingEngineCatalog,
  useRoutingEngines,
} from "@/lib/useRoutingEngines";
import { isTimedGroundMode } from "./directionsRequests";
import {
  GROUND_FALLBACK_MODES,
  type GroundFallbackMode,
  type RouteRecoveryActions,
} from "./RouteResultStates";

interface RouteRecoveryInput {
  focusWaypoint: (index: number) => void;
  switchMode: (mode: TravelMode) => void;
  /**
   * The routing integration whose answer failed or came back empty, when the
   * answer names one; another engine is offered only beside a known one.
   */
  failedEngine?: string;
}

export type RecoveryEngine = Pick<
  RoutingEngine,
  "id" | "name" | "available" | "modes" | "timeAware" | "exclusions"
>;

export interface RouteRecoveryRequest {
  mode: TravelMode;
  /** A stop window applies to every candidate, the trip clock only to timed modes. */
  scheduled: boolean;
  hasTripTime?: boolean;
  avoidIncidents: boolean;
  failed: string | undefined;
  engines: readonly RecoveryEngine[];
}

export interface OtherEngineOption {
  kind: "other-engine";
  integrationId: string;
  name: string;
}

function serves(engine: RecoveryEngine, mode: TravelMode, request: RouteRecoveryRequest) {
  const scheduled = request.scheduled || (request.hasTripTime && isTimedGroundMode(mode));
  return (
    engine.available &&
    engine.modes.includes(mode) &&
    (!scheduled || engine.timeAware) &&
    (!request.avoidIncidents || engine.exclusions)
  );
}

/**
 * What a failed or empty answer can offer, decided from the engines'
 * capabilities: each other ground mode some available engine plans with the
 * trip's settings, and each other available engine that can serve the same
 * request.
 */
export function routeRecoveryOptions(request: RouteRecoveryRequest): {
  modes: GroundFallbackMode[];
  engines: OtherEngineOption[];
} {
  const { mode, failed, engines } = request;
  return {
    modes: GROUND_FALLBACK_MODES.filter(
      (candidate) =>
        candidate !== mode && engines.some((engine) => serves(engine, candidate, request)),
    ),
    engines:
      failed === undefined
        ? []
        : engines
            .filter((engine) => engine.id !== failed && serves(engine, mode, request))
            .map((engine) => ({
              kind: "other-engine" as const,
              integrationId: engine.id,
              name: engine.name,
            })),
  };
}

/**
 * Releases a pinned engine whose request failed once the capabilities show it
 * is no longer loaded and available, so the trip goes back to the operator's
 * order instead of repeating a request that cannot succeed; `onReleased` tells
 * the user. A failure refreshes the capabilities first, so a cached answer
 * from before the engine left cannot keep the pin. A loaded engine that failed
 * keeps its pin: the other engines are offered beside Retry.
 */
export function useReleaseUnavailablePin(failedPin: string | undefined, onReleased: () => void) {
  const { engines, state } = useRoutingEngineCatalog();
  const setRoutingProvider = useDirectionsStore((s) => s.setRoutingProvider);
  const queryClient = useQueryClient();
  const released = useRef(onReleased);
  released.current = onReleased;
  const unavailable =
    failedPin !== undefined &&
    state === "ready" &&
    !engines.some((engine) => engine.id === failedPin && engine.available);
  useEffect(() => {
    if (failedPin !== undefined) void queryClient.invalidateQueries({ queryKey: ["capabilities"] });
  }, [failedPin, queryClient]);
  useEffect(() => {
    if (!unavailable) return;
    setRoutingProvider(null);
    released.current();
  }, [unavailable, setRoutingProvider]);
}

/**
 * What a failed or empty route answer offers: editing the ends, another
 * ground mode, or the same trip on another routing engine.
 */
export function useRouteRecovery({
  focusWaypoint,
  switchMode,
  failedEngine,
}: RouteRecoveryInput): RouteRecoveryActions {
  const engines = useRoutingEngines();
  const avoidIncidents = useSettingsStore((s) => s.avoidIncidents);
  const { mode, waypoints, timeMode, tripTime, isEvMode, setRoutingProvider } = useDirectionsStore(
    useShallow((s) => ({
      mode: s.mode,
      waypoints: s.waypoints,
      timeMode: s.timeMode,
      tripTime: s.tripTime,
      isEvMode: s.isEvMode,
      setRoutingProvider: s.setRoutingProvider,
    })),
  );
  const { offers } = useCapabilities();
  const { data: planners } = useTransitPlanningCapabilities(mode === "transit");
  const stopWindows = waypoints.some((wp) => wp.schedule !== undefined);
  const options = routeRecoveryOptions({
    mode,
    scheduled: stopWindows,
    hasTripTime: timeMode !== "now" && tripTime !== null,
    avoidIncidents,
    // EV and stop-window trips are planned by their own endpoints, which take no pin.
    failed: isEvMode || stopWindows ? undefined : failedEngine,
    engines,
  });
  return {
    offered: mode === "transit" ? planners?.providers.length !== 0 : offers("routing"),
    onEditOrigin: () => focusWaypoint(0),
    onEditDestination: () => focusWaypoint(waypoints.length - 1),
    modes: options.modes,
    onSelectMode: switchMode,
    engines: options.engines,
    onSelectEngine: setRoutingProvider,
  };
}
