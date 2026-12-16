import { getOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import {
  type IntegrationContext,
  resolveIntegrationContributors,
  withRoutingContributors,
} from "@openmapx/integration-framework";
import { createValhallaService, type ValhallaSettings, valhallaSourceIds } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  let settings: ValhallaSettings = { bidirectionalAlternates: true };
  let managed = false;
  ctx.onActivate(() => {
    const endpoint = ctx.resolvePlatformEndpoint("valhalla");
    managed = endpoint?.source === "service";
    settings = {
      // The self-hosted service, the `endpoint` setting, VALHALLA_URL, then Stadia.
      url: endpoint?.url,
      apiKey: (ctx.config.apiKey as string | undefined) || undefined,
      // Defaults on: only an explicit `false` from config disables it.
      bidirectionalAlternates: ctx.config.bidirectionalAlternates !== false,
    };
  });

  ctx.registerRoutingProvider(
    withRoutingContributors(
      {
        ...createValhallaService(ctx.http, () => settings),
        getCoverage: () => (managed ? getOsmQueryEngineState().extractCoverage : undefined),
      },
      () => resolveIntegrationContributors(ctx, valhallaSourceIds(settings.url)),
    ),
  );
}
