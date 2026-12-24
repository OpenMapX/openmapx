import { createDataSourceResolver } from "@openmapx/integration-data-source/resolver";
import { createBuiltInSharingRuntime } from "@openmapx/integration-data-source/shared-mobility-runtime";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { registerPlaceResolver } from "@openmapx/place-ids";
import { beCoopstroomClient, beDegageClient } from "./providers/be-degapp.js";
import { caCommunautoClient } from "./providers/ca-communauto-client.js";
import { beCambioClient, deCambioClient } from "./providers/de-cambio-client.js";
import { deNwBielefeldClient } from "./providers/de-nw-bielefeld-client.js";
import { deNwWuppertalClient } from "./providers/de-nw-wuppertal-client.js";
import { deStadtteilautoClient } from "./providers/de-stadtteilauto-client.js";
import { createCarSharingProvider } from "./providers/provider.js";
import { createRegionalCarSharingRegistry } from "./providers/registry.js";

export function setup(ctx: HostIntegrationContext): void {
  const { runtime, dataSources, resolveContributors, canSupply } = createBuiltInSharingRuntime(ctx);
  const searchRegionalClients = createRegionalCarSharingRegistry({
    cache: runtime.cache,
    http: ctx.http,
    resolveContributors,
    log: ctx.log,
    clients: [
      deCambioClient,
      beCambioClient,
      deStadtteilautoClient,
      deNwWuppertalClient,
      deNwBielefeldClient,
      caCommunautoClient,
      beCoopstroomClient,
      beDegageClient,
    ],
  });
  const carSharingProvider = createCarSharingProvider({
    runtime,
    canSupply,
    dataSources,
    searchRegionalClients,
  });
  ctx.registerMobilityDataSource(carSharingProvider);
  registerPlaceResolver(carSharingProvider.id, createDataSourceResolver(carSharingProvider));
}
