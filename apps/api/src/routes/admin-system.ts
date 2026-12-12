import { type AdminSystemStatus, HOST_MUTATING_JOB_TYPES } from "@openmapx/core/api-contracts";
import {
  type AdminJobType,
  BACKUP_JOB_TYPES,
  SYSTEM_MAINTENANCE_JOB_TYPES,
} from "@openmapx/core/jobs";
import type { ReceivedOpsResultFor } from "@openmapx/core/ops";
import { eq, sql } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply } from "fastify";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { ActiveMaintenanceConflict } from "../services/active-maintenance-conflict";
import type { AdminJobProtocol } from "../services/admin-job-state";
import type { BackupInventory } from "../services/backup-inventory";
import { BACKUP_INVENTORY_CACHE_MS, readBackupInventory } from "../services/backup-status";
import { hostControlConfigured } from "../services/deployment-mode";
import { DIRECT_OPS_IDEMPOTENCY_HEADER } from "../services/direct-ops-idempotency";
import { extensionManifestIncompatibilities } from "../services/extension-compatibility";
import { jobRunner } from "../services/job-runner";
import { UpdateOpenConflict, UpdateOpenUnknown } from "../services/open-update-guard";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "../services/ops-client";
import { readReleaseStatus } from "../services/release-status";
import { resolveSetting } from "../services/settings";
import { readStorageStatus } from "../services/storage-status";
import {
  findSystemUpdateRequest,
  type SystemUpdateRequest,
  SystemUpdateRequestConflict,
  systemUpdateRequest,
} from "../services/system-update-request";
import { scheduledUpdateCheckAt } from "../services/update-check";
import { updatePreflight } from "../services/update-preflight";
import { readUpdateCheckState } from "../services/update-summary";
import { writeAuditLog } from "../utils/audit-log";
import {
  diagnosticsReportDownloadLimit,
  systemMaintenanceLimit,
  systemUpdateCheckLimit,
} from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { sendAdminByteResponse } from "./admin-byte-response";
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

type StatusUpdateFields = Pick<
  AdminSystemStatus,
  | "update"
  | "lastUpdateUnreadable"
  | "heldRoots"
  | "engineHolds"
  | "environmentChanged"
  | "revertEnvironmentChanged"
  | "revertVariableNames"
>;

/** The backup a fresh read of the backup list last did not find, and when. */
let freshBackupMiss: { backupId: string; at: number } | null = null;

/**
 * The pre-update backup's time from the agent's backup list; null when it
 * cannot be read there. The shared list can predate a backup the update has
 * just made, so a backup missing from it is looked up once more in a fresh
 * read, at most once per cache period while it stays missing or the read
 * fails.
 */
async function backupCreatedAt(backupId: string): Promise<string | null> {
  const createdAtIn = (inventory: BackupInventory) =>
    inventory.backups.find((backup) => backup.backupId === backupId)?.createdAt ?? null;
  try {
    const cached = createdAtIn(await readBackupInventory());
    if (cached !== null) return cached;
    if (
      freshBackupMiss?.backupId === backupId &&
      Date.now() - freshBackupMiss.at < BACKUP_INVENTORY_CACHE_MS
    )
      return null;
    // Recorded before the read, so a failing read or overlapping polls do not each start another.
    const miss = { backupId, at: Date.now() };
    freshBackupMiss = miss;
    const fresh = createdAtIn(await readBackupInventory({ maxAgeMs: 0 }));
    if (fresh !== null && freshBackupMiss === miss) freshBackupMiss = null;
    return fresh;
  } catch {
    return null;
  }
}

/**
 * The newest update as the Updates page shows it, from `release.status`. The
 * backup list is read only when the page names the backup's time: while the
 * update is open, and after a return to the previous release.
 *
 * An update whose newest attempt ended `partial` or `unknown` stays open. A
 * closed one reporting such an outcome therefore has a newer finish or revert
 * attempt whose helper has not written progress yet, and the progress is the
 * earlier attempt's: it is reported as running, without that outcome.
 */
