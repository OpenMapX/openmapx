import { createHash } from "node:crypto";
import { type BBox, bboxAroundPoint, type LngLat } from "@openmapx/core";
import { type CoverageAnswer, relateCoverage, relateRouteCoverage } from "@openmapx/core/coverage";
import {
  captureTransitContributors,
  classifyProviderFailure,
  collectOrderedProviders,
  coverageOverlaps,
  type HostIntegrationContext,
  type MetricsRecorder,
  orderByCoverage,
  type ProviderCallContext,
  type ProviderCallOutcome,
  type ProviderHealthHandle,
  raceCallerAbort,
  type TransitProvider,
  TransitTripResolutionUnsupportedError,
  type TripPlanRequest,
  type TripRefreshRequest,
} from "@openmapx/integration-framework";
import { contributorsForRecords, snapshotContributors } from "@openmapx/mobility-core/contributors";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import type { TravelTimeField } from "@openmapx/mobility-core/isoline";
import type { MobilityResult } from "@openmapx/mobility-core/result";
import type {
  Departure,
  Facility,
  GeoJSONLineString,
  RouteStop,
  ServiceAlert,
  StopTransfer,
  TransitRoute,
  TransitStop,
  TransitStopInfrastructure,
  TransitTripResolveRequest,
  TripItinerary,
  TripPlan,
  VehicleJourney,
  VehiclePosition,
} from "@openmapx/mobility-core/transit";
import type { TransitIsochroneRequest } from "@openmapx/mobility-core/transit-isochrone";
import type {
  TransitReachabilityCapabilities,
  TransitReachabilityCheckRequest,
  TransitReachabilityCheckResult,
  TransitReachabilitySurface,
  TransitReachabilitySurfaceRequest,
} from "@openmapx/mobility-core/transit-reachability";
import { pMapSettled } from "p-map";
import {
  hasPendingDynamicRegistryHydration,
  waitForDynamicRegistryHydration,
} from "../transit-dynamic-registry/readiness.js";
import { deduplicateStops, stationLineName } from "./dedup.js";
import { enrichJourneyPlatforms } from "./journey-platforms";
import { transitProviderSources } from "./provider-sources.js";
import { enrichDeparturesWithRealtime } from "./realtime.js";
import { emptyResult, mergeFreshness } from "./result-merge.js";
import {
  itineraryMatchesReference,
  parseTripReferenceRequest,
  TripReferenceEpochError,
  TripReferenceUnavailableError,
  TripReferenceUnsupportedError,
} from "./trip-reference.js";

const EARTH_RADIUS = 6_371_000;

export class AnchoredDeparturesUnsupported extends Error {}

/** How far ahead a stop's departures are read for the lines that serve it. */
const LINES_WINDOW_MINUTES = 12 * 60;

/**
 * Departures of a source that doesn't list a stop's lines. Where it takes a
 * start time it is asked in two halves: half a day of departures at a large
 * station (13 MB for Paris Saint-Lazare) is more than one response may hold.
 */
async function departuresForLines(
  provider: TransitProvider,
  stopId: string,
): Promise<MobilityResult<Departure[]>> {
  if (!provider.getDepartures) return emptyResult<Departure[]>([]);
  if (!provider.getDeparturesAt) return provider.getDepartures(stopId, LINES_WINDOW_MINUTES);
  const half = LINES_WINDOW_MINUTES / 2;
  const answers = await Promise.allSettled([
    provider.getDepartures(stopId, half),
    provider.getDeparturesAt(stopId, half, new Date(Date.now() + half * 60_000).toISOString()),
  ]);
  const halves = answers.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : []));
  const failure = answers.find((answer) => answer.status === "rejected");
  if (failure && halves.length === 0) throw failure.reason;
  const freshness = mergeFreshness(...halves.map((result) => result.freshness));
  return {
    data: halves.flatMap((result) => captureTransitContributors(result.data, result.attributions)),
    attributions: snapshotContributors(...halves.map((result) => result.attributions)),
    freshness: failure ? { ...freshness, isPartial: true } : freshness,
  };
}

export function bboxToCenter(bbox: BBox): { lat: number; lng: number; radiusMeters: number } {
  const [west, south, east, north] = bbox;
  const lat = (south + north) / 2;
  const lng = (west + east) / 2;
  const latDiff = Math.abs(north - south);
  const lngDiff = Math.abs(east - west);
  const latMeters = (latDiff * Math.PI * EARTH_RADIUS) / 180;
  const lngMeters = (lngDiff * Math.PI * EARTH_RADIUS * Math.cos((lat * Math.PI) / 180)) / 180;
  const halfDiag = Math.sqrt(latMeters * latMeters + lngMeters * lngMeters) / 2;
  return { lat, lng, radiusMeters: halfDiag * 1.1 };
}

/** Returns provider coverage bbox or null when the provider declares global `all:true` coverage. */
function getProviderBbox(p: TransitProvider): BBox | null {
  if ("bbox" in p.coverage) return p.coverage.bbox;
  return null;
}

/** Whether a point lies in the area the provider is the source for. */
function providerHomeContains(p: TransitProvider, point: { lat: number; lng: number }): boolean {
  if (!("bbox" in p.coverage)) return true;
  const [west, south, east, north] = p.coverage.home ?? p.coverage.bbox;
  return point.lng >= west && point.lng <= east && point.lat >= south && point.lat <= north;
}

function providerOverlapsBbox(p: TransitProvider, bbox: BBox): boolean {
  const pBbox = getProviderBbox(p);
  if (!pBbox) return true; // `{ all: true }` matches everywhere
  return coverageOverlaps(bbox, pBbox);
}

function providerRole(
  provider: TransitProvider,
): "baseline" | "fallback" | "enrichment" | "regional" {
  return provider.role;
}

/** A transit planner: the integration that registered it and its provider id there. */
export interface TransitPlanner {
  integrationId: string;
  providerId: string;
}

/** A plan together with the planner that was called for it. */
export type PlannedTrip = MobilityResult<TripPlan | null> & {
  planner?: TransitPlanner;
  /** A fallback inventory may differ from the one advertised when search started. */
  rentalScope?: { source: string; instance: string; datasetEpoch: string };
};

export class UnsupportedTransitPlanningCapabilitiesError extends Error {
  constructor(readonly capabilities: string[]) {
    super(`No transit planner supports: ${capabilities.join(", ")}`);
    this.name = "UnsupportedTransitPlanningCapabilitiesError";
  }
}

export function requiredPlanningCapabilities(
  request: TripPlanRequest,
  waypointCount = 2,
): string[] {
  const required: string[] = [];
  // A chain segment is only served by a provider that says it can be one leg of
  // a larger journey; everything else stays a single origin-to-destination plan.
  if (waypointCount > 2) required.push("chaining");
  if (request.maxTransfers !== undefined) required.push("maxTransfers");
  if (request.transferBuffer && request.transferBuffer !== "standard") {
    required.push("transferBuffer");
  }
  if (request.wheelchairRequired) required.push("wheelchairRequired");
  if (request.requireBikeTransport) required.push("bikeTransport");
  if (request.bikeHillPreference && request.bikeHillPreference !== "default") {
    required.push("elevation");
  }
  if (request.rentalFilters) required.push("rentalFilters");
  if (request.pageCursor) required.push("paging");
  return required;
}

function supportsPlanningRequest(provider: TransitProvider, required: string[]): boolean {
  if (required.length === 0) return true;
  const features = provider.capabilities.planningFeatures;
  return required.every((capability) => features?.[capability as keyof typeof features] === true);
}

