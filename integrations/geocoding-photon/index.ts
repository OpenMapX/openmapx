import { type IntegrationContext, resolvePhotonEndpoints } from "@openmapx/integration-framework";
import { createPhotonService } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  ctx.registerGeocodingProvider(
    createPhotonService(ctx.http, () =>
      resolvePhotonEndpoints(ctx.config, (id) => ctx.getRequiredService(id)),
    ),
  );
}
