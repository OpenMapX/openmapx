/** The ordinary backup finishes before the existing owned configuration root.
 * Release application itself uses the same nominal platform participant/helper. */
import { adminPlatformConfirmationSchema } from "@openmapx/core/api-contracts";
import { configurationGenerationRevisionSchema, RELEASE_OUTCOMES } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { adminJob, user } from "../db/schema";
import { getAllIntegrations } from "../integration-host";
import { AdminJobFailure, JobObservationPending } from "./admin-job-failure";
import { executeAdminJobOperation } from "./admin-job-ops";
import { cancelRequestedAt, jobOwnership, readAdminJobProtocol } from "./admin-job-state";
import {
  withAdministrativeConfigurationJob,
  withAdministrativeConfigurationWriter,
} from "./administrative-configuration-writer-owner";
import type { JobContext } from "./job-runner";
import { createDurableOpsKey } from "./ops-client";
import { applyPlatformConfigurationIntent } from "./platform-configuration-application";
import {
  guardedSystemReleasePayloadSchema,
  platformJobMatchesPreview,
} from "./platform-configuration-job";
import {
  inspectPlatformConfiguration,
  previewPlatformConfiguration,
} from "./platform-configuration-view";
import { readPlatformPreview } from "./platform-preview-store";
import {
  resumeConfigurationCandidate,
  retainedConfigurationIntegrationIds,
} from "./prospective-configuration";
import {
  completeTrustedConfigurationApply,
  parseTrustedConfigurationApplyOutcome,
} from "./trusted-config-outcome";
import { releaseOutcomeBanner } from "./update-banners";

/** Saved before the pre-update backup: the generation it is labelled with. */
const backupCheckpointSchema = z.strictObject({
  version: z.literal(1),
  actorId: z.string().min(1).max(128),
  operationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
  /** The generation current before the update; the preview and prepare bind it. */
  backupGeneration: configurationGenerationRevisionSchema.nullable(),
  /** The release that ran when the update began, for the outcome's wording. */
  fromRelease: z.string().min(1).max(128).nullable().optional(),
});
const checkpointSchema = z.strictObject({
  ...backupCheckpointSchema.shape,
  backupGeneration: backupCheckpointSchema.shape.backupGeneration.optional(),
  previewFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  expectedCurrentRevisionId: configurationGenerationRevisionSchema.nullable(),
  confirmations: adminPlatformConfirmationSchema,
});
const savedCheckpointSchema = z.union([checkpointSchema, backupCheckpointSchema]);
/** What the release maintenance recorded of the update (see `releaseMaintenanceOutcome`). */
const releaseOutcomeSchema = z.object({
  updateId: z.uuid().nullable(),
  outcome: z.enum(RELEASE_OUTCOMES),
  failedService: z.string().max(128).nullable(),
  message: z.string().max(1024).nullable(),
  refusal: z.string().min(1).max(1024).optional(),
});

/** The release running before the update, for the outcome's wording only: a
 * failure to read it leaves it unnamed and never fails the update. */
