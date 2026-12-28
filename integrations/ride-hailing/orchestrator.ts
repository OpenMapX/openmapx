import {
  classifyProviderFailure,
  compareByPriority,
  type HostIntegrationContext,
  type RideProvider,
  type RideQuoteRequest,
} from "@openmapx/integration-framework";
import {
  captureResultContributors,
  contributorsForRecords,
  snapshotContributors,
  withContributors,
} from "@openmapx/mobility-core/contributors";
import { hasPendingGofsHydration, waitForGofsHydration } from "../ride-gofs/readiness.js";
import type { ResolvedRideProvider, RideProviderListing, RideQuoteResult } from "./types.js";

export interface RideOrchestratorCallOptions {
  signal?: AbortSignal;
  hydrationWaitMs?: number;
}

const DEFAULT_QUOTE_TTL_SECONDS = 60;

/**
 * Thrown when a caller asks for several providers' quotes at once while the
 * operator has not unlocked comparison. Carries a 400 rather than a 500 —
 * it is a request-shape error, not a provider outage.
 */
export class RideComparisonError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "RideComparisonError";
  }
}

/**
 * Strip query strings out of anything URL-shaped in an error message before it
 * is logged. Some fetch helpers embed the failing URL in the message. A GOFS dynamic
 * URL carries the rider's coordinates — and, for a feed keyed by query
 * parameter, its API key. Neither belongs in a log line.
 */
export function redactUrlsInReason(reason: string): string {
  return reason.replace(/(https?:\/\/[^\s?]+)\?\S*/g, "$1?<redacted>");
}

function withinBbox(bbox: [number, number, number, number], [lng, lat]: [number, number]): boolean {
  const [west, south, east, north] = bbox;
  return lng >= west && lng <= east && lat >= south && lat <= north;
}

function coversPickup(provider: RideProvider, pickup: [number, number]): boolean {
  const bbox = provider.coverage?.bbox;
  if (!bbox) return true;
  return withinBbox(bbox, pickup);
}

