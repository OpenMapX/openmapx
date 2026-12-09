import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { backupStoreHolder } from "../services/backup-store-holder";
import { parseDirectOpsIdempotency } from "../services/direct-ops-idempotency";
import { jobRunner } from "../services/job-runner";
import {
  refuseWhileUpdateOpen,
  UpdateOpenConflict,
  UpdateOpenUnknown,
} from "../services/open-update-guard";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "../services/ops-client";
import {
  lookupMaintenanceJob,
  MaintenanceRequestConflict,
} from "../services/retained-maintenance-job";
import { writeAuditLog } from "../utils/audit-log";
import { RateLimiter } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { registerServiceAdminRoute } from "./admin-service-contract";
export async function adminBackupMaintenanceRoute(app: FastifyInstance) {
  declareRouteAuth(app, "admin");
  app.addHook("onRequest", async (request) => {
    request.adminSession = await requireAdmin(request);
  });
  const limit = new RateLimiter({
    max: 12,
    windowMs: 60000,
    keyFn: (request) => getAdminSession(request).user.id,
  });
  app.addHook("onClose", async () => limit.destroy());
  registerServiceAdminRoute(
    app,
    "previewAdminBackupPrune",
    async (_request, reply) => {
      try {
        return await executeAndWait(
          createApiOpsClient(),
          { kind: "backup.prune.preview" },
          createDurableOpsKey("backup.prune.preview", randomUUID()),
        );
      } catch {
        return reply.code(503).send({ error: "Backup prune preview is unavailable" });
      }
    },
    { preHandler: limit.preHandler() },
  );
  registerServiceAdminRoute(
    app,
    "pruneAdminServiceBackups",
    async (request, reply) => {
      const actor = getAdminSession(request).user.id;
      try {
        const key = parseDirectOpsIdempotency(request.headers["idempotency-key"]),
          // A retry of a recorded request returns its job, even while an update is open.
          retained = await lookupMaintenanceJob("backup.prune", request.body, actor, key);
        if (retained) return reply.code(202).send({ ok: true, jobId: retained });
        const holder = await backupStoreHolder();
        if (holder) return reply.code(409).send(holder);
        await refuseWhileUpdateOpen("backup.prune", request.body, actor);
        const jobId = await jobRunner.enqueueMaintenance("backup.prune", request.body, actor, key);
        await writeAuditLog({
          actorId: actor,
          action: "backup.prune",
          targetId: null,
          details: { jobId, inventoryDigest: request.body.proof.inventoryDigest },
          request,
        });
        return reply.code(202).send({ ok: true, jobId });
      } catch (error) {
        if (error instanceof MaintenanceRequestConflict)
          return reply.code(409).send({ error: "Mutation key belongs to another request" });
        if (error instanceof UpdateOpenConflict || error instanceof UpdateOpenUnknown)
          return reply.code(409).send({ error: error.message });
        return reply.code(503).send({
          error: "Backup prune is unavailable; inspect Activity before retrying the same request",
        });
      }
    },
    { preHandler: limit.preHandler() },
  );
}
