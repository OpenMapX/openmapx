import { HOST_MUTATING_JOB_TYPES } from "@openmapx/core/api-contracts";
import type { SYSTEM_MAINTENANCE_JOB_TYPES } from "@openmapx/core/jobs";
import type { ReceivedOpsResultFor } from "@openmapx/core/ops";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply } from "fastify";
import { ActiveMaintenanceConflict } from "../services/active-maintenance-conflict";
import type { AdminJobProtocol } from "../services/admin-job-state";
import { hostControlConfigured } from "../services/deployment-mode";
import { DIRECT_OPS_IDEMPOTENCY_HEADER } from "../services/direct-ops-idempotency";
import { extensionManifestIncompatibilities } from "../services/extension-compatibility";
import { jobRunner } from "../services/job-runner";
import { UpdateOpenConflict, UpdateOpenUnknown } from "../services/open-update-guard";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "../services/ops-client";
import { readReleaseStatus } from "../services/release-status";
import { readStorageStatus } from "../services/storage-status";
import {
  findSystemUpdateRequest,
  type SystemUpdateRequest,
  SystemUpdateRequestConflict,
  systemUpdateRequest,
} from "../services/system-update-request";
import { updatePreflight } from "../services/update-preflight";
import { writeAuditLog } from "../utils/audit-log";
import { systemMaintenanceLimit, systemUpdateCheckLimit } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { registerServiceAdminRoute } from "./admin-service-contract";

async function deploymentState(durableIdentity: string) {
  try {
    const inspection = await executeAndWait(
      createApiOpsClient(),
      { kind: "system.inspect" },
      createDurableOpsKey("admin.system.inspect", durableIdentity),
      { signal: AbortSignal.timeout(30_000) },
    );
    return {
      deployment: {
        dockerAvailable: inspection.dockerReachable,
        composeRendered: inspection.composeReady,
        hostControlConfigured: hostControlConfigured(),
        maintenanceReady: inspection.maintenanceReady,
      },
      inspection,
    };
  } catch {
    return {
      deployment: {
        dockerAvailable: false,
        composeRendered: false,
        hostControlConfigured: hostControlConfigured(),
        maintenanceReady: false,
      },
      inspection: { release: {} as CheckedRelease, services: [] },
    };
  }
}

type CheckedRelease = ReceivedOpsResultFor<"system.inspect">["release"];

/**
 * The checked release's compatibility with the extensions' own manifests
 * added to what the agent found in their components. When those manifests
 * cannot be read, the answer becomes unknown rather than "compatible".
 */
async function withExtensionManifestRequirements(
  release: CheckedRelease,
  log: FastifyBaseLogger,
): Promise<
  Omit<CheckedRelease, "availableIncompatibleExtensions"> & {
    availableIncompatibleExtensions?: Array<
      | NonNullable<CheckedRelease["availableIncompatibleExtensions"]>[number]
      | Awaited<ReturnType<typeof extensionManifestIncompatibilities>>[number]
    >;
  }
> {
  const protocols = release.availableExtensionProtocols;
  if (!protocols) return release;
  try {
    return {
      ...release,
      availableIncompatibleExtensions: [
        ...(release.availableIncompatibleExtensions ?? []),
        ...(await extensionManifestIncompatibilities(protocols)),
      ],
    };
  } catch (error) {
    log.warn({ err: error }, "installed extension manifests could not be read");
    const {
      availableExtensionProtocols: _protocols,
      availableIncompatibleExtensions: _incompatible,
      ...unknown
    } = release;
    return unknown;
  }
}

function coreImages(
  services: Awaited<ReturnType<typeof deploymentState>>["inspection"]["services"],
) {
  return services.map((service) => ({
    id: service.serviceId,
    name: service.serviceId,
    image: service.pinnedImage ?? null,
    containerState: service.containerState,
    runningImageId: service.runningImageId ?? null,
    localImageId: service.localImageId ?? null,
    updateAvailable: service.state === "update_available",
    releaseMember: service.releaseMember,
    status:
      service.state === "current"
        ? "up-to-date"
        : service.state === "update_available"
          ? "update-available"
          : service.state === "not_running"
            ? "not-running"
            : "unknown",
  }));
}

function requestIdentity(request: {
  id: string;
  adminSession?: { user?: { id?: string } };
}): string {
  return `${request.adminSession?.user?.id ?? "admin"}:${request.id}`;
}

async function rejectUnavailable(
  request: { id: string; adminSession?: unknown },
  reply: FastifyReply,
) {
  const { deployment } = await deploymentState(requestIdentity(request as never));
  if (deployment.maintenanceReady) return null;
  reply.status(409);
  return {
    error: "Host maintenance is unavailable through the operations agent.",
    deployment,
  };
}

async function activeMaintenanceJob() {
  const active = await Promise.all(
    HOST_MUTATING_JOB_TYPES.map((type) => jobRunner.findActive(type)),
  );
  return active.find((job) => job !== null) ?? null;
}

function maintenanceConflict(reply: FastifyReply, active: { id: string } | null) {
  reply.status(409);
  return { error: "A maintenance operation is already active", jobId: active?.id };
}