export function createRideOrchestrator(ctx: HostIntegrationContext) {
  const comparisonUnlocked = ctx.config.allowQuoteComparison === true;

  function collectProviders(): ResolvedRideProvider[] {
    const resolved: ResolvedRideProvider[] = [];
    for (const integration of ctx.getIntegrationsByDomain("ride-hailing")) {
      const registered = (integration.providers.get("ride-hailing") ?? []) as RideProvider[];
      // GOFS feeds register as they answer; their priority is their place in the catalogue.
      for (const provider of registered.toSorted(compareByPriority)) {
        resolved.push({ provider, integrationId: integration.id });
      }
    }
    return resolved;
  }

  async function policyAllowed(entries: ResolvedRideProvider[]): Promise<ResolvedRideProvider[]> {
    const disallowed = (await ctx.getDisallowedSourceIds?.()) ?? new Set<string>();
    if (disallowed.size === 0) return entries;
    return entries.filter((e) => !disallowed.has(e.provider.meta.sourceId));
  }

  async function healthy(entries: ResolvedRideProvider[]): Promise<ResolvedRideProvider[]> {
    if (!ctx.providerHealth) return entries;
    const checks = await Promise.all(
      entries.map(async (e) => ((await ctx.providerHealth?.isHealthy(e.provider.id)) ? e : null)),
    );
    return checks.filter((e): e is ResolvedRideProvider => e !== null);
  }

  /**
   * Wrap a provider call so a single failure never fails the whole request and
   * always lands in the health tracker. Coordinates are never logged — only the
   * provider id, latency and a reason string.
   */
  async function call<T>(
    provider: RideProvider,
    method: string,
    fn: () => Promise<T>,
  ): Promise<T | null> {
    const start = Date.now();
    // A half-open lease held now belongs to this call: the probe.
    const probe = ctx.providerHealth?.heldProbe?.(provider.id);
    try {
      const value = await fn();
      const latency = Date.now() - start;
      await ctx.providerHealth?.recordSuccess(provider.id, latency);
      ctx.metricsRecorder?.recordProviderCall(
        { providerId: provider.id, method, outcome: "ok" },
        latency,
      );
      return value;
    } catch (err) {
      const latency = Date.now() - start;
      const raw = err instanceof Error ? err.message : String(err);
      // Coordinates never reach the log — only the provider, method and a
      // reason with any URL query string stripped out.
      const reason = redactUrlsInReason(raw);
      ctx.log.warn(`ride provider call failed: ${provider.id}.${method}`, reason);
      const outcome = classifyProviderFailure(err);
      // A cancellation (the request left, or a reload retired the provider)
      // says nothing about the provider: metrics only, and a cancelled probe
      // gives its lease back so the next request can probe.
      if (outcome !== "caller_cancelled")
        await ctx.providerHealth?.recordFailure(provider.id, latency, outcome, reason);
      else if (probe) await ctx.providerHealth?.releaseProbe?.(provider.id, probe);
      ctx.metricsRecorder?.recordProviderCall(
        {
          providerId: provider.id,
          method,
          outcome:
            outcome === "caller_cancelled"
              ? "cancelled"
              : outcome === "timeout"
                ? "timeout"
                : "error",
        },
        latency,
      );
      return null;
    }
  }

  async function ensureProvidersReady(options?: RideOrchestratorCallOptions): Promise<void> {
    if (!hasPendingGofsHydration()) return;
    if (!ctx.getIntegrationsByDomain("ride-hailing").some((i) => i.id === "ride-gofs")) return;
    await waitForGofsHydration({ signal: options?.signal, timeoutMs: options?.hydrationWaitMs });
  }

  async function candidates(
    request: RideQuoteRequest,
    options?: RideOrchestratorCallOptions,
  ): Promise<ResolvedRideProvider[]> {
    await ensureProvidersReady(options);
    const byCoverage = collectProviders().filter((e) => coversPickup(e.provider, request.pickup));
    return healthy(await policyAllowed(byCoverage));
  }

  async function listProviders(
    request: RideQuoteRequest,
    options?: RideOrchestratorCallOptions,
  ): Promise<RideProviderListing> {
    const entries = await candidates(request, options);
    const configuredDefault =
      typeof ctx.config.defaultProvider === "string" ? ctx.config.defaultProvider : null;

    const resolved = await Promise.all(
      entries.map(async (e) => {
        const captured = snapshotContributors(
          e.provider.attribution.filter((receipt) => receipt.sourceId === e.provider.meta.sourceId),
        );
        const result = await call(e.provider, "getAvailability", () =>
          e.provider.getAvailability(request),
        );
        if (!result?.data.available) return null;
        const availability = withContributors(
          result.data,
          captureResultContributors(
            result.data,
            result.attributions.length ? result.attributions : captured,
          ),
        );
        // Ask the provider to build the handoff it would actually use, so the
        // panel can warn when the trip will not carry into the app. Cheap for
        // the pure URL builders; the feed-backed providers memoise their
        // static data for the life of the request.
        const handoff = await call(e.provider, "createHandoff", async () =>
          e.provider.createHandoff(request),
        );
        return {
          id: e.provider.id,
          name: e.provider.meta.name,
          homepage: e.provider.meta.homepage,
          brandColor: e.provider.meta.brandColor,
          capabilities: e.provider.capabilities,
          permitsComparison: e.provider.permitsComparison,
          availability,
          handoffCarriesCoordinates: handoff?.carriesCoordinates ?? false,
          isDefault: e.provider.id === configuredDefault,
        };
      }),
    );

    const providers = resolved.filter((p): p is NonNullable<typeof p> => p !== null);
    const defaultProvider = providers.find((p) => p.isDefault)?.id ?? providers[0]?.id ?? null;

    return {
      providers,
      defaultProvider,
      comparison: {
        allowed: comparisonUnlocked,
        // `permitsComparison` encodes the provider's own terms, so it filters
        // the list even when the operator has unlocked comparison.
        comparableProviderIds: comparisonUnlocked
          ? providers.filter((p) => p.permitsComparison).map((p) => p.id)
          : [],
      },
    };
  }

  function getProvider(id: string): RideProvider | null {
    return collectProviders().find((e) => e.provider.id === id)?.provider ?? null;
  }

  async function resolveProvider(
    id: string,
    options?: RideOrchestratorCallOptions,
  ): Promise<RideProvider | null> {
    const existing = getProvider(id);
    if (existing) return existing;
    await ensureProvidersReady(options);
    return getProvider(id);
  }

  async function getQuotes(
    request: RideQuoteRequest,
    providerIds: string[],
    options?: RideOrchestratorCallOptions,
  ): Promise<RideQuoteResult[]> {
    if (providerIds.length === 0) {
      throw new RideComparisonError("at least one providerId is required");
    }
    if (providerIds.length > 1 && !comparisonUnlocked) {
      throw new RideComparisonError(
        "quote comparison is disabled by the operator; request one providerId at a time",
      );
    }

    const entries = (await candidates(request, options)).filter((e) =>
      providerIds.includes(e.provider.id),
    );
    const eligible =
      providerIds.length > 1 ? entries.filter((e) => e.provider.permitsComparison) : entries;

    const now = Date.now();
    return Promise.all(
      eligible.map(async (e) => {
        const getQuotesFn = e.provider.getQuotes;
        if (!e.provider.capabilities.quote || !getQuotesFn) {
          return { providerId: e.provider.id, quotes: [], attributions: [] };
        }
        const uniformSupplier = snapshotContributors(
          e.provider.attribution.filter((receipt) => receipt.sourceId === e.provider.meta.sourceId),
        );
        const result = await call(e.provider, "getQuotes", () => getQuotesFn(request));
        if (!result) {
          return { providerId: e.provider.id, quotes: [], attributions: [] };
        }
        // The orchestrator owns quote lifetime so a provider cannot leave a
        // stale price on screen by returning a distant expiry.
        const ttl = (e.provider.quoteTtlSeconds ?? DEFAULT_QUOTE_TTL_SECONDS) * 1000;
        const expiresAt = new Date(now + ttl).toISOString();
        const envelope = result.attributions.length ? result.attributions : uniformSupplier;
        const quotes = result.data.map((quote) => ({
          ...quote,
          expiresAt,
          contributors: captureResultContributors(quote, envelope),
        }));
        return { providerId: e.provider.id, quotes, attributions: contributorsForRecords(quotes) };
      }),
    );
  }

  return { listProviders, getQuotes, getProvider, resolveProvider };
}