async function runningReleaseId(ctx: JobContext): Promise<string | null> {
  try {
    const running = await executeAdminJobOperation(
      ctx,
      { kind: "release.inspect" },
      "admin-job.guarded-release.inspect",
    );
    return running.currentReleaseId ?? null;
  } catch (error) {
    ctx.signal.throwIfAborted();
    await ctx.log(
      `The running release could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}
export async function runGuardedSystemRelease(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = guardedSystemReleasePayloadSchema.parse(ctx.payload);
  if (ctx.jobType !== "system.update" || !ctx.execution)
    throw new JobObservationPending("invalid_identity");
  const [job] = await db
    .select()
    .from(adminJob)
    .where(jobOwnership(ctx.jobId, ctx.execution, ["running", "cancel_pending"]));
  if (!job?.createdByUserId || job.type !== "system.update")
    throw new JobObservationPending("invalid_identity");
  const actorId = job.createdByUserId,
    operationKey = createDurableOpsKey("admin-job.guarded-release", ctx.jobId),
    candidate = readAdminJobProtocol(ctx.protocol).candidate,
    // Rows not yet saved and not cancelled: the forward path below runs again
    // and continues with the candidate it prepared before the restart. From
    // the saved rows on, the candidate continues as the agent holds it.
    continued =
      candidate?.phase === "candidate_prepared" && cancelRequestedAt(ctx.protocol) === undefined,
    retained = candidate && !continued ? candidate : undefined;
  const saved =
    ctx.checkpointResult?._systemRelease === undefined
      ? undefined
      : savedCheckpointSchema.parse(ctx.checkpointResult._systemRelease);
  let fixed = saved && "previewFingerprint" in saved ? saved : undefined;
  if (!retained) {
    const [actor] = await db.select().from(user).where(eq(user.id, actorId));
    if (actor?.role !== "admin" || actor.banned === true)
      throw new AdminJobFailure("Release administrator is unavailable", { errorCode: "FORBIDDEN" });
    // Download the release before anything is committed. A registry outage then
    // fails the update while every service still runs the old release, and
    // costs no backup.
    await executeAdminJobOperation(
      ctx,
      {
        kind: "release.images.pull",
        releaseId: payload.releaseId,
        manifestDigest: payload.expectedDigest,
      },
      "admin-job.release.images",
    );
    let stage = saved;
    if (!stage) {
      // Logged after the pull and before the first checkpoint, so an API
      // restart during the pull does not log the admission's notes twice.
      for (const line of payload.preflightLog ?? []) await ctx.log(line);
      const fromRelease = await runningReleaseId(ctx);
      stage = backupCheckpointSchema.parse({
        version: 1,
        actorId,
        operationKey,
        backupGeneration: (await inspectPlatformConfiguration()).expectedCurrentRevisionId,
        fromRelease,
      });
      const result = { ...ctx.checkpointResult, _systemRelease: stage };
      await ctx.checkpoint(result, 10);
      ctx.checkpointResult = result;
    }
    if (stage.actorId !== actorId || stage.operationKey !== operationKey)
      throw new JobObservationPending("invalid_identity");
    const backupGeneration =
      stage.backupGeneration ??
      ("previewFingerprint" in stage ? stage.expectedCurrentRevisionId : null);
    // The launcher refuses a release update without a current generation;
    // refuse here, before a backup is taken or maintenance begins.
    if (backupGeneration === null && !fixed)
      throw new AdminJobFailure(
        "The instance has no current configuration generation to update from",
        { operation: "apply" },
      );
    // The backup is taken before the preview, so no preview expires while it
    // runs. Its generation is the one the preview and prepare bind: should the
    // generation move after the backup, prepare refuses as drifted.
    if (payload.createBackup !== false) {
      await ctx.log("Creating a backup before applying the checked release");
      await executeAdminJobOperation(
        ctx,
        {
          kind: "backup.create",
          backupId: `pre-update-${ctx.jobId}`,
          scope: { serviceIds: ["postgis"] },
          labels: {
            [services.BACKUP_RESERVED_LABELS.purpose]: "pre-update",
            [services.BACKUP_RESERVED_LABELS.job]: ctx.jobId,
            [services.BACKUP_RESERVED_LABELS.targetRelease]: payload.releaseId,
            ...(backupGeneration === null
              ? {}
              : { [services.BACKUP_RESERVED_LABELS.generation]: backupGeneration }),
          },
        },
        "admin-job.guarded-release.backup",
      );
    }
    if (!fixed) {
      const reviewed = await previewPlatformConfiguration({
        actorId,
        operationKey: createDurableOpsKey("admin-job.release.preview", ctx.jobId),
        expectedCurrentRevisionId: backupGeneration,
        changes: { version: 1 },
        release: { releaseId: payload.releaseId, manifestDigest: payload.expectedDigest },
      });
      fixed = checkpointSchema.parse({
        version: 1,
        actorId,
        operationKey,
        backupGeneration,
        previewFingerprint: reviewed.preview.previewFingerprint,
        expectedCurrentRevisionId: reviewed.preview.expectedCurrentRevisionId,
        confirmations: reviewed.preview.requiredConfirmation,
        fromRelease: stage.fromRelease,
      });
      const result = { ...ctx.checkpointResult, _systemRelease: fixed };
      await ctx.checkpoint(result, 15);
      ctx.checkpointResult = result;
    }
  }
  if (!fixed || fixed.actorId !== actorId || fixed.operationKey !== operationKey)
    throw new JobObservationPending("invalid_identity");
  if (!retained) {
    const reviewed = await readPlatformPreview({
      actorId,
      previewFingerprint: fixed.previewFingerprint,
    });
    if (!platformJobMatchesPreview(job, reviewed.preview))
      throw new JobObservationPending("invalid_identity");
  }
  const integrationIds = retained
    ? await retainedConfigurationIntegrationIds(ctx, operationKey)
    : getAllIntegrations().map((value) => value.id);
  const input = fixed;
  const result = await withAdministrativeConfigurationJob(ctx, () =>
    withAdministrativeConfigurationWriter(
      { actorId, operationKey, integrationIds, signal: ctx.signal },
      async () => {
        if (retained) return resumeConfigurationCandidate();
        const applied = await applyPlatformConfigurationIntent(input);
        return { configuration: applied.application };
      },
    ),
  );
  const configuration = parseTrustedConfigurationApplyOutcome(result.configuration);
  // The candidate's release helper applied the update; the job ends with its outcome.
  const recorded = ctx.checkpointResult?._release;
  const applied = releaseOutcomeSchema.safeParse(recorded);
  // A recorded outcome that cannot be read is never taken for a configuration apply.
  if (recorded !== undefined && !applied.success)
    throw new JobObservationPending(
      "recovery_required",
      "The update's recorded outcome cannot be read",
    );
  if (applied.success) {
    const { updateId, outcome } = applied.data,
      output = { operation: "apply", updateId, outcome };
    // A launch refused before it started shows the refusal itself.
    if (applied.data.refusal !== undefined) throw new AdminJobFailure(applied.data.refusal, output);
    if (outcome !== "committed")
      throw new AdminJobFailure(
        releaseOutcomeBanner({
          outcome,
          fromRelease: input.fromRelease ?? "the previous release",
          toRelease: payload.releaseId,
          failedService: applied.data.failedService,
          reason: applied.data.message,
          backupName: payload.createBackup !== false ? `pre-update-${ctx.jobId}` : null,
          backupCreatedAt: null,
        }),
        output,
      );
    await ctx.setProgress(100);
    return output;
  }
  const output = {
    operation: "apply",
    release: payload.releaseId,
    phase: "complete",
    configuration,
  };
  if (!completeTrustedConfigurationApply(configuration))
    throw new AdminJobFailure("Checked release did not apply completely", {
      ...output,
      phase: "not_applied",
    });
  await ctx.setProgress(100);
  return output;
}
