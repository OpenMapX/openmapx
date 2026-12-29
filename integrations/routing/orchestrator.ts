import type { DirectionsResult, TravelMode } from "@openmapx/core";
import { type CoverageAnswer, relateRouteCoverage } from "@openmapx/core/coverage";
import type { ActiveCoverage } from "@openmapx/core/utils/osm-query-state";
import {
  captureResultContributors,
  collectOrderedProviders,
  dataSourceToAttribution,
  type HostIntegrationContext,
  orderByCoverage,
  readCapturedFieldContributors,
  snapshotContributors,
} from "@openmapx/integration-framework";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { captureGeometryContributors } from "@openmapx/mobility-core/geometry-contributors";
import type { RoutingProvider } from "@openmapx/provider-kit/routing";
import { withStopArrivals } from "./arrival-wording.js";
import { createRoutingProviderAdmission } from "./provider-admission.js";

export interface ResolvedProvider {
  provider: RoutingProvider;
  coverage?: CoverageAnswer;
  observation?: Extract<ActiveCoverage, { state: "verified" }>;
  partial?: boolean;
  integrationId: string;
  hostedMode?: unknown;
  /** Metadata captured from the integration that actually supplies this call. */
  contributors?: readonly Attribution[];
}

/** Classify the entire request, including intermediate stops, before quota admission. */
export function routingChainFor(
  ctx: HostIntegrationContext,
  chain: ResolvedProvider[],
  waypoints: DirectionsResult["waypoints"],
): ResolvedProvider[] {
  return orderByCoverage(
    chain,
    (entry) =>
      relateRouteCoverage(entry.observation?.polygons ?? entry.provider.getCoverage?.(), waypoints),
    ({ integrationId }, error) => {
      ctx.metricsRecorder?.recordProviderCall(
        { providerId: integrationId, method: "getCoverage", outcome: "error" },
        0,
      );
      ctx.log.warn(`routing provider ${integrationId} failed to report coverage`, error as Error);
    },
  ).map(({ candidate, coverage, partial }) => ({ ...candidate, coverage, partial }));
}

export function createRoutingOrchestrator(ctx: HostIntegrationContext) {
  // Every provider handed out is wrapped, so each engine call on any path
  // (directions, optimize, schedule, EV, match) passes the shared admission,
  // and every route says at its stops that they are stops.
  const admission = createRoutingProviderAdmission(ctx);

  /** Respect an explicit operator order, including an empty selection. */
  function collectProviders(): ResolvedProvider[] {
    if (Array.isArray(ctx.config?.providerOrder) && !ctx.getProviderOrder("routing").length)
      return [];
    const hostedMode = ctx
      .getIntegrationsByDomain("routing")
      .find((i) => i.id === "routing-valhalla")?.config?.overpassChMode;
    const dataSources = new Map(
      ctx
        .getIntegrationsByDomain("routing")
        .map((integration) => [integration.id, integration.manifest?.dataSources ?? []]),
    );
    return collectOrderedProviders<RoutingProvider>(ctx, "routing", {
      unlisted: Array.isArray(ctx.config?.providerOrder) ? "exclude" : "append",
    }).map(({ integrationId, provider }) => ({
      provider: withStopArrivals(admission.admitted(provider, integrationId)),
      ...(integrationId === "routing-valhalla" && provider.id === "overpass-ch-routing"
        ? { hostedMode: hostedMode ?? "off" }
        : {}),
      integrationId,
      contributors: snapshotContributors(
        (dataSources.get(integrationId) ?? []).map(dataSourceToAttribution),
      ),
    }));
  }

  /**
   * Optional filters applied on top of the mode match. `requireTimeAware`
   * restricts the chain to providers that honour `departAt`/`arriveBy`; the
   * `/directions` handler sets it whenever the
   * caller pins a wall-clock so we don't silently return an untimed route
   * from a time-agnostic provider.
   */
  interface ProviderFilters {
    requireTimeAware?: boolean;
    directions?: boolean;
  }

  function matches(provider: RoutingProvider, mode: TravelMode, filters: ProviderFilters): boolean {
    if (!provider.supportedModes.includes(mode)) return false;
    if (filters.requireTimeAware && !provider.supportsTimeAware) return false;
    return true;
  }

  function getRoutingProvider(
    mode: TravelMode,
    filters: ProviderFilters = {},
  ): ResolvedProvider | null {
    return getRoutingProviders(mode, filters)[0] ?? null;
  }

  /**
   * Returns every provider that supports the requested mode (and any extra
   * filters), in the operator's order. The route handler iterates this chain
   * so that a single provider's outage falls back to the next compatible
   * provider instead of failing the request.
   */
  function getRoutingProviders(
    mode: TravelMode,
    filters: ProviderFilters = {},
  ): ResolvedProvider[] {
    return collectProviders().filter(
      (e) => (!e.hostedMode || filters.directions) && matches(e.provider, mode, filters),
    );
  }

  function getOptimizeProviders(
    mode: TravelMode,
    filters: ProviderFilters & { anchor?: "tripDepartAt" | "tripArriveBy" } = {},
  ): ResolvedProvider[] {
    return collectProviders().filter(({ provider }) => {
      if (!provider.optimizeRoute || !matches(provider, mode, filters)) return false;
      // Only the order is applied. Like the schedule planner, accept an
      // explicitly approximate anchor. Do not infer support on unmarked engines.
      if (!filters.anchor) return true;
      const level = provider.temporal?.[filters.anchor];
      return level === undefined ? provider.supportsTimeAware === true : level !== "unsupported";
    });
  }

  function getOptimizeProvider(
    mode: TravelMode,
    filters: ProviderFilters = {},
  ): ResolvedProvider | null {
    return getOptimizeProviders(mode, filters)[0] ?? null;
  }

  function getMatchProvider(mode: TravelMode): ResolvedProvider | null {
    return (
      collectProviders().find(
        (entry) => entry.provider.getMatch && entry.provider.supportedModes.includes(mode),
      ) ?? null
    );
  }

  return {
    getRoutingProvider,
    getRoutingProviders,
    getOptimizeProvider,
    getOptimizeProviders,
    getMatchProvider,
  };
}

/** Trusted successful-call boundary. Never reconstruct cached receipts later. */
export function captureRoutingResult(
  result: DirectionsResult,
  served: ResolvedProvider,
): DirectionsResult {
  return {
    ...result,
    provider: served.integrationId,
    ...(served.partial && { partial: "area" }),
    routes: result.routes.map((route) => ({
      ...route,
      ...(route.geometryContributors === undefined
        ? {}
        : { geometryContributors: captureGeometryContributors(route) }),
      contributors: captureResultContributors(
        { ...route, sourceIds: route.sourceIds ?? [] },
        served.contributors ?? [],
      ),
      ...(route.fieldContributors === undefined
        ? {}
        : { fieldContributors: readCapturedFieldContributors(route.fieldContributors) }),
    })),
  };
}
