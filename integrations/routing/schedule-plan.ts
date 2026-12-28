import {
  composeSchedule,
  fidelityFor,
  isoWithOffsetInZone,
  itemAt,
  planScheduledTrip,
  type ResolvedSchedule,
  requiredTemporalSemantics,
  resolveScheduleConstraints,
  resolveTemporalCapabilities,
  type ScheduledDirectionsResult,
  type SchedulePlanWarning,
  type TemporalCapabilities,
  type TemporalSemantic,
  type TemporalSupport,
  type TripSchedule,
  worstSupport,
} from "@openmapx/core";
import type { Route, RoutingOptions } from "@openmapx/provider-kit/routing";
import { wordStopArrivals } from "./arrival-wording.js";
import { captureRoutingResult, type ResolvedProvider } from "./orchestrator.js";
import { routingChainError } from "./provider-admission.js";
import { concatenateRoutes } from "./route-concat.js";
import type { ParsedScheduleRequest } from "./schedule-request.js";

/** No provider can honour every semantic this request needs. */
export class NoScheduleProviderError extends Error {
  readonly status = 503;

  constructor(
    readonly missing: TemporalSemantic[],
    readonly mode: string,
  ) {
    super(`No routing provider supports ${missing.join(", ")} for mode: ${mode}`);
    this.name = "NoScheduleProviderError";
  }
}

interface EligibleProvider {
  resolved: ResolvedProvider;
  level: TemporalSupport;
  temporal: TemporalCapabilities;
}

interface ServedRoute {
  route: Route;
  servedBy: EligibleProvider;
}

/**
 * The chain filtered to providers that can honour every semantic this request
 * uses. `unsupported` on any needed semantic removes the provider entirely.
 */
function eligibleProviders(
  chain: ResolvedProvider[],
  semantics: TemporalSemantic[],
): EligibleProvider[] {
  return chain
    .map((resolved) => {
      const capabilities = resolveTemporalCapabilities(resolved.provider);
      return {
        resolved,
        temporal: capabilities,
        level: worstSupport(semantics.map((s) => capabilities[s])),
      };
    })
    .filter((entry) => entry.level !== "unsupported");
}

/** The engine wall clock for a leg endpoint, in that endpoint's own zone. */
function wallClockIn(instantMs: number, timeZone: string): string {
  return isoWithOffsetInZone(new Date(instantMs), timeZone).slice(0, 16);
}

export interface SchedulePlanHooks {
  onProviderCall?: (
    providerId: string,
    outcome: "ok" | "empty" | "error",
    durationMs: number,
  ) => void;
}

/**
 * The first route an eligible engine finds, or `null` when an engine answered
 * that no route connects the waypoints and none found one. Rejects only when
 * every engine failed to answer.
 */
type ChainCall = (
  waypoints: [number, number][],
  options: RoutingOptions,
) => Promise<ServedRoute | null>;