async function updateState(): Promise<StatusUpdateFields> {
  const status = await readReleaseStatus();
  if ("unavailable" in status)
    return {
      update: null,
      lastUpdateUnreadable: true,
      environmentChanged: false,
      revertEnvironmentChanged: null,
    };
  const { update } = status;
  const stale =
    !status.open &&
    (status.progress?.outcome === "partial" || status.progress?.outcome === "unknown");
  const progress = stale ? null : status.progress;
  const outcome = progress?.outcome ?? null;
  const backupId = update?.backupId ?? null;
  const createdAt =
    backupId && (status.open || outcome === "reverted") ? await backupCreatedAt(backupId) : null;
  return {
    update: update
      ? {
          updateId: update.updateId,
          fromRelease: update.from.releaseId,
          toRelease: update.to.releaseId,
          outcome,
          phase: progress?.phase ? progress.phase : null,
          open: status.open,
          failedService: progress?.failedService ?? null,
          message: progress?.message ?? null,
          backup: backupId ? { name: backupId, createdAt } : null,
        }
      : null,
    ...(status.heldRoots?.length ? { heldRoots: status.heldRoots } : {}),
    ...(status.engineHolds?.length ? { engineHolds: status.engineHolds } : {}),
    environmentChanged: status.environmentChanged ?? false,
    revertEnvironmentChanged: status.open ? (status.revertEnvironmentChanged ?? null) : null,
    ...(status.open && status.revertEnvironmentChanged && status.revertVariableNames
      ? { revertVariableNames: status.revertVariableNames }
      : {}),
  };
}

/** How many services differ from the current configuration; null when the agent cannot say. */
async function driftCount(identity: string): Promise<{ count: number } | null> {
  try {
    const inspection = await executeAndWait(
      createApiOpsClient(),
      { kind: "services.inspect" },
      createDurableOpsKey("admin.system.services.inspect", identity),
      { signal: AbortSignal.timeout(30_000) },
    );
    return {
      count: inspection.services.filter(
        (service) => service.drift !== undefined && service.drift !== "current",
      ).length,
    };
  } catch {
    return null;
  }
}

/** The scheduled check and, while it is turned on, when it is next due. */
async function checkState(): Promise<
  Pick<AdminSystemStatus, "lastCheck" | "lastCheckUnreadable" | "nextCheckAt">
> {
  const { lastAttemptAt, ...check } = await readUpdateCheckState();
  let automatic: boolean;
  try {
    automatic = (await resolveSetting("updates.automaticCheck")) === true;
  } catch {
    automatic = false;
  }
  return {
    ...check,
    nextCheckAt:
      automatic && !check.lastCheckUnreadable
        ? scheduledUpdateCheckAt(lastAttemptAt).toISOString()
        : null,
  };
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

/** Every job a maintenance request waits for, a scheduled backup in the slot among them. */
const MAINTENANCE_HOLDER_TYPES = [
  ...new Set<AdminJobType>([...HOST_MUTATING_JOB_TYPES, ...SYSTEM_MAINTENANCE_JOB_TYPES]),
];
/** What an update check waits for: no backup job, since it only reads. */
const READER_HOLDER_TYPES = MAINTENANCE_HOLDER_TYPES.filter(
  (type) => !(BACKUP_JOB_TYPES as readonly string[]).includes(type),
);

/** Whether a maintenance request only reads the host: an update check. */
function readsOnly(type: (typeof SYSTEM_MAINTENANCE_JOB_TYPES)[number], payload: unknown): boolean {
  return type === "system.update" && (payload as { operation?: unknown }).operation === "check";
}

/**
 * The active job a maintenance request waits for, so its 409 can name it. A
 * request that only reads does not wait for a backup job, scheduled or manual.
 */
async function activeMaintenanceJob(options: { readsOnly?: boolean } = {}) {
  const types = options.readsOnly ? READER_HOLDER_TYPES : MAINTENANCE_HOLDER_TYPES;
  const active = await Promise.all(types.map((type) => jobRunner.findActive(type)));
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
  if (status.open && status.update?.updateId === updateId) {
    if (action === "reverted" && status.update.backupId === null) {
      reply.status(409);
      return {
        error: "This update has no pre-update backup. Run openmapx update finish on the host.",
      };
    }
    if (action !== "finished" || !status.revertRequired) return null;
    reply.status(409);
    return {
      error:
        "A revert was interrupted. Continue the revert in Admin → System → Updates or run openmapx update revert on the host.",
    };
  }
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
    if (
      !(error instanceof ActiveMaintenanceConflict || error instanceof SystemUpdateRequestConflict)
    )
      throw error;
    return {
      conflict: maintenanceConflict(
        reply,
        await activeMaintenanceJob({ readsOnly: readsOnly(type, payload) }),
      ),
    };
  }
}

