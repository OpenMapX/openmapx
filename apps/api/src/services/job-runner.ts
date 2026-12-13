import { createHash, randomUUID } from "node:crypto";
import { parseBusyHolder } from "@openmapx/core/api-contracts";
import { itemAt } from "@openmapx/core/item-at";
import { ACTIVE_JOB_STATUSES, type AdminJobType, type JobStatus } from "@openmapx/core/jobs";
import { canonicalJson, hardlinkApplySummarySchema } from "@openmapx/core/ops";
import { and, asc, eq, inArray, not, or, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJobStatusIn } from "../db/admin-job-schema";
import { adminJob } from "../db/schema";
import { processLogger } from "../process-logger";
import { actorUserIdOrNull } from "../utils/actor";
import { sanitizeExtensionOutputString, sanitizeLogMetadata } from "../utils/safe-log-fields";
import {
  ActiveMaintenanceConflict,
  isActiveMaintenanceViolation,
} from "./active-maintenance-conflict";
import { checkpointOwnedAdminJob } from "./admin-job-checkpoint";
import { apiKeyedDigest } from "./admin-job-digest";
import {
  AdminJobFailure,
  ConfigurationPrerequisiteFailure,
  JobObservationPending,
  publicAdminJobResult,
} from "./admin-job-failure";
import {
  cancelAdminJobOperations,
  resumeAdminJobObservation,
  settleRemainingAdminJobOperations,
} from "./admin-job-ops";
import { type OpsProjection, readProjection } from "./admin-job-projection";
import {
  type AdminJobProtocol,
  adminJobObservationDue,
  claimAdminJob,
  hasUnsettledManagedOperation,
  insertOwnedJobLog,
  type JobExecution,
  JobOwnershipLost,
  JobStepAllocationConflict,
  JobStepCapacityExceeded,
  jobCheckpoint,
  jobOwnership,
  mergeJobCheckpoint,
  noUnsettledManagedOperation,
  readAdminJobProtocol,
  readJobExecution,
  renewAdminJobClaim,
  replaceJobCheckpoint,
  settleManagedOperationsProtocol,
  splitJobCheckpoint,
} from "./admin-job-state";
import {
  configurationRejection,
  IntegrationConfigurationConflict,
  restoreConfigurationRejection,
} from "./configuration-ownership-view";
import { normalizeExtensionInstallPayload } from "./extension-install-payload";
import { extensionJobPendingRecovery, isPendingRecoveryRow } from "./extension-rollback-retry";
import { EXTENSION_WORKFLOW_JOB_TYPES, hasRetainedExtensionWorkflow } from "./extension-workflow";
import { IntegrationBindingConflict } from "./integration-application";
import {
  IntegrationBindingNotApplied,
  integrationSettingsJobResult,
  restoreIntegrationSettingsResult,
} from "./integration-settings-result";
import { type JobStatusEvent, jobEventBus, TERMINAL_JOB_STATUSES } from "./job-events";
import { INTERRUPTED_BY_RESTART_ERROR } from "./job-interruption";
import { refuseWhileUpdateOpen } from "./open-update-guard";
import { ApiOpsError, OpsObservationPending } from "./ops-client";
import {
  guardedSystemReleasePayloadSchema,
  systemConvergePayloadSchema,
} from "./platform-configuration-job";
import { retainedMaintenanceJob } from "./retained-maintenance-authorization";
import { type RetainedMaintenanceJobType, retainMaintenanceJob } from "./retained-maintenance-job";
import { hasRetainedReleaseAttempt } from "./system-revert";
import {
  completeTrustedConfigurationApply,
  parseTrustedConfigurationApplyOutcome,
} from "./trusted-config-outcome";

export interface JobContext {
  jobId: string;
  jobType?: AdminJobType;
  execution?: JobExecution;
  observationOnly?: boolean;
  payload: Record<string, unknown>;
  signal: AbortSignal;
  /** `sourceEventId` names the agent event a relayed line came from; it is written once. */
  log(line: string, stream?: "stdout" | "stderr", sourceEventId?: string): Promise<void>;
  setProgress(progress: number): Promise<void>;
  /** Persist restart-safe state before an operation intentionally replaces the API. */
  checkpoint(
    result: Record<string, unknown>,
    progress?: number,
    admissionKey?: string,
    stepAddress?: string,
    operations?: OpsProjection,
  ): Promise<void>;
  /** Last durable checkpoint loaded with the job and updated after each checkpoint. */
  checkpointResult?: Record<string, unknown> | null;
  /** The runner's protocol state, loaded with the job and updated after each checkpoint. */
  protocol?: AdminJobProtocol;
}

// These handlers reserve every operation under the running row lock
// before dispatch. The cancel_pending write fences any later reservation.
function directJobBeforeDispatch(job: typeof adminJob.$inferSelect): boolean {
  // An application settings save and cancellation serialize on this job row.
  // The committed marker prevents cancellation after saving. No host work exists.
  if (readAdminJobProtocol(job.protocol).immediate?.producer === "integration-settings")
    return true;
  const action = (job.payload as { action?: unknown } | null)?.action;
  if (
    !(job.type === "service.batch.run" && (action === "stop" || action === "restart")) &&
    !["service.stop", "service.restart", "service.core.restart", "data.operation.run"].includes(
      job.type,
    )
  )
    return false;
  const checkpoint = jobCheckpoint(job.result, job.protocol);
  const projection = readProjection(job.protocol, checkpoint);
  return (
    Object.keys(projection.operations).length === 0 &&
    Object.keys(projection.steps).length === 0 &&
    checkpoint?._dataExecutions === undefined &&
    checkpoint?._standalone === undefined
  );
}

function cancellationReceiptContext(job: typeof adminJob.$inferSelect): JobContext {
  const context: JobContext = {
    jobId: job.id,
    jobType: job.type,
    execution: readJobExecution(job.protocol),
    checkpointResult: jobCheckpoint(job.result, job.protocol),
    protocol: readAdminJobProtocol(job.protocol),
    payload: {},
    signal: new AbortController().signal,
    log: async () => {},
    setProgress: async () => {},
    checkpoint: async (value, _progress, admissionKey, stepAddress, operations) => {
      const saved = await checkpointOwnedAdminJob(
        job.id,
        context.execution,
        value,
        operations ?? readProjection(context.protocol, context.checkpointResult),
        undefined,
        admissionKey,
        stepAddress,
        context.checkpointResult ?? {},
      );
      context.checkpointResult = saved.result;
      context.protocol = saved.protocol;
    },
  };
  return context;
}
type JobHandler = (ctx: JobContext) => Promise<Record<string, unknown> | undefined>;
function sanitizeExtensionRecord(value: Record<string, unknown>): Record<string, unknown> {
  try {
    const output = value;
    // Host-owned recovery packets are protocol state, not extension output.
    // Redacting their keys or owner IDs would lose the original identity.
    const retained = Object.fromEntries(
      Object.entries(output).filter(([key]) => key.startsWith("_")),
    );
    const ordinaryOutput = Object.fromEntries(
      Object.entries(output).filter(([key]) => !key.startsWith("_")),
    );
    const serialized = JSON.stringify(ordinaryOutput, (_key, child: unknown) =>
      typeof child === "string" ? sanitizeExtensionOutputString(child) : child,
    );
    if (serialized === undefined) return { value: "[redacted]" };
    const sanitized = sanitizeLogMetadata(JSON.parse(serialized) as unknown);
    Object.assign(sanitized, retained);
    return sanitized;
  } catch {
    return { value: "[redacted]" };
  }
}

const IMMEDIATE_CONFIGURATION_JOB_TYPES = [
  "service.apply",
  "configuration.apply",
  "platform.apply",
  "integration.binding.apply",
  "configuration.migration.apply",
  "credential.import",
] as const satisfies readonly AdminJobType[];

export const AGENT_RECOVERABLE_ADMIN_JOB_TYPES = [
  "extension.install",
  "extension.remove",
  "extension.enable",
  "extension.disable",
  "extension.purge",
  "standalone.remove",
  "standalone.preview",
  "standalone.install",
  "backup.operation.run",
  "backup.schedule.run",
  "data.operation.run",
  "service.batch.run",
  "service.start",
  "service.stop",
  "service.restart",
  "service.core.restart",
  ...IMMEDIATE_CONFIGURATION_JOB_TYPES,
  "compose.render",
  "compose.start",
  "system.update",
  "system.converge",
  "system.revert",
  "service.image.pull",
  "backup.prune",
  "artifact.validate",
  "artifact.import",
  "artifact.export",
] as const satisfies readonly AdminJobType[];