export async function runSchedulePlan(
  request: ParsedScheduleRequest,
  chain: ResolvedProvider[],
  hooks: SchedulePlanHooks = {},
): Promise<ScheduledDirectionsResult> {
  const resolved = resolveScheduleConstraints({
    waypoints: request.waypoints.map((coords, index) => ({
      coords,
      schedule: request.schedules[index] ?? undefined,
    })),
    anchor: request.anchor,
  });

  const semantics = requiredTemporalSemantics(resolved);
  const eligible = eligibleProviders(chain, semantics);
  const [primary] = eligible;
  if (!primary) throw new NoScheduleProviderError(semantics, request.travelMode);

  const warnings: SchedulePlanWarning[] = resolved.stops
    .filter((stop) => stop.dwellIgnored)
    .map((stop) => ({ kind: "dwell-ignored-at-endpoint", waypointIndex: stop.index }));

  const seenFallbacks = new Set<string>();
  const noteFallback = (from: string, to: string) => {
    const key = `${from}->${to}`;
    if (seenFallbacks.has(key)) return;
    seenFallbacks.add(key);
    warnings.push({ kind: "provider-fallback", from, to });
  };

  let emptyProvider: ResolvedProvider | undefined;
  const callChain: ChainCall = async (waypoints, options) => {
    let lastError: unknown;
    let previousId: string | undefined;
    let noRoute = false;
    for (const entry of eligible) {
      const candidate = entry.resolved;
      if (candidate.partial && noRoute) break;
      const startedAt = performance.now();
      let route: Route | undefined;
      try {
        const result = captureRoutingResult(
          await candidate.provider.getRoute(waypoints, request.travelMode, options),
          candidate,
        );
        route = result.routes[result.activeRouteIndex] ?? result.routes[0];
      } catch (error) {
        hooks.onProviderCall?.(candidate.integrationId, "error", performance.now() - startedAt);
        previousId = candidate.integrationId;
        lastError = routingChainError(lastError, error);
        continue;
      }
      if (!route) {
        hooks.onProviderCall?.(candidate.integrationId, "empty", performance.now() - startedAt);
        previousId = candidate.integrationId;
        if (candidate.coverage && candidate.coverage !== "unknown") {
          emptyProvider = candidate;
          return null;
        }
        noRoute = true;
        continue;
      }
      hooks.onProviderCall?.(candidate.integrationId, "ok", performance.now() - startedAt);
      if (previousId) noteFallback(previousId, candidate.integrationId);
      return { route, servedBy: entry };
    }
    if (noRoute) return null;
    throw lastError ?? new Error("All routing providers failed");
  };

  const finish = (
    routes: Route[],
    retained: ServedRoute[],
    schedule: TripSchedule,
  ): ScheduledDirectionsResult => {
    const contributors = [...new Set(retained.map((call) => call.servedBy))];
    // Empty output must not advertise a provider's unserved capabilities.
    const temporal: TemporalCapabilities = {
      tripDepartAt: "unsupported",
      tripArriveBy: "unsupported",
      dwell: "unsupported",
      waypointDepartAfter: "unsupported",
      waypointArriveBy: "unsupported",
      timeDependentTravel: "unsupported",
    };
    if (contributors.length > 0) {
      for (const semantic of Object.keys(temporal) as TemporalSemantic[]) {
        temporal[semantic] = worstSupport(contributors.map((entry) => entry.temporal[semantic]));
      }
    }
    const approximateIds = new Set(
      contributors
        .filter((entry) => fidelityFor(entry.level) === "approximate")
        .map((entry) => entry.resolved.integrationId),
    );
    for (const providerId of approximateIds)
      warnings.push({ kind: "approximate-travel-times", providerId });
    // Preserve the singular label's last-successful-call convention in either
    // solve direction. Payloads themselves are retained in geometric leg order.
    const lastCall = resolved.direction === "backward" ? retained[0] : retained.at(-1);
    return {
      waypoints: request.waypoints,
      routes,
      activeRouteIndex: 0,
      provider: lastCall?.servedBy.resolved.integrationId ?? emptyProvider?.integrationId,
      ...((contributors.some((entry) => entry.resolved.partial) || emptyProvider?.partial) && {
        partial: "area",
      }),
      schedule,
      fidelity: fidelityFor(worstSupport(contributors.map((entry) => entry.level))),
      temporal,
      warnings,
    };
  };

  const single = await trySingleCall(request, resolved, eligible, callChain);
  if (single) {
    const schedule = composeSchedule({
      stops: resolved.stops,
      legSeconds: single.legSeconds,
      anchorMs: resolved.anchorMs,
      direction: resolved.direction,
    });
    schedule.violations = [...resolved.violations, ...schedule.violations];
    return finish([single.route], [single], schedule);
  }

  // An unsuccessful through trip is discarded before solving individual legs.
  emptyProvider = undefined;
  const oracle = async (legIndex: number, instantMs: number, pinArrival: boolean) => {
    const from = itemAt(request.waypoints, legIndex, "scheduled leg start waypoint");
    const to = itemAt(request.waypoints, legIndex + 1, "scheduled leg end waypoint");
    const pair: [number, number][] = [from, to];
    const zone = itemAt(
      resolved.stops,
      pinArrival ? legIndex + 1 : legIndex,
      "resolved stop",
    ).timeZone;
    const call = await callChain(pair, {
      ...request.routingOptions,
      ...(pinArrival
        ? { arriveBy: wallClockIn(instantMs, zone) }
        : { departAt: wallClockIn(instantMs, zone) }),
    });
    // No route between the leg's ends: the walk reports it unreachable. A
    // failure to answer rejects instead and fails the plan, so an outage is
    // never served, or cached, as an unreachable stop.
    if (call === null) return null;
    return { seconds: call.route.duration, payload: call };
  };

  const planned = await planScheduledTrip({
    resolved,
    forward: (legIndex, departureMs) => oracle(legIndex, departureMs, false),
    backward: (legIndex, arrivalMs) => oracle(legIndex, arrivalMs, true),
    providerId: primary.resolved.integrationId,
  });

  const retained = planned.legPayloads.filter(
    (payload): payload is ServedRoute => payload !== undefined,
  );
  const legRoutes = retained.map((call) => call.route);
  // No leg has a route. There is no geometry to draw, but the schedule still
  // carries the `unreachable` violation that explains why, and the caller needs
  // that far more than it needs an exception.
  const routes =
    legRoutes.length > 0
      ? [wordStopArrivals(concatenateRoutes(legRoutes), request.routingOptions.lang)]
      : [];
  return finish(routes, retained, planned.schedule);
}

/**
 * A dwell-only trip on an engine that models service time natively is one round
 * trip, and the engine's own clock advances across each stop, so later legs are
 * costed for the later hour. Returns `null` when the request or the chain does
 * not qualify, when no engine finds a route through every waypoint, or when the
 * engine did not return one leg per requested segment — in which case the
 * caller falls through to leg chaining, which finds the leg that cannot be
 * routed, rather than guessing.
 */
async function trySingleCall(
  request: ParsedScheduleRequest,
  resolved: ResolvedSchedule,
  eligible: EligibleProvider[],
  callChain: ChainCall,
): Promise<(ServedRoute & { legSeconds: number[] }) | null> {
  if (request.hasWindows) return null;
  const nativeDwell = eligible.some((entry) => entry.temporal.dwell === "native");
  if (!nativeDwell) return null;

  const anchor = request.anchor;
  const call = await callChain(request.waypoints, {
    ...request.routingOptions,
    dwellSeconds: resolved.stops.map((stop) => stop.dwellSeconds),
    ...(anchor.kind === "departAt" ? { departAt: anchor.wallClock } : {}),
    ...(anchor.kind === "arriveBy" ? { arriveBy: anchor.wallClock } : {}),
  });
  if (call === null) return null;

  const legSeconds = call.route.legs.map((leg) => leg.duration);
  if (legSeconds.length !== request.waypoints.length - 1) return null;

  // Dwell belongs to the schedule, never to travel time. Pinning the route's
  // duration to the sum of its legs keeps that true even if an engine folds
  // service time into its trip summary.
  const travelSeconds = legSeconds.reduce((sum, seconds) => sum + seconds, 0);
  const route: Route = { ...call.route, duration: travelSeconds };

  return { route, servedBy: call.servedBy, legSeconds };
}
