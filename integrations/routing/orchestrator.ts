import type { DirectionsResult, TravelMode } from "@openmapx/core";
import { type CoverageAnswer, relateRouteCoverage } from "@openmapx/core/coverage";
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
import { createRoutingProviderAdmission } from "./provider-admission.js";

export interface ResolvedProvider {
  provider: RoutingProvider;
  coverage?: CoverageAnswer;
  partial?: boolean;
  integrationId: string;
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
    (entry) => relateRouteCoverage(entry.provider.getCoverage?.(), waypoints),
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
  // (directions, optimize, schedule, EV, match) passes the shared admission.
  const admission = createRoutingProviderAdmission(ctx);

  /** Every engine in the operator's order, unlisted ones after it by their priority. */
  function collectProviders(): ResolvedProvider[] {
    const dataSources = new Map(
      ctx
        .getIntegrationsByDomain("routing")
        .map((integration) => [integration.id, integration.manifest?.dataSources ?? []]),
    );
    return collectOrderedProviders<RoutingProvider>(ctx, "routing").map(
      ({ integrationId, provider }) => ({
        provider: admission.admitted(provider, integrationId),
        integrationId,
        contributors: snapshotContributors(
          (dataSources.get(integrationId) ?? []).map(dataSourceToAttribution),
        ),
      }),
    );
  }

  /**
   * Optional filters applied on top of the mode match. `requireTimeAware`
   * restricts the chain to providers that honour `departAt`/`arriveBy`; the
   * `/directions` and `/directions/optimize` handlers set it whenever the
   * caller pins a wall-clock so we don't silently return an untimed route
   * from a time-agnostic provider.
   */
  interface ProviderFilters {
    requireTimeAware?: boolean;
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
    return collectProviders().filter((e) => matches(e.provider, mode, filters));
  }

  function getOptimizeProviders(
    mode: TravelMode,
    filters: ProviderFilters = {},
  ): ResolvedProvider[] {
    const providers = collectProviders();
    const matching = providers.filter(
      (entry) => entry.provider.optimizeRoute && matches(entry.provider, mode, filters),
    );
    if (matching.length > 0) return matching;

    // Cross-mode fallback only kicks in when no time-awareness is required —
    // returning a non-matching-mode provider for a timed request would
    // re-introduce the silent-drop bug.
    if (!filters.requireTimeAware) {
      return providers.filter((entry) => entry.provider.optimizeRoute);
    }
    return [];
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
