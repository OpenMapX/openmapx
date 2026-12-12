import { isAbsolute, join } from "node:path";
import { ADMIN_COMPOSE_REVISION_HEADER } from "@openmapx/core/api-contracts";
import { repoPaths, services } from "@openmapx/core/server";
import { envString } from "@openmapx/core/server-env";
import type { FastifyInstance } from "fastify";
import { readDesiredSelection } from "../services/desired-selection";
import {
  createDirectAdminOpsKey,
  DIRECT_OPS_IDEMPOTENCY_HEADER,
  parseDirectOpsIdempotency,
} from "../services/direct-ops-idempotency";
import { jobRunner } from "../services/job-runner";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "../services/ops-client";
import { MaintenanceRequestConflict } from "../services/retained-maintenance-job";
import { getServiceRegistry } from "../services/service-registry";
import { buildConfigurationInput, integrationSchemas } from "../services/trusted-config-operations";
import { writeAuditLog } from "../utils/audit-log";
import { STACK_STOP_GUIDANCE } from "../utils/docker-compose";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { registerServiceAdminRoute } from "./admin-service-contract";

/**
 * The host's infra directory for the preview's checkout check. The API
 * container sees the checkout elsewhere, while a granted host path names a
 * host path, which the agent's apply (the authority) compares with the host's.
 */
export function previewCheckoutInfraDir(env: NodeJS.ProcessEnv = process.env): {
  checkoutInfraDir?: string;
} {
  const hostDir = env.OPENMAPX_HOST_DIR?.trim();
  return hostDir && isAbsolute(hostDir)
    ? { checkoutInfraDir: join(hostDir, "infra", "docker") }
    : {};
}

export async function registerAdminComposeRoutes(
  // biome-ignore lint/suspicious/noExplicitAny: accept any Fastify logger variant
  app: FastifyInstance<any, any, any, any>,
): Promise<void> {
  declareRouteAuth(app, "admin");
  app.addHook("onRequest", async (request) => {
    request.adminSession = await requireAdmin(request);
  });

  // GET /api/admin/compose/preview — render generated compose YAML from registry
  registerServiceAdminRoute(app, "getAdminComposePreview", async (_req, reply) => {
    let registry: ReturnType<typeof getServiceRegistry>;
    try {
      registry = getServiceRegistry();
    } catch {
      reply.status(503);
      return { error: "Service registry not available" };
    }
    const desired = await readDesiredSelection();
    const source = await executeAndWait(
      createApiOpsClient(),
      { kind: "configuration.inspect" },
      createDurableOpsKey("configuration.inspect", "compose-preview"),
    );
    const { rendered } = services.renderConfiguration({
      infraDir: repoPaths().infraDir,
      ...previewCheckoutInfraDir(),
      // The API cannot read `.env`; the subnet it was rendered with is the
      // network's current one.
      extensionsSubnet: services.readExtensionsSubnet(process.env),
      osmQueryAllowPublicOverpassOverride: envString("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", ""),
      osmQueryPrimaryEngineOverride: envString("OSM_QUERY_PRIMARY_ENGINE", ""),
      services: registry.list(),
      integrationSchemas: integrationSchemas(),
      input: {
        ...(await buildConfigurationInput(undefined, source.platform)),
        selectedRoots: desired.roots,
      },
      allowMissingSelected: desired.source === "default",
    });
    reply.header("Content-Type", "text/yaml; charset=utf-8");
    reply.header(ADMIN_COMPOSE_REVISION_HEADER, source.revisionId ?? "none");
    return rendered.composeYaml;
  });
  registerServiceAdminRoute(app, "renderAdminComposeConfiguration", async (request, reply) => {
    try {
      const jobId = await jobRunner.enqueueMaintenance(
        "compose.render",
        { ...request.body, coordinatorMode: "require-running" },
        getAdminSession(request).user.id,
        parseDirectOpsIdempotency(request.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
      );
      await writeAuditLog({
        actorId: getAdminSession(request).user.id,
        action: "compose.render",
        targetId: request.body.expectedCurrentRevisionId,
        details: { jobId, coordinatorMode: "require-running" },
        request,
      });
      return reply.code(202).send({ ok: true, jobId });
    } catch (error) {
      if (error instanceof MaintenanceRequestConflict)
        return reply.code(409).send({ error: "Mutation key belongs to another request" });
      return reply.code(503).send({
        error:
          "Configuration generation is unavailable; inspect Activity before retrying the same request",
      });
    }
  });

  // POST /api/admin/compose/up — bring the whole stack up
  registerServiceAdminRoute(
    app,
    "startAdminCompose",
    async (req) => {
      const adminSession = getAdminSession(req);
      const idempotencyValue = parseDirectOpsIdempotency(
        req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER],
      );
      const operationKey = createDirectAdminOpsKey(adminSession.user.id, idempotencyValue);
      return jobRunner.startImmediateCompose({ actorId: adminSession.user.id, operationKey });
    },
    {
      beforeValidation: async (request, reply) => {
        try {
          parseDirectOpsIdempotency(request.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]);
        } catch (error) {
          return reply.code(400).send({ error: (error as Error).message });
        }
      },
    },
  );

  // POST /api/admin/compose/down — stop the whole stack
  registerServiceAdminRoute(app, "stopAdminCompose", async (_req, reply) => {
    reply.code(503);
    return { error: STACK_STOP_GUIDANCE };
  });
}
