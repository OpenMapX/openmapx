import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { registerIntegrationAdminRoute } from "./admin-integration-contract";
export async function adminStandaloneIntegrationsRoute(app: FastifyInstance): Promise<void> {
  declareRouteAuth(app, "admin");
  app.addHook("onRequest", async (request) => {
    request.adminSession = await requireAdmin(request);
  });
  registerIntegrationAdminRoute(app, "listAdminStandaloneIntegrations", async () =>
    (await import("../services/standalone-integrations/ownership")).standaloneInventory(),
  );
}