/** Administrative job types that are redone rather than parked for observation after an interruption. */
export const RESTART_FAILS_ADMIN_JOB_TYPES = [
  "integration.reload",
  "system.diagnostics.collect",
  "backup.copy.run",
  "backup.verify.run",
] as const satisfies readonly AdminJobType[];

export { INTERRUPTED_BY_RESTART_ERROR };

function interruptionFields(finishedAt: Date) {
  return {
    status: "failed" as const,
    error: INTERRUPTED_BY_RESTART_ERROR,
    finishedAt,
    result: sql`coalesce(${adminJob.result}, '{}'::jsonb) - 'observation'`,
    protocol: settleManagedOperationsProtocol(),
  };
}

function interruptibleJobs() {
  return and(
    adminJobStatusIn(adminJob.status, ["running", "cancel_pending"]),
    inArray(adminJob.type, [...RESTART_FAILS_ADMIN_JOB_TYPES]),
  );
}

/**
 * A backup delete recovered after a restart without a recorded agent
 * operation: it was cut in its target step, or before it asked the agent for
 * anything. No agent effect has started and deleting the target's copy again
 * is harmless, so it ends as interrupted instead of waiting for recovery,
 * which would hold back scheduled backups and updates.
 */
function restartCutBackupDelete(type: string, payload: unknown, ctx: JobContext): boolean {
  return (
    type === "backup.operation.run" &&
    (payload as { operation?: unknown } | null)?.operation === "delete" &&
    Object.keys(readProjection(ctx.protocol, ctx.checkpointResult).operations).length === 0
  );
}

/** Routing only, never admission authority. The selected fixed producer must
 * still authenticate the original private packet, owned row/nonce, source and
 * every retained attempt before it can deliver an original continuation. */
function hasRetainedImmediateConfiguration(job: {
  type: string;
  payload: unknown;
  protocol: unknown;
}): boolean {
  const immediate = readAdminJobProtocol(job.protocol).immediate,
    payload = job.payload as Record<string, unknown> | null;
  return (
    IMMEDIATE_CONFIGURATION_JOB_TYPES.some((type) => type === job.type) &&
    typeof immediate?.actorId === "string" &&
    typeof immediate.intentDigest === "string" &&
    /^[a-f0-9]{64}$/.test(immediate.intentDigest) &&
    typeof payload?.operationKey === "string" &&
    /^opk1_[A-Za-z0-9_-]{16,64}$/.test(payload.operationKey)
  );
}
/** Routing only: a queued job that carries a configuration candidate, a
 * service batch, a release or a converge runs its handler again on reclaim. Every step it
 * takes is keyed by the job, so a step already sent to the agent returns its
 * original operation, and its candidate continues from the recorded phase. */
function hasRetainedQueuedCoordinator(job: {
  type: string;
  payload: unknown;
  result: unknown;
  protocol: unknown;
}) {
  const payload = job.payload as Record<string, unknown> | null;
  if (!payload) return false;
  const batch = (job.result as Record<string, unknown> | null)?._serviceUpdateBatch;
  if (job.type === "service.batch.run" && payload.action === "update" && batch) return true;
  if (job.type === "system.update")
    return guardedSystemReleasePayloadSchema.safeParse(payload).success;
  if (job.type === "system.converge") return systemConvergePayloadSchema.safeParse(payload).success;
  return readAdminJobProtocol(job.protocol).candidate !== undefined;
}

export class RetainedJobConflict extends Error {}
/** Routing only: the handler checks the original request and its checkpoint before continuing. */
function hasRetainedStandalone(job: { type: string; result: unknown }) {
  const value = job.result as {
    _standalone?: { body?: unknown };
    _standaloneSettled?: unknown;
  } | null;
  return (
    ["standalone.install", "standalone.remove"].includes(job.type) &&
    value?._standaloneSettled !== true &&
    typeof value?._standalone?.body === "string"
  );
}
class JobPersistenceUnavailable extends Error {}

/** Rejoin original extension receipts only; a nested service completion is not
 * evidence that the extension's bookkeeping and transaction settlement finished. */
async function observeExtensionJob(ctx: JobContext): Promise<Record<string, unknown> | undefined> {
  try {
    const result = await resumeAdminJobObservation(ctx);
    const settled = ctx.checkpointResult?._settled as { status?: unknown } | undefined;
    if (settled?.status === "succeeded") return result;
  } catch (error) {
    if (!(error instanceof AdminJobFailure)) throw error;
  }
  throw new JobObservationPending("recovery_required");
}

const PUMP_RETRY_BASE_MS = 1_000;
const PUMP_RETRY_MAX_MS = 30_000;

export const UNMETERED_ADMIN_JOB_TYPES = [
  "system.diagnostics.collect",
] as const satisfies readonly AdminJobType[];

class AdminJobRunner {
  private readonly handlers = new Map<AdminJobType, JobHandler>();
  private readonly active = new Map<string, AbortController>();
  private readonly unmeteredActive = new Map<string, AbortController>();
  private readonly activeRuns = new Map<string, Promise<void>>();
  readonly maxConcurrent = 2;

