import type { IntegrationContext } from "@openmapx/integration-framework";
import { createMotisGeocodingService } from "./provider.js";
import { assertHttpUrlConfig } from "./validate-config-url.js";

export function setup(ctx: IntegrationContext): void {
  assertHttpUrlConfig(ctx.config.endpoint, "endpoint");
  assertHttpUrlConfig(ctx.config.transitousUrl, "transitousUrl");

  const localUrl = ctx.resolvePlatformEndpoint("motis")?.url;
  const transitousUrl = ctx.resolvePlatformEndpoint("transitous")?.url;
  if (!localUrl && !transitousUrl) return;
  ctx.registerGeocodingProvider(createMotisGeocodingService(ctx.http, localUrl, transitousUrl));
}
