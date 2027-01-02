import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { createModelProxy } from "./model-proxy";
import { createLandmarkIndexSource, createRoutes, landmarkProviders } from "./routes";

/**
 * Orchestrator of the `landmark-models` domain: merges every provider's
 * catalogue, serves it by z12 cell and proxies the model files. Providers are
 * looked up per request, so enabling or disabling one needs no change here.
 */
export async function setup(ctx: HostIntegrationContext): Promise<void> {
  const source = createLandmarkIndexSource(ctx);
  const routes = createRoutes(source);
  const models = createModelProxy(ctx, source);
  ctx.onShutdown(async () => models.stop());
  ctx.registerRoute("GET", "/coverage", routes.coverage, {
    rateLimitTier: "public",
    browserCache: true,
  });
  // The web app requests cells and models with `cache: "no-store"`, so that only
  // its service worker keeps them and the recent-map-data setting decides.
  ctx.registerRoute("GET", "/cells/:x/:y", routes.cell, {
    rateLimitTier: "public",
    browserCache: true,
  });
  ctx.registerRoute("GET", "/models/:provider/:sha256.glb", models.handle, {
    rateLimitTier: "tile",
    browserCache: true,
  });
  ctx.registerHealthCheck(async () => {
    const providers = landmarkProviders(ctx);
    if (providers.length === 0) return { status: "unconfigured" };
    return providers.some((provider) => provider.snapshot())
      ? { status: "up" }
      : { status: "down", error: "No landmark catalogue loaded yet" };
  });
}