function updateOpenConflict(reply: FastifyReply, refusal: UpdateOpenConflict | UpdateOpenUnknown) {
  reply.status(409);
  return { error: refusal.message };
}

/**
 * Refuses to finish or revert an update that is not the open one, with a
 * sentence the admin can act on; null when it is open. The agent refuses such
 * a request too, but only with a generic conflict.
 */
async function refuseUnlessOpen(
  reply: FastifyReply,
  updateId: string,
  action: "finished" | "reverted",
): Promise<{ error: string } | null> {
  const status = await readReleaseStatus({ updateId });
  if ("unavailable" in status) return updateOpenConflict(reply, new UpdateOpenUnknown());
  if (status.open && status.update?.updateId === updateId) return null;
  reply.status(409);
  return {
    error: status.update
      ? `The update to ${status.update.to.releaseId} is not open, so it cannot be ${action}.`
      : `No update ${updateId} is recorded, so it cannot be ${action}.`,
  };
}

/**
 * Answers a request whose administrator and Idempotency-Key started a job
 * before: with that job when the body is the same, with 409 when it is not.
 * Null when the key started nothing yet.
 */
async function replayedUpdate(
  reply: FastifyReply,
  request: SystemUpdateRequest,
): Promise<{ ok: true; jobId: string } | { error: string } | null> {
  try {
    const jobId = await findSystemUpdateRequest(request);
    if (jobId === null) return null;
    reply.status(200);
    return { ok: true, jobId };
  } catch (error) {
    if (!(error instanceof SystemUpdateRequestConflict)) throw error;
    reply.status(409);
    return { error: error.message };
  }
}

/** The pre-check gives the common case a precise answer; the job table's
 * unique active-maintenance index decides concurrent requests. While an update
 * is open `jobRunner.enqueue` refuses the request, answered here with 409. */
async function enqueueMaintenance(
  reply: FastifyReply,
  type: (typeof SYSTEM_MAINTENANCE_JOB_TYPES)[number],
  payload: Record<string, unknown>,
  actorId: string,
  protocol?: AdminJobProtocol,
): Promise<
  | { jobId: string }
  | {
      conflict: ReturnType<typeof maintenanceConflict> | ReturnType<typeof updateOpenConflict>;
    }
> {
  try {
    return {
      jobId: await (protocol
        ? jobRunner.enqueue(type, payload, actorId, undefined, protocol)
        : jobRunner.enqueue(type, payload, actorId)),
    };
  } catch (error) {
    if (error instanceof UpdateOpenConflict || error instanceof UpdateOpenUnknown)
      return { conflict: updateOpenConflict(reply, error) };
    if (!(error instanceof ActiveMaintenanceConflict)) throw error;
    return { conflict: maintenanceConflict(reply, await activeMaintenanceJob()) };
  }
}

