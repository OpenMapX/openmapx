import {
  type EvDirectionsResult,
  type EvVehicleSpec,
  type JunctionLookupResult,
  type LngLat,
  overpassQuerySafe,
  plannableEvSpec,
  type Route,
  type RoutingOptions,
  type TravelMode,
} from "@openmapx/core";
import { coverageAreaOfPoints } from "@openmapx/core/coverage";
import {
  type ContributingRecord,
  captureCacheWriter,
  type HostIntegrationContext,
  parseWgs84BoundingBox,
  parseWgs84Point,
  parseWgs84PointList,
  RoutingProviderError,
  scalarQueries,
} from "@openmapx/integration-framework";
import type { DirectionsResult } from "@openmapx/provider-kit/routing";
import { managedValhallaEndpoint, prepareRoutingCoverage } from "./active-coverage.js";
import {
  applyClosureExclusions,
  hashKey,
  resolveTravelInstant,
  round,
} from "./closure-exclusions.js";
import {
  createDirectionsCacheIdentity,
  DIRECTIONS_REQUEST_POLICY,
  DirectionsRequestValidationError,
  MAX_ROUTE_WAYPOINTS,
  OPTIMIZE_DIRECTIONS_REQUEST_POLICY,
  type ParsedDirectionsRequest,
  parseDirectionsRequest,
} from "./directions-request.js";
import { EvNoRouteError, runEvPlan } from "./ev-plan.js";
import {
  buildJunctionsQuery,
  createJunctionMapper,
  JUNCTION_CACHE_TTL_SECONDS,
  junctionCacheKey,
  parseJunctionPoints,
} from "./junctions.js";
import { routeUsesLocalAccessRoad } from "./local-access.js";
import {
  type AlertOverpassElement,
  buildNavigationAlertsQuery,
  mapAlertElements,
  type RawRoadAlert,
} from "./navigation-alerts.js";
import {
  buildLandmarksQuery,
  createLandmarkMapper,
  LANDMARK_CACHE_TTL_SECONDS,
  type LandmarkPointResult,
  landmarkCacheKey,
  type OverpassLandmarkElement,
  parseLandmarkPoints,
} from "./navigation-landmarks.js";
import {
  captureRoutingResult,
  createRoutingOrchestrator,
  type ResolvedProvider,
  routingChainFor,
} from "./orchestrator.js";
import {
  avoidPlannedClosures,
  type PlannedClosureOutcome,
  plannedClosureImpact,
  tripClosures,
} from "./planned-closures.js";
import {
  endsRoutingChain,
  isRoutingOutage,
  routingChainError,
  sendRouteDeclined,
  sendRoutingAdmissionDenied,
} from "./provider-admission.js";
import { roadConditionImpactForRequest } from "./road-condition-routing.js";
import { NoScheduleProviderError, runSchedulePlan } from "./schedule-plan.js";
import {
  createScheduleCacheIdentity,
  parseScheduleRequest,
  resolveRequestedSchedule,
  ScheduleRequestValidationError,
} from "./schedule-request.js";
import { verifyRouteTraffic } from "./traffic-application.js";
import { parseDateTime, parseTravelMode } from "./validation.js";

export { evidenceBoundCacheTtlSeconds } from "./road-condition-routing.js";

/**
 * A route bounding box wider than this (deg², ~a large region) is skipped: a
 * single Overpass query over a cross-country corridor would time out, and the
 * alerts wouldn't fit on screen anyway.
 */
const MAX_ALERT_BBOX_DEG2 = 0.6;
/**
 * Cache namespace of `/navigation/alerts` answers. Versioned with their shape:
 * answers cached before hazards carried their roads must not be served.
 */
const NAVIGATION_ALERTS_CACHE_PREFIX = "cache:nav:alerts:v3";
const NAVIGATION_ALERTS_TTL_SECONDS = 86_400;
/** How long an answer Overpass could not give is held before asking again. */
const NAVIGATION_ALERTS_RETRY_SECONDS = 60;
/**
 * Marks a box Overpass could not answer. It has its own key because the
 * answer key only ever holds complete answers: `withCache` discards an
 * incomplete value it reads there.
 */
const NAVIGATION_ALERTS_HOLD_PREFIX = "cache:nav:alerts-hold:v1";

/**
 * A box's alerts as cached. `contributors` credits the Overpass instance that
 * answered; an answer cached before it was recorded has none (unknown).
 */
interface NavigationAlertsAnswer extends ContributingRecord {
  alerts: RawRoadAlert[];
  complete: boolean;
}

/** One junction point's answer as cached and sent, credited like an alert box. */
type JunctionPointAnswer = Omit<JunctionLookupResult, "index"> & ContributingRecord;

function routeMetricValues(result: DirectionsResult): {
  routeCount: number;
  alternateCount: number;
  trafficDelaySeconds?: number;
  baselineAvailable: boolean;
} {
  const activeRoute = result.routes[result.activeRouteIndex] ?? result.routes[0];
  const baseline = activeRoute?.baselineDuration;
  const baselineAvailable =
    typeof baseline === "number" && Number.isFinite(baseline) && baseline >= 0;
  const trafficDelaySeconds =
    baselineAvailable &&
    activeRoute &&
    Number.isFinite(activeRoute.duration) &&
    Number.isFinite(baseline)
      ? activeRoute.duration - baseline
      : undefined;

  return {
    routeCount: result.routes.length,
    alternateCount: Math.max(0, result.routes.length - 1),
    ...(trafficDelaySeconds !== undefined ? { trafficDelaySeconds } : {}),
    baselineAvailable,
  };
}

function recordRoutingRequest(
  ctx: HostIntegrationContext,
  args: {
    providerId: string;
    mode: TravelMode;
    operation: "directions" | "optimize";
    outcome: "ok" | "error";
    liveTraffic: boolean;
    closureAvoidance: boolean;
    startedAt: number;
    result?: DirectionsResult;
  },
): void {
  const values = args.result ? routeMetricValues(args.result) : { baselineAvailable: false };
  ctx.metricsRecorder?.recordRoutingRequest?.({
    providerId: args.providerId,
    mode: args.mode,
    operation: args.operation,
    outcome: args.outcome,
    liveTraffic: args.liveTraffic,
    closureAvoidance: args.closureAvoidance,
    latencyMs: performance.now() - args.startedAt,
    ...values,
  });
}

function isUnsupportedExclusionsError(error: unknown): boolean {
  return error instanceof RoutingProviderError && error.code === "unsupported-exclusions";
}

