import { getOsmQueryEngineState } from "@openmapx/core/utils/osm-query-state";
import {
  type IntegrationContext,
  resolveIntegrationContributors,
  withRoutingContributors,
} from "@openmapx/integration-framework";
import { createOsrmService } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const endpoint = ctx.resolvePlatformEndpoint("osrm");
  if (!endpoint) return;
  const managed = endpoint.source === "service";
  const osrmService = createOsrmService(ctx.http, endpoint.url);

  ctx.registerRoutingProvider(
    withRoutingContributors(
      {
        ...osrmService,
        getCoverage: () => (managed ? getOsmQueryEngineState().extractCoverage : undefined),
      },
      () => resolveIntegrationContributors(ctx, ["osrm"]),
    ),
  );
}
