import type {
  HostIntegrationContext,
  HttpClient,
  IntegrationContext,
} from "@openmapx/integration-framework";

/** Every member of the public `IntegrationContext`; the compiler keeps the list complete. */
const PUBLIC_CONTEXT_MEMBERS: Readonly<Record<keyof IntegrationContext, true>> = {
  id: true,
  manifest: true,
  config: true,
  http: true,
  cache: true,
  db: true,
  log: true,
  secrets: true,
  upstreamRuntime: true,
  registerTransitProvider: true,
  registerRealtimeProvider: true,
  registerMobilityDataSource: true,
  registerWeatherProvider: true,
  registerAirQualityProvider: true,
  registerGeocodingProvider: true,
  registerRoutingProvider: true,
  registerRideProvider: true,
  registerRoadConditionsProvider: true,
  registerFuelStationProvider: true,
  registerParkingSiteProvider: true,
  registerChargingSiteProvider: true,
  registerCameraProvider: true,
  registerMessageSignProvider: true,
  registerLandmarkModelProvider: true,
  registerRoadWeatherProvider: true,
  registerServiceVehicleProvider: true,
  registerBorderCrossingProvider: true,
  registerHazardsProvider: true,
  registerPhotoProvider: true,
  registerStreetLevelProvider: true,
  registerReviewProvider: true,
  registerPoiSearchProvider: true,
  registerSearchSuggestionProvider: true,
  registerKnowledgeProvider: true,
  registerTidesProvider: true,
  registerGtfsCatalogProvider: true,
  registerRoute: true,
  registerHealthCheck: true,
  setDataSources: true,
  onActivate: true,
  onShutdown: true,
  schedule: true,
  registerSubjectDataHandler: true,
  getRequiredService: true,
  resolvePlatformEndpoint: true,
  getDisallowedSourceIds: true,
};

/** Every member of the public `HttpClient`; the compiler keeps the list complete. */
const PUBLIC_HTTP_CLIENT_MEMBERS: Readonly<Record<keyof HttpClient, true>> = {
  get: true,
  post: true,
  getResponse: true,
  postResponse: true,
  getBytes: true,
  getText: true,
  postText: true,
  getStream: true,
};

/**
 * The public members of the host's client, bound to it: the methods built-in
 * backup targets use (`send`) stay with the host.
 */
function publicHttpClient(client: HttpClient): HttpClient {
  const view: Record<string, unknown> = {};
  for (const member of Object.keys(PUBLIC_HTTP_CLIENT_MEMBERS) as (keyof HttpClient)[])
    view[member] = client[member].bind(client);
  return Object.freeze(view) as unknown as HttpClient;
}

/**
 * What an installed integration's `setup` receives: the public members of
 * `ctx` and nothing else, so the contract it compiles against is all it is
 * handed; the orchestrators' health, metrics, policy and peer-discovery
 * members stay with the host. Each member reads through to `ctx`, so runtime
 * data sources stay visible. The data-use policy is cut down to the
 * integration's own sources, so it reveals nothing about other integrations.
 */
export function publicIntegrationContext(ctx: HostIntegrationContext): IntegrationContext {
  const ownDisallowedSourceIds = async (): Promise<ReadonlySet<string>> => {
    const disallowed = (await ctx.getDisallowedSourceIds?.()) ?? new Set<string>();
    const own = new Set([ctx.id, ...(ctx.manifest.dataSources ?? []).map((s) => s.sourceId)]);
    return new Set([...disallowed].filter((sourceId) => own.has(sourceId)));
  };
  const http = publicHttpClient(ctx.http);
  const view = {};
  for (const member of Object.keys(PUBLIC_CONTEXT_MEMBERS) as (keyof IntegrationContext)[]) {
    const get =
      member === "getDisallowedSourceIds"
        ? () => ownDisallowedSourceIds
        : member === "http"
          ? () => http
          : () => ctx[member];
    Object.defineProperty(view, member, { enumerable: true, get });
  }
  return Object.freeze(view) as IntegrationContext;
}
