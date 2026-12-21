import { USER_AGENT_TRANSIT } from "@openmapx/core/http/userAgent";
import { mobilityHttpTransport } from "@openmapx/core/mobility-http-transport";
import {
  getGeorsJson,
  type HostIntegrationContext,
  isGeorsActive,
} from "@openmapx/integration-framework";
import { createSharedMobilityContributorResolver } from "@openmapx/integration-framework/shared-mobility-provider";
import { createSharedMobilityRuntime } from "@openmapx/mobility-core/shared-mobility-runtime";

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
  return { runtime, dataSources, resolveContributors };
}
