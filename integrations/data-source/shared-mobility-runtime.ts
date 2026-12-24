import { USER_AGENT_TRANSIT } from "@openmapx/core/http/userAgent";
import { mobilityHttpTransport } from "@openmapx/core/mobility-http-transport";
import {
  getGeorsJson,
  type HostIntegrationContext,
  isGeorsActive,
  type TransitProvider,
} from "@openmapx/integration-framework";
import { createSharedMobilityContributorResolver } from "@openmapx/integration-framework/shared-mobility-provider";
import type { VehicleFormFactor } from "@openmapx/mobility-core/shared-mobility";
import { createSharedMobilityRuntime } from "@openmapx/mobility-core/shared-mobility-runtime";

/** Sources that describe where a station stands, not the vehicles in it. */
const PLACE_SOURCES = new Set(["geors", "overpass", "overpass-kumi"]);

/** The planner of the MOTIS that `resolvePlatformEndpoint("motis")` names. */
const LOCAL_MOTIS_PROVIDER = "transit-motis-local";

/** Each built-in owns its runtime, contributor catalogue and shutdown subscription. */
export function createBuiltInSharingRuntime(ctx: HostIntegrationContext) {
  const dataSources = ctx.manifest.dataSources ?? [];
  const resolveContributors = createSharedMobilityContributorResolver(dataSources);
  const runtime = createSharedMobilityRuntime({
    resolveContributors,
    cache: ctx.cache,
    transport: mobilityHttpTransport,
    // This transport serves only MOTIS rentals, including the hosted fallback.
    http: {
      getText: (url, options) =>
        ctx.http.getText(url, {
          ...options,
          headers: { "User-Agent": USER_AGENT_TRANSIT },
        }),
    },
    motisUrl: ctx.resolvePlatformEndpoint("motis")?.url,
    resolveNominatim() {
      const endpoint = ctx.resolvePlatformEndpoint("nominatim");
      if (!endpoint) return null;
      return {
        url: endpoint.url,
        localGet: isGeorsActive()
          ? (url, options) => getGeorsJson(ctx.http, url, options ?? {})
          : undefined,
      };
    },
    transitousUrl: ctx.resolvePlatformEndpoint("transitous")?.url,
    onDecision(category, decision) {
      ctx.metricsRecorder?.recordProviderCall(
        {
          providerId: `shared-mobility-${category}`,
          method: "source-policy",
          outcome: decision.partial ? "error" : decision.calledAdapters.length ? "ok" : "skipped",
        },
        0,
      );
    },
  });
  ctx.onShutdown(async () => runtime.dispose());

  /**
   * Whether an outside source the operator permits, or rentals loaded into the
   * local MOTIS, could supply such vehicles. Otherwise every search stays empty.
   */
  async function canSupply(formFactors: ReadonlySet<VehicleFormFactor>): Promise<boolean> {
    const denied = (await ctx.getDisallowedSourceIds?.()) ?? new Set<string>();
    if (dataSources.some(({ sourceId }) => !PLACE_SOURCES.has(sourceId) && !denied.has(sourceId)))
      return true;
    if (!ctx.resolvePlatformEndpoint("motis")) return false;
    const motis = ctx
      .getIntegrationsByDomain("transit")
      .flatMap((entry) => (entry.providers.get("transit") ?? []) as TransitProvider[])
      .find((provider) => provider.id === LOCAL_MOTIS_PROVIDER);
    // Without its planner nothing tells what the MOTIS holds.
    if (!motis) return true;
    await motis.refreshRentalFormFactors?.();
    return (motis.planningMetadata?.rentalFormFactors ?? []).some((factor) =>
      formFactors.has(factor.toLowerCase() as VehicleFormFactor),
    );
  }

  return { runtime, dataSources, resolveContributors, canSupply };
}
