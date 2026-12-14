import type { AdminSystemStatus } from "@openmapx/core/api-contracts";
import type { ReceivedOpsResultFor } from "@openmapx/core/ops";
import { eq, sql } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply } from "fastify";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { ActiveMaintenanceConflict } from "../services/active-maintenance-conflict";
import type { BackupInventory } from "../services/backup-inventory";
import {
  BACKUP_INVENTORY_CACHE_MS,
  cachedBackupInventory,
  readBackupInventory,
} from "../services/backup-status";
import { hostControlConfigured } from "../services/deployment-mode";
import { extensionManifestIncompatibilities } from "../services/extension-compatibility";
import { jobRunner } from "../services/job-runner";
import { UpdateOpenConflict, UpdateOpenUnknown } from "../services/open-update-guard";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "../services/ops-client";
import { readReleaseStatus } from "../services/release-status";
import { resolveSetting } from "../services/settings";
import { readStorageStatus } from "../services/storage-status";
import { UPDATE_CHECK_BLOCKERS } from "../services/system-update-request";
import { scheduledUpdateCheckAt } from "../services/update-check";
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
  const createdAtIn = (inventory: BackupInventory | null) =>
    inventory?.backups.find((backup) => backup.backupId === backupId)?.createdAt ?? null;
  const recentlyMissed = () =>
    freshBackupMiss?.backupId === backupId &&
    Date.now() - freshBackupMiss.at < BACKUP_INVENTORY_CACHE_MS;
  try {
    // A failed refresh evicts the inventory. During the cooldown use only
    // what another reader has already refreshed.
    if (recentlyMissed()) return createdAtIn(cachedBackupInventory());
    const cached = createdAtIn(await readBackupInventory());
    // Another poll may have started the refresh while we awaited the list.
    if (cached !== null || recentlyMissed()) return cached;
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
    backupId && status.hostAttempt !== "running" && (status.open || outcome === "reverted")
      ? await backupCreatedAt(backupId)
      : null;
  return {
    update: update
      ? {
          updateId: update.updateId,
          fromRelease: update.from.releaseId,
          toRelease: update.to.releaseId,
          outcome,
          phase: progress?.phase ? progress.phase : null,
          open: status.open,
          ...(status.hostAttempt ? { hostAttempt: status.hostAttempt } : {}),
          ...(status.open && status.revertRequired ? { revertRequired: true } : {}),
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

/** The active job an update check waits for, so its 409 can name it. */
async function activeCheckHolder() {
  const active = await Promise.all(UPDATE_CHECK_BLOCKERS.map((type) => jobRunner.findActive(type)));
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

/** The pre-check gives the common case a precise answer; the job table's
 * unique active-maintenance index decides concurrent requests. While an update
 * is open `jobRunner.enqueue` refuses the check, answered here with 409. */
async function enqueueUpdateCheck(
  reply: FastifyReply,
  actorId: string,
): Promise<
  | { jobId: string }
  | {
      conflict: ReturnType<typeof maintenanceConflict> | ReturnType<typeof updateOpenConflict>;
    }
> {
  try {
    return { jobId: await jobRunner.enqueue("system.update", { operation: "check" }, actorId) };
  } catch (error) {
    if (error instanceof UpdateOpenConflict || error instanceof UpdateOpenUnknown)
      return { conflict: updateOpenConflict(reply, error) };
    if (!(error instanceof ActiveMaintenanceConflict)) throw error;
    return { conflict: maintenanceConflict(reply, await activeCheckHolder()) };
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
      const active = await activeCheckHolder();
      if (active) return maintenanceConflict(reply, active);
      const admin = getAdminSession(request);
      const admitted = await enqueueUpdateCheck(reply, admin.user.id);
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
