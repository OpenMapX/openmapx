import type { FastifyInstance } from "fastify";
import { getSafeMode } from "../safe-mode";
import { requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { registerIntegrationAdminRoute } from "./admin-integration-contract";

/** Only the host operator can leave safe mode. */
export async function adminSafeModeRoute(app: FastifyInstance): Promise<void> {
  declareRouteAuth(app, "admin");
  app.addHook("onRequest", async (request) => {
    request.adminSession = await requireAdmin(request);
  });

  registerIntegrationAdminRoute(app, "getAdminSafeMode", async () => getSafeMode());
}
