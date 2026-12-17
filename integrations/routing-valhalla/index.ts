import { getOsmQueryEngineState } from "@openmapx/core/utils/osm-query-state";
import {
  type IntegrationContext,
  isStadiaValhalla,
  resolveIntegrationContributors,
  withRoutingContributors,
} from "@openmapx/integration-framework";
import { createValhallaService, type ValhallaSettings, valhallaSourceIds } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const endpoint = ctx.resolvePlatformEndpoint("valhalla");
  if (!endpoint) return;
  const settings: ValhallaSettings = {
    url: endpoint.url,
    apiKey: isStadiaValhalla(endpoint.url)
      ? (ctx.config.apiKey as string | undefined)?.trim() || undefined
      : undefined,
    authenticated: !!ctx.config.endpointAuthorization,
    bidirectionalAlternates: ctx.config.bidirectionalAlternates !== false,
  };

  ctx.registerRoutingProvider(
    withRoutingContributors(
      {
        ...createValhallaService(ctx.http, () => settings),
        getCoverage: () =>
          endpoint.source === "service" ? getOsmQueryEngineState().extractCoverage : undefined,
      },
      () => resolveIntegrationContributors(ctx, valhallaSourceIds(settings.url)),
    ),
  );
}
