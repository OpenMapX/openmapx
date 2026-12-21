import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { attribution } from "./attributions.js";
import { setupCloud } from "./cloud.js";
import { createTransitMotisInstances, createTransitousInstance } from "./instances.js";
import { setupLocal } from "./local.js";

export function setup(ctx: HostIntegrationContext): void {
  ctx.onActivate(() => attribution.set(ctx.manifest.dataSources ?? []));
  // The self-hosted MOTIS, if any: the service, the `endpoint` setting or MOTIS_URL.
  const endpoint = ctx.resolvePlatformEndpoint("motis");
  const localUrl = endpoint?.url;
  const transitousUrl =
    ctx.config.hostedRuntimeFallback === false
      ? undefined
      : ctx.resolvePlatformEndpoint("transitous")?.url;
  const options = {
    http: ctx.http,
    transitousUserAgent: ctx.config.transitousUserAgent as string | undefined,
  };
  if (!localUrl) {
    if (!transitousUrl) {
      ctx.log.warn(
        "[transit-motis] no local MOTIS and hosted Transitous disabled; MOTIS transit is unavailable",
      );
      return;
    }
    ctx.log.info("[transit-motis] no local MOTIS configured; serving transit from Transitous");
    setupCloud(ctx, createTransitousInstance({ ...options, transitousUrl }), "primary");
    return;
  }
  const instances = createTransitMotisInstances({ localUrl, transitousUrl, ...options });
  ctx.log.info("[transit-motis] using configured MOTIS");
  setupLocal(ctx, instances, endpoint.source === "service");
  if (instances.transitousInstance) setupCloud(ctx, instances.transitousInstance, "fallback");
}
