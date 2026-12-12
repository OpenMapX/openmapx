import { mobilityHttpTransport } from "@openmapx/core/mobility-http-transport";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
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
    http: ctx.http,
    // The instances the deployment uses, as their health checks probe them.
    motisUrl: ctx.resolvePlatformEndpoint("motis")?.url,
    nominatimUrl: ctx.resolvePlatformEndpoint("nominatim")?.url,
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