async function planDirectionsRequest(
  ctx: HostIntegrationContext,
  request: ParsedDirectionsRequest,
) {
  const { waypoints, avoidClosures, routingOptions: baseRoutingOptions } = request;
  const closureRefTime = resolveTravelInstant(
    waypoints,
    baseRoutingOptions.departAt,
    baseRoutingOptions.arriveBy,
  );
  const { exclusions, hasExclusions, exclusionsHash, roadConditionImpact, localAccess } =
    await applyClosureExclusions(ctx, waypoints, avoidClosures, closureRefTime, request.travelMode);

  return {
    closureRefTime,
    hasExclusions,
    roadConditionImpact,
    localAccessLines: localAccess?.lines ?? [],
    keyParams: createDirectionsCacheIdentity(
      request,
      exclusionsHash,
      ctx.getProviderOrderFingerprint("routing"),
    ),
    routingOptions: {
      ...baseRoutingOptions,
      ...(closureRefTime ? { useLiveTraffic: false } : {}),
      ...(hasExclusions && {
        excludeLocations: exclusions.points,
        excludePolygons: exclusions.polygons,
      }),
      ...(localAccess ? { localAccess: localAccess.plan } : {}),
    },
  };
}

/** Marks each route that drives along a road closed to all but local access. */
function markLocalAccessRoutes(routes: readonly Route[], lines: readonly LngLat[][]): void {
  for (const route of routes) {
    if (routeUsesLocalAccessRoad(route.geometry, lines)) route.usesLocalAccessRoad = true;
  }
}

/**
 * Parse waypoints from a JSON request body: either `waypoints` (an array of
 * `[lng, lat]` pairs) or the `originLng/originLat/destLng/destLat` shorthand:
 * the same two shapes the GET `/directions` query params accept. Throws when
 * neither shape is present or fewer than 2 waypoints result.
 */
function parseBodyWaypoints(body: Record<string, unknown> | null | undefined): [number, number][] {
  const raw = body?.waypoints;
  let candidates: unknown;
  if (Array.isArray(raw)) {
    candidates = raw;
  } else if (
    body?.originLng != null &&
    body?.originLat != null &&
    body?.destLng != null &&
    body?.destLat != null
  ) {
    candidates = [
      [body.originLng, body.originLat],
      [body.destLng, body.destLat],
    ];
  } else {
    throw new Error(
      "Provide either 'waypoints' (array of [lng, lat] pairs) or originLng/originLat/destLng/destLat",
    );
  }

  const waypoints = parseWgs84PointList(candidates, { min: 2, max: MAX_ROUTE_WAYPOINTS });
  if (!waypoints) {
    throw new Error(`Waypoints must contain 2-${MAX_ROUTE_WAYPOINTS} valid WGS84 points`);
  }
  return waypoints;
}

/** Parse an optional numeric body field; throws a 400 if present but not a finite number in [min,max]. */
function optionalNumberInRange(
  v: unknown,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (v == null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw Object.assign(new Error(`${name} must be a number between ${min} and ${max}`), {
      status: 400,
    });
  }
  return n;
}

/** Validate a caller-supplied full vehicle spec; throws a 400 if present but unusable. */
function parseVehicleSpec(v: unknown): EvVehicleSpec | undefined {
  if (v == null) return undefined;
  const spec = plannableEvSpec(v);
  if (!spec) {
    throw Object.assign(
      new Error(
        "vehicle spec is invalid: needs realistic batteryKwh, baseWhPerKm and maxDcKw numbers and at least one known connector",
      ),
      { status: 400 },
    );
  }
  return spec;
}

/** Each planned charger is compared with every listed network. */
const MAX_NETWORKS = 100;
const MAX_NETWORK_NAME_LENGTH = 200;

/** Parse an optional list of charging-network names; throws a 400 for anything else. */
function parseNetworks(v: unknown, name: string): string[] | undefined {
  if (v == null) return undefined;
  if (
    !Array.isArray(v) ||
    v.length > MAX_NETWORKS ||
    !v.every((n) => typeof n === "string" && n.length <= MAX_NETWORK_NAME_LENGTH)
  ) {
    throw Object.assign(new Error(`${name} must list at most ${MAX_NETWORKS} network names`), {
      status: 400,
    });
  }
  return v;
}

/**
 * Cache TTL (seconds), tuned for turn-by-turn-grade freshness. Live traffic is
 * refreshed regularly by providers, so any answer that rides current
 * conditions (an immediate ("now") trip, or one departing within the
 * live-traffic horizon) must stay fresh: a short TTL keeps the ETA within
 * roughly one traffic cycle instead of serving a pre-jam number for minutes.
 * A *far-future* pinned departure depends only on the deterministic
 * predicted-speed profiles (rebuilt weekly), so it can be cached aggressively.
 *
 * NOTE: the older assumption that any pinned time is "deterministic" is wrong:
 * a near-now pinned departure still drives current live traffic, so it gets the
 * short TTL, not the long one.
 *
 * Active turn-by-turn navigation must NOT rely on this shared cache: it
 * re-routes continuously against the freshest traffic (and should send
 * `Cache-Control: no-cache`). This cache serves the planning/preview path and
 * dedupes popular identical requests.
 */
const CACHE_TTL_LIVE_SECONDS = 30;
const CACHE_TTL_PREDICTED_SECONDS = 3600;
/**
 * A pinned departure/arrival within this window of "now" still rides current
 * live traffic, so it gets the short live TTL; beyond it, only the (weekly,
 * deterministic) predicted profiles apply and the long TTL is safe.
 */
const LIVE_TRAFFIC_HORIZON_SECONDS = 3600;
/**
 * @param travelInstant the resolved departure/arrival time (TZ-correct), or
 *   `undefined` for an immediate ("now") trip.
 */
export function cacheTtlSeconds(travelInstant: Date | undefined): number {
  if (!travelInstant) return CACHE_TTL_LIVE_SECONDS;
  const offsetSeconds = (travelInstant.getTime() - Date.now()) / 1000;
  return offsetSeconds <= LIVE_TRAFFIC_HORIZON_SECONDS
    ? CACHE_TTL_LIVE_SECONDS
    : CACHE_TTL_PREDICTED_SECONDS;
}

/** Rounded keys can straddle a boundary. Only cache when every candidate
 * reported unknown coverage successfully and no live conditions apply. */
function directionsChain(
  ctx: HostIntegrationContext,
  candidates: ResolvedProvider[],
  points: LngLat[],
  conditions: boolean,
  instant: Date | undefined,
) {
  const chain = routingChainFor(ctx, candidates, points);
  const cacheable =
    !conditions &&
    chain.length === candidates.length &&
    chain.every((entry) => entry.coverage === "unknown");
  return { chain, ttl: cacheable ? cacheTtlSeconds(instant) : 0 };
}

