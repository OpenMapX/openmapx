/**
 * OpenConditions, built in: reads the OpenConditions HTTP API at the
 * `openconditions-ingest` service the registry resolved and registers its
 * road-conditions, fuel-stations, parking-sites, charging-sites, cameras,
 * message-signs, road-weather, service-vehicles, border-crossings and hazards
 * providers. The OpenConditions
 * services themselves run beside OpenMapX; no OpenConditions code runs here.
 *
 * The data sources are the instance's own: the integration reads its
 * `/sources` list at setup and every five minutes after, and supplies it with
 * `ctx.setDataSources` (the manifest sets `runtimeDataSources`). Setup waits
 * up to three seconds for the first list so credits and legal pages are
 * complete as soon as the providers serve. The providers fail closed: until
 * the first list arrives nothing can be credited or gated by the data-use
 * policy, so they serve nothing (a routing read rejects, as in an outage);
 * after it, they serve only the records of the sources the host accepted.
 * A list served in the public scope leaves out the restricted sources, whose
 * records that scope never serves.
 *
 * Egress target: the resolved ingest service (from the service registry,
 * never user-supplied). With the `operatorToken` setting stored, every read
 * sends it as a bearer token and OpenConditions answers in operator scope.
 * While the registry resolves no ingest service the integration registers
 * nothing.
 */
import type { IntegrationContext } from "@openmapx/integration-framework";
import { createBorderCrossingProvider } from "./border/provider.js";
import { createCameraProvider } from "./cameras/provider.js";
import { createChargingSiteProvider } from "./charging/provider.js";
import { createOpenConditionsClient } from "./client.js";
import { createSiteEvidenceReader } from "./evidence/read.js";
import { createFuelStationProvider } from "./fuel/provider.js";
import { createHazardsProvider } from "./hazards/provider.js";
import { createParkingSiteProvider } from "./parking/provider.js";
import { createRoadConditionsProvider } from "./road-conditions/provider.js";
import { createRoadWeatherProvider } from "./road-weather/provider.js";
import { createMessageSignProvider } from "./signs/provider.js";
import { createLiveSources, createSourceScopes, startSourceSync } from "./sources.js";
import { createServiceVehicleProvider } from "./vehicles/provider.js";

/** How long setup waits for the first `/sources` list before registering the providers. */
const FIRST_SOURCES_WAIT_MS = 3_000;

export async function setup(ctx: IntegrationContext): Promise<void> {
  const service = ctx.getRequiredService("openconditions-ingest");
  if (!service) return;
  const client = createOpenConditionsClient(
    service,
    await ctx.secrets.get("operatorToken"),
    ctx.http,
  );
  if (!client) return;

  const sources = createLiveSources();
  const scopes = createSourceScopes();
  const sync = startSourceSync(ctx, client, {
    onSources: (list) => sources.update(list),
    onDescribed: (list) => {
      scopes.update(list);
      sources.updateDescribed(list);
    },
    onCrowd: (credit) => sources.updateCrowd(credit),
  });
  let waited: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    sync.first,
    new Promise<void>((resolve) => {
      waited = setTimeout(resolve, FIRST_SOURCES_WAIT_MS);
      waited.unref?.();
    }),
  ]);
  clearTimeout(waited);

  // The coverage report asks the place providers together; they share one read.
  const evidence = createSiteEvidenceReader(client, scopes);
  ctx.registerRoadConditionsProvider(createRoadConditionsProvider(client, sources));
  ctx.registerFuelStationProvider(createFuelStationProvider(client, sources, { evidence }));
  ctx.registerParkingSiteProvider(createParkingSiteProvider(client, sources, { evidence }));
  ctx.registerChargingSiteProvider(createChargingSiteProvider(client, sources, { evidence }));
  ctx.registerCameraProvider(createCameraProvider(client, sources, { evidence }));
  ctx.registerMessageSignProvider(createMessageSignProvider(client, sources));
  ctx.registerRoadWeatherProvider(createRoadWeatherProvider(client, sources));
  ctx.registerServiceVehicleProvider(createServiceVehicleProvider(client, sources));
  ctx.registerBorderCrossingProvider(createBorderCrossingProvider(client, sources));
  ctx.registerHazardsProvider(createHazardsProvider(client, sources));
}
