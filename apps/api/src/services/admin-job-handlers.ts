import { BACKUP_LONG_JOB_TYPES } from "@openmapx/core/jobs";
import {
  createServiceBatchResult,
  type OpsResultFor,
  serviceBatchResultSchema,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { assertValidBackupName } from "./admin-cli";
import { AdminJobFailure, JobObservationPending } from "./admin-job-failure";
import { executeAdminJobOperation } from "./admin-job-ops";
import { JobOwnershipLost } from "./admin-job-state";
import { getAdminOperation, parseAdminOperationInput } from "./admin-operation-catalog";
import { assertKnownServiceIds, assertRegion } from "./admin-operation-input";
import { activeBackupInterruption } from "./backup-interruption";
import { planLocalCountRetention, retentionCandidate } from "./backup-retention-plan";
import {
  invalidateBackupInventory,
  readBackupInventory,
  readBackupSettings,
} from "./backup-status";
import { deleteTargetCopy } from "./backup-targets/delete-copy";
import { invalidateTargetListing } from "./backup-targets/listing";
import {
  activeBackupTarget,
  NO_BACKUP_TARGET_MESSAGE,
  targetNotSetUp,
} from "./backup-targets/registry";
import { UNKNOWN_INSTANCE_ID_MESSAGE } from "./backup-targets/retention";
import { INTERRUPTED_BY_REPLACEMENT, INTERRUPTED_BY_UPDATE } from "./job-interruption";
import { type JobContext, jobRunner } from "./job-runner";
import { ApiOpsError, OpsObservationPending } from "./ops-client";
import { readReleaseStatus } from "./release-status";
import { checkpointServiceBatch, finishServiceBatch } from "./service-batch-result";
import {
  applyCoordinatorService,
  prepareServiceGeneration,
  publishServiceGeneration,
  updatePreparedService,
} from "./service-preparation";

type BackupOperation = "create" | "restore" | "delete";
type BulkServiceAction = "start" | "stop" | "restart" | "update" | "build";

/** Payload the operations route enqueues for `data.operation` jobs. */
export interface DataOperationJobPayload {
  operation: string;
  version: number;
  input: Record<string, unknown>;
}

function nonEmptyString(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toIdList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((id) => id.length > 0);
}

export async function handleDataOperationJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = ctx.payload as Partial<DataOperationJobPayload>;
  const id = typeof payload.operation === "string" ? payload.operation : "";
  const definition = getAdminOperation(id);
  if (!definition) throw new Error(`Unsupported data operation: ${id || "(missing)"}`);
  if (payload.version !== definition.version) {
    throw new Error(
      `Data operation ${id} was queued for catalog version ${String(payload.version)}; current is ${definition.version}`,
    );
  }
  // The route validated this input already. Re-parsing here means a payload
  // that reached the table by any other path still cannot escape the schema.
  const parsed = parseAdminOperationInput(definition, payload.input);
  if (!parsed.ok) throw new Error(`Invalid input for data operation ${id}: ${parsed.error}`);

  const operation = definition.effect(parsed.input);
  const result: unknown = await executeAdminJobOperation(ctx, operation, `admin-job.data.${id}`);
  const resourceId =
    typeof result === "object" && result !== null && "resourceId" in result
      ? result.resourceId
      : undefined;
  return {
    operation: id,
    ...(typeof resourceId === "string" && resourceId ? { resourceId } : {}),
  };
}

/** The labels the API gives a backup it creates for a job. */
function backupJobLabels(purpose: "manual" | "scheduled", jobId: string): Record<string, string> {
  return {
    [services.BACKUP_RESERVED_LABELS.purpose]: purpose,
    [services.BACKUP_RESERVED_LABELS.job]: jobId,
  };
}

type BackupLocation = "local" | "target";

/**
 * Where a delete removes copies. A manual delete without locations removes
 * both; a count-retention delete only the local backup, since the target
 * keeps its own count.
 */
