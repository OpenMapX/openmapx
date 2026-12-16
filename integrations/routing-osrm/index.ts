import { getOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import {
  type IntegrationContext,
  resolveIntegrationContributors,
  withRoutingContributors,
} from "@openmapx/integration-framework";
import { osrmService, setOsrmUrl } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  let managed = false;
  ctx.onActivate(() => {
    const endpoint = ctx.resolvePlatformEndpoint("osrm");
    managed = endpoint?.source === "service";
    setOsrmUrl(endpoint?.url);
  });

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