export async function adminSystemRoute(app: FastifyInstance): Promise<void> {
  declareRouteAuth(app, "admin");

  app.addHook("onRequest", async (request) => {
    request.adminSession = await requireAdmin(request);
  });

  registerServiceAdminRoute(app, "getAdminSystemStatus", async (request) => {
    const identity = requestIdentity(request);
    const [{ deployment, inspection }, update, drift, check] = await Promise.all([
      deploymentState(identity),
      updateState(),
      driftCount(identity),
      checkState(),
    ]);
    return {
      deployment,
      images: coreImages(inspection.services),
      ...update,
      drift,
      ...check,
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
      const active = await activeMaintenanceJob({ readsOnly: true });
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
      const conflict = (active: { id: string } | null) => {
        reply.status(409);
        return { error: "A diagnostics job is already active", jobId: active?.id };
      };
      const active = await jobRunner.findActive("system.diagnostics.collect");
      if (active) return conflict(active);
      const admin = getAdminSession(request);
      let jobId: string;
      try {
        jobId = await jobRunner.enqueue(
          "system.diagnostics.collect",
          { report: request.body?.report ?? false },
          admin.user.id,
        );
      } catch (error) {
        if (!(error instanceof ActiveMaintenanceConflict)) throw error;
        return conflict(await jobRunner.findActive("system.diagnostics.collect"));
      }
      await writeAuditLog({
        actorId: admin.user.id,
        targetId: "openmapx",
        action: "system.diagnostics.collect",
        request,
      });
      return { ok: true, jobId };
    },
    { preHandler: [systemMaintenanceLimit.preHandler()] },
  );

  registerServiceAdminRoute(
    app,
    "downloadAdminDiagnosticsReport",
    async (request, reply) => {
      const [job] = await db
        .select({
          type: adminJob.type,
          status: adminJob.status,
          // The stored JSON text, never decoded here, so a report written by a
          // newer release stays downloadable after a rollback.
          report: sql<string | null>`(${adminJob.result} -> 'report')::text`,
          finishedAt: adminJob.finishedAt,
        })
        .from(adminJob)
        .where(eq(adminJob.id, request.params.jobId))
        .limit(1);
      if (
        job?.type !== "system.diagnostics.collect" ||
        job.status !== "succeeded" ||
        typeof job.report !== "string" ||
        job.report === "null"
      )
        return reply.code(404).send({ error: "Diagnostics report not found" });
      await writeAuditLog({
        actorId: getAdminSession(request).user.id,
        targetId: request.params.jobId,
        action: "diagnostics.report.download",
        request,
      });
      const bytes = Buffer.from(job.report, "utf8");
      const timestamp = (job.finishedAt ?? new Date())
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}Z$/, "Z");
      const controller = new AbortController();
      const aborted = () => {
        if (!reply.raw.writableFinished) controller.abort();
      };
      reply.raw.on("close", aborted);
      try {
        await sendAdminByteResponse(reply, {
          body: new ReadableStream({
            start(stream) {
              stream.enqueue(bytes);
              stream.close();
            },
          }),
          signal: controller.signal,
          headers: new Headers({
            "content-type": "application/json",
            "content-length": String(bytes.length),
            "content-disposition": `attachment; filename="openmapx-diagnostics-${timestamp}.json"`,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          }),
        });
        return reply;
      } finally {
        reply.raw.off("close", aborted);
      }
    },
    { preHandler: [diagnosticsReportDownloadLimit.preHandler()] },
  );
}
