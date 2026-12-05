import {
  dataSourceToAttribution,
  type HostIntegrationContext,
} from "@openmapx/integration-framework";
import { createMangroveProvider } from "./provider.js";
import { registerSignerRoutes } from "./signer.js";

export function setup(ctx: HostIntegrationContext): void {
  ctx.registerReviewProvider(
    createMangroveProvider(() => {
      const source = ctx.manifest.dataSources?.find(({ sourceId }) => sourceId === "mangrove");
      return source && dataSourceToAttribution(source);
    }),
  );
  registerSignerRoutes(ctx);
}