async function withOptionalCache<T>(
  ctx: HostIntegrationContext,
  key: string,
  ttl: number,
  factory: () => Promise<T>,
): Promise<T> {
  return ttl > 0 ? ctx.cache.withCache(key, ttl, factory) : factory();
}

/**
 * Upper bound on `/match` trace size. A typical hour-long drive recorded at
 * 1Hz is ~3.6k points; 10k gives generous headroom while preventing a single
 * caller from queueing a multi-megabyte payload through a routing provider.
 */
const MAX_MATCH_TRACE_POINTS = 10_000;

export function setup(ctx: HostIntegrationContext): void {
  const { getRoutingProviders, getOptimizeProviders, getMatchProvider } =
    createRoutingOrchestrator(ctx);

  ctx.registerRoute(
    "GET",
    "/directions",
    async (req, reply) => {
      const requestStartedAt = performance.now();
      let request: ParsedDirectionsRequest;
      try {
        request = parseDirectionsRequest(req.query, DIRECTIONS_REQUEST_POLICY);
      } catch (error) {
        if (!(error instanceof DirectionsRequestValidationError)) throw error;
        reply.status(400).send({ error: error.message });
        return;
      }

      const {
        waypoints,
        travelMode,
        avoidClosures: wantClosureAvoidance,
        requireTimeAware,
        routingOptions: baseRoutingOptions,
      } = request;
      const {
        closureRefTime,
        hasExclusions,
        keyParams,
        routingOptions,
        roadConditionImpact,
        localAccessLines,
      } = await planDirectionsRequest(ctx, request);

      // When exclusions are present, only use providers that explicitly honour
      // the generic exclusion contract. Falling back to an engine that ignores
      // these fields would silently return a route through the closed segment.
      let candidates = getRoutingProviders(travelMode, { requireTimeAware, directions: true });
      if (request.provider) {
        candidates = candidates.filter((entry) => entry.integrationId === request.provider);
      }
      if (hasExclusions) {
        candidates = candidates.filter((e) => e.provider.supportsExclusions === true);
      }

      if (candidates.length === 0) {
        recordRoutingRequest(ctx, {
          providerId: "none",
          mode: travelMode,
          operation: "directions",
          outcome: "error",
          liveTraffic: baseRoutingOptions.useLiveTraffic,
          closureAvoidance: wantClosureAvoidance,
          startedAt: requestStartedAt,
        });
        const detail = requireTimeAware
          ? `No time-aware routing provider available for mode: ${travelMode}`
          : `No routing provider available for mode: ${travelMode}`;
        reply.status(503).send({ error: detail, code: "ROUTING_UNAVAILABLE" });
        return;
      }

      const conditionResponse = wantClosureAvoidance || Boolean(baseRoutingOptions.useLiveTraffic);
      const responseRoadConditionImpact = roadConditionImpactForRequest(
        roadConditionImpact,
        Boolean(baseRoutingOptions.useLiveTraffic) && !closureRefTime,
        baseRoutingOptions.useLiveTraffic && closureRefTime
          ? ["unsupported_future_shared_traffic"]
          : [],
      );
      const hosted = candidates.find((e) => e.hostedMode);
      const locals = candidates.filter((e) => !e.hostedMode);
      const deadline = AbortSignal.timeout(45_000);
      const signal = req.signal ? AbortSignal.any([req.signal, deadline]) : deadline;
      const selection = () =>
        JSON.stringify([
          ctx.getProviderOrderFingerprint("routing"),
          waypoints,
          travelMode,
          routingOptions,
          getRoutingProviders(travelMode, { requireTimeAware, directions: true }).map((entry) => [
            entry.integrationId,
            entry.provider.id,
            entry.hostedMode,
            managedValhallaEndpoint(entry),
          ]),
        ]);
      const coverage = await prepareRoutingCoverage(
        hosted?.hostedMode === "primary" ? [] : locals,
        signal,
        selection,
      );
      const { chain: resolvedChain, ttl } = directionsChain(
        ctx,
        coverage.candidates,
        waypoints,
        conditionResponse || !!hosted,
        closureRefTime,
      );
      // Local and hosted Valhalla share an integration ID. Track the reason
      // for each answer separately, including replans that may be discarded.
      const graphDependent = new WeakSet<DirectionsResult>();
      const capture = (raw: DirectionsResult, served: ResolvedProvider, geographic = false) => {
        const result = captureRoutingResult(raw, served);
        if (served.observation || geographic) graphDependent.add(result);
        return result;
      };
      const planWith = async (chain: typeof resolvedChain, options: RoutingOptions) => {
        let lastErr: unknown;
        let outage = chain.length > 0 && chain.length === locals.length;
        let gap = outage && chain.every((e) => e.partial && e.observation);
        const mode = hosted?.hostedMode;
        const callHosted = async (geographic = false) => {
          signal.throwIfAborted();
          if (!hosted) throw new Error("Hosted routing unavailable");
          const beforeDispatch = (active: AbortSignal) => coverage.check(active, geographic);
          await beforeDispatch(signal);
          const result = await hosted.provider.getRoute(waypoints, travelMode, {
            beforeDispatch,
            ...options,
            signal,
          } as RoutingOptions);
          await beforeDispatch(signal);
          return capture(result, hosted, geographic);
        };
        if (mode === "primary") return callHosted();
        let partial: DirectionsResult | undefined;
        for (const resolved of chain) {
          signal.throwIfAborted();
          if (resolved.coverage === "not-covered") {
            outage = false;
            continue;
          }
          const providerStartedAt = performance.now();
          try {
            const r = await resolved.provider.getRoute(waypoints, travelMode, options);
            ctx.metricsRecorder?.recordProviderCall(
              {
                providerId: resolved.integrationId,
                method: "getRoute",
                outcome: r.routes.length > 0 ? "ok" : "empty",
              },
              performance.now() - providerStartedAt,
            );
            signal.throwIfAborted();
            if (resolved.partial) {
              partial ??= capture(r, resolved);
              outage = false;
              continue;
            }
            return capture(r, resolved);
          } catch (err) {
            ctx.metricsRecorder?.recordProviderCall(
              { providerId: resolved.integrationId, method: "getRoute", outcome: "error" },
              performance.now() - providerStartedAt,
            );
            signal.throwIfAborted();
            if (endsRoutingChain(err)) {
              if (partial) return partial;
              throw routingChainError(lastErr, err);
            }
            gap = false;
            outage &&= isRoutingOutage(err);
            lastErr = routingChainError(lastErr, err);
            ctx.log.warn(`Routing engine ${resolved.integrationId} failed`);
          }
        }
        if (
          !request.provider &&
          chain === resolvedChain &&
          ((outage && (mode === "outage" || mode === "coverage-and-outage")) ||
            (gap && (mode === "coverage" || mode === "coverage-and-outage")))
        ) {
          try {
            return await callHosted(gap);
          } catch (error) {
            signal.throwIfAborted();
            if (!partial) throw error;
          }
        }
        if (partial) return partial;
        throw lastErr ?? new Error("All routing providers unavailable");
      };

      try {
        let result = await withOptionalCache(
          ctx,
          hashKey("cache:directions:contributors-v3", keyParams),
          ttl,
          () => planWith(resolvedChain, routingOptions),
        );
        const anchor = closureRefTime ?? new Date();
        const planned =
          wantClosureAvoidance && (travelMode === "driving" || travelMode === "motorcycle")
            ? await avoidPlannedClosures(ctx, {
                first: result,
                waypoints,
                parts: ({ routes }) => [
                  {
                    paths: routes,
                    at: anchor,
                    live: !closureRefTime && Boolean(routingOptions.useLiveTraffic),
                  },
                ],
                options: routingOptions,
                plan: (options) =>
                  planWith(
                    resolvedChain.filter((e) => e.provider.supportsDirectedExclusions === true),
                    options,
                  ),
              })
            : null;
        if (planned) result = planned.result;
        markLocalAccessRoutes(result.routes, localAccessLines);
        if (responseRoadConditionImpact)
          result.roadConditionImpact = await verifyRouteTraffic(
            ctx,
            result.routes,
            responseRoadConditionImpact,
            result.provider,
          );
        if (planned)
          result.roadConditionImpact = plannedClosureImpact(
            result.roadConditionImpact,
            planned.outcome,
          );
        if (coverage.observed || hosted) await coverage.check(signal, graphDependent.has(result));
        reply.header("Cache-Control", "no-store");
        recordRoutingRequest(ctx, {
          providerId: result.provider ?? "unknown",
          mode: travelMode,
          operation: "directions",
          outcome: "ok",
          liveTraffic: baseRoutingOptions.useLiveTraffic,
          closureAvoidance: wantClosureAvoidance,
          startedAt: requestStartedAt,
          result,
        });
        reply.send(result);
      } catch (err) {
        recordRoutingRequest(ctx, {
          providerId: "none",
          mode: travelMode,
          operation: "directions",
          outcome: "error",
          liveTraffic: baseRoutingOptions.useLiveTraffic,
          closureAvoidance: wantClosureAvoidance,
          startedAt: requestStartedAt,
        });
        if (sendRoutingAdmissionDenied(reply, err)) return;
        if (sendRouteDeclined(reply, err)) return;
        ctx.log.error("All routing providers failed");
        reply.status(isUnsupportedExclusionsError(err) ? 503 : 502).send({
          code: "ROUTING_UNAVAILABLE",
          error: isUnsupportedExclusionsError(err)
            ? "Closure avoidance unavailable for this route"
            : "Routing unavailable",
        });
      }
    },
    { rateLimitTier: "routing" },
  );

  ctx.registerRoute(
    "GET",
    "/directions/optimize",
    async (req, reply) => {
      const requestStartedAt = performance.now();
      let request: ParsedDirectionsRequest;
      try {
        request = parseDirectionsRequest(req.query, OPTIMIZE_DIRECTIONS_REQUEST_POLICY);
      } catch (error) {
        if (!(error instanceof DirectionsRequestValidationError)) throw error;
        reply.status(400).send({ error: error.message });
        return;
      }

      const {
        waypoints,
        travelMode,
        avoidClosures: wantClosureAvoidance,
        requireTimeAware,
        routingOptions: baseRoutingOptions,
      } = request;
      const {
        closureRefTime,
        hasExclusions,
        keyParams,
        routingOptions,
        roadConditionImpact,
        localAccessLines,
      } = await planDirectionsRequest(ctx, request);

      let candidates = getOptimizeProviders(travelMode, {
        anchor: baseRoutingOptions.departAt
          ? "tripDepartAt"
          : baseRoutingOptions.arriveBy
            ? "tripArriveBy"
            : undefined,
      });
      if (request.provider) {
        candidates = candidates.filter((entry) => entry.integrationId === request.provider);
      }
      // When exclusions are present, only use providers that explicitly honour
      // the generic exclusion contract.
      if (hasExclusions) {
        candidates = candidates.filter((entry) => entry.provider.supportsExclusions === true);
      }
      if (candidates.length === 0) {
        recordRoutingRequest(ctx, {
          providerId: "none",
          mode: travelMode,
          operation: "optimize",
          outcome: "error",
          liveTraffic: baseRoutingOptions.useLiveTraffic,
          closureAvoidance: wantClosureAvoidance,
          startedAt: requestStartedAt,
        });
        const detail = requireTimeAware
          ? `No time-aware optimize provider available for mode: ${travelMode}`
          : `No optimize provider available for mode: ${travelMode}`;
        reply.status(503).send({ error: detail, code: "ROUTING_UNAVAILABLE" });
        return;
      }

      const conditionResponse = wantClosureAvoidance || Boolean(baseRoutingOptions.useLiveTraffic);
      const responseRoadConditionImpact = roadConditionImpactForRequest(
        roadConditionImpact,
        Boolean(baseRoutingOptions.useLiveTraffic) && !closureRefTime,
        baseRoutingOptions.useLiveTraffic && closureRefTime
          ? ["unsupported_future_shared_traffic"]
          : [],
      );
      const { chain: resolvedChain, ttl } = directionsChain(
        ctx,
        candidates,
        waypoints,
        conditionResponse,
        closureRefTime,
      );
      try {
        const result = await withOptionalCache(
          ctx,
          hashKey("cache:directions:optimize:contributors-v3", keyParams),
          ttl,
          async () => {
            let lastErr: unknown;
            for (const resolved of resolvedChain) {
              const optimizeFn = resolved.provider.optimizeRoute;
              if (!optimizeFn) continue;
              const providerStartedAt = performance.now();
              try {
                const r = await optimizeFn(waypoints, travelMode, routingOptions);
                ctx.metricsRecorder?.recordProviderCall(
                  {
                    providerId: resolved.integrationId,
                    method: "optimizeRoute",
                    outcome: r.routes.length > 0 ? "ok" : "empty",
                  },
                  performance.now() - providerStartedAt,
                );
                return captureRoutingResult(r, resolved);
              } catch (err) {
                ctx.metricsRecorder?.recordProviderCall(
                  {
                    providerId: resolved.integrationId,
                    method: "optimizeRoute",
                    outcome: "error",
                  },
                  performance.now() - providerStartedAt,
                );
                if (endsRoutingChain(err)) throw err;
                lastErr = routingChainError(lastErr, err);
                ctx.log.warn(
                  `routing optimizer ${resolved.integrationId} failed; trying next`,
                  err as Error,
                );
              }
            }
            throw lastErr ?? new Error("All route optimizers failed");
          },
        );
        markLocalAccessRoutes(result.routes, localAccessLines);
        if (responseRoadConditionImpact)
          result.roadConditionImpact = await verifyRouteTraffic(
            ctx,
            result.routes,
            responseRoadConditionImpact,
            result.provider,
          );
        reply.header("Cache-Control", "no-store");
        recordRoutingRequest(ctx, {
          providerId: result.provider ?? "unknown",
          mode: travelMode,
          operation: "optimize",
          outcome: "ok",
          liveTraffic: baseRoutingOptions.useLiveTraffic,
          closureAvoidance: wantClosureAvoidance,
          startedAt: requestStartedAt,
          result,
        });
        reply.send(result);
      } catch (err) {
        recordRoutingRequest(ctx, {
          providerId: "none",
          mode: travelMode,
          operation: "optimize",
          outcome: "error",
          liveTraffic: baseRoutingOptions.useLiveTraffic,
          closureAvoidance: wantClosureAvoidance,
          startedAt: requestStartedAt,
        });
        if (sendRoutingAdmissionDenied(reply, err)) return;
        if (sendRouteDeclined(reply, err)) return;
        reply.status(isUnsupportedExclusionsError(err) ? 503 : 502).send({
          code: "ROUTING_UNAVAILABLE",
          error: isUnsupportedExclusionsError(err)
            ? "Closure avoidance unavailable for this route"
            : "Route optimization unavailable",
        });
      }
    },
    { rateLimitTier: "expensive" },
  );

  /**
   * POST /match: snap a recorded GPS trace to the road network and return
   * per-edge attributes (OSM way ids, surface, speed, names). Not cached:
   * traces are unique per request.
   *
   * Body shape:
   *   {
   *     trace: [{ lat, lng, time? }, ...],   // ≥2 points
   *     mode?: "driving" | "walking" | "cycling",
   *     shapeMatch?: "edge_walk" | "map_snap" | "walk_or_snap"
   *   }
   */
  ctx.registerRoute("POST", "/match", async (req, reply) => {
    const body = req.body as
      | {
          trace?: unknown;
          mode?: unknown;
          shapeMatch?: unknown;
        }
      | null
      | undefined;

    const rawTrace = body?.trace;
    if (!Array.isArray(rawTrace) || rawTrace.length < 2) {
      reply.status(400).send({ error: "trace must be an array of at least 2 points" });
      return;
    }
    if (rawTrace.length > MAX_MATCH_TRACE_POINTS) {
      reply.status(400).send({ error: `trace exceeds the ${MAX_MATCH_TRACE_POINTS}-point limit` });
      return;
    }

    const trace: { lat: number; lng: number; time?: string }[] = [];
    for (const p of rawTrace) {
      if (
        !p ||
        typeof p !== "object" ||
        typeof (p as { lat: unknown }).lat !== "number" ||
        typeof (p as { lng: unknown }).lng !== "number"
      ) {
        reply.status(400).send({ error: "each trace point must have numeric lat and lng" });
        return;
      }
      const point = p as { lat: number; lng: number; time?: unknown };
      const coordinates = parseWgs84Point(point.lng, point.lat);
      if (!coordinates) {
        reply.status(400).send({ error: "each trace point must be a finite WGS84 coordinate" });
        return;
      }
      const [lng, lat] = coordinates;
      const out: { lat: number; lng: number; time?: string } = {
        lat,
        lng,
      };
      if (typeof point.time === "string") out.time = point.time;
      trace.push(out);
    }

    let travelMode: TravelMode;
    try {
      travelMode = parseTravelMode(typeof body?.mode === "string" ? body.mode : undefined);
    } catch (e) {
      reply.status(400).send({ error: (e as Error).message });
      return;
    }
    if (travelMode === "transit") {
      reply.status(400).send({ error: "transit mode is not supported for map matching" });
      return;
    }

    const shapeMatch =
      typeof body?.shapeMatch === "string" &&
      ["edge_walk", "map_snap", "walk_or_snap"].includes(body.shapeMatch)
        ? (body.shapeMatch as "edge_walk" | "map_snap" | "walk_or_snap")
        : undefined;

    const resolved = getMatchProvider(travelMode);
    if (!resolved?.provider.getMatch) {
      reply
        .status(503)
        .send({ error: `No map-matching provider available for mode: ${travelMode}` });
      return;
    }

    try {
      const result = await resolved.provider.getMatch(trace, travelMode, { shapeMatch });
      result.provider = resolved.integrationId;
      reply.send(result);
    } catch (err) {
      if (sendRoutingAdmissionDenied(reply, err)) return;
      ctx.log.error("map matching failed", err as Error);
      reply.status(502).send({ error: "Map matching unavailable" });
    }
  });

  /**
   * GET /navigation/alerts: approach alerts (speed cameras, level crossings,
   * stop signs, speed bumps) from OSM within a bounding box, each with the
   * roads it applies to and in which travel directions (see
   * `navigation-alerts.ts`), for the live navigation alert layer. Static-ish,
   * so a complete answer is cached for a day; a failed or cut-short Overpass
   * answer is returned empty and not cached. Bounding boxes larger than
   * {@link MAX_ALERT_BBOX_DEG2} return empty to avoid Overpass timeouts on long
   * routes. Speed-camera legality is enforced client-side.
   */
  ctx.registerRoute("GET", "/navigation/alerts", async (req, reply) => {
    const { bbox } = scalarQueries(req.query);
    if (typeof bbox !== "string") {
      reply.status(400).send({ error: "bbox required as 'south,west,north,east'" });
      return;
    }
    const parts = bbox.split(",");
    if (parts.length !== 4) {
      reply.status(400).send({ error: "bbox must be four numbers: south,west,north,east" });
      return;
    }
    const [southRaw, westRaw, northRaw, eastRaw] = parts;
    const southwest = parseWgs84Point(westRaw, southRaw);
    const northeast = parseWgs84Point(eastRaw, northRaw);
    if (!southwest || !northeast || southwest[0] >= northeast[0] || southwest[1] >= northeast[1]) {
      reply.status(400).send({ error: "bbox is invalid or reversed" });
      return;
    }
    const parsed = parseWgs84BoundingBox(
      { south: southRaw, west: westRaw, north: northRaw, east: eastRaw },
      {
        maxLatitudeSpan: 2,
        maxLongitudeSpan: 2,
        maxArea: MAX_ALERT_BBOX_DEG2,
      },
    );
    if (!parsed) {
      // A corridor too large to query in one go is a normal navigation state
      // (long legs), not a client error: answer empty rather than 4xx so the
      // request does not show up as a failure in logs and metrics.
      reply.send({ alerts: [] });
      return;
    }
    // The box is widened to the 0.001° grid the cache is keyed on, so a cached
    // answer covers every box that shares its key.
    const grid = (n: number, snap: (x: number) => number) => snap(round(n * 1000, 6)) / 1000;
    const bounds = {
      south: grid(parsed[1], Math.floor),
      west: grid(parsed[0], Math.floor),
      north: grid(parsed[3], Math.ceil),
      east: grid(parsed[2], Math.ceil),
    };

    const box = [bounds.south, bounds.west, bounds.north, bounds.east];
    const key = hashKey(NAVIGATION_ALERTS_CACHE_PREFIX, box);
    const holdKey = hashKey(NAVIGATION_ALERTS_HOLD_PREFIX, box);
    try {
      // A box Overpass just failed to answer is not re-queried by every
      // client on every request until the hold expires.
      if (await ctx.cache.get<true>(holdKey).catch(() => null)) {
        reply.header("Cache-Control", "no-store");
        reply.send({ alerts: [] });
        return;
      }
      const result = await ctx.cache.withCache(
        key,
        NAVIGATION_ALERTS_TTL_SECONDS,
        async (): Promise<NavigationAlertsAnswer> => {
          const writer = await captureCacheWriter(ctx.cache);
          const data = await overpassQuerySafe(buildNavigationAlertsQuery(bounds), null, {
            area: bounds,
          });
          // Overpass reports a timeout or memory limit hit mid-query with a 200
          // and a `remark`, over elements that may be cut short: no answer.
          if (!data || data.remark) {
            await writer.set(holdKey, true, NAVIGATION_ALERTS_RETRY_SECONDS).catch(() => undefined);
            return { alerts: [], complete: false };
          }
          // `out geom` adds each way's node coordinates, which the shared
          // Overpass element type does not declare.
          const elements = (data.elements ?? []) as AlertOverpassElement[];
          // The Overpass instance that answered, credited with the alerts.
          return {
            alerts: mapAlertElements(elements),
            // An answer from an engine holding only part of the box is not cached.
            complete: data.partial === undefined,
            ...(data.contributors ? { contributors: data.contributors } : {}),
          };
        },
        undefined,
        (value) => value.complete,
      );
      reply.header(
        "Cache-Control",
        result.complete ? `public, max-age=${NAVIGATION_ALERTS_TTL_SECONDS}` : "no-store",
      );
      reply.send({
        alerts: result.alerts,
        ...(result.contributors ? { contributors: result.contributors } : {}),
      });
    } catch {
      reply.header("Cache-Control", "no-store");
      reply.send({ alerts: [] }); // optional layer: never fail navigation over it
    }
  });

  /**
   * POST /navigation/junctions: per-lane navigation tags for motorway decision
   * points, from OSM `destination:*:lanes` / `turn:lanes` on the approach way.
   * All uncached points of a request share ONE Overpass query (one polyline
   * `around` statement each over its route trace): the public instance allows
   * two concurrent slots per IP, so a per-point fan-out would rate-limit itself.
   * Results are cached per point for a week; a point Overpass could not answer
   * for comes back empty with `unavailable: true` and nothing cached, so the
   * client asks again later while the banner keeps its engine-provided guidance. A
   * POST response is not HTTP-cacheable; the server cache is the cache.
   */
  ctx.registerRoute("POST", "/navigation/junctions", async (req, reply) => {
    const points = parseJunctionPoints(req.body);
    if (!points) {
      reply.status(400).send({ error: "body must be { points: [...] } with 1–40 valid points" });
      return;
    }
    const unavailable = (): JunctionPointAnswer => ({
      approach: [],
      ramps: [],
      onMotorway: false,
      unavailable: true,
    });
    try {
      const keys = points.map(junctionCacheKey);
      const cached = await Promise.all(keys.map((key) => ctx.cache.get<JunctionPointAnswer>(key)));
      const missing = points.flatMap((point, index) =>
        cached[index] ? [] : [{ point, index, key: junctionCacheKey(point) }],
      );
      const fetched = new Map<number, JunctionPointAnswer>();
      if (missing.length > 0) {
        const writer = await captureCacheWriter(ctx.cache);
        const data = await overpassQuerySafe(
          buildJunctionsQuery(missing.map((entry) => entry.point)),
          null,
          { area: coverageAreaOfPoints(missing.flatMap((entry) => entry.point.trace)) },
        );
        // Overpass reports a timeout or memory limit hit mid-query with a 200
        // and a `remark`, over elements that may be cut short: no answer, and
        // nothing to cache for a week.
        if (data && !data.remark) {
          const mapJunction = createJunctionMapper(data.elements ?? []);
          await Promise.all(
            missing.map(async ({ point, index, key }) => {
              const result: JunctionPointAnswer = {
                ...mapJunction(point),
                ...(data.contributors ? { contributors: data.contributors } : {}),
              };
              fetched.set(index, result);
              // An answer from an engine holding only part of the area is not cached.
              if (!data.partial) await writer.set(key, result, JUNCTION_CACHE_TTL_SECONDS);
            }),
          );
        }
      }
      reply.send({
        junctions: points.map((_point, index) => ({
          index,
          ...(cached[index] ?? fetched.get(index) ?? unavailable()),
        })),
      });
    } catch {
      reply.send({ junctions: points.map((_point, index) => ({ index, ...unavailable() })) });
    }
  });

  /**
   * POST /navigation/landmarks: landmarks near manoeuvre points that a voice
   * prompt may name ("At the Aral petrol station, turn left"). Same flow as the
   * junctions route: one shared Overpass query for the uncached points, a week
   * of cache per point, and `unavailable: true` with nothing cached when
   * Overpass fails or answers with a `remark`.
   */
  ctx.registerRoute("POST", "/navigation/landmarks", async (req, reply) => {
    const points = parseLandmarkPoints(req.body);
    if (!points) {
      reply.status(400).send({ error: "body must be { points: [...] } with 1–40 valid points" });
      return;
    }
    const unavailable = (): LandmarkPointResult => ({ candidates: [], unavailable: true });
    try {
      const keys = points.map(landmarkCacheKey);
      const cached = await Promise.all(keys.map((key) => ctx.cache.get<LandmarkPointResult>(key)));
      const missing = points.flatMap((point, index) =>
        cached[index] ? [] : [{ point, index, key: landmarkCacheKey(point) }],
      );
      const fetched = new Map<number, LandmarkPointResult>();
      if (missing.length > 0) {
        const writer = await captureCacheWriter(ctx.cache);
        const data = await overpassQuerySafe(
          buildLandmarksQuery(missing.map((entry) => entry.point)),
          null,
          { area: coverageAreaOfPoints(missing.map(({ point }) => [point.lon, point.lat])) },
        );
        if (data && !data.remark) {
          const mapLandmarks = createLandmarkMapper(
            (data.elements ?? []) as OverpassLandmarkElement[],
          );
          await Promise.all(
            missing.map(async ({ point, index, key }) => {
              const result: LandmarkPointResult = {
                candidates: mapLandmarks(point),
                ...(data.contributors ? { contributors: data.contributors } : {}),
              };
              fetched.set(index, result);
              // An answer from an engine holding only part of the area is not cached.
              if (!data.partial) await writer.set(key, result, LANDMARK_CACHE_TTL_SECONDS);
            }),
          );
        }
      }
      reply.send({
        results: points.map(
          (_point, index) => cached[index] ?? fetched.get(index) ?? unavailable(),
        ),
      });
    } catch {
      reply.send({ results: points.map(() => unavailable()) });
    }
  });

  /**
   * POST /directions/schedule: a ground route planned around per-waypoint time
   * windows and dwell. Body shape is `ScheduleDirectionsRequest` from
   * `@openmapx/core`. Returns one route plus the canonical trip schedule; a
   * scheduled trip is a chain, so there are no alternates.
   */
  ctx.registerRoute(
    "POST",
    "/directions/schedule",
    async (req, reply) => {
      let request: ReturnType<typeof parseScheduleRequest>;
      try {
        request = parseScheduleRequest(req.body);
      } catch (error) {
        if (!(error instanceof ScheduleRequestValidationError)) throw error;
        reply
          .status(error.reason ? 422 : 400)
          .send({ error: error.message, ...(error.reason ? { reason: error.reason } : {}) });
        return;
      }
      // Malformed constraints are a client error. Well-formed times that no
      // trip can meet are an answer, like a stop reached late: the route and
      // the violations that explain it.
      const { violations } = resolveRequestedSchedule(request);
      const malformed = violations.some(
        (violation) =>
          violation.kind === "conflicting-fields" ||
          violation.kind === "invalid-time" ||
          violation.kind === "invalid-dwell",
      );
      if (malformed) {
        reply.status(422).send({ error: "The requested schedule is not valid", violations });
        return;
      }

      const closureRefTime = resolveTravelInstant(
        request.waypoints,
        request.anchor.kind === "departAt" ? request.anchor.wallClock : undefined,
        request.anchor.kind === "arriveBy" ? request.anchor.wallClock : undefined,
      );
      const requestedLiveTraffic = Boolean(request.routingOptions.useLiveTraffic);
      const { exclusions, hasExclusions, exclusionsHash, roadConditionImpact, localAccess } =
        await applyClosureExclusions(
          ctx,
          request.waypoints,
          request.avoidClosures,
          closureRefTime,
          request.travelMode,
        );
      if (hasExclusions) {
        request.routingOptions.excludeLocations = exclusions.points;
        request.routingOptions.excludePolygons = exclusions.polygons;
      }
      if (closureRefTime) request.routingOptions.useLiveTraffic = false;
      // Live closures hold for the leg that starts now, so only the trip's origin is relaxed.
      const origin = closureRefTime ? undefined : localAccess?.plan.origin;
      if (origin) request.routingOptions.localAccess = { origin };

      let candidates = getRoutingProviders(request.travelMode);
      if (hasExclusions) {
        candidates = candidates.filter((entry) => entry.provider.supportsExclusions === true);
      }
      if (candidates.length === 0) {
        reply
          .status(503)
          .send({ error: `No routing provider available for mode: ${request.travelMode}` });
        return;
      }

      const conditionResponse = request.avoidClosures || requestedLiveTraffic;
      const responseRoadConditionImpact = roadConditionImpactForRequest(
        roadConditionImpact,
        requestedLiveTraffic && !closureRefTime,
        requestedLiveTraffic && closureRefTime ? ["unsupported_future_shared_traffic"] : [],
      );
      const { chain, ttl } = directionsChain(
        ctx,
        candidates,
        request.waypoints,
        conditionResponse,
        closureRefTime,
      );
      const closures = tripClosures();
      const closureOutcomes: PlannedClosureOutcome[] = [];
      const weighsPlannedClosures =
        request.avoidClosures &&
        (request.travelMode === "driving" || request.travelMode === "motorcycle");
      try {
        const result = await withOptionalCache(
          ctx,
          hashKey(
            "cache:directions:schedule:contributors-v3",
            createScheduleCacheIdentity(
              request,
              exclusionsHash,
              ctx.getProviderOrderFingerprint("routing"),
            ),
          ),
          ttl,
          () =>
            runSchedulePlan(request, chain, {
              onProviderCall: (providerId, outcome, durationMs) => {
                ctx.metricsRecorder?.recordProviderCall(
                  { providerId, method: "getRoute", outcome },
                  durationMs,
                );
              },
              ...(weighsPlannedClosures && {
                avoidClosures: async (input) => {
                  const { result, outcome } = await avoidPlannedClosures(ctx, input, closures);
                  closureOutcomes.push(outcome);
                  return result;
                },
              }),
            }),
        );
        const [route] = result.routes;
        const [firstLeg] = result.schedule.legs;
        if (
          origin &&
          route &&
          firstLeg &&
          Date.parse(firstLeg.departure) <= Date.now() &&
          routeUsesLocalAccessRoad(route.legs[0]?.geometry ?? [], localAccess?.lines ?? [])
        )
          route.usesLocalAccessRoad = true;
        if (responseRoadConditionImpact)
          result.roadConditionImpact = await verifyRouteTraffic(
            ctx,
            result.routes,
            responseRoadConditionImpact,
            result.provider,
          );
        if (closureOutcomes.length > 0)
          result.roadConditionImpact = plannedClosureImpact(
            result.roadConditionImpact,
            ...closureOutcomes,
          );

        reply.header("Cache-Control", "no-store");
        reply.send(result);
      } catch (error) {
        if (error instanceof NoScheduleProviderError) {
          reply.status(503).send({ error: error.message, missing: error.missing });
          return;
        }
        if (sendRoutingAdmissionDenied(reply, error)) return;
        if (sendRouteDeclined(reply, error)) return;
        ctx.log.error("Scheduled routing failed", error as Error);
        reply.status(502).send({ error: "Routing unavailable" });
      }
    },
    { rateLimitTier: "routing" },
  );

  /**
   * POST /directions/ev: a driving route with EV charging stops inserted
   * (@openmapx/ev-charge-planner), planned against the selected routing
   * provider, a corridor charger search (charging-sites providers), and its
   * optional time/distance matrix. Not cached at the HTTP layer beyond
   * `runEvPlan`'s own short-TTL cache (live availability can shift the plan).
   *
   * Body shape:
   *   {
   *     waypoints?: [[lng, lat], [lng, lat]],     // or originLng/originLat/destLng/destLat; no stops between
   *     vehicleId?: string, vehicle?: EvVehicleSpec,
   *     socStartPct: number,                      // required, 0-100
   *     socArrivalMinPct?, socTargetPct?, ambientTempC?, departAt?,
   *     avoidClosures?, avoidTolls?, avoidHighways?, avoidFerries?,
   *     preferredNetworks?, avoidedNetworks?, exclusiveNetworks?, preferCheaper?,
   *     homePricePerKwh?, homeCurrency?, units?, lang?
   *   }
   */
  ctx.registerRoute(
    "POST",
    "/directions/ev",
    async (req, reply) => {
      const body = req.body as Record<string, unknown> | null | undefined;

      let planArgs: Parameters<typeof runEvPlan>[2];
      try {
        const waypoints = parseBodyWaypoints(body);
        if (waypoints.length !== 2) {
          throw new Error(
            "An EV route needs one start and one destination; stops on the way are not supported",
          );
        }
        const socStartPct = Number(body?.socStartPct);
        if (!Number.isFinite(socStartPct) || socStartPct < 0 || socStartPct > 100) {
          throw Object.assign(new Error("socStartPct is required and must be between 0 and 100"), {
            status: 400,
          });
        }
        planArgs = {
          waypoints,
          vehicleId: typeof body?.vehicleId === "string" ? body.vehicleId : undefined,
          vehicle: parseVehicleSpec(body?.vehicle),
          socStartPct,
          socArrivalMinPct: optionalNumberInRange(
            body?.socArrivalMinPct,
            "socArrivalMinPct",
            0,
            100,
          ),
          socTargetPct: optionalNumberInRange(body?.socTargetPct, "socTargetPct", 0, 100),
          ambientTempC: optionalNumberInRange(body?.ambientTempC, "ambientTempC", -60, 60),
          departAt:
            body?.departAt === undefined
              ? undefined
              : parseDateTime(String(body.departAt), "departAt"),
          avoidClosures: body?.avoidClosures === true || body?.avoidClosures === "1",
          avoidTolls: !!body?.avoidTolls,
          avoidHighways: !!body?.avoidHighways,
          avoidFerries: !!body?.avoidFerries,
          preferredNetworks: parseNetworks(body?.preferredNetworks, "preferredNetworks"),
          avoidedNetworks: parseNetworks(body?.avoidedNetworks, "avoidedNetworks"),
          exclusiveNetworks:
            typeof body?.exclusiveNetworks === "boolean" ? body.exclusiveNetworks : undefined,
          preferCheaper: typeof body?.preferCheaper === "boolean" ? body.preferCheaper : undefined,
          homePricePerKwh: optionalNumberInRange(body?.homePricePerKwh, "homePricePerKwh", 0, 100),
          homeCurrency: typeof body?.homeCurrency === "string" ? body.homeCurrency : undefined,
          units: body?.units as "metric" | "imperial" | undefined,
          lang: typeof body?.lang === "string" ? body.lang : undefined,
        };
      } catch (e) {
        const status = (e as { status?: number }).status ?? 400;
        reply.status(status).send({ error: (e as Error).message });
        return;
      }

      try {
        const chain = routingChainFor(
          ctx,
          getRoutingProviders("driving", {
            requireTimeAware: Boolean(planArgs.departAt),
          }),
          planArgs.waypoints,
        );
        let result: Awaited<ReturnType<typeof runEvPlan>> | undefined;
        let partial = false;
        let noRoute: EvNoRouteError | undefined;
        let lastError: unknown;
        const closures = tripClosures();
        for (const resolved of chain) {
          if (resolved.partial && noRoute) break;
          partial = Boolean(resolved.partial);
          try {
            // Re-run the entire plan for the next provider. This makes the base
            // route, charger matrix, and final route use one provider and one
            // freshly evaluated road-condition request contract.
            result = await runEvPlan(ctx, () => [resolved], planArgs, closures);
            break;
          } catch (error) {
            if (error instanceof EvNoRouteError) {
              if (resolved.coverage !== "unknown") {
                noRoute = error;
                break;
              }
              noRoute ??= error;
              continue;
            }
            if ((error as { status?: number }).status === 400) throw error;
            lastError = routingChainError(lastError, error);
            ctx.log.warn(
              `[ev] routing provider ${resolved.integrationId} failed; trying next`,
              error as Error,
            );
          }
        }
        if (!result && noRoute) {
          const empty: EvDirectionsResult = {
            routes: [],
            activeRouteIndex: 0,
            waypoints: planArgs.waypoints,
            provider: noRoute.provider,
            ...(partial && { partial: "area" }),
            ...(noRoute.roadConditionImpact
              ? { roadConditionImpact: noRoute.roadConditionImpact }
              : {}),
            stops: [],
            totals: { contributors: [], driveSeconds: 0, chargeSeconds: 0, energyKwh: 0 },
            warnings: [],
          };
          reply.header("Cache-Control", "no-store");
          reply.send(empty);
          return;
        }
        if (!result) {
          throw lastError ?? Object.assign(new Error("no routing provider"), { status: 503 });
        }
        reply.header("Cache-Control", "no-store");
        reply.send(partial ? { ...result, partial: "area" } : result);
      } catch (e) {
        if (sendRoutingAdmissionDenied(reply, e)) return;
        if (sendRouteDeclined(reply, e)) return;
        const status = (e as { status?: number }).status ?? 502;
        reply.status(status).send({ error: (e as Error).message });
      }
    },
    { rateLimitTier: "expensive" },
  );
}
