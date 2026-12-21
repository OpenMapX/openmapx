import { getOsmQueryEngineState } from "@openmapx/core/utils/osm-query-state";
import {
  type IntegrationContext,
  isStadiaValhalla,
  overpassChProduct,
  resolveIntegrationContributors,
  withRoutingContributors,
} from "@openmapx/integration-framework";
import { createValhallaService, type ValhallaSettings, valhallaSourceIds } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const endpoint = ctx.resolvePlatformEndpoint("valhalla");
  const hosted = overpassChProduct(ctx, "routing");
  if (hosted) {
    // Limit this grant to one basic directions call. No trace, elevation,
    // optimization, matrix, isochrone, walking refinement or traffic proof.
    const hostedService = createValhallaService(ctx.http, () => ({
      url: "https://api.overpass.ch/v1/routing",
      authenticated: true,
      bidirectionalAlternates: false,
      hostedPost: hosted.post,
    }));
    ctx.registerRoutingProvider(
      withRoutingContributors(
        {
          id: hosted.sourceId,
          supportedModes: ["driving", "cycling", "walking"],
          getRoute: hostedService.getRoute,
        },
        () => resolveIntegrationContributors(ctx, [hosted.sourceId]),
      ),
    );
  }
  if (!endpoint || ctx.config.overpassChMode === "primary") return;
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