  register(type: AdminJobType, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  /**
   * Queues a job. Given a caller's transaction, the row is written in it and
   * no pump is scheduled: a pump before the commit would not see the row, so
   * the caller calls `wake()` once its transaction has committed. Without one,
   * a host change an actor asks for is refused while an update is open
   * (`refuseWhileUpdateOpen`); a caller with a transaction checks before it
   * opens it, since the check asks the operations agent.
   */
  async enqueue(
    type: AdminJobType,
    payload: Record<string, unknown>,
    createdBy?: string | null,
    transaction?: Pick<typeof db, "insert">,
    protocol?: AdminJobProtocol,
  ): Promise<string> {
    if (!transaction) await refuseWhileUpdateOpen(type, payload, createdBy ?? null);
    const request = protocol?.updateRequest;
    if (!transaction && type === "system.update" && request) {
      const { findSystemUpdateRequest } = await import("./system-update-request");
      const id = await db.transaction(async (tx) => {
        const key = JSON.stringify(["system.update", request.actorId, request.key]);
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
        // The route replays the winner after a conflict, without a second audit entry.
        if (await findSystemUpdateRequest(request, tx)) throw new ActiveMaintenanceConflict();
        return this.enqueue(type, payload, createdBy, tx, protocol);
      });
      this.schedulePump();
      return id;
    }
    const durablePayload =
      type === "extension.install" ? normalizeExtensionInstallPayload(payload) : payload;
    let created: { id: string } | undefined;
    try {
      [created] = await (transaction ?? db)
        .insert(adminJob)
        .values({
          type,
          status: "queued",
          payload: durablePayload,
          createdByUserId: actorUserIdOrNull(createdBy),
          ...(protocol ? { protocol: protocol as Record<string, unknown> } : {}),
        })
        .returning({ id: adminJob.id });
    } catch (error) {
      if (isActiveMaintenanceViolation(error)) throw new ActiveMaintenanceConflict();
      throw error;
    }
    if (!created) throw new JobPersistenceUnavailable("Administrative job unavailable");
    if (!transaction) this.schedulePump();
    return created.id;
  }

  /** As `enqueue`: given a caller's transaction, the caller calls `wake()` after its commit. */
  async enqueueMaintenance(
    type: RetainedMaintenanceJobType,
    payload: Record<string, unknown>,
    actorId: string,
    key: string,
    intent?: Record<string, unknown>,
    transaction?: Parameters<typeof retainMaintenanceJob>[5],
  ): Promise<string> {
    const id = await retainMaintenanceJob(type, payload, actorId, key, intent, transaction);
    if (!transaction) this.schedulePump();
    return id;
  }

  /** Looks for queued work now, for jobs a caller's transaction has just committed. */
  wake(): void {
    this.schedulePump();
  }

  /** Two fixed standalone producers share actor/key serialization and immutable request identity. */
  async enqueueStandalone(
    type: "standalone.preview" | "standalone.install" | "standalone.remove",
    payload: Record<string, unknown>,
    actorId: string,
    key: string,
  ): Promise<{ jobId: string; operationId: string }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/.test(key))
      throw new RetainedJobConflict("Invalid mutation key");
    const digest = createHash("sha256")
      .update("openmapx-standalone-request-v1\0")
      .update(canonicalJson({ type, payload, actorId }))
      .digest("hex");
    const accepted = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${"standalone:" + actorId + ":" + key},0))`,
      );
      const rows = await tx
        .select()
        .from(adminJob)
        .where(
          and(
            sql`${adminJob.payload}->>'_standaloneActor' = ${actorId}`,
            sql`${adminJob.payload}->>'_standaloneKey' = ${key}`,
          ),
        )
        .limit(2);
      if (rows.length) {
        const old = itemAt(rows, 0),
          retained = old.payload as Record<string, unknown>;
        if (
          rows.length !== 1 ||
          old.type !== type ||
          retained._requestDigest !== digest ||
          typeof retained.operationId !== "string"
        )
          throw new RetainedJobConflict("Mutation key belongs to a different standalone request");
        return { jobId: old.id, operationId: retained.operationId };
      }
      const operationId = randomUUID();
      const [created] = await tx
        .insert(adminJob)
        .values({
          type,
          status: "queued",
          createdByUserId: actorUserIdOrNull(actorId),
          payload: {
            ...payload,
            ownerId: actorId,
            operationId,
            _standaloneActor: actorId,
            _standaloneKey: key,
            _requestDigest: digest,
          },
        })
        .returning({ id: adminJob.id });
      if (!created) throw new JobPersistenceUnavailable("Administrative job unavailable");
      return { jobId: created.id, operationId };
    });
    this.schedulePump();
    return accepted;
  }

  private async immediate<T>(
    options: {
      type:
        | "configuration.apply"
        | "platform.apply"
        | "service.apply"
        | "compose.start"
        | "integration.binding.apply"
        | "configuration.migration.preview"
        | "configuration.migration.apply"
        | "credential.import";
      actorId?: string;
      operationKey: string;
      intent: unknown;
      signal?: AbortSignal;
      accepted?: (jobId: string) => void;
      /** An application-only producer that resumes without a host candidate. */
      producer?: "integration-settings";
    },
    run: (
      ctx: JobContext,
    ) => Promise<{ value: T; result: Record<string, unknown>; failed?: boolean }>,
    restore: (result: Record<string, unknown>, jobId: string) => T,
  ): Promise<T> {
    const intentDigest = apiKeyedDigest("immediate-configuration-intent", options.intent);
    const actorId = options.actorId ?? "internal";
    const find = (connection: Pick<typeof db, "select">) =>
      connection
        .select()
        .from(adminJob)
        .where(
          and(
            sql`${adminJob.payload}->>'operationKey' = ${options.operationKey}`,
            sql`${adminJob.protocol}->'immediate'->>'actorId' = ${actorId}`,
          ),
        )
        .limit(2);
    const prior = await find(db);
    // A new host change waits for an open update; a retained request is observed as it is.
    if (!prior.length) await refuseWhileUpdateOpen(options.type, {}, options.actorId ?? null);
    const retained = prior.length
      ? prior
      : await db.transaction(async (tx) => {
          const [lock] = await tx.execute<{ held: boolean }>(
            sql`SELECT pg_try_advisory_xact_lock(${0x4f4d58},1) AS held`,
          );
          if (lock?.held !== true) throw new JobObservationPending("recovery_required");
          const current = await find(tx);
          if (current.length) return current;
          const execution = { owner: randomUUID(), version: 1 };
          const [created] = await tx
            .insert(adminJob)
            .values({
              type: options.type,
              status: "running",
              startedAt: new Date(),
              payload: { operationKey: options.operationKey },
              createdByUserId: actorUserIdOrNull(options.actorId),
              protocol: {
                execution,
                observationLeaseUntil: new Date(Date.now() + 60000).toISOString(),
                immediate: {
                  actorId,
                  intentDigest,
                  ...(options.producer ? { producer: options.producer } : {}),
                },
              },
            })
            .returning();
          if (!created)
            throw new JobPersistenceUnavailable("Immediate administrative job unavailable");
          return [{ ...created, _fresh: true }];
        });
    if (retained.length !== 1) throw new JobObservationPending("recovery_required");
    let job = itemAt(retained, 0),
      checkpoint = jobCheckpoint(job.result, job.protocol) ?? {},
      recovering = false;
    if (
      job.type !== options.type ||
      readAdminJobProtocol(job.protocol).immediate?.intentDigest !== intentDigest
    )
      throw new AdminJobFailure("Retained configuration intent conflicts", {
        errorCode: "CONFLICT",
      });
    options.accepted?.(job.id);
    const cancelledSettings = () =>
      restore({ integrationSettings: { outcome: "not_applied" } }, job.id);
    if (!(job as { _fresh?: boolean })._fresh) {
      if (options.producer === "integration-settings" && job.status === "cancelled")
        return cancelledSettings();
      if (job.status === "succeeded" || job.status === "failed") {
        if (checkpoint._configurationRejection)
          throw restoreConfigurationRejection(checkpoint._configurationRejection);
        return restore(checkpoint, job.id);
      }
      if (
        !["running", "cancel_pending"].includes(job.status) ||
        !IMMEDIATE_CONFIGURATION_JOB_TYPES.some((type) => type === options.type)
      )
        throw new JobObservationPending("recovery_required");
      const claimed = await claimAdminJob(job, {}, true);
      if (!claimed) throw new JobObservationPending("recovery_required");
      job = claimed;
      checkpoint = jobCheckpoint(claimed.result, claimed.protocol) ?? {};
      recovering = true;
    }
    const execution = readJobExecution(job.protocol);
    // Every immediate job is created with an execution; a row without one needs recovery.
    if (!execution) throw new JobObservationPending("recovery_required");
    const controller = new AbortController(),
      signal = options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;
    this.active.set(job.id, controller);
    let value: T | undefined, failure: unknown;
    const heartbeat = setInterval(() => {
      void renewAdminJobClaim(job.id, execution).catch((error) => controller.abort(error));
    }, 10000);
    heartbeat.unref();
    try {
      await this.executeJob(
        job.id,
        options.type,
        { operationKey: options.operationKey },
        checkpoint,
        job.protocol,
        signal,
        false,
        async (ctx) => {
          if (recovering) {
            return this.resumeImmediateConfiguration(ctx);
          }
          try {
            const result = await run(ctx);
            value = result.value;
            if (result.failed)
              throw new AdminJobFailure("Administrative effect failed", result.result);
            return result.result;
          } catch (error) {
            failure = error;
            const rejection = configurationRejection(error);
            if (rejection)
              await ctx.checkpoint({ ...ctx.checkpointResult, _configurationRejection: rejection });
            throw error;
          }
        },
      );
      const [settled] = await db.select().from(adminJob).where(eq(adminJob.id, job.id));
      if (options.producer === "integration-settings" && settled?.status === "cancelled")
        return cancelledSettings();
      if (!settled || (settled.status !== "succeeded" && settled.status !== "failed"))
        throw new JobObservationPending("recovery_required");
      if (failure && !(value !== undefined && failure instanceof AdminJobFailure)) throw failure;
      return value ?? restore((settled.result ?? {}) as Record<string, unknown>, job.id);
    } finally {
      clearInterval(heartbeat);
      this.active.delete(job.id);
      this.schedulePump();
    }
  }

  /** The same fixed original producer serves a repeated request and startup
   * reconciliation. No registered callback, new intent or latest desired state
   * is used; all authority is reconstructed by its nominal private reader. */
  private async resumeImmediateConfiguration(ctx: JobContext): Promise<Record<string, unknown>> {
    const immediate = readAdminJobProtocol(ctx.protocol).immediate;
    if (
      !immediate ||
      !hasRetainedImmediateConfiguration({
        type: ctx.jobType ?? "",
        payload: ctx.payload,
        protocol: ctx.protocol,
      })
    )
      throw new JobObservationPending("recovery_required");
    if (immediate.producer === "integration-settings")
      return (await import("./integration-settings-application")).resumeIntegrationSettingsChange(
        ctx,
        { actorId: immediate.actorId, operationKey: ctx.payload.operationKey as string },
      );
    const actorId = immediate.actorId,
      operationKey = ctx.payload.operationKey as string,
      { withAdministrativeConfigurationJob, withAdministrativeConfigurationWriter } = await import(
        "./administrative-configuration-writer"
      ),
      { resumeConfigurationCandidate, retainedConfigurationIntegrationIds } = await import(
        "./prospective-configuration"
      ),
      integrationIds = await retainedConfigurationIntegrationIds(ctx, operationKey),
      originalResult = await withAdministrativeConfigurationJob(ctx, () =>
        withAdministrativeConfigurationWriter(
          { actorId, operationKey, integrationIds, signal: ctx.signal },
          () => resumeConfigurationCandidate(),
        ),
      ),
      result = await (
        await import("./transit-credential-recovery")
      ).recoveredTransitCredentialResult(ctx, originalResult);
    const [canceled] = await db
      .select()
      .from(adminJob)
      .where(jobOwnership(ctx.jobId, ctx.execution, ["cancelled"]));
    if (canceled) {
      // The producer already recorded its own cancelled completion under this
      // nonce. Observe it; generic settlement must not overwrite it with
      // success or failure.
      this.announce(ctx.jobId, "cancelled", {
        result: canceled.result as Record<string, unknown> | null,
        finishedAt: canceled.finishedAt?.toISOString(),
      });
      throw new JobOwnershipLost();
    }
    if (
      !completeTrustedConfigurationApply(
        parseTrustedConfigurationApplyOutcome(result.configuration),
      )
    )
      throw new AdminJobFailure("Original configuration did not apply", result);
    return result;
  }

  runImmediateConfigurationMigrationPreview(input: {
    actorId: string;
    operationKey: string;
    document: import("../../../../packages/core/src/api/contracts/integration-admin/configuration-migration").ConfigurationMigrationDocument;
  }) {
    return this.immediate(
      {
        type: "configuration.migration.preview",
        actorId: input.actorId,
        operationKey: input.operationKey,
        intent: input.document,
      },
      async (ctx) => {
        const value = await (
          await import("./configuration-migration/apply")
        ).runConfigurationMigrationPreview(ctx, input);
        return { value, result: { ...ctx.checkpointResult, migrationPreview: value } };
      },
      (result) => {
        return result.migrationPreview as import("../../../../packages/core/src/api/contracts/integration-admin/configuration-migration").ConfigurationMigrationPreview;
      },
    );
  }
  runImmediateConfigurationMigration(
    input: import("./configuration-migration/apply").MigrationApplicationInput,
  ) {
    return this.immediate(
      {
        type: input.kind === "credentials" ? "credential.import" : "configuration.migration.apply",
        actorId: input.actorId,
        operationKey: input.operationKey,
        intent: {
          previewId: input.previewId,
          fingerprint: input.fingerprint,
          kind: input.kind,
          expectedCurrentRevisionId: input.expectedCurrentRevisionId ?? null,
          platformConfirmations: input.platformAuthorization?.confirmations ?? null,
        },
      },
      (ctx) =>
        import("./configuration-migration/apply").then((m) =>
          m.runConfigurationMigration(ctx, input),
        ),
      (result) => {
        if (result.migration)
          return result.migration as import("./configuration-migration/apply").MigrationResult;
        throw new JobObservationPending("recovery_required");
      },
    );
  }

  /** Desired values remain transient or in the guarded private candidate, never job payload/result. */
  applyImmediateConfiguration(
    options: import("./trusted-config-operations").ApplyTrustedConfigurationOptions,
  ) {
    return this.immediate(
      {
        type: options.followUp === "service-apply" ? "service.apply" : "configuration.apply",
        actorId: options.actorId,
        operationKey: options.operationKey,
        signal: options.signal,
        intent: {
          kind: options.kind,
          serviceId: options.serviceId,
          selectedRoots: options.selectedRoots,
          overlay: options.overlay,
          coordinatorMode: options.coordinatorMode,
          followUp: options.followUp,
          ...(options.expectedCurrentRevisionId !== undefined
            ? { expectedCurrentRevisionId: options.expectedCurrentRevisionId }
            : {}),
        },
      },
      async (ctx) => {
        const { applyTrustedConfigurationWithEvidence } = await import(
          "./trusted-configuration-producer"
        );
        const value = await applyTrustedConfigurationWithEvidence({
          ...options,
          ctx,
          signal: ctx.signal,
        });
        return {
          value: { ...value, jobId: ctx.jobId },
          result: { configuration: value.outcome },
          failed: value.outcome.outcome !== "committed" || value.outcome.followUp !== "complete",
        };
      },
      (result, jobId) => {
        if (result.errorCode === "CONFIGURATION_PREREQUISITE")
          throw new ConfigurationPrerequisiteFailure();
        let outcome = parseTrustedConfigurationApplyOutcome(result.configuration);
        if (options.followUp && outcome.outcome === "committed") {
          const retained = result.serviceCredential as
            | { serviceId?: string; revisionId?: string; followUp?: string }
            | undefined;
          if (
            !retained ||
            retained.serviceId !== options.serviceId ||
            retained.revisionId !== outcome.revisionId ||
            !["complete", "failed"].includes(retained.followUp ?? "")
          )
            throw new JobObservationPending("recovery_required");
          if (retained.followUp === "failed") outcome = { ...outcome, followUp: "failed" };
        }
        return { outcome, jobId };
      },
    );
  }

  startImmediateCompose(options: { actorId: string; operationKey: string; signal?: AbortSignal }) {
    return this.immediate(
      {
        ...options,
        type: "compose.start",
        intent: { action: "compose.start", coordinatorMode: "ensure-running" },
      },
      async (ctx) => {
        const { prepareServiceGeneration } = await import("./service-preparation");
        const { executeAdminJobOperation } = await import("./admin-job-ops");
        const prepared = await prepareServiceGeneration(ctx, "compose-start", {
          coordinatorMode: "ensure-running",
        });
        let ok = true;
        try {
          await executeAdminJobOperation(
            ctx,
            { kind: "stack.start", expectedConfigurationRevisionId: prepared.revisionId },
            "admin-job.compose.start",
          );
        } catch (error) {
          if (error instanceof JobObservationPending || error instanceof OpsObservationPending)
            throw error;
          ok = false;
        }
        const value = { ok, stdout: "", hardlinks: prepared.hardlinks };
        return { value, result: { compose: value }, failed: !ok };
      },
      (result) => {
        const value = result.compose as
          | { ok?: boolean; stdout?: string; hardlinks?: unknown }
          | undefined;
        if (typeof value?.ok !== "boolean" || typeof value.stdout !== "string")
          throw new JobObservationPending("recovery_required");
        return {
          ok: value.ok,
          stdout: value.stdout,
          hardlinks: hardlinkApplySummarySchema.parse(value.hardlinks),
        };
      },
    );
  }

  /** The response observes durable admission only; disconnecting HTTP cannot
   * cancel the original mutation or expose its purpose-proof material. */
  startPlatformConfiguration(
    options: import("./platform-configuration-application").PlatformConfigurationApplicationInput,
  ) {
    const accepted = Promise.withResolvers<{ ok: true; jobId: string }>();
    void this.immediate(
      {
        type: "platform.apply",
        actorId: options.actorId,
        operationKey: options.operationKey,
        intent: {
          purpose: "platform",
          previewFingerprint: options.previewFingerprint,
          expectedCurrentRevisionId: options.expectedCurrentRevisionId,
          confirmations: options.confirmations,
        },
        accepted: (jobId) => accepted.resolve({ ok: true, jobId }),
      },
      async (ctx) => {
        const { runPlatformConfigurationChange } = await import(
          "./platform-configuration-application"
        );
        const value = await runPlatformConfigurationChange(ctx, options);
        return {
          value,
          result: { configuration: value.application },
          failed: !completeTrustedConfigurationApply(value.application),
        };
      },
      (result) => ({ application: parseTrustedConfigurationApplyOutcome(result.configuration) }),
    ).catch(accepted.reject);
    return accepted.promise;
  }

  /** Application-only: the database and the integration generation, never the host. */
  applyImmediateIntegrationSettings(
    intent: import("./integration-settings-application").IntegrationSettingsIntent,
  ) {
    // A replay can arrive over a different connection. Only the mutation identifies it.
    const { operationKey, request: _request, ...requested } = intent;
    return this.immediate(
      {
        type: "configuration.apply",
        actorId: intent.actorId,
        operationKey,
        producer: "integration-settings",
        intent: requested,
      },
      async (ctx) => {
        const { runIntegrationSettingsChange } = await import("./integration-settings-application");
        const value = await runIntegrationSettingsChange(ctx, intent);
        return {
          value,
          result: integrationSettingsJobResult(intent.kind, value),
          failed: value.outcome !== "applied" || value.application.runtime === "failed",
        };
      },
      (result) => {
        if (result.errorCode === "CONFIGURATION_VERSION_CONFLICT")
          throw new IntegrationConfigurationConflict();
        return restoreIntegrationSettingsResult(result);
      },
    );
  }

  applyImmediateTransitCredentials(options: {
    actorId: string;
    previewId: string;
    intentFingerprint: string;
    operationKey: string;
    signal?: AbortSignal;
  }) {
    return this.immediate(
      {
        ...options,
        type: "configuration.apply",
        intent: {
          purpose: "transit-credentials",
          previewId: options.previewId,
          intentFingerprint: options.intentFingerprint,
        },
      },
      async (ctx) => {
        const { runTransitCredentialChange } = await import("./transit-credential-application");
        const value = await runTransitCredentialChange(ctx, options);
        return {
          value,
          result: { configuration: value.configuration, transitCredentials: value },
          failed: !completeTrustedConfigurationApply(value.configuration),
        };
      },
      (result) => {
        const value = result.transitCredentials as
          | { credentialsRevision?: unknown; configuration?: unknown }
          | undefined;
        if (
          !value ||
          typeof value.credentialsRevision !== "string" ||
          !/^[a-f0-9]{64}$/.test(value.credentialsRevision)
        )
          throw new JobObservationPending("recovery_required");
        return {
          credentialsRevision: value.credentialsRevision,
          configuration: parseTrustedConfigurationApplyOutcome(value.configuration),
        };
      },
    );
  }

  /** Application-only like the other integration settings: the database and the
   * integration generation, never the host. A binding that saved nothing is refused. */
  async applyImmediateIntegrationBinding(options: {
    input: import("./integration-application").IntegrationBindingInput;
    actorId: string;
    operationKey: string;
    request: import("fastify").FastifyRequest;
  }) {
    const { input, actorId, operationKey, request } = options;
    const result = await this.immediate(
      {
        type: "integration.binding.apply",
        actorId,
        operationKey,
        producer: "integration-settings",
        intent: input,
      },
      async (ctx) => {
        const { runIntegrationSettingsChange } = await import("./integration-settings-application");
        const { integrationId, ...change } = input;
        try {
          const value = await runIntegrationSettingsChange(ctx, {
            kind: "binding",
            integrationId,
            ...change,
            actorId,
            operationKey,
            request,
          });
          return {
            value,
            result: integrationSettingsJobResult("binding", value),
            failed: value.outcome !== "applied" || value.application.runtime === "failed",
          };
        } catch (error) {
          if (error instanceof IntegrationBindingConflict)
            await ctx.checkpoint({
              ...ctx.checkpointResult,
              integrationBindingConflict: error.code,
            });
          throw error;
        }
      },
      (result) => {
        if (typeof result.integrationBindingConflict === "string")
          throw new IntegrationBindingConflict(result.integrationBindingConflict);
        return restoreIntegrationSettingsResult(result);
      },
    );
    if (result.outcome === "not_applied") throw new IntegrationBindingNotApplied();
    return result.application;
  }

  /** Publish a status transition so live viewers see it without polling. */
  private announce(
    jobId: string,
    status: JobStatus,
    patch: Omit<JobStatusEvent, "type" | "status"> = {},
  ): void {
    jobEventBus.publish(jobId, { type: "status", status, ...patch });
    if (TERMINAL_JOB_STATUSES.has(status)) jobEventBus.markTerminal(jobId);
  }

  async cancel(jobId: string): Promise<boolean> {
    return (await this.requestCancellation(jobId)) === true;
  }

  async requestCancellation(jobId: string): Promise<boolean | "pending" | "running-reload"> {
    const canceledAt = new Date();
    const queued = await db
      .update(adminJob)
      .set({ status: "cancelled", finishedAt: canceledAt })
      .where(
        and(eq(adminJob.id, jobId), eq(adminJob.status, "queued"), noUnsettledManagedOperation()),
      )
      .returning({ id: adminJob.id });
    if (queued.length > 0) {
      this.announce(jobId, "cancelled", { finishedAt: canceledAt.toISOString() });
      return true;
    }

    // The settings transaction locks this job until the audit, saved rows and
    // committed marker are durable. A later cancel cannot undo that change.
    const committedSettings = sql`${adminJob.protocol} #>> '{handler,_integrationSettings,phase}' IS NOT DISTINCT FROM 'committed'`;
    const [job] = await db
      .update(adminJob)
      .set({
        status: "cancel_pending",
        protocol: sql`${adminJob.protocol} || jsonb_build_object('cancelRequestedAt', coalesce(${adminJob.protocol}->>'cancelRequestedAt', ${new Date().toISOString()}::text))`,
      })
      .where(
        and(
          eq(adminJob.id, jobId),
          inArray(adminJob.status, ["running", "cancel_pending"]),
          not(eq(adminJob.type, "integration.reload")),
          not(committedSettings),
          // Its unfinished rollback holds changes only it can settle.
          not(extensionJobPendingRecovery()),
        ),
      )
      .returning();
    if (!job) {
      const [reload] = await db
        .select({ id: adminJob.id })
        .from(adminJob)
        .where(
          and(
            eq(adminJob.id, jobId),
            or(eq(adminJob.type, "integration.reload"), committedSettings),
            inArray(adminJob.status, ["running", "cancel_pending"]),
          ),
        )
        .limit(1);
      return reload ? "running-reload" : false;
    }
    this.announce(jobId, "cancel_pending");
    const activeRun = this.activeRuns.get(jobId);
    // Stops only this observer/forward handler. Backend containment is independently verified.
    (this.active.get(jobId) ?? this.unmeteredActive.get(jobId))?.abort();
    let outcome: Awaited<ReturnType<typeof cancelAdminJobOperations>> = "pending";
    const context = cancellationReceiptContext(job);
    try {
      // A helper the agent's apply left running is stopped before this returns.
      const { abandonAppliedConfigurationMaintenance } = await import(
        "./prospective-configuration"
      );
      await abandonAppliedConfigurationMaintenance(context);
    } catch {
      /* The job's next run sends the same abandonment. */
    }
    try {
      outcome = directJobBeforeDispatch(job)
        ? "canceled"
        : await cancelAdminJobOperations(context.checkpointResult, context.protocol, undefined, {
            context,
            jobId,
            onEvidence: async (evidence) => {
              await db
                .update(adminJob)
                .set(mergeJobCheckpoint(evidence))
                .where(jobOwnership(jobId, readJobExecution(job.protocol), ["cancel_pending"]));
            },
          });
    } catch {
      /* Retain intent. */
    }
    const alreadyEndedRestartFail = async (): Promise<boolean> => {
      if (!(RESTART_FAILS_ADMIN_JOB_TYPES as readonly string[]).includes(job.type)) return false;
      const readCurrent = async () => {
        const [current] = await db
          .select({ status: adminJob.status, type: adminJob.type })
          .from(adminJob)
          .where(eq(adminJob.id, jobId))
          .limit(1);
        return (
          current !== undefined &&
          TERMINAL_JOB_STATUSES.has(current.status) &&
          (RESTART_FAILS_ADMIN_JOB_TYPES as readonly string[]).includes(current.type)
        );
      };
      if (await readCurrent()) return true;
      if (activeRun && this.activeRuns.get(jobId) === activeRun) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          activeRun,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1_000);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
        return readCurrent();
      }
      return false;
    };
    if (outcome !== "canceled") return (await alreadyEndedRestartFail()) || "pending";
    const finishedAt = new Date();
    const rows = await db
      .update(adminJob)
      .set({
        status: "cancelled",
        finishedAt,
        result: sql`coalesce(${adminJob.result}, '{}'::jsonb) - 'observation'`,
      })
      .where(
        and(
          jobOwnership(jobId, readJobExecution(job.protocol), ["cancel_pending"]),
          noUnsettledManagedOperation(),
        ),
      )
      .returning({ id: adminJob.id, result: adminJob.result });
    if (rows.length === 0) return (await alreadyEndedRestartFail()) || "pending";
    this.announce(jobId, "cancelled", {
      finishedAt: finishedAt.toISOString(),
      result: rows[0]?.result as Record<string, unknown> | null,
    });
    return true;
  }

  async findActive(type: AdminJobType): Promise<{ id: string; status: string } | null> {
    const [job] = await db
      .select({ id: adminJob.id, status: adminJob.status })
      .from(adminJob)
      .where(and(eq(adminJob.type, type), adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES)))
      .orderBy(asc(adminJob.createdAt))
      .limit(1);
    return job ?? null;
  }

  /**
   * Settles the jobs an earlier API process left running, once this one
   * listens: a job that is redone fails plainly, an agent-backed job (an
   * update among them) is marked for observation through the agent, and any
   * other job keeps its evidence for operator recovery. No handler is replayed.
   */
  async initialize(): Promise<void> {
    // Interrupted jobs that are redone fail plainly instead of being parked for observation.
    await db.update(adminJob).set(interruptionFields(new Date())).where(interruptibleJobs());

    // Startup marks interrupted observers due; no handler is requeued/replayed.
    await db
      .update(adminJob)
      .set({
        result: sql`coalesce(${adminJob.result}, '{}'::jsonb) || jsonb_build_object('observation', jsonb_build_object('state', 'unknown', 'reason', 'transport', 'nextCheckAt', ${new Date().toISOString()}::text))`,
      })
      .where(
        and(
          adminJobStatusIn(adminJob.status, ["running", "cancel_pending"]),
          inArray(adminJob.type, [...AGENT_RECOVERABLE_ADMIN_JOB_TYPES]),
        ),
      );

    // Unknown handlers are never replayed. Interruption alone proves neither
    // failure nor containment, so retain their evidence for operator recovery.
    await db
      .update(adminJob)
      .set({
        result: sql`coalesce(${adminJob.result}, '{}'::jsonb) || jsonb_build_object('observation', jsonb_build_object('state', 'unknown', 'reason', 'recovery_required', 'nextCheckAt', ${new Date().toISOString()}::text))`,
      })
      .where(
        and(
          adminJobStatusIn(adminJob.status, ["running", "cancel_pending"]),
          sql`${adminJob.result}->'observation' IS NULL`,
        ),
      );
    this.pumpStopped = false;
    void this.pump();
  }

  private pumping = false;
  private pumpAgain = false;
  private pumpTimer: ReturnType<typeof setTimeout> | undefined;
  private pumpDueAt = 0;
  private pumpFailures = 0;
  private pumpStopped = false;

  /**
   * Keeps at most one pump pending. An earlier request replaces a later one so
   * new work is not held behind a failure backoff; a later request is ignored.
   */
  private schedulePump(delayMs = 0): void {
    if (this.pumpStopped) return;
    const dueAt = Date.now() + delayMs;
    if (this.pumpTimer) {
      if (this.pumpDueAt <= dueAt) return;
      clearTimeout(this.pumpTimer);
    }
    this.pumpDueAt = dueAt;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = undefined;
      void this.pump();
    }, delayMs);
    this.pumpTimer.unref?.();
  }

  /** Cancels any pending pump and refuses new ones until the runner is initialized again. */
  stopPumping(): void {
    this.pumpStopped = true;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = undefined;
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        for (const type of UNMETERED_ADMIN_JOB_TYPES) {
          if (this.pumpStopped || this.unmeteredActive.size > 0) break;
          const [running] = await db
            .select()
            .from(adminJob)
            .where(
              and(
                eq(adminJob.type, type),
                adminJobStatusIn(adminJob.status, ["running", "cancel_pending"]),
              ),
            )
            .orderBy(asc(adminJob.createdAt))
            .limit(1);
          if (running) continue;
          const [candidate] = await db
            .select()
            .from(adminJob)
            .where(and(eq(adminJob.type, type), adminJobStatusIn(adminJob.status, ["queued"])))
            .orderBy(asc(adminJob.createdAt))
            .limit(1);
          if (!candidate) continue;
          const job = await claimAdminJob(candidate, { status: "running", startedAt: new Date() });
          if (job) void this.launchJob(job);
        }
        while (!this.pumpStopped && this.active.size < this.maxConcurrent) {
          const [candidate] = await db
            .select()
            .from(adminJob)
            .where(
              and(
                adminJobStatusIn(adminJob.status, ["queued"]),
                not(inArray(adminJob.type, [...UNMETERED_ADMIN_JOB_TYPES])),
              ),
            )
            .orderBy(asc(adminJob.createdAt))
            .limit(1);
          if (!candidate) break;
          const job = await claimAdminJob(candidate, { status: "running", startedAt: new Date() });
          if (!job) continue;
          void this.launchJob(job);
        }
      } while (this.pumpAgain && !this.pumpStopped);
      this.pumpFailures = 0;
    } catch (error) {
      this.pumpFailures += 1;
      const delayMs = Math.min(
        PUMP_RETRY_BASE_MS * 2 ** (this.pumpFailures - 1),
        PUMP_RETRY_MAX_MS,
      );
      processLogger.error(
        { component: "job-runner", err: error, retryInMs: delayMs },
        "Could not read or claim queued jobs; retrying",
      );
      this.schedulePump(delayMs);
    } finally {
      this.pumping = false;
    }
  }

  private launchJob(
    row: typeof adminJob.$inferSelect,
    observe = false,
    observationSignal?: AbortSignal,
  ): Promise<void> {
    const job = { ...row, result: jobCheckpoint(row.result, row.protocol) },
      controller = new AbortController(),
      retainedConfiguration =
        observe &&
        (hasRetainedImmediateConfiguration(job) ||
          hasRetainedQueuedCoordinator(job) ||
          retainedMaintenanceJob(job) ||
          hasRetainedStandalone(job) ||
          hasRetainedExtensionWorkflow(job));
    const active = (UNMETERED_ADMIN_JOB_TYPES as readonly string[]).includes(job.type)
      ? this.unmeteredActive
      : this.active;
    active.set(job.id, controller);

    let closed = false;
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    const renew = async () => {
      if (closed || controller.signal.aborted) return;
      try {
        await renewAdminJobClaim(job.id, readJobExecution(job.protocol));
      } catch (error) {
        controller.abort(error);
        return;
      }
      if (!closed) {
        heartbeat = setTimeout(() => void renew(), 10_000);
        heartbeat.unref?.();
      }
    };
    if (!observe || retainedConfiguration) {
      heartbeat = setTimeout(() => void renew(), 10_000);
      heartbeat.unref?.();
    }
    const run = this.executeJob(
      job.id,
      job.type,
      (job.payload as Record<string, unknown>) ?? {},
      (job.result as Record<string, unknown> | null) ?? null,
      job.protocol,
      observe
        ? AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(retainedConfiguration ? 120_000 : 3_000),
            ...(observationSignal ? [observationSignal] : []),
          ])
        : controller.signal,
      observe,
    )
      .finally(() => {
        closed = true;
        clearTimeout(heartbeat);
        active.delete(job.id);
        this.activeRuns.delete(job.id);
        this.schedulePump();
      })
      .catch((err) => {
        processLogger.error(
          { component: "job-runner", err, jobId: job.id },
          "Unexpected error finalizing a job",
        );
      });
    this.activeRuns.set(job.id, run);
    return run;
  }

  private async executeJob(
    jobId: string,
    type: AdminJobType,
    payload: Record<string, unknown>,
    checkpointResult: Record<string, unknown> | null,
    protocol: unknown,
    signal: AbortSignal,
    observe = false,
    immediateHandler?: JobHandler,
  ): Promise<void> {
    const retirement = new AbortController();
    signal = AbortSignal.any([signal, retirement.signal]);
    const lost = (): never => {
      const error = new JobOwnershipLost();
      retirement.abort(error);
      throw error;
    };
    const retainedImmediate =
        observe && hasRetainedImmediateConfiguration({ type, payload, protocol }),
      retainedQueuedCoordinator =
        observe &&
        hasRetainedQueuedCoordinator({ type, payload, result: checkpointResult, protocol }),
      retainedStandalone = observe && hasRetainedStandalone({ type, result: checkpointResult }),
      retainedExtension =
        observe && hasRetainedExtensionWorkflow({ type, result: checkpointResult }),
      retainedMaintenance = observe && retainedMaintenanceJob({ type, payload }),
      // A finish or revert polls the attempt it launched; its handler resumes from the checkpoint.
      retainedReleaseAttempt = observe && hasRetainedReleaseAttempt({ type, payload }),
      retainedConfiguration =
        retainedImmediate ||
        retainedQueuedCoordinator ||
        retainedStandalone ||
        retainedMaintenance ||
        retainedExtension ||
        retainedReleaseAttempt,
      handler = retainedImmediate
        ? (ctx: JobContext) => this.resumeImmediateConfiguration(ctx)
        : retainedQueuedCoordinator ||
            retainedStandalone ||
            retainedMaintenance ||
            retainedExtension ||
            retainedReleaseAttempt
          ? this.handlers.get(type)
          : observe
            ? (EXTENSION_WORKFLOW_JOB_TYPES as readonly string[]).includes(type)
              ? observeExtensionJob
              : resumeAdminJobObservation
            : (immediateHandler ?? this.handlers.get(type));
    const execution = readJobExecution(protocol);
    let checkpointTail = Promise.resolve();
    let checkpointBaseline = structuredClone((checkpointResult ?? {}) as Record<string, unknown>);
    const sanitizeExtensionOutput = type === "extension.install";
    let executionPayload = payload;
    if (sanitizeExtensionOutput) {
      try {
        executionPayload = normalizeExtensionInstallPayload(payload);
      } catch {
        const finishedAt = new Date();
        const error = "Invalid extension install payload";
        await db
          .update(adminJob)
          .set({ status: "failed", error, finishedAt })
          .where(jobOwnership(jobId, execution));
        this.announce(jobId, "failed", { error, finishedAt: finishedAt.toISOString() });
        return;
      }
    }
    const durableRecord = (value: Record<string, unknown>): Record<string, unknown> =>
      sanitizeExtensionOutput ? sanitizeExtensionRecord(value) : value;
    const durableLine = (value: string): string =>
      sanitizeExtensionOutput ? sanitizeExtensionOutputString(value) : value;

    const ctx: JobContext = {
      jobId,
      jobType: type,
      execution,
      observationOnly: observe && !retainedConfiguration,
      payload: executionPayload,
      signal,
      checkpointResult: checkpointResult === null ? null : durableRecord(checkpointResult),
      protocol: readAdminJobProtocol(protocol),
      log: async (line, stream = "stdout", sourceEventId) => {
        const createdAt = new Date();
        const durableLogLine = durableLine(line);
        signal.throwIfAborted();
        let inserted: { seq: number } | null;
        try {
          inserted = await insertOwnedJobLog(execution, {
            jobId,
            stream,
            line: durableLogLine,
            createdAt,
            ...(sourceEventId === undefined ? {} : { sourceEventId }),
          });
        } catch (error) {
          if (error instanceof JobOwnershipLost) lost();
          throw error;
        }
        signal.throwIfAborted();
        if (!inserted) return;
        jobEventBus.publish(jobId, {
          type: "log",
          seq: inserted.seq,
          stream,
          line: durableLogLine,
          createdAt: createdAt.toISOString(),
        });
      },
      setProgress: async (progress) => {
        signal.throwIfAborted();
        const rows = await db
          .update(adminJob)
          .set({ progress })
          .where(jobOwnership(jobId, execution))
          .returning({ id: adminJob.id })
          .catch(() => {
            throw new JobPersistenceUnavailable("Administrative job progress unavailable");
          });
        if (!rows.length) lost();
        jobEventBus.publish(jobId, { type: "progress", progress });
      },
      checkpoint: async (result, progress, admissionKey, stepAddress, operations) => {
        result = durableRecord(result);
        const write = checkpointTail.then(async () => {
          // A job that records agent operations checkpoints them with its result.
          const recorded =
            operations ??
            (ctx.protocol?.operations === undefined
              ? undefined
              : readProjection(ctx.protocol, ctx.checkpointResult));
          if (recorded) {
            if (admissionKey) signal.throwIfAborted();
            try {
              const saved = await checkpointOwnedAdminJob(
                jobId,
                execution,
                result,
                recorded,
                progress,
                admissionKey,
                stepAddress,
                checkpointBaseline,
              );
              ctx.checkpointResult = saved.result;
              ctx.protocol = saved.protocol;
              checkpointBaseline = structuredClone(ctx.checkpointResult);
            } catch (error) {
              if (error instanceof JobStepAllocationConflict) {
                ctx.checkpointResult = error.checkpoint;
                ctx.protocol = error.protocol;
              }
              throw error;
            }
            if (progress !== undefined) jobEventBus.publish(jobId, { type: "progress", progress });
            return;
          }
          if (admissionKey) throw Error("An operation reservation needs its operations");
          signal.throwIfAborted();
          const merged: Record<string, unknown> = { ...ctx.checkpointResult, ...result };
          const rows = await db
            .update(adminJob)
            .set({
              ...replaceJobCheckpoint(merged),
              ...(progress === undefined ? {} : { progress }),
            })
            .where(jobOwnership(jobId, execution))
            .returning({ id: adminJob.id });
          if (!rows.length) lost();
          ctx.checkpointResult = merged;
          ctx.protocol = { ...ctx.protocol, handler: splitJobCheckpoint(merged).handler };
          if (progress !== undefined) jobEventBus.publish(jobId, { type: "progress", progress });
        });
        checkpointTail = write.catch(() => undefined);
        return write.catch((error) => {
          if (
            error instanceof JobOwnershipLost ||
            error instanceof JobStepAllocationConflict ||
            error instanceof JobStepCapacityExceeded ||
            signal.aborted
          )
            throw error;
          throw new JobPersistenceUnavailable("Administrative job checkpoint unavailable");
        });
      },
    };

    if (!observe) this.announce(jobId, "running", { startedAt: new Date().toISOString() });
    const startedAtMs = Date.now();
    const pending = async (reason: OpsObservationPending["reason"], detail?: string) => {
      if (
        (RESTART_FAILS_ADMIN_JOB_TYPES as readonly string[]).includes(type) ||
        (observe && restartCutBackupDelete(type, executionPayload, ctx))
      ) {
        processLogger.info(
          {
            component: "job-runner",
            jobId,
            type,
            reason,
            ...(detail ? { detail } : {}),
          },
          "Failing interrupted job instead of parking it for observation",
        );
        try {
          const finishedAt = new Date();
          const rows = await db
            .update(adminJob)
            .set(interruptionFields(finishedAt))
            .where(jobOwnership(jobId, execution, ["running", "cancel_pending"]))
            .returning({ id: adminJob.id, result: adminJob.result });
          if (rows[0])
            this.announce(jobId, "failed", {
              error: INTERRUPTED_BY_RESTART_ERROR,
              finishedAt: finishedAt.toISOString(),
              result: rows[0].result as Record<string, unknown> | null,
            });
        } catch {
          throw new JobPersistenceUnavailable("Administrative job persistence unavailable");
        }
        return;
      }
      const heldBy = reason === "busy" ? parseBusyHolder(detail) : undefined;
      const validatedDetail = heldBy ? detail : undefined;
      const loggedHolders = Array.isArray(ctx.checkpointResult?._busyLoggedHolders)
        ? (ctx.checkpointResult._busyLoggedHolders as unknown[]).filter(
            (entry): entry is string => typeof entry === "string",
          )
        : [];
      const isNewHolder = validatedDetail !== undefined && !loggedHolders.includes(validatedDetail);
      if (isNewHolder && !signal.aborted) {
        const sourceEventId = `busy:${createHash("sha256").update(validatedDetail).digest("hex").slice(0, 24)}`;
        try {
          await ctx.log(`Waiting for busy target: ${validatedDetail}`, "stdout", sourceEventId);
        } catch (error) {
          if (error instanceof JobOwnershipLost) return;
          // Logging failure never prevents parking the job for observation.
        }
      }
      const nextLoggedHolders =
        isNewHolder && loggedHolders.length < 32
          ? [...loggedHolders, validatedDetail]
          : loggedHolders;
      try {
        const attempts = Math.min(12, Number(ctx.checkpointResult?._observationAttempts ?? 0) + 1);
        const observationPatch = {
          _observationAttempts: attempts,
          ...(nextLoggedHolders.length > 0 ? { _busyLoggedHolders: nextLoggedHolders } : {}),
          observation: {
            state: "unknown",
            reason,
            ...(validatedDetail ? { detail: validatedDetail, heldBy } : {}),
            nextCheckAt: new Date(
              Date.now() + Math.min(60_000, 5_000 * 2 ** (attempts - 1)),
            ).toISOString(),
          },
        };
        const rows = await db
          .update(adminJob)
          .set(mergeJobCheckpoint(observationPatch, { protocol: { observationLeaseUntil: null } }))
          .where(jobOwnership(jobId, execution, ["running", "cancel_pending"]))
          .returning({ status: adminJob.status, result: adminJob.result });
        if (rows[0])
          this.announce(jobId, rows[0].status, {
            result: rows[0].result as Record<string, unknown> | null,
          });
      } catch {
        throw new JobPersistenceUnavailable("Administrative job persistence unavailable");
      }
    };
    const settle = async (
      status: "succeeded" | "failed",
      result: Record<string, unknown> | null,
      error?: string,
      knownFailure = false,
    ) => {
      if (error !== undefined) error = durableLine(error);
      try {
        await checkpointTail;
        if (
          (status === "succeeded" || knownFailure) &&
          hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)
        ) {
          try {
            await settleRemainingAdminJobOperations(ctx);
          } catch (error) {
            if (error instanceof JobOwnershipLost) throw error;
            // Observation failure leaves the entry unsettled so the job parks for reconciliation.
          }
          await checkpointTail;
        }
        const merged: Record<string, unknown> = { ...ctx.checkpointResult, ...result };
        delete merged.observation;
        const safeMerged = durableRecord(merged);
        if (hasUnsettledManagedOperation(ctx.checkpointResult, ctx.protocol)) {
          if (status === "succeeded" || knownFailure)
            await db
              .update(adminJob)
              .set(
                mergeJobCheckpoint({
                  _settled: { status, result: publicAdminJobResult(safeMerged), error },
                }),
              )
              .where(jobOwnership(jobId, execution, ["running", "cancel_pending"]));
          throw new JobObservationPending("recovery_required");
        }
        const finishedAt = new Date();
        const rows = await db
          .update(adminJob)
          .set({
            status,
            ...mergeJobCheckpoint(safeMerged, { dropObservation: true }),
            error: error ?? null,
            finishedAt,
            ...(status === "succeeded" ? { progress: 100 } : {}),
          })
          .where(and(jobOwnership(jobId, execution), noUnsettledManagedOperation()))
          .returning({ id: adminJob.id });
        if (rows.length) {
          this.announce(jobId, status, {
            result: publicAdminJobResult(safeMerged),
            error: error ?? null,
            ...(status === "succeeded" ? { progress: 100 } : {}),
            finishedAt: finishedAt.toISOString(),
          });
        } else {
          // Cancel intent wins; retain late evidence without publishing a terminal event.
          await db
            .update(adminJob)
            .set(
              mergeJobCheckpoint({
                _settled: { status, result: publicAdminJobResult(safeMerged), error },
              }),
            )
            .where(jobOwnership(jobId, execution, ["running", "cancel_pending"]));
          await pending("transport");
        }
      } catch (error) {
        if (error instanceof JobObservationPending || error instanceof JobOwnershipLost)
          throw error;
        throw new JobPersistenceUnavailable("Administrative job persistence unavailable");
      }
    };
    try {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (!handler) throw new Error(`No handler registered for job type "${type}"`);
      if (observe) {
        const [current] = await db
          .select()
          .from(adminJob)
          .where(jobOwnership(jobId, execution, ["running", "cancel_pending"]))
          .limit(1);
        if (!current) return;
        // A cancellation that reached a job finishing its rollback, before such
        // a cancellation was refused, is not honoured: ending it would leave the
        // operations agent's changes it holds unsettled for good. It waits, as
        // any job pending recovery, for an administrator to retry its recovery.
        if (current.status === "cancel_pending" && isPendingRecoveryRow(current)) {
          await pending("recovery_required");
          return;
        }
        if (current.status === "cancel_pending" && !retainedStandalone) {
          const original = jobCheckpoint(current.result, current.protocol);
          const artifactObservation =
            retainedMaintenance &&
            ["artifact.import", "artifact.validate"].includes(type) &&
            Object.values(readProjection(current.protocol, original).operations).some(
              (operation) =>
                operation.operationId &&
                operation.attempt &&
                operation.fingerprint &&
                operation.deadlineAt &&
                operation.kind ===
                  (type === "artifact.import"
                    ? "artifactTransfer.import"
                    : "artifactTransfer.validate"),
            );
          const outcome = directJobBeforeDispatch(current)
            ? "canceled"
            : await cancelAdminJobOperations(original, current.protocol, undefined, {
                context: ctx,
                jobId,
                signal,
                onEvidence: async (evidence) => {
                  ctx.checkpointResult = { ...ctx.checkpointResult, ...evidence };
                  await db
                    .update(adminJob)
                    .set(mergeJobCheckpoint(evidence))
                    .where(jobOwnership(jobId, execution, ["cancel_pending"]));
                },
              }).catch((error) => {
                // Failed artifact canonicals require a durable purpose copy BEFORE
                // ACK. Let only their fixed read-only handler obtain that copy.
                if (artifactObservation && error instanceof JobObservationPending)
                  return "pending" as const;
                throw error;
              });
          if (outcome === "pending") {
            if (artifactObservation) ctx.observationOnly = true; // The fixed handler can only rejoin an already-admitted identity.
            if (
              !artifactObservation &&
              (!retainedConfiguration ||
                Object.keys(readProjection(current.protocol, original).operations).length !== 0 ||
                original?._dataExecutions !== undefined)
            ) {
              await pending("transport");
              return;
            }
            // Routing only: before any child admission the generic canceller
            // has no terminal to observe. The producer reads its own candidate
            // before cleanup or canceled publication. The cancel marker still
            // blocks forward admission; neither an empty projection nor this
            // status grants it.
          }
          if (outcome === "canceled") {
            const finishedAt = new Date();
            const rows = await db
              .update(adminJob)
              .set({
                status: "cancelled",
                finishedAt,
                result: sql`coalesce(${adminJob.result}, '{}'::jsonb) - 'observation'`,
              })
              .where(
                and(
                  jobOwnership(jobId, execution, ["cancel_pending"]),
                  noUnsettledManagedOperation(),
                ),
              )
              .returning({ id: adminJob.id, result: adminJob.result });
            if (rows.length)
              this.announce(jobId, "cancelled", {
                finishedAt: finishedAt.toISOString(),
                result: rows[0]?.result as Record<string, unknown> | null,
              });
            return;
          }
          // Observe the original outcome, including recovered ownership whose
          // verified local candidate cleanup has not finished yet.
          const rows = await db
            .update(adminJob)
            .set({ status: "running" })
            .where(jobOwnership(jobId, execution, ["cancel_pending"]))
            .returning({ id: adminJob.id });
          if (!rows.length) return;
        }
        if (
          type === "service.restart" &&
          executionPayload.initiator === "watchdog" &&
          directJobBeforeDispatch(current)
        )
          throw new AdminJobFailure(INTERRUPTED_BY_RESTART_ERROR, {});
      }
      const result = await handler(ctx);
      // A failed terminal write is uncertainty, not a handler failure. Never
      // turn an accepted successful effect into failed because PostgreSQL failed.
      try {
        await settle("succeeded", result ?? null);
      } catch (error) {
        if (error instanceof JobOwnershipLost) return;
        await pending(error instanceof JobObservationPending ? error.reason : "transport");
      }
    } catch (err) {
      if (err instanceof JobOwnershipLost || err instanceof JobPersistenceUnavailable) return;
      if (err instanceof OpsObservationPending || err instanceof JobObservationPending)
        await pending(err.reason, err.detail);
      else if (signal.aborted || (err instanceof Error && err.name === "AbortError"))
        await pending("observer_deadline");
      else if (observe && !(err instanceof AdminJobFailure) && !(err instanceof ApiOpsError))
        await pending("transport");
      else {
        try {
          await settle(
            "failed",
            err instanceof AdminJobFailure
              ? err.result
              : err instanceof ApiOpsError
                ? (err.failureResult ?? null)
                : null,
            err instanceof Error ? err.message : "Administrative job failed",
            err instanceof AdminJobFailure || err instanceof ApiOpsError,
          );
        } catch (error) {
          if (error instanceof JobOwnershipLost) return;
          if (error instanceof JobObservationPending) await pending(error.reason);
          else if (!(error instanceof JobPersistenceUnavailable)) throw error;
        }
      }
    } finally {
      jobEventBus.recordHandlerDuration(Date.now() - startedAtMs);
    }
  }

  /** Bounded, database-fenced acquisition; no arbitrary handler is dispatched. */
  async reconcile(options: { limit?: number } = {}, signal?: AbortSignal): Promise<void> {
    const limit = options.limit ?? 32;
    if (!Number.isInteger(limit) || limit < 1 || limit > 32)
      throw new Error("Invalid reconciliation limit");
    // A failed terminal write can outlive the handler and its heartbeat.
    // Recheck both the owner and lease at publication, in case either changed.
    const expired = and(
      interruptibleJobs(),
      sql`${adminJob.protocol}->>'observationLeaseUntil' <= ${new Date().toISOString()}`,
    );
    const abandoned = await db
      .select({ id: adminJob.id, protocol: adminJob.protocol })
      .from(adminJob)
      .where(expired)
      .orderBy(asc(adminJob.createdAt))
      .limit(limit);
    for (const job of abandoned) {
      if (signal?.aborted) return;
      if (this.active.has(job.id) || this.unmeteredActive.has(job.id)) continue;
      const finishedAt = new Date();
      const rows = await db
        .update(adminJob)
        .set(interruptionFields(finishedAt))
        .where(
          and(
            expired,
            jobOwnership(job.id, readJobExecution(job.protocol), ["running", "cancel_pending"]),
          ),
        )
        .returning({ id: adminJob.id });
      if (rows.length) {
        this.announce(job.id, "failed", {
          error: INTERRUPTED_BY_RESTART_ERROR,
          finishedAt: finishedAt.toISOString(),
        });
        this.schedulePump();
      }
    }
    const due = await db
      .select()
      .from(adminJob)
      .where(
        and(
          adminJobStatusIn(adminJob.status, ["running", "cancel_pending"]),
          inArray(adminJob.type, [...AGENT_RECOVERABLE_ADMIN_JOB_TYPES]),
          adminJobObservationDue(),
        ),
      )
      .orderBy(asc(adminJob.createdAt))
      .limit(limit);
    for (const job of due) {
      if (signal?.aborted) break;
      if (this.active.has(job.id) || this.unmeteredActive.has(job.id)) continue;
      const historical = job.status === "failed";
      const claimed = await claimAdminJob(
        job,
        historical ? { status: "running", finishedAt: null } : {},
        !historical,
      );
      if (claimed) await this.launchJob(claimed, true, signal);
    }
  }
}

export const jobRunner = new AdminJobRunner();