// Vehicle types can fall back to another matching inventory. Identifiers and
// cursors belong to a specific dataset and cannot move between planners.
function rentalRequestFor(
  provider: TransitProvider,
  request: TripPlanRequest,
): TripPlanRequest | null {
  const { rentalFilters } = request;
  const metadata = provider.planningMetadata;
  if (!rentalFilters) return request;
  if (!metadata) {
    // A type can be matched without an advertised inventory. Provider and
    // group IDs are meaningful only within a confirmed inventory.
    return Object.values(rentalFilters).some(
      (filter) => filter?.providerIds?.length || filter?.groupIds?.length,
    )
      ? null
      : request;
  }
  const { source, instance, datasetEpoch, rentalFormFactors } = metadata;
  const scoped = { ...rentalFilters };
  for (const key of ["direct", "preTransit", "postTransit"] as const) {
    const filter = rentalFilters[key];
    if (!filter) continue;
    if (
      filter.formFactors?.length &&
      !filter.formFactors.some((factor) => rentalFormFactors.includes(factor))
    )
      return null;
    if (filter.providerIds?.length || filter.groupIds?.length || request.pageCursor) {
      if (
        filter.source !== source ||
        filter.instance !== instance ||
        filter.datasetEpoch !== (datasetEpoch || "active")
      )
        return null;
    }
    scoped[key] = { ...filter, source, instance, datasetEpoch: datasetEpoch || "active" };
  }
  return { ...request, rentalFilters: scoped, capabilityEpoch: datasetEpoch || undefined };
}

/**
 * Keep only the fan-out results that actually returned data, for building
 * attribution lists. Providers are queried broadly (by prefix/coverage), so the
 * raw result set includes providers that matched the area but returned nothing —
 * e.g. the per-operator dynamic-registry providers that don't serve the place.
 * Crediting those would attribute data they never contributed.
 */

/**
 * Local fallback when the host doesn't wire a ProviderHealthHandle (e.g.
 * tests, dev scripts). Treats every provider as healthy; success/failure
 * records are dropped on the floor.
 */
const noopHealth: ProviderHealthHandle = {
  isHealthy: () => Promise.resolve(true),
  recordSuccess: () => Promise.resolve(),
  recordFailure: () => Promise.resolve(),
  getSnapshot: () =>
    Promise.resolve({
      state: "healthy",
      successCount: 0,
      failureCount: 0,
      countedFailureCount: 0,
      consecutiveSuccesses: 0,
      consecutiveFailures: 0,
      windowFailureRate: null,
      emaLatencyMs: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastFailureOutcome: null,
      lastOperatorMessage: null,
      retryAt: null,
      ownsHalfOpenProbe: false,
    }),
};

const noopMetrics: MetricsRecorder = {
  recordProviderCall: () => {},
};

