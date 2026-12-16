import { services } from "@openmapx/core/server";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { registerServiceAdminRoute } from "./admin-service-contract";

export async function adminPlatformRoute(app: FastifyInstance) {
  declareRouteAuth(app, "admin");
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("Cache-Control", "private, no-store");
  });
  app.addHook("onRequest", async (request) => {
    request.adminSession = await requireAdmin(request);
  });
  registerServiceAdminRoute(app, "getAdminPlatformConfiguration", async (_request, reply) => {
    try {
      return { values: services.resolvePlatformConfiguration({ env: process.env }).values };
    } catch {
      return reply.code(503).send({ error: "Host configuration is unavailable" });
    }
  });
}
