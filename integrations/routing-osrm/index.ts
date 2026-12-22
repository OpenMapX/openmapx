import {
  type IntegrationContext,
  resolveIntegrationContributors,
  withRoutingContributors,
} from "@openmapx/integration-framework";
import { createOsrmService } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const endpoint = ctx.resolvePlatformEndpoint("osrm");
  if (!endpoint) return;
  const osrmService = createOsrmService(ctx.http, endpoint.url);

  ctx.registerRoutingProvider(
    withRoutingContributors(
      // OSRM cannot identify its loaded generation. Always ask it locally.
      osrmService,
      () => resolveIntegrationContributors(ctx, ["osrm"]),
    ),
  );
}
