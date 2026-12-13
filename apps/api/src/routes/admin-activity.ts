import { activityAdminOperations } from "@openmapx/core/api-contracts";
import type { FastifyInstance } from "fastify";
import {
  cancelDataManagerActivityJob,
  getActivityJob,
  listActivityJobs,
} from "../services/activity-jobs";
import {
  isExtensionJobPendingRecovery,
  retryExtensionJobRecovery,
} from "../services/extension-rollback-retry";
import { isHostOwnedJob } from "../services/host-owned-jobs";
import { jobRunner } from "../services/job-runner";
import { writeAuditLog } from "../utils/audit-log";
import { RateLimiter } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { createAdminRouteRegistrar } from "./admin-contract";

export const registerActivityAdminRoute = createAdminRouteRegistrar(activityAdminOperations, {
  tag: "activity-admin",
  validationPhase: "preHandler",
});

const activityCancellationLimit = new RateLimiter({ max: 20, windowMs: 60000 });
const HOST_OWNED_REFUSAL = {
  error: "This extension change belongs to the host operator and cannot be canceled here",
  code: "JOB_HOST_OWNED",
} as const;

export async function adminActivityRoute(app: FastifyInstance): Promise<void> {
  declareRouteAuth(app, "admin");
  app.addHook("onRequest", async (request) => {
    request.adminSession = await requireAdmin(request);
  });
  registerActivityAdminRoute(app, "listAdminActivityJobs", async (request) =>
    listActivityJobs({
      filter: request.query.status,
      type: request.query.type,
      source: request.query.source,
      limit: request.query.limit,
      offset: request.query.offset,
    }),
  );
  registerActivityAdminRoute(app, "getAdminActivityJob", async (request, reply) => {
    const job = await getActivityJob(request.params.id, request.query.source ?? "application");
    if (!job) return reply.status(404).send({ error: "Job not found" });
    return job;
  });
  registerActivityAdminRoute(
    app,
    "cancelAdminActivityJob",
    async (request, reply) => {
      const adminSession = getAdminSession(request);
      // A scheduled task's run ends at its deadline or when the integration is reloaded.
      if (request.query.source === "integration-task")
        return reply.status(409).send({ error: "Integration tasks cannot be canceled" });
      // Cancelling would leave the operations agent's unfinished changes, which
      // only this job can settle, behind for good; the runner refuses it too.
      if (
        request.query.source !== "data-manager" &&
        (await isExtensionJobPendingRecovery(request.params.id))
      )
        return reply.status(409).send({
          error: "This job is finishing a rollback; retry its recovery instead",
          code: "JOB_RECOVERY_PENDING",
        });
      // The stored job type decides, whatever source the request names. The
      // runner's cancellation update refuses the same jobs.
      if (await isHostOwnedJob(request.params.id))
        return reply.status(409).send(HOST_OWNED_REFUSAL);
      const accepted =
        request.query.source === "data-manager"
          ? await cancelDataManagerActivityJob(request.params.id)
          : await jobRunner.requestCancellation(request.params.id);
      if (accepted === "host-owned") return reply.status(409).send(HOST_OWNED_REFUSAL);
      if (accepted === "running-reload")
        return reply.status(409).send({ error: "A running integration reload cannot be canceled" });
      if (!accepted)
        return reply.status(400).send({ error: "Job cannot be canceled (not running or queued)" });
      await writeAuditLog({
        actorId: adminSession.user.id,
        targetId: request.params.id,
        action: request.query.source === "data-manager" ? "data_manager.job.cancel" : "job.cancel",
        request,
      });
      return { ok: true };
    },
    { preHandler: activityCancellationLimit.preHandler() },
  );
  registerActivityAdminRoute(
    app,
    "retryAdminActivityJobRecovery",
    async (request, reply) => {
      const adminSession = getAdminSession(request);
      const outcome = await retryExtensionJobRecovery(request.params.id);
      if (outcome === "not-found") return reply.status(404).send({ error: "Job not found" });
      if (outcome === "not-pending")
        return reply
          .status(409)
          .send({ error: "Job is not an extension change waiting to finish its rollback" });
      if (outcome === "running")
        return reply
          .status(409)
          .send({ error: "Job is running right now; try again once this run has ended" });
      await writeAuditLog({
        actorId: adminSession.user.id,
        targetId: request.params.id,
        action: "job.recovery.retry",
        request,
      });
      // The job runner's reconciliation picks the job up within seconds.
      return { ok: true };
    },
    { preHandler: activityCancellationLimit.preHandler() },
  );
}