export async function adminSystemRoute(app: FastifyInstance): Promise<void> {
  declareRouteAuth(app, "admin");

  app.addHook("onRequest", async (request) => {
    request.adminSession = await requireAdmin(request);
  });

  registerServiceAdminRoute(app, "getAdminSystemStatus", async (request) => {
    const { deployment, inspection } = await deploymentState(requestIdentity(request));
    return {
      deployment,
      images: coreImages(inspection.services),
      release: await withExtensionManifestRequirements(inspection.release, request.log),
    };
  });

  registerServiceAdminRoute(app, "getAdminSystemStorage", async (_request, reply) => {
    const result = await readStorageStatus();
    if ("unavailable" in result) reply.status(503);
    return result;
  });

  registerServiceAdminRoute(
    app,
    "checkAdminSystemUpdates",
    async (request, reply) => {
      const unavailable = await rejectUnavailable(request, reply);
      if (unavailable) return unavailable;
      const active = await activeMaintenanceJob();
      if (active) return maintenanceConflict(reply, active);
      const admin = getAdminSession(request);
      const admitted = await enqueueMaintenance(
        reply,
        "system.update",
        { operation: "check" },
        admin.user.id,
      );
      if ("conflict" in admitted) return admitted.conflict;
      await writeAuditLog({
        actorId: admin.user.id,
        targetId: "openmapx",
        action: "system.update.check",
        request,
      });
      return { ok: true, jobId: admitted.jobId };
    },
    { preHandler: [systemUpdateCheckLimit.preHandler()] },
  );

  registerServiceAdminRoute(
    app,
    "applyAdminSystemUpdate",
    async (request, reply) => {
      const admin = getAdminSession(request);
      if (admin.session.impersonatedBy)
        return reply.code(403).send({ error: "A real full administrator session is required" });
      const key = request.headers[DIRECT_OPS_IDEMPOTENCY_HEADER];
      const retained =
        typeof key === "string" ? systemUpdateRequest(admin.user.id, key, request.body) : null;
      // A replay observes the job its first request started before any check
      // of the current state, which that job itself may have changed.
      const replayed = retained ? await replayedUpdate(reply, retained) : null;
      if (replayed) return replayed;
      const unavailable = await rejectUnavailable(request, reply);
      if (unavailable) return unavailable;
      const active = await activeMaintenanceJob();
      if (active) return maintenanceConflict(reply, active);
      const { releaseId, expectedDigest } = request.body;
      const createBackup = request.body.createBackup !== false;
      const preflight = await updatePreflight();
      if (preflight.refusal) {
        reply.status(409);
        return { error: preflight.refusal.message };
      }
      const admitted = await enqueueMaintenance(
        reply,
        "system.update",
        {
          operation: "apply",
          workflow: "guarded-release",
          createBackup,
          releaseId,
          expectedDigest,
          ...(preflight.log.length > 0 ? { preflightLog: preflight.log } : {}),
        },
        admin.user.id,
        retained ? { updateRequest: retained } : undefined,
      );
      if ("conflict" in admitted) {
        // A concurrent request with the same key may have started the job.
        const concurrent = retained ? await replayedUpdate(reply, retained) : null;
        return concurrent ?? admitted.conflict;
      }
      await writeAuditLog({
        actorId: admin.user.id,
        targetId: "openmapx",
        action: "system.update",
        details: { createBackup, releaseId, expectedDigest },
        request,
      });
      return { ok: true, jobId: admitted.jobId };
    },
    { preHandler: [systemMaintenanceLimit.preHandler()] },
  );

  registerServiceAdminRoute(
    app,
    "finishAdminSystemUpdate",
    async (request, reply) => {
      const unavailable = await rejectUnavailable(request, reply);
      if (unavailable) return unavailable;
      const active = await activeMaintenanceJob();
      if (active) return maintenanceConflict(reply, active);
      const admin = getAdminSession(request);
      if (admin.session.impersonatedBy)
        return reply.code(403).send({ error: "A real full administrator session is required" });
      const { updateId } = request.body;
      const notOpen = await refuseUnlessOpen(reply, updateId, "finished");
      if (notOpen) return notOpen;
      const admitted = await enqueueMaintenance(
        reply,
        "system.update",
        { operation: "finish", updateId },
        admin.user.id,
      );
      if ("conflict" in admitted) return admitted.conflict;
      await writeAuditLog({
        actorId: admin.user.id,
        targetId: "openmapx",
        action: "system.update.finish",
        details: { updateId },
        request,
      });
      return { ok: true, jobId: admitted.jobId };
    },
    { preHandler: [systemMaintenanceLimit.preHandler()] },
  );

  registerServiceAdminRoute(
    app,
    "revertAdminSystemUpdate",
    async (request, reply) => {
      const unavailable = await rejectUnavailable(request, reply);
      if (unavailable) return unavailable;
      const active = await activeMaintenanceJob();
      if (active) return maintenanceConflict(reply, active);
      const admin = getAdminSession(request);
      if (admin.session.impersonatedBy)
        return reply.code(403).send({ error: "A real full administrator session is required" });
      const { updateId } = request.body;
      const notOpen = await refuseUnlessOpen(reply, updateId, "reverted");
      if (notOpen) return notOpen;
      const admitted = await enqueueMaintenance(
        reply,
        "system.revert",
        { updateId },
        admin.user.id,
      );
      if ("conflict" in admitted) return admitted.conflict;
      await writeAuditLog({
        actorId: admin.user.id,
        targetId: "openmapx",
        action: "system.revert",
        details: { updateId },
        request,
      });
      return { ok: true, jobId: admitted.jobId };
    },
    { preHandler: [systemMaintenanceLimit.preHandler()] },
  );

  registerServiceAdminRoute(
    app,
    "convergeAdminSystem",
    async (request, reply) => {
      const unavailable = await rejectUnavailable(request, reply);
      if (unavailable) return unavailable;
      const active = await activeMaintenanceJob();
      if (active) return maintenanceConflict(reply, active);
      const admin = getAdminSession(request);
      if (admin.session.impersonatedBy)
        return reply.code(403).send({ error: "A real full administrator session is required" });
      const admitted = await enqueueMaintenance(
        reply,
        "system.converge",
        { actorId: admin.user.id },
        admin.user.id,
      );
      if ("conflict" in admitted) return admitted.conflict;
      await writeAuditLog({
        actorId: admin.user.id,
        targetId: "openmapx",
        action: "system.converge",
        request,
      });
      return { ok: true, jobId: admitted.jobId };
    },
    { preHandler: [systemMaintenanceLimit.preHandler()] },
  );

  registerServiceAdminRoute(
    app,
    "runAdminSystemDiagnostics",
    async (request, reply) => {
      const unavailable = await rejectUnavailable(request, reply);
      if (unavailable) return unavailable;
      const active = await activeMaintenanceJob();
      if (active) return maintenanceConflict(reply, active);
      const admin = getAdminSession(request);
      const admitted = await enqueueMaintenance(
        reply,
        "system.diagnostics.collect",
        {},
        admin.user.id,
      );
      if ("conflict" in admitted) return admitted.conflict;
      await writeAuditLog({
        actorId: admin.user.id,
        targetId: "openmapx",
        action: "system.diagnostics.collect",
        request,
      });
      return { ok: true, jobId: admitted.jobId };
    },
    { preHandler: [systemMaintenanceLimit.preHandler()] },
  );
}