function failureReason(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * Determine the call outcome from the returned value. `"ok"` when the value
 * is a non-empty, non-null result; `"empty"` when the call succeeded but
 * returned `null`, `undefined`, an empty array, or an empty object whose
 * `data` key is itself empty. Used by `timed()` so OTEL counters distinguish
 * a provider that successfully reported "no data" from one that returned
 * actual content.
 */
function classifyOutcome(value: unknown): ProviderCallOutcome {
  if (value === null || value === undefined) return "empty";
  if (Array.isArray(value)) return value.length === 0 ? "empty" : "ok";
  if (typeof value === "object") {
    const obj = value as { data?: unknown };
    if ("data" in obj) {
      const data = obj.data;
      if (data === null || data === undefined) return "empty";
      if (Array.isArray(data)) return data.length === 0 ? "empty" : "ok";
    }
  }
  return "ok";
}

interface TimedOptions {
  /** The caller's signal: the call settles as cancelled as soon as it aborts. */
  signal?: AbortSignal;
  /**
   * The identifiers in this call came from provider data, not from the request,
   * so a bad-input answer counts as a provider failure.
   */
  derivedIds?: boolean;
}

/** Where a lookup's identifier came from. */
export interface LookupOptions {
  /**
   * `derived` for identifiers the server took from provider results, as in
   * place fan-outs. Defaults to `request`: an identifier the caller supplied.
   */
  idOrigin?: "request" | "derived";
  /** Optional caller abort signal propagated to cold-start readiness waits. */
  signal?: AbortSignal;
}

/**
 * Wraps a provider call with latency timing + health tracking + OTEL metrics.
 * The provider's existing fallback semantics (catch + return null/empty) stay
 * identical; this helper just feeds success/failure + latency into the
 * health tracker and emits a `transit_provider_calls_total` increment plus
 * a `transit_provider_call_duration_ms` observation with the same labels.
 *
 * With a caller signal, the call settles as cancelled as soon as the caller
 * aborts, even if the provider ignores the signal. A cancelled call is counted
 * in metrics only and records no outcome: no failure count, last error or
 * latency sample. If it was the half-open probe, it releases the lease.
 */
async function timed<T>(
  health: ProviderHealthHandle,
  metrics: MetricsRecorder,
  providerId: string,
  method: string,
  fn: () => Promise<T>,
  options: TimedOptions = {},
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  const { signal } = options;
  const start = performance.now();
  // A half-open lease held now belongs to this call: the probe.
  const probe = health.heldProbe?.(providerId);
  try {
    const rawValue = await raceCallerAbort(fn(), signal);
    const value =
      rawValue && typeof rawValue === "object" && "data" in rawValue && "attributions" in rawValue
        ? ({
            ...rawValue,
            data: captureTransitContributors(
              rawValue.data,
              rawValue.attributions as import("@openmapx/mobility-core/attribution").Attribution[],
            ),
          } as T)
        : rawValue;
    const elapsed = performance.now() - start;
    await health.recordSuccess(providerId, elapsed);
    metrics.recordProviderCall({ providerId, method, outcome: classifyOutcome(value) }, elapsed);
    return { ok: true, value };
  } catch (error) {
    const elapsed = performance.now() - start;
    const classified = classifyProviderFailure(error, signal);
    // An identifier the server took from a provider's own results cannot be the
    // caller's mistake: a "not found" for it means the provider broke.
    const outcome = classified === "input" && options.derivedIds ? "connection" : classified;
    // A cancellation says nothing about the provider: metrics only, never an
    // outcome. A cancelled probe gives its lease back so the next call can probe.
    if (outcome !== "caller_cancelled")
      await health.recordFailure(providerId, elapsed, outcome, failureReason(error));
    else if (probe) await health.releaseProbe?.(providerId, probe);
    metrics.recordProviderCall(
      {
        providerId,
        method,
        outcome:
          outcome === "caller_cancelled"
            ? "cancelled"
            : outcome === "timeout"
              ? "timeout"
              : "error",
      },
      elapsed,
    );
    return { ok: false, error };
  }
}

export function createTransitOrchestrator(ctx: HostIntegrationContext) {
  const providerHealth: ProviderHealthHandle = ctx.providerHealth ?? noopHealth;
  const metricsRecorder: MetricsRecorder = ctx.metricsRecorder ?? noopMetrics;

  function recordDecision(
    operation: "plan" | "routes" | "refresh",
    provider: TransitProvider | undefined,
    reason:
      | "selected"
      | "authoritative_empty"
      | "transport_failure"
      | "unsupported"
      | "refresh_success"
      | "refresh_fallback",
  ): void {
    metricsRecorder.recordTransitDecision?.({
      operation,
      providerId: provider?.id ?? "none",
      role: provider ? providerRole(provider) : "none",
      reason,
    });
  }

  /**
   * Every transit provider in served order: by role, the operator's order
   * inside a role, then priority and id. Planning, prefix lookups and stop
   * search all walk this one order.
   */
  function collectProviders(): TransitProvider[] {
    return collectOrderedProviders<TransitProvider>(ctx, "transit").map(({ provider }) => provider);
  }

  /**
   * Who a provider is: its integration and its own id. Provider ids are unique
   * only within an integration, so anything that must reach the same planner
   * again keeps both.
   */
  function plannerOf(provider: TransitProvider): TransitPlanner | undefined {
    const entry = collectOrderedProviders<TransitProvider>(ctx, "transit").find(
      (candidate) => candidate.provider === provider,
    );
    return entry?.integrationId
      ? { integrationId: entry.integrationId, providerId: provider.id }
      : undefined;
  }

  /** The loaded provider a planner identity names, if it is still loaded. */
  function findPlanner(planner: TransitPlanner): TransitProvider | undefined {
    return collectOrderedProviders<TransitProvider>(ctx, "transit").find(
      (entry) =>
        entry.integrationId === planner.integrationId && entry.provider.id === planner.providerId,
    )?.provider;
  }

  /**
   * Provider ids whose backing data source the operator's data-use policy
   * disallows. A transit provider's `id` (e.g. `db`, `dyn:at/oebb…`) is not its
   * manifest `sourceId`, and transit result items carry `provider` (the prefix),
   * not a `source` the per-item response filter could strip — so we map gated
   * sources to the providers their integration registered and skip those in
   * dispatch, falling back to the next provider.
   *
   * A provider is gated when ANY source backing that provider
   * is disallowed. For single-source transit integrations that equals full
   * gating; it additionally covers the dynamic registry, whose grey-area
   * `regional-operators` source backs every provider it registers while its other
   * sources (the JSDelivr/GitHub catalog fetch) stay allowed — without this an
   * operator who disables grey-area sources would keep querying those operators,
   * contrary to the toggle's stated effect. Where no allowed provider covers the
   * region the result is empty, the intended effect of the policy. Returns an
   * empty set (no filtering) when the policy permits everything.
   */
  async function disallowedProviderIds(): Promise<Set<string>> {
    const disallowedSources = (await ctx.getDisallowedSourceIds?.()) ?? new Set<string>();
    if (disallowedSources.size === 0) return new Set<string>();
    const ids = new Set<string>();
    for (const integration of ctx.getIntegrationsByDomain("transit")) {
      const sources = integration.manifest.dataSources ?? [];
      for (const p of (integration.providers.get("transit") ?? []) as TransitProvider[]) {
        if (
          transitProviderSources(integration.id, p.id, sources).some((id) =>
            disallowedSources.has(id),
          )
        )
          ids.add(p.id);
      }
    }
    return ids;
  }

  /** Whether the regional providers are in place, after a bounded wait for their first load. */
  async function ensureDynamicRegistryReady(signal?: AbortSignal): Promise<boolean> {
    if (!hasPendingDynamicRegistryHydration()) return true;
    if (!ctx.getIntegrationsByDomain("transit").some((i) => i.id === "transit-dynamic-registry")) {
      return true;
    }
    await waitForDynamicRegistryHydration({ signal });
    return !hasPendingDynamicRegistryHydration();
  }

  /**
   * Walk the providers in served order and return the first one that both
   * matches the id's prefix AND is currently healthy. When the first match
   * is in cooldown but another provider shares the same prefix, we fall
   * through to it — today most
   * prefixes are unique to a single provider so the fallback is rare, but
   * the iteration costs nothing and keeps the contract correct as new
   * providers come online.
   *
   * Returns `null` when no healthy provider matches. Callers translate that
   * into an empty `MobilityResult`, which is preferable to hammering a
   * known-disabled upstream and stretching its cooldown (G1 / plan §4.9).
   */
  async function resolveByPrefix(
    id: string,
    signal?: AbortSignal,
  ): Promise<TransitProvider | null> {
    const scan = async (): Promise<{ matched: boolean; provider: TransitProvider | null }> => {
      const banned = await disallowedProviderIds();
      let matched = false;
      for (const provider of collectProviders()) {
        if (!id.startsWith(provider.prefix)) continue;
        matched = true;
        if (banned.has(provider.id)) continue;
        if (await providerHealth.isHealthy(provider.id)) return { matched: true, provider };
      }
      return { matched, provider: null };
    };

    const first = await scan();
    if (first.matched || !hasPendingDynamicRegistryHydration()) return first.provider;
    await ensureDynamicRegistryReady(signal);
    return (await scan()).provider;
  }

  /**
   * The provider `resolveByPrefix` would pick for one lookup, or why there is
   * none. `"unavailable"` means a provider that offers the lookup is in health
   * cooldown, so an empty answer would be a guess. `null` means no allowed
   * provider offers it, which makes "none" the real answer.
   */
  async function resolveLookup(
    id: string,
    offers: (provider: TransitProvider) => boolean,
    signal?: AbortSignal,
  ): Promise<TransitProvider | "unavailable" | null> {
    const scan = async (): Promise<{
      matched: boolean;
      result: TransitProvider | "unavailable" | null;
    }> => {
      const banned = await disallowedProviderIds();
      let matched = false;
      let coolingDown = false;
      for (const provider of collectProviders()) {
        if (!id.startsWith(provider.prefix)) continue;
        matched = true;
        if (banned.has(provider.id)) continue;
        if (await providerHealth.isHealthy(provider.id)) return { matched: true, result: provider };
        if (offers(provider)) coolingDown = true;
      }
      return { matched, result: coolingDown ? "unavailable" : null };
    };

    const first = await scan();
    if (first.matched || !hasPendingDynamicRegistryHydration()) return first.result;
    await ensureDynamicRegistryReady(signal);
    return (await scan()).result;
  }

  /**
   * The priority of a provider name (lower = better) among the providers loaded
   * now, for one deduplication. Unknown providers get a low priority.
   */
  function providerPriorities(): (providerName: string) => number {
    const providers = collectProviders();
    return (providerName) =>
      providers.find(
        (p) => p.id === providerName || providerName.startsWith(p.prefix.replace(":", "")),
      )?.priority ?? 100;
  }

  /**
   * Split the policy-allowed providers into those that may be called now and
   * those in health cooldown. Policy-disallowed providers are in neither: their
   * absence is the operator's choice, while a cooling-down provider's absence
   * leaves a gap in the answer.
   */
  async function partitionByHealth(
    providers: TransitProvider[],
  ): Promise<{ healthy: TransitProvider[]; coolingDown: TransitProvider[] }> {
    const banned = await disallowedProviderIds();
    const allowed = banned.size === 0 ? providers : providers.filter((p) => !banned.has(p.id));
    const checks = await Promise.all(allowed.map((p) => providerHealth.isHealthy(p.id)));
    return {
      healthy: allowed.filter((_, i) => checks[i]),
      coolingDown: allowed.filter((_, i) => !checks[i]),
    };
  }

  async function filterHealthy(providers: TransitProvider[]): Promise<TransitProvider[]> {
    return (await partitionByHealth(providers)).healthy;
  }

  async function prepareRentals(providers: TransitProvider[]) {
    // A failed optional lookup must not prevent ordinary journey planning.
    await Promise.allSettled(
      providers.map(async (provider) => provider.refreshRentalFormFactors?.()),
    );
  }

  async function planningProviders() {
    const planners = collectProviders().filter((provider) => provider.capabilities.planning);
    const available = await filterHealthy(planners);
    await prepareRentals(available);
    return available;
  }

  function providersOverlapping(bbox: BBox): TransitProvider[] {
    return collectProviders().filter((p) => providerOverlapsBbox(p, bbox));
  }

  async function getProvidersForBbox(bbox: BBox): Promise<TransitProvider[]> {
    return filterHealthy(providersOverlapping(bbox));
  }

  async function byExtract<T extends { provider: TransitProvider }>(
    entries: T[],
    classify: (provider: TransitProvider) => CoverageAnswer,
  ) {
    const failures: Promise<unknown>[] = [];
    const ordered = orderByCoverage(
      entries,
      ({ provider }) => classify(provider),
      ({ provider }, error) => {
        failures.push(
          timed(providerHealth, metricsRecorder, provider.id, "getCoverage", () =>
            Promise.reject(error),
          ),
        );
      },
    );
    await Promise.all(failures);
    return ordered;
  }

  // Keep the normal stop and radar fan-out. Local MOTIS and its hosted
  // fallback are alternatives: never mix a deferred extract into other data.
  async function boxResults<T>(
    bbox: BBox,
    method: "getStopsInBbox" | "getVehicleRadar",
    call: (provider: TransitProvider) => (() => Promise<MobilityResult<T[]>>) | undefined,
    signal?: AbortSignal,
  ): Promise<MobilityResult<T[]>[]> {
    if (method === "getStopsInBbox") {
      await ensureDynamicRegistryReady(signal);
    }
    const banned = await disallowedProviderIds();
    const matches = collectOrderedProviders<TransitProvider>(ctx, "transit").flatMap(
      ({ integrationId, provider }) => {
        if (banned.has(provider.id) || !providerOverlapsBbox(provider, bbox)) return [];
        const run = call(provider);
        return run ? [{ integrationId, provider, run }] : [];
      },
    );
    const ordered = await byExtract(matches, (p) => relateCoverage(p.getCoverage?.(), bbox));
    const local = ordered.find(
      ({ candidate: { provider }, partial }) =>
        !partial && provider.role === "baseline" && provider.getCoverage,
    );
    const later = ({ candidate, partial }: (typeof ordered)[number]) =>
      partial ||
      (candidate.provider.role === "fallback" &&
        candidate.integrationId === local?.candidate.integrationId);
    const run = async ({ candidate: { provider, run }, partial }: (typeof ordered)[number]) => {
      if (!(await providerHealth.isHealthy(provider.id))) return;
      const outcome = await timed(providerHealth, metricsRecorder, provider.id, method, run);
      if (!outcome.ok) return;
      const result = outcome.value;
      return partial ? { ...result, freshness: { ...result.freshness, isPartial: true } } : result;
    };
    const primary = ordered.filter((e) => !later(e));
    const results = await Promise.all(primary.map(run));
    const ok = results.filter((r) => r !== undefined);
    if (
      ok.some((r) => r.data.length) ||
      (local?.coverage === "unknown" && results[primary.indexOf(local)])
    )
      return ok;
    for (const entry of ordered.filter(later)) {
      const result = await run(entry);
      if (result) return [result];
    }
    return ok;
  }

  async function getStopsInBbox(
    bbox: BBox,
    modes?: string[],
    signal?: AbortSignal,
  ): Promise<MobilityResult<TransitStop[]>> {
    const { lat, lng, radiusMeters } = bboxToCenter(bbox);
    const results = await boxResults<TransitStop>(
      bbox,
      "getStopsInBbox",
      (p) => {
        const nearby = p.getStopsNearby?.bind(p, lat, lng, radiusMeters);
        return getProviderBbox(p) ? nearby : (p.getStopsInBbox?.bind(p, bbox) ?? nearby);
      },
      signal,
    );
    const deduped = deduplicateStops(
      results.flatMap((r) => r.data),
      providerPriorities(),
    );
    const filtered = modes?.length
      ? deduped.filter((stop) => stop.modes.some((mode) => modes.includes(mode)))
      : deduped;
    return {
      data: filtered,
      attributions: contributorsForRecords(filtered),
      freshness: mergeFreshness(...results.map((r) => r.freshness)),
    };
  }

  // Bound `timed` for realtime-enrichment fan-out so its calls share the
  // same health-tracking + OTEL recorder path as the orchestrator's own
  // provider calls (G3 telemetry wiring).
  // Enrichment calls use trip and stop identifiers taken from provider results.
  const boundTimed = <T>(providerId: string, method: string, fn: () => Promise<T>) =>
    timed(providerHealth, metricsRecorder, providerId, method, fn, { derivedIds: true });

  async function getDepartures(
    stopId: string,
    minutes: number,
    time?: string,
    lookup: LookupOptions = {},
  ): Promise<MobilityResult<Departure[]>> {
    const lookupTimed = { derivedIds: lookup.idOrigin === "derived" };
    if (time) {
      const provider = await resolveLookup(
        stopId,
        (p) => Boolean(p.getDeparturesAt),
        lookup.signal,
      );
      if (provider === "unavailable")
        throw new TripReferenceUnavailableError("Transit timetable source unavailable");
      if (!provider?.getDeparturesAt) throw new AnchoredDeparturesUnsupported();
      const anchored = provider.getDeparturesAt.bind(provider);
      const result = await timed(
        providerHealth,
        metricsRecorder,
        provider.id,
        "getDeparturesAt",
        () => anchored(stopId, minutes, time),
        lookupTimed,
      );
      if (!result.ok)
        throw new TripReferenceUnavailableError("Transit timetable source unavailable");
      return result.value;
    }
    const provider = await resolveByPrefix(stopId, lookup.signal);
    if (!provider?.getDepartures) throw new Error("Transit timetable source unavailable");
    const fn = provider.getDepartures.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getDepartures",
      () => fn(stopId, minutes),
      lookupTimed,
    );
    if (!outcome.ok) throw new Error("Transit timetable source unavailable");
    const base = outcome.value;
    return enrichDeparturesWithRealtime({ ctx, timed: boundTimed }, base, { stopId });
  }

  async function getArrivals(
    stopId: string,
    minutes: number,
    lookup: LookupOptions = {},
  ): Promise<MobilityResult<Departure[]>> {
    const provider = await resolveByPrefix(stopId);
    if (!provider?.getArrivals) throw new Error("Transit timetable source unavailable");
    const fn = provider.getArrivals.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getArrivals",
      () => fn(stopId, minutes),
      { derivedIds: lookup.idOrigin === "derived" },
    );
    if (!outcome.ok) throw new Error("Transit timetable source unavailable");
    const base = outcome.value;
    return enrichDeparturesWithRealtime({ ctx, timed: boundTimed }, base, {
      stopId,
      board: "arrival",
    });
  }

  async function getStop(stopId: string): Promise<MobilityResult<TransitStop | null>> {
    const provider = await resolveByPrefix(stopId);
    if (!provider?.getStop) return emptyResult<TransitStop | null>(null);
    const fn = provider.getStop.bind(provider);
    const outcome = await timed(providerHealth, metricsRecorder, provider.id, "getStop", () =>
      fn(stopId),
    );
    return outcome.ok ? outcome.value : emptyResult<TransitStop | null>(null);
  }

  async function searchByName(
    query: string,
    limit: number,
    context?: ProviderCallContext,
  ): Promise<MobilityResult<TransitStop[]>> {
    const raw = await searchByNameRaw(query, limit, undefined, context);
    const deduped = deduplicateStops(raw.data, providerPriorities()).slice(0, limit);
    return {
      data: deduped,
      attributions: contributorsForRecords(deduped),
      freshness: raw.freshness,
    };
  }

  /**
   * Stops from every candidate, without deduplication, for place-linked lookups
   * that match names and distances themselves.
   *
   * A provider that fails or is in health cooldown makes the answer partial.
   * With `place`, only one whose home area holds the place does: ÖBB failing
   * doesn't leave gaps in Köln, where it only adds trains other sources list.
   * Regional providers that are still loading make it partial everywhere, as
   * their areas aren't known yet.
   * When providers should have answered and none did, the lookup rejects, so an
   * outage is never reported as "no such stop".
   */
  async function rawStops(
    method: "searchStopsByName" | "getStopsNearby",
    candidates: () => TransitProvider[],
    ask: (provider: TransitProvider) => Promise<MobilityResult<TransitStop[]>> | undefined,
    place?: { lat: number; lng: number },
    signal?: AbortSignal,
  ): Promise<MobilityResult<TransitStop[]>> {
    const registryReady = await ensureDynamicRegistryReady(signal);
    const { healthy, coolingDown } = await partitionByHealth(candidates());

    const results = await pMapSettled(
      healthy,
      async (p) => {
        signal?.throwIfAborted();
        const outcome = await timed(
          providerHealth,
          metricsRecorder,
          p.id,
          method,
          async () => ask(p),
          { signal },
        );
        return outcome.ok ? outcome.value : null;
      },
      { concurrency: 4, signal },
    );
    // A cancelled caller must see its cancellation, not a provider outage.
    signal?.throwIfAborted();

    const answers = results.map((r) => (r.status === "fulfilled" ? r.value : null));
    const ok = answers.filter((v): v is MobilityResult<TransitStop[]> => v != null);
    const unavailable = [...coolingDown, ...healthy.filter((_, i) => answers[i] == null)];
    if (unavailable.length > 0 && ok.length === 0)
      throw new Error("Transit stop sources unavailable");
    const gaps =
      !registryReady ||
      (place ? unavailable.some((p) => providerHomeContains(p, place)) : unavailable.length > 0);

    const freshness = mergeFreshness(...ok.map((r) => r.freshness));
    return {
      data: ok.flatMap((r) => r.data),
      attributions: contributorsForRecords(ok.flatMap((r) => r.data)),
      freshness: gaps ? { ...freshness, isPartial: true } : freshness,
    };
  }

  /** Stops found by name (see {@link rawStops}). */
  async function searchByNameRaw(
    query: string,
    limit: number,
    bbox?: BBox,
    context?: ProviderCallContext,
    place?: { lat: number; lng: number },
  ): Promise<MobilityResult<TransitStop[]>> {
    return rawStops(
      "searchStopsByName",
      () =>
        (bbox ? providersOverlapping(bbox) : collectProviders()).filter((p) => p.searchStopsByName),
      (p) => p.searchStopsByName?.(query, limit, context),
      place,
      context?.signal,
    );
  }

  /** Stops around a place from the providers that have boards (see {@link rawStops}). */
  async function getStopsNearbyRaw(
    place: { lat: number; lng: number },
    radiusMeters: number,
    signal?: AbortSignal,
  ): Promise<MobilityResult<TransitStop[]>> {
    const { lat, lng } = place;
    const { west, south, east, north } = bboxAroundPoint([lng, lat], radiusMeters);
    return rawStops(
      "getStopsNearby",
      () =>
        providersOverlapping([west, south, east, north]).filter(
          (p) => p.getStopsNearby && p.getDepartures,
        ),
      (p) => p.getStopsNearby?.(lat, lng, radiusMeters),
      place,
      signal,
    );
  }

  /**
   * The first plan in served order. `planner` is the provider that was called
   * for the answer, not what the answer says about itself: a planner's
   * `source` fields name instances and services, and differ between the plan
   * and its itineraries.
   */
  async function planTrip(
    params: TripPlanRequest,
    waypointCount = 2,
    pagePlanner?: TransitPlanner,
    waypoints = [params.from, params.to],
  ): Promise<PlannedTrip> {
    const points = waypoints.map(({ lng, lat }): LngLat => [lng, lat]);
    const lngs = points.map(([lng]) => lng);
    const lats = points.map(([, lat]) => lat);
    const tripBbox: BBox = [
      Math.min(...lngs) - 0.5,
      Math.min(...lats) - 0.5,
      Math.max(...lngs) + 0.5,
      Math.max(...lats) + 0.5,
    ];

    // A cursor belongs to the planner that answered the preceding page.
    // Reapply coverage, source policy and health even when its identity is known.
    const issuer = pagePlanner && findPlanner(pagePlanner);
    const { healthy, coolingDown } = await partitionByHealth(
      providersOverlapping(tripBbox).filter((p) => p.planTrip && (!pagePlanner || p === issuer)),
    );
    if (params.rentalFilters) await prepareRentals(healthy);
    const required = requiredPlanningCapabilities(params, waypointCount);
    const requestFor = (provider: TransitProvider) =>
      supportsPlanningRequest(provider, required) ? rentalRequestFor(provider, params) : null;
    const eligible = healthy.flatMap((provider) => {
      const request = requestFor(provider);
      return request ? [{ provider, request }] : [];
    });
    if (
      healthy.length > 0 &&
      eligible.length === 0 &&
      required.length > 0 &&
      !coolingDown.some(requestFor)
    ) {
      recordDecision("plan", undefined, "unsupported");
      throw new UnsupportedTransitPlanningCapabilitiesError(required);
    }

    // Reorder only capable, permitted planners. Cursors stay with their issuer.
    const ordered = await byExtract(eligible, (p) =>
      relateRouteCoverage(p.getCoverage?.(), points),
    );
    let empty: PlannedTrip | undefined;
    for (const {
      candidate: { provider, request },
      partial,
      coverage,
    } of ordered) {
      const planFn = provider.planTrip;
      if (!planFn) continue;
      const bound = planFn.bind(provider);
      const outcome = await timed(providerHealth, metricsRecorder, provider.id, "planTrip", () =>
        bound(request),
      );
      if (!outcome.ok) {
        recordDecision("plan", provider, "transport_failure");
        continue;
      }
      const res = outcome.value;
      const first = res?.data?.[0];
      const freshness = {
        ...(res?.freshness ?? freshnessNow()),
        ...(partial && { isPartial: true }),
      };
      if (first?.itineraries?.length) {
        recordDecision("plan", provider, "selected");
        const inventory = request.rentalFilters?.direct;
        return {
          ...(inventory && {
            rentalScope: {
              source: inventory.source,
              instance: inventory.instance,
              datasetEpoch: inventory.datasetEpoch,
            },
          }),
          data: { ...first, provider: first.provider ?? provider.prefix.replace(/:$/, "") },
          attributions: contributorsForRecords(first.itineraries),
          freshness,
          planner: plannerOf(provider),
        };
      }
      // A street extract says nothing about which timetables were loaded.
      // Keep the original baseline policy for engines with no known extract.
      if (coverage === "unknown" && providerRole(provider) !== "baseline") continue;
      const answer = {
        data: {
          from: { name: "", ...params.from },
          to: { name: "", ...params.to },
          itineraries: [],
          provider: provider.prefix.replace(/:$/, ""),
        },
        attributions: [],
        freshness,
        planner: plannerOf(provider),
      };
      if (coverage === "unknown" || partial) {
        recordDecision("plan", provider, partial ? "selected" : "authoritative_empty");
        return answer;
      }
      empty ??= answer;
    }
    return empty ?? emptyResult<TripPlan | null>(null);
  }

  async function resolveTrip(input: TransitTripResolveRequest): Promise<PlannedTrip> {
    const params = parseTripReferenceRequest(input);
    const [firstLeg] = params.reference.legs;
    // parseTripReferenceRequest rejects a reference without legs.
    if (!firstLeg) throw new RangeError("Trip reference has no legs");
    const provider = await resolveLookup(
      firstLeg.tripId,
      (p) => !!p.resolveTrip && p.capabilities.planning,
    );
    if (provider === "unavailable")
      throw new TripReferenceUnavailableError("Exact trip source unavailable");
    if (!provider) throw new TripReferenceUnsupportedError("No allowed exact trip source");
    if (!provider.resolveTrip || !provider.capabilities.planning)
      throw new TripReferenceUnsupportedError("Exact trip reconstruction unsupported");
    const epoch = provider.planningMetadata?.datasetEpoch;
    if (epoch && epoch !== params.reference.datasetEpoch)
      throw new TripReferenceEpochError("Trip reference epoch changed");
    const cacheKey = `transit:resolve:v1:${createHash("sha256")
      .update(JSON.stringify([provider.id, params]))
      .digest("base64url")}`;
    const fn = provider.resolveTrip.bind(provider);
    // Policy, health and epoch checks always run, including on cache hits.
    const result = await ctx.cache.withCache(
      cacheKey,
      30,
      async () => {
        const outcome = await timed(
          providerHealth,
          metricsRecorder,
          provider.id,
          "resolveTrip",
          () =>
            fn(params).catch((error: unknown) => {
              if (error instanceof TransitTripResolutionUnsupportedError)
                return { unsupported: true as const };
              throw error;
            }),
        );
        if (!outcome.ok) throw new TripReferenceUnavailableError("Exact trip source unavailable");
        if ("unsupported" in outcome.value)
          throw new TripReferenceUnsupportedError("Exact trip reconstruction unsupported");
        const result = outcome.value;
        if (result.freshness.isPartial || result.freshness.isStale)
          throw new TripReferenceUnavailableError("Exact trip evidence is incomplete");
        const plan = result.data;
        if (
          plan &&
          (plan.itineraries.length === 0 ||
            (epoch && plan.datasetEpoch !== epoch) ||
            plan.itineraries.some(
              (itinerary) =>
                !itineraryMatchesReference(itinerary, params.reference) ||
                itinerary.invalidRequirements?.length ||
                itinerary.legs.some(
                  (leg) =>
                    (params.wheelchairRequired && leg.wheelchairAccessible === false) ||
                    (params.requireBikeTransport && leg.route && leg.bikesAllowed === false),
                ),
            ))
        ) {
          return { ...result, data: null };
        }
        return result;
      },
      undefined,
      (value) => value.data !== null,
    );
    if (
      (await disallowedProviderIds()).has(provider.id) ||
      !collectProviders().some((p) => p.id === provider.id)
    )
      throw new TripReferenceUnsupportedError("Exact trip source no longer permitted");
    // The route attaches one-time refresh handles; callers must not mutate a
    // cached envelope or another request's token.
    return { ...structuredClone(result), planner: plannerOf(provider) };
  }

  /** Refresh an itinerary with exactly the planner that produced it. */
  async function refreshTrip(
    planner: TransitPlanner,
    params: TripRefreshRequest,
  ): Promise<
    | { status: "ok" | "gone"; result: MobilityResult<TripItinerary | null> }
    | { status: "unavailable" }
  > {
    const provider = findPlanner(planner);
    const gone = () => ({
      status: "gone" as const,
      result: emptyResult<TripItinerary | null>(null, { hasRealtimeData: true }),
    });
    if (
      !provider?.refreshTrip ||
      provider.capabilities.planningFeatures?.refresh !== true ||
      (await disallowedProviderIds()).has(provider.id)
    ) {
      recordDecision("refresh", provider, "refresh_fallback");
      return gone();
    }
    if (!(await providerHealth.isHealthy(provider.id))) {
      recordDecision("refresh", provider, "refresh_fallback");
      return { status: "unavailable" };
    }
    if ((await disallowedProviderIds()).has(provider.id)) return gone();
    const fn = provider.refreshTrip.bind(provider);
    const outcome = await timed(providerHealth, metricsRecorder, provider.id, "refreshTrip", () =>
      fn(params),
    );
    if ((await disallowedProviderIds()).has(provider.id) || !findPlanner(planner)) return gone();
    if (!outcome.ok || !outcome.value.data) {
      recordDecision("refresh", provider, "refresh_fallback");
      return outcome.ok ? { status: "gone", result: outcome.value } : { status: "unavailable" };
    }
    recordDecision("refresh", provider, "refresh_success");
    return { status: "ok", result: outcome.value };
  }

  async function getVehicleRadar(bbox: BBox): Promise<MobilityResult<VehiclePosition[]>> {
    const results = await boxResults<VehiclePosition>(bbox, "getVehicleRadar", (p) =>
      p.getVehicleRadar?.bind(p, bbox),
    );
    const data = results.flatMap((r) => r.data);
    return {
      data,
      attributions: contributorsForRecords(data),
      freshness: mergeFreshness(...results.map((r) => r.freshness)),
    };
  }

  async function getAlerts(bbox: BBox): Promise<MobilityResult<ServiceAlert[]>> {
    const matching = (await getProvidersForBbox(bbox)).filter((p) => p.getAlertsForBbox);

    const results = await Promise.allSettled(
      matching.map(async (p) => {
        if (!p.getAlertsForBbox) return null;
        const fn = p.getAlertsForBbox.bind(p);
        const outcome = await timed(providerHealth, metricsRecorder, p.id, "getAlertsForBbox", () =>
          fn(bbox),
        );
        return outcome.ok ? outcome.value : null;
      }),
    );

    const ok = results
      .map((r) => (r.status === "fulfilled" ? r.value : null))
      .filter((v): v is MobilityResult<ServiceAlert[]> => v != null);

    return {
      data: ok.flatMap((r) => r.data),
      attributions: contributorsForRecords(ok.flatMap((r) => r.data)),
      freshness: mergeFreshness(...ok.map((r) => r.freshness)),
    };
  }

  async function getStopPlatforms(stopId: string): Promise<MobilityResult<TransitStop[]>> {
    const provider = await resolveByPrefix(stopId);
    if (!provider?.getStopPlatforms) return emptyResult<TransitStop[]>([]);
    const fn = provider.getStopPlatforms.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getStopPlatforms",
      () => fn(stopId),
    );
    return outcome.ok ? outcome.value : emptyResult<TransitStop[]>([]);
  }

  async function getStopInfrastructure(
    stopId: string,
  ): Promise<MobilityResult<TransitStopInfrastructure | null>> {
    const provider = await resolveByPrefix(stopId);
    if (!provider?.getStopInfrastructure)
      return emptyResult<TransitStopInfrastructure | null>(null);
    const fn = provider.getStopInfrastructure.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getStopInfrastructure",
      () => fn(stopId),
    );
    return outcome.ok ? outcome.value : emptyResult<TransitStopInfrastructure | null>(null);
  }

  async function getStopTransfers(stopId: string): Promise<MobilityResult<StopTransfer[]>> {
    const provider = await resolveByPrefix(stopId);
    if (!provider?.getStopTransfers) return emptyResult<StopTransfer[]>([]);
    const fn = provider.getStopTransfers.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getStopTransfers",
      () => fn(stopId),
    );
    return outcome.ok ? outcome.value : emptyResult<StopTransfer[]>([]);
  }

  async function getStopTimetable(
    stopId: string,
    date: string,
  ): Promise<MobilityResult<Departure[]>> {
    const provider = await resolveByPrefix(stopId);
    if (!provider?.getStopTimetable) return emptyResult<Departure[]>([]);
    const fn = provider.getStopTimetable.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getStopTimetable",
      () => fn(stopId, date),
    );
    // Provider may return TimetableEntry[]; we expose them as Departure[]
    // because every current implementer happens to emit Departure shapes.
    return outcome.ok
      ? (outcome.value as MobilityResult<Departure[]>)
      : emptyResult<Departure[]>([]);
  }

  /**
   * Lines serving a stop. A provider failure, or a provider in cooldown, rejects
   * instead of answering "no lines"; only a stop no allowed provider can
   * describe answers empty.
   */
  async function getRoutesForStop(
    stopId: string,
    lookup: LookupOptions = {},
  ): Promise<MobilityResult<TransitRoute[]>> {
    const lookupTimed = { derivedIds: lookup.idOrigin === "derived" };
    const provider = await resolveLookup(stopId, (p) =>
      Boolean(p.getRoutesForStop || p.getDepartures),
    );
    if (provider === "unavailable") throw new Error("Transit route source unavailable");
    if (!provider) return emptyResult<TransitRoute[]>([]);

    // Prefer provider-native route lookup when available.
    let nativeEmpty: MobilityResult<TransitRoute[]> | undefined;
    if (provider.getRoutesForStop) {
      const fn = provider.getRoutesForStop.bind(provider);
      const outcome = await timed(
        providerHealth,
        metricsRecorder,
        provider.id,
        "getRoutesForStop",
        () => fn(stopId),
        lookupTimed,
      );
      if (outcome.ok) {
        const result = outcome.value;
        // Keep old behavior: if provider route lookup returns nothing, derive
        // routes from departures as a fallback.
        if (result.data.length > 0 || !provider.getDepartures) return result;
        nativeEmpty = result;
      } else if (!provider.getDepartures) {
        throw new Error("Transit route source unavailable");
      }
    } else if (!provider.getDepartures) {
      return emptyResult<TransitRoute[]>([]);
    }

    // Several providers expose departures but no route-by-stop endpoint.
    const depOutcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getRoutesForStop.viaDepartures",
      () => departuresForLines(provider, stopId),
      lookupTimed,
    );
    if (!depOutcome.ok) {
      // The native lookup's empty answer stands; only a lookup with no answer at all fails.
      if (nativeEmpty) return nativeEmpty;
      throw new Error("Transit route source unavailable");
    }
    const depRes = depOutcome.value;
    const departures = depRes?.data;
    if (!departures) return emptyResult<TransitRoute[]>([]);
    const lines = new Map<string, TransitRoute>();
    for (const dep of departures) {
      const shortName = stationLineName(dep.route.shortName, dep.route.mode);
      const key = `${dep.route.mode}:${shortName}`;
      if (!shortName) continue;
      // A numbered train's route is its own: the last one can still be looked up after the next left.
      if (lines.has(key) && shortName === dep.route.shortName) continue;
      lines.set(key, {
        contributors: dep.route.contributors ?? dep.contributors,
        id: dep.route.id,
        shortName,
        longName: dep.route.longName,
        mode: dep.route.mode,
        color: dep.route.color,
        operatorName: "",
      });
    }
    return {
      data: Array.from(lines.values()),
      attributions: contributorsForRecords(lines.values()),
      freshness: depRes?.freshness ?? freshnessNow(),
    };
  }

  async function getRoutesInBbox(
    bbox: BBox,
    zoom?: number,
  ): Promise<MobilityResult<TransitRoute[]>> {
    const matching = (await getProvidersForBbox(bbox)).filter((p) => p.getRoutesInBbox);
    const ordered = await byExtract(
      matching.map((provider) => ({ provider })),
      (p) => relateCoverage(p.getCoverage?.(), bbox),
    );
    let empty: MobilityResult<TransitRoute[]> | undefined;
    for (const {
      candidate: { provider },
      partial,
      coverage,
    } of ordered) {
      const fn = provider.getRoutesInBbox;
      if (!fn) continue;
      const outcome = await timed(
        providerHealth,
        metricsRecorder,
        provider.id,
        "getRoutesInBbox",
        () => fn.call(provider, bbox, zoom),
      );
      if (!outcome.ok) {
        recordDecision("routes", provider, "transport_failure");
        continue;
      }
      const result = outcome.value;
      if (coverage === "covered" && !result.data.length) {
        empty ??= result;
        continue;
      }
      recordDecision(
        "routes",
        provider,
        result.data.length || partial ? "selected" : "authoritative_empty",
      );
      return partial ? { ...result, freshness: { ...result.freshness, isPartial: true } } : result;
    }
    return empty ?? emptyResult<TransitRoute[]>([]);
  }

  async function getRoute(routeId: string): Promise<MobilityResult<TransitRoute | null>> {
    const provider = await resolveByPrefix(routeId);
    if (!provider?.getRoute) return emptyResult<TransitRoute | null>(null);
    const fn = provider.getRoute.bind(provider);
    const outcome = await timed(providerHealth, metricsRecorder, provider.id, "getRoute", () =>
      fn(routeId),
    );
    return outcome.ok ? outcome.value : emptyResult<TransitRoute | null>(null);
  }

  async function getRouteStops(
    routeId: string,
    hintStopId?: string,
  ): Promise<MobilityResult<RouteStop[]>> {
    // The hosted timetable's line references name no provider of their own; its stops do.
    const provider =
      (await resolveByPrefix(routeId)) ?? (hintStopId ? await resolveByPrefix(hintStopId) : null);
    if (!provider) return emptyResult<RouteStop[]>([]);

    if (provider.getRouteStops) {
      const fn = provider.getRouteStops.bind(provider);
      const outcome = await timed(
        providerHealth,
        metricsRecorder,
        provider.id,
        "getRouteStops",
        () => fn(routeId, hintStopId),
      );
      if (outcome.ok) {
        const result = outcome.value;
        if (
          result.data.length > 0 ||
          !hintStopId ||
          !provider.getDepartures ||
          !provider.getVehicleJourney
        ) {
          return result;
        }
      } else if (!hintStopId || !provider.getDepartures || !provider.getVehicleJourney) {
        return emptyResult<RouteStop[]>([]);
      }
    } else if (!hintStopId || !provider.getDepartures || !provider.getVehicleJourney) {
      return emptyResult<RouteStop[]>([]);
    }

    // Compatibility fallback (pre-refactor behavior):
    // derive route stop sequence via a departure trip detail.
    const journeyFn = provider.getVehicleJourney;
    if (!journeyFn || !hintStopId) return emptyResult<RouteStop[]>([]);

    const depOutcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getRouteStops.viaDepartures",
      () => departuresForLines(provider, hintStopId),
    );
    if (!depOutcome.ok) return emptyResult<RouteStop[]>([]);
    const depRes = depOutcome.value;
    const departures = depRes?.data;
    if (!departures) return emptyResult<RouteStop[]>([]);
    const dep = departures.find((d) => d.route.id === routeId && !!d.tripId);
    if (!dep?.tripId) return emptyResult<RouteStop[]>([]);

    const boundJourney = journeyFn.bind(provider);
    const journeyOutcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getRouteStops.viaJourney",
      () => boundJourney(dep.tripId as string),
    );
    if (!journeyOutcome.ok) return emptyResult<RouteStop[]>([]);
    const journeyRes = journeyOutcome.value;
    const journey = journeyRes?.data ?? null;
    if (!journey || !Array.isArray(journey.stops)) return emptyResult<RouteStop[]>([]);

    // A journey stop the provider cannot place stays in the list without coordinates.
    const stops: RouteStop[] = journey.stops.map((s, i) => ({
      contributors: s.contributors,
      id: s.stopId,
      name: s.name,
      ...(s.lat !== undefined && s.lng !== undefined ? { lat: s.lat, lng: s.lng } : {}),
      platformCode: s.platform,
      sequence: i + 1,
    }));
    return {
      data: stops,
      attributions: contributorsForRecords(stops),
      freshness: mergeFreshness(
        depRes?.freshness ?? freshnessNow(),
        journeyRes?.freshness ?? freshnessNow(),
      ),
    };
  }

  /** Alerts for a stop; rejects when the provider that offers them fails or is in cooldown. */
  async function getStopAlerts(
    stopId: string,
    lookup: LookupOptions = {},
  ): Promise<MobilityResult<ServiceAlert[]>> {
    const provider = await resolveLookup(stopId, (p) => Boolean(p.getAlertsForStop));
    if (provider === "unavailable") throw new Error("Transit alert source unavailable");
    if (!provider?.getAlertsForStop)
      return emptyResult<ServiceAlert[]>([], { hasRealtimeData: true });
    const fn = provider.getAlertsForStop.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getAlertsForStop",
      () => fn(stopId),
      { derivedIds: lookup.idOrigin === "derived" },
    );
    if (!outcome.ok) throw new Error("Transit alert source unavailable");
    return outcome.value;
  }

  async function getRouteAlerts(routeId: string): Promise<MobilityResult<ServiceAlert[]>> {
    const provider = await resolveByPrefix(routeId);
    if (!provider?.getAlertsForRoute)
      return emptyResult<ServiceAlert[]>([], { hasRealtimeData: true });
    const fn = provider.getAlertsForRoute.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getAlertsForRoute",
      () => fn(routeId),
    );
    return outcome.ok ? outcome.value : emptyResult<ServiceAlert[]>([], { hasRealtimeData: true });
  }

  async function getVehiclePositions(routeId: string): Promise<MobilityResult<VehiclePosition[]>> {
    const provider = await resolveByPrefix(routeId);
    if (!provider?.getVehiclePositions)
      return emptyResult<VehiclePosition[]>([], { hasRealtimeData: true });
    const fn = provider.getVehiclePositions.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getVehiclePositions",
      () => fn(routeId),
    );
    return outcome.ok
      ? outcome.value
      : emptyResult<VehiclePosition[]>([], { hasRealtimeData: true });
  }

  async function getLegGeometry(
    tripId: string,
    fromStopId?: string,
    toStopId?: string,
  ): Promise<MobilityResult<GeoJSONLineString | null>> {
    const provider = await resolveByPrefix(tripId);
    if (!provider?.getLegGeometry) return emptyResult<GeoJSONLineString | null>(null);
    const fn = provider.getLegGeometry.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getLegGeometry",
      () => fn(tripId, fromStopId, toStopId),
    );
    // GeoJSON LineString from the framework's LineString type matches our local
    // GeoJSONLineString shape closely enough (we widen coordinates to
    // [number, number][] at the boundary).
    return outcome.ok
      ? (outcome.value as unknown as MobilityResult<GeoJSONLineString | null>)
      : emptyResult<GeoJSONLineString | null>(null);
  }

  async function getVehicleJourney(
    vehicleId: string,
    fallbackIds?: string[],
  ): Promise<MobilityResult<VehicleJourney | null>> {
    // A merged departure carries each source's trip id. Ask every id's own
    // provider, the primary id's first, so one source failing or not knowing the
    // trip falls back to the next instead of sending it ids it cannot resolve.
    const byProvider = new Map<TransitProvider, string[]>();
    for (const id of [vehicleId, ...(fallbackIds ?? [])]) {
      const provider = await resolveByPrefix(id);
      if (!provider?.getVehicleJourney) continue;
      byProvider.set(provider, [...(byProvider.get(provider) ?? []), id]);
    }
    for (const [provider, [primary, ...rest]] of byProvider) {
      if (!provider.getVehicleJourney || primary === undefined) continue;
      const fn = provider.getVehicleJourney.bind(provider);
      const outcome = await timed(
        providerHealth,
        metricsRecorder,
        provider.id,
        "getVehicleJourney",
        () => fn(primary, rest.length ? rest : undefined),
      );
      if (outcome.ok && outcome.value.data) return outcome.value;
    }
    return emptyResult<VehicleJourney | null>(null, { hasRealtimeData: true });
  }

  /** Facilities at a stop; rejects when the provider that offers them fails or is in cooldown. */
  async function getFacilities(
    stopId: string,
    lookup: LookupOptions = {},
  ): Promise<MobilityResult<Facility[]>> {
    const provider = await resolveLookup(stopId, (p) => Boolean(p.getFacilities));
    if (provider === "unavailable") throw new Error("Transit facility source unavailable");
    if (!provider?.getFacilities) return emptyResult<Facility[]>([]);
    const fn = provider.getFacilities.bind(provider);
    const outcome = await timed(
      providerHealth,
      metricsRecorder,
      provider.id,
      "getFacilities",
      () => fn(stopId),
      { derivedIds: lookup.idOrigin === "derived" },
    );
    if (!outcome.ok) throw new Error("Transit facility source unavailable");
    return outcome.value;
  }

  async function reachabilityProvider(): Promise<TransitProvider | null> {
    const candidates = collectProviders().filter((provider) => provider.getReachabilitySurface);
    const healthy = await filterHealthy(candidates);
    return healthy[0] ?? null;
  }

  async function getReachabilityCapabilities(): Promise<TransitReachabilityCapabilities | null> {
    const provider = await reachabilityProvider();
    if (!provider?.getReachabilityCapabilities) return null;
    return provider.getReachabilityCapabilities();
  }

  async function getReachabilitySurface(
    request: TransitReachabilitySurfaceRequest,
    signal?: AbortSignal,
  ): Promise<MobilityResult<TransitReachabilitySurface>> {
    const provider = await reachabilityProvider();
    if (!provider?.getReachabilitySurface) {
      throw new Error("transit reachability surface is unavailable");
    }
    return provider.getReachabilitySurface(request, signal);
  }

  async function checkReachabilityDestinations(
    request: TransitReachabilityCheckRequest,
    signal?: AbortSignal,
  ): Promise<MobilityResult<TransitReachabilityCheckResult>> {
    const provider = await reachabilityProvider();
    if (!provider?.checkReachabilityDestinations) {
      throw new Error("exact transit reachability is unavailable");
    }
    return provider.checkReachabilityDestinations(request, signal);
  }

  async function getTransitTravelTimeField(
    request: TransitIsochroneRequest,
    signal?: AbortSignal,
  ): Promise<MobilityResult<TravelTimeField>> {
    const provider = await reachabilityProvider();
    if (!provider?.getTransitTravelTimeField) {
      throw new Error("exportable transit isochrones are unavailable");
    }
    return provider.getTransitTravelTimeField(request, signal);
  }

  return {
    collectProviders,
    planningProviders,
    enrichJourneyPlatforms: (base: MobilityResult<VehicleJourney | null>) =>
      enrichJourneyPlatforms(
        { ctx, timed: boundTimed, healthy: (id) => providerHealth.isHealthy(id) },
        base,
      ),
    resolveByPrefix,
    getProvidersForBbox,
    getStopsInBbox,
    getDepartures,
    getArrivals,
    getStop,
    searchByName,
    searchByNameRaw,
    getStopsNearbyRaw,
    planTrip,
    resolveTrip,
    refreshTrip,
    getVehicleRadar,
    getAlerts,
    getStopPlatforms,
    getStopInfrastructure,
    getStopTransfers,
    getStopTimetable,
    getRoutesForStop,
    getRoutesInBbox,
    getRoute,
    getRouteStops,
    getStopAlerts,
    getRouteAlerts,
    getVehiclePositions,
    getLegGeometry,
    getVehicleJourney,
    getFacilities,
    getReachabilityCapabilities,
    getReachabilitySurface,
    checkReachabilityDestinations,
    getTransitTravelTimeField,
  };
}

export type TransitOrchestrator = ReturnType<typeof createTransitOrchestrator>;