function deleteLocations(input: unknown, retention: boolean): BackupLocation[] {
  if (input === undefined) return retention ? ["local"] : ["local", "target"];
  if (
    !Array.isArray(input) ||
    input.length === 0 ||
    new Set(input).size !== input.length ||
    !input.every((location) => location === "local" || location === "target")
  )
    throw new Error("A backup delete names each location, local or target, at most once");
  if (retention && input.includes("target"))
    throw new Error("A retention delete removes only the local backup");
  return input as BackupLocation[];
}

/**
 * Deletes this instance's copy of `name` on the enabled target and returns
 * the objects deleted. Without a target, or with one that is not set up, a
 * delete that named the target fails and any other skips it (null). A delete that did not name the target
 * tries it at best: a failure there is logged and returned, and the local
 * delete goes ahead, leaving the copy to off-host retention and the bucket's
 * expiry rule.
 */
async function deleteCopyOnTarget(
  ctx: JobContext,
  name: string,
  named: boolean,
): Promise<{ deleted: string[] } | { error: string } | null> {
  const target = activeBackupTarget();
  if (!target) {
    if (named) throw new Error(NO_BACKUP_TARGET_MESSAGE);
    return null;
  }
  // A target that is not set up holds no copy this instance could reach.
  const notSetUp = targetNotSetUp(target.provider);
  if (notSetUp) {
    if (named) throw notSetUp;
    return null;
  }
  try {
    const { instanceId } = await readBackupInventory();
    if (instanceId === null) throw new Error(UNKNOWN_INSTANCE_ID_MESSAGE);
    const deleted = await deleteTargetCopy(target, instanceId, name, ctx.signal);
    await ctx.log(
      deleted.length > 0
        ? `Deleted the copy of ${name} on ${target.id}`
        : `${target.id} holds no copy of ${name}`,
    );
    return { deleted };
  } catch (error) {
    if (named || ctx.signal.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    await ctx.log(
      `Could not delete the copy of ${name} on ${target.id}, so only the local backup is deleted: ${message}`,
      "stderr",
    );
    return { error: message };
  } finally {
    invalidateTargetListing();
  }
}

/**
 * Enqueues the copy a create asked for, as its last step. While a copy or a
 * restore test is queued or running, one long job at a time leaves it to the
 * backup schedule, which copies the newest instance backup, and so does a
 * failure to enqueue: the backup exists, so the create still succeeds. Null
 * when no copy was enqueued.
 */
async function enqueueCopyOfCreated(ctx: JobContext, name: string): Promise<string | null> {
  const target = activeBackupTarget();
  if (!target) {
    await ctx.log(`No backup target is enabled, so ${name} is not copied off the host`);
    return null;
  }
  const notSetUp = targetNotSetUp(target.provider);
  if (notSetUp) {
    await ctx.log(`${notSetUp.message} (${name} is not copied off the host)`);
    return null;
  }
  for (const type of BACKUP_LONG_JOB_TYPES) {
    if (await jobRunner.findActive(type)) {
      await ctx.log(
        `A copy or a restore test is running, so the backup schedule copies the newest instance backup later instead of ${name} now`,
      );
      return null;
    }
  }
  try {
    return await jobRunner.enqueue("backup.copy.run", { name }, null);
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    await ctx.log(
      `Could not queue the copy of ${name}, so the backup schedule copies the newest instance backup later instead: ${error instanceof Error ? error.message : String(error)}`,
      "stderr",
    );
    return null;
  }
}

/**
 * A `backup.operation.run` job: a manual create, a restore, or a delete,
 * manual or for count retention. Whatever its outcome, it drops the cached
 * backup inventory when it settles.
 */
export async function handleBackupOperationJob(ctx: JobContext): Promise<Record<string, unknown>> {
  try {
    return await runBackupOperation(ctx);
  } finally {
    invalidateBackupInventory();
  }
}

async function runBackupOperation(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = ctx.payload as {
    operation?: BackupOperation;
    name?: string;
    scope?: { serviceIds?: unknown };
    serviceIds?: string[];
    stopRunning?: boolean;
    leaveStopped?: boolean;
    reason?: unknown;
    copyOffHost?: unknown;
    locations?: unknown;
  };

  const op = payload.operation;
  if (!op) throw new Error("Missing backup operation");

  switch (op) {
    case "create": {
      const backupId = nonEmptyString(payload.name) ?? `job-${ctx.jobId}`;
      assertValidBackupName(backupId);
      const scopeIds = payload.scope === undefined ? [] : toIdList(payload.scope?.serviceIds);
      if (payload.scope !== undefined && scopeIds.length === 0)
        throw new Error("A scoped backup names at least one service");
      assertKnownServiceIds(scopeIds);
      const result = await executeAdminJobOperation(
        ctx,
        {
          kind: "backup.create",
          backupId,
          ...(scopeIds.length > 0 ? { scope: { serviceIds: scopeIds } } : {}),
          labels: backupJobLabels("manual", ctx.jobId),
        },
        "admin-job.backup.create",
      );
      const copyJobId =
        payload.copyOffHost === true ? await enqueueCopyOfCreated(ctx, result.backupId) : null;
      return {
        operation: op,
        backupId: result.backupId,
        ...(copyJobId === null ? {} : { copyJobId }),
      };
    }
    case "restore": {
      const backupId = nonEmptyString(payload.name);
      if (!backupId) throw new Error("restore operation requires name");
      assertValidBackupName(backupId);
      const serviceIds = toIdList(payload.serviceIds);
      if (serviceIds.length > 0) assertKnownServiceIds(serviceIds);
      const result = await executeAdminJobOperation(
        ctx,
        {
          kind: "backup.restore",
          backupId,
          ...(serviceIds.length > 0 ? { serviceIds } : {}),
          ...(payload.stopRunning === true ? { stopRunning: true } : {}),
          ...(payload.leaveStopped === true ? { leaveStopped: true } : {}),
        },
        "admin-job.backup.restore",
      );
      return { operation: op, backupId: result.backupId };
    }
    case "delete": {
      const backupId = nonEmptyString(payload.name);
      if (!backupId) throw new Error("delete operation requires name");
      assertValidBackupName(backupId);
      if (payload.reason !== undefined && payload.reason !== "retention")
        throw new Error(`Unsupported backup delete reason: ${String(payload.reason)}`);
      const locations = deleteLocations(payload.locations, payload.reason === "retention");
      if (payload.reason === "retention") {
        const [inventory, settings, status] = await Promise.all([
          readBackupInventory({ maxAgeMs: 0 }),
          readBackupSettings(),
          readReleaseStatus(),
        ]);
        if (
          "unavailable" in status ||
          !planLocalCountRetention({
            backups: inventory.backups.map(retentionCandidate),
            keepLocal: settings.keepLocal,
            openUpdateBackupId: status.open ? (status.update?.backupId ?? null) : null,
          }).includes(backupId)
        ) {
          await ctx.log("Skipped deletion because current retention no longer confirms it");
          return { operation: op, backupId, skipped: true };
        }
      }
      // The target's copy goes first: when the target was named, a failure
      // there leaves the local backup, so the delete can be asked for again.
      const onTarget = locations.includes("target")
        ? await deleteCopyOnTarget(ctx, backupId, payload.locations !== undefined)
        : null;
      const location = {
        ...(payload.locations !== undefined ? { locations } : {}),
        ...(onTarget === null
          ? {}
          : "error" in onTarget
            ? { targetError: onTarget.error }
            : { deletedOnTarget: onTarget.deleted }),
      };
      if (!locations.includes("local")) return { operation: op, backupId, ...location };
      const result = await executeAdminJobOperation(
        ctx,
        { kind: "backup.delete", backupId },
        "admin-job.backup.delete",
      );
      return {
        operation: op,
        backupId: result.backupId,
        ...(payload.reason === "retention" ? { reason: "retention" } : {}),
        ...location,
      };
    }
    default:
      throw new Error(`Unsupported backup operation: ${String(op)}`);
  }
}

/**
 * A `backup.schedule.run` job: the instance backup of one schedule slot,
 * named after the slot. The inventory is read outside the job's journal, so
 * the journal holds only the one `backup.create` and an API restart recovers
 * the job from that operation's retained result. A slot whose backup exists
 * already, as after the database was restored to before the slot's job,
 * succeeds without asking the agent for anything; an entry of that name that
 * is not a usable instance backup fails the job and names it.
 */
export async function handleBackupScheduleJob(
  ctx: JobContext,
): Promise<{ backupId: string; slot: string }> {
  try {
    const slot = ctx.payload.slot;
    const slotTime = typeof slot === "string" ? new Date(slot) : null;
    if (
      typeof slot !== "string" ||
      !slotTime ||
      Number.isNaN(slotTime.getTime()) ||
      slotTime.toISOString() !== slot
    )
      throw new Error(`Invalid backup schedule slot: ${String(slot)}`);
    const backupId = services.defaultBackupName(slotTime);
    const inventory = await readBackupInventory({ maxAgeMs: 0 });
    const existing = inventory.backups.find((backup) => backup.backupId === backupId);
    if (existing) {
      const reason = existing.corrupt
        ? (existing.corruptReason ?? "corrupt")
        : existing.foreign
          ? "another instance"
          : existing.incompatibleKeys
            ? "incompatible keys"
            : existing.checks?.integrity?.ok === false
              ? "failed integrity check"
              : existing.scope !== "instance"
                ? `scope ${existing.scope ?? "unknown"}`
                : null;
      if (!reason) {
        await ctx.log(`The backup ${backupId} of this slot exists already`);
        return { backupId, slot };
      }
      throw new Error(
        `The entry ${backupId} holds this slot's name but is not a usable instance backup (${reason}); secure the existing backup and free the name before retrying`,
      );
    }
    const result = await executeAdminJobOperation(
      ctx,
      { kind: "backup.create", backupId, labels: backupJobLabels("scheduled", ctx.jobId) },
      "admin-job.backup.schedule",
    );
    return { backupId: result.backupId, slot };
  } finally {
    invalidateBackupInventory();
  }
}

/**
 * Whether the job's outcome is not settled by this failure: the agent's
 * answer is still to be observed, the job lost its ownership, or it was
 * cancelled or ran out of time.
 */
function settlesLater(error: unknown, signal: AbortSignal): boolean {
  return (
    error instanceof OpsObservationPending ||
    error instanceof JobObservationPending ||
    error instanceof JobOwnershipLost ||
    (error instanceof ApiOpsError &&
      (error.errorClass === "recovery_required" || error.errorClass === "timeout")) ||
    (error instanceof Error && error.name === "AbortError") ||
    signal.aborted
  );
}

const VERIFY_CANCELLATION_CAUSE = {
  restore: "a restore",
  deletion: "the backup's deletion",
} as const;

/**
 * A `backup.verify.run` job: one `backup.verify` of the named backup. The
 * agent reads the backup under a read claim, not the store lock, so backups
 * are created meanwhile; the job is one of the long backup jobs admitted one
 * at a time (`BACKUP_LONG_JOB_TYPES`). The job fails when the backup does not
 * pass; the agent has recorded the check either way. A run a restore or the
 * backup's deletion cancelled fails too: it proved nothing. A run an update
 * cancelled ends `interrupted by update`, which counts as no failure, and so
 * does a restore test that ends without a result while an update is active
 * (the agent refuses one during release maintenance).
 */
export async function handleBackupVerifyJob(ctx: JobContext): Promise<Record<string, unknown>> {
  try {
    const payload = ctx.payload as {
      name?: unknown;
      level?: unknown;
      manifestWithoutExpirySha256?: unknown;
    };
    const backupId = nonEmptyString(payload.name);
    if (!backupId) throw new Error("A backup verification requires name");
    assertValidBackupName(backupId);
    const level = payload.level;
    if (level !== "integrity" && level !== "restore")
      throw new Error(`Unsupported backup verification level: ${String(level)}`);
    const digest = payload.manifestWithoutExpirySha256;
    if (level === "restore" && typeof digest !== "string")
      throw new Error("A restore test requires the selected manifest digest");
    let result: OpsResultFor<"backup.verify">;
    try {
      result = await executeAdminJobOperation(
        ctx,
        {
          kind: "backup.verify",
          backupId,
          level,
          ...(typeof digest === "string" ? { manifestWithoutExpirySha256: digest } : {}),
        },
        "admin-job.backup.verify",
      );
    } catch (error) {
      // A restore test that ends without a result while an update is active
      // was refused or cut short by its maintenance, which is no failure.
      if (
        level === "restore" &&
        !settlesLater(error, ctx.signal) &&
        (await activeBackupInterruption()) === "update"
      )
        throw new AdminJobFailure(INTERRUPTED_BY_UPDATE, { backupId, level });
      throw error;
    }
    const outcome = {
      backupId,
      level,
      integrity: result.integrity,
      ...(result.restoreTest ? { restoreTest: result.restoreTest } : {}),
      ...(result.restoreTestCancelled ? { restoreTestCancelled: result.restoreTestCancelled } : {}),
    };
    // A cancelled run tested nothing, and may not have read the backup at all.
    // An update's prepare cancels it routinely: that is an interruption, not a failure.
    if (result.restoreTestCancelled === "replacement")
      throw new AdminJobFailure(INTERRUPTED_BY_REPLACEMENT, outcome);
    if (result.restoreTestCancelled === "update")
      throw new AdminJobFailure(INTERRUPTED_BY_UPDATE, outcome);
    if (result.restoreTestCancelled)
      throw new AdminJobFailure(
        `The verification of backup ${backupId} was cancelled by ${VERIFY_CANCELLATION_CAUSE[result.restoreTestCancelled]}`,
        outcome,
      );
    if (!result.integrity)
      throw new AdminJobFailure(`Backup ${backupId} reported no integrity check`, outcome);
    if (!result.integrity.ok)
      throw new AdminJobFailure(`Backup ${backupId} failed its integrity check`, outcome);
    if (result.restoreTest && !result.restoreTest.ok && result.restoreTest.skipped === null)
      throw new AdminJobFailure(`Backup ${backupId} failed its restore test`, outcome);
    return outcome;
  } finally {
    invalidateBackupInventory();
  }
}

export async function handleServiceBulkJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = ctx.payload as {
    action?: BulkServiceAction;
    serviceIds?: string[];
    all?: boolean;
    region?: string;
    continueOnError?: boolean;
    noDeps?: boolean;
  };

  const action = payload.action;
  if (!action) throw new Error("Missing bulk service action");
  const serviceIds = toIdList(payload.serviceIds);
  assertKnownServiceIds(serviceIds);

  if (action === "build") {
    const region = nonEmptyString(payload.region);
    if (region) assertRegion(region);
    if (payload.all === true || serviceIds.length === 0) {
      let result: OpsResultFor<"services.buildAll">;
      try {
        result = await executeAdminJobOperation(
          ctx,
          {
            kind: "services.buildAll",
            ...(region ? { regionId: region } : {}),
            ...(payload.continueOnError === false ? { failFast: true } : {}),
          },
          "admin-job.services.build-all",
        );
      } catch (error) {
        const batch = serviceBatchResultSchema.safeParse(
          error instanceof ApiOpsError ? error.failureResult?.serviceBatch : undefined,
        );
        if (batch.success) {
          if (ctx.signal.aborted) await checkpointServiceBatch(ctx, batch.data);
          else await finishServiceBatch(ctx, batch.data);
        }
        throw error;
      }
      const serviceBatch = await finishServiceBatch(
        ctx,
        createServiceBatchResult(
          [...result.completedServiceIds, ...result.failedServiceIds],
          result.completedServiceIds,
          result.failedServiceIds,
          [],
        ),
      );
      return {
        action,
        completedServiceIds: result.completedServiceIds,
        failedServiceIds: result.failedServiceIds,
        serviceBatch,
      };
    } else {
      createServiceBatchResult(serviceIds, [], [], serviceIds);
      const completedServiceIds: string[] = [];
      const failedServiceIds: string[] = [];
      for (const [index, serviceId] of serviceIds.entries()) {
        let attempted = false;
        try {
          ctx.signal.throwIfAborted();
          attempted = true;
          await executeAdminJobOperation(
            ctx,
            {
              kind: "service.build",
              serviceId,
              ...(region ? { regionId: region } : {}),
            },
            "admin-job.service.build",
            { durableIdentity: serviceId },
          );
          completedServiceIds.push(serviceId);
        } catch (error) {
          // continueOnError applies only to settled failures. An unknown child
          // or lost ownership cannot authorize the next mutation in the batch.
          if (
            error instanceof OpsObservationPending ||
            error instanceof JobObservationPending ||
            error instanceof JobOwnershipLost ||
            (error instanceof ApiOpsError &&
              (error.errorClass === "recovery_required" || error.errorClass === "timeout")) ||
            (error instanceof Error && error.name === "AbortError") ||
            ctx.signal.aborted
          ) {
            await checkpointServiceBatch(
              ctx,
              createServiceBatchResult(
                serviceIds,
                completedServiceIds,
                failedServiceIds,
                serviceIds.slice(index + (attempted ? 1 : 0)),
              ),
            );
            throw error;
          }
          failedServiceIds.push(serviceId);
          if (payload.continueOnError !== true)
            await finishServiceBatch(
              ctx,
              createServiceBatchResult(
                serviceIds,
                completedServiceIds,
                failedServiceIds,
                serviceIds.slice(index + 1),
              ),
            );
          await ctx.log(`Build failed for ${serviceId}`, "stderr");
        }
        await checkpointServiceBatch(
          ctx,
          createServiceBatchResult(
            serviceIds,
            completedServiceIds,
            failedServiceIds,
            serviceIds.slice(index + 1),
          ),
        );
        await ctx.setProgress(Math.round(((index + 1) / serviceIds.length) * 100));
      }
      const serviceBatch = await finishServiceBatch(
        ctx,
        createServiceBatchResult(serviceIds, completedServiceIds, failedServiceIds, []),
      );
      return { action, completedServiceIds, failedServiceIds, serviceBatch };
    }
  } else {
    if (serviceIds.length === 0) {
      throw new Error(`Bulk action "${action}" requires one or more services`);
    }
    const completedServiceIds: string[] = [];
    let revisionId =
      action === "start"
        ? (await prepareServiceGeneration(ctx, "bulk-start", { coordinatorMode: "ensure-running" }))
            .revisionId
        : undefined;
    let ordinarySeedPublished = false;
    if (action === "update") {
      const { prepareServiceUpdateBatch } = await import("./service-update-batch");
      revisionId = (await prepareServiceUpdateBatch(ctx)).initialRevisionId;
    }
    const kind = `service.${action}` as
      | "service.start"
      | "service.stop"
      | "service.restart"
      | "service.update";
    // Start and update prepared a revision above; stop and restart never read one.
    const requiredRevision = () => {
      if (revisionId === undefined) throw new Error(`Bulk ${action} has no prepared revision`);
      return revisionId;
    };
    for (const [index, serviceId] of serviceIds.entries()) {
      if (kind === "service.start") {
        await executeAdminJobOperation(
          ctx,
          { kind, serviceId, expectedConfigurationRevisionId: requiredRevision() },
          `admin-job.service.${action}`,
          { durableIdentity: serviceId },
        );
      } else if (kind === "service.update") {
        if (serviceId !== "data-manager" && !ordinarySeedPublished) {
          revisionId = (
            await publishServiceGeneration(ctx, "bulk-update", {
              coordinatorMode: "ensure-running",
              expectedCurrentRevisionId: requiredRevision(),
            })
          ).revisionId;
          ordinarySeedPublished = true;
        }
        const updated =
          serviceId === "data-manager"
            ? await applyCoordinatorService(ctx, index, requiredRevision())
            : await updatePreparedService(
                ctx,
                serviceId,
                requiredRevision(),
                payload.noDeps === true,
              );
        revisionId = updated.revisionId;
      } else
        await executeAdminJobOperation(ctx, { kind, serviceId }, `admin-job.service.${action}`, {
          durableIdentity: serviceId,
        });
      completedServiceIds.push(serviceId);
      // A stop that fails part-way still records which services it stopped,
      // so monitoring counts those as stopped by an administrator.
      if (action === "update" || action === "stop")
        await ctx.checkpoint({
          ...ctx.checkpointResult,
          action,
          completedServiceIds: [...completedServiceIds],
          failedServiceIds: [],
        });
      await ctx.setProgress(Math.round(((index + 1) / serviceIds.length) * 100));
    }
    return { action, completedServiceIds, failedServiceIds: [] };
  }
}
