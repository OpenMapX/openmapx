/**
 * `system.converge`: a platform apply without changes, whose maintenance
 * recreates the services whose container drifted from the current
 * configuration generation. The agent renders it with its own authority and
 * takes the services to recreate from its own drift reading; this job reads
 * the drift first only to say what it does, and to end without a maintenance
 * when nothing drifted and the newest update owes no data links. A committed
 * maintenance applies the current generation's data links, and the agent
 * records them on an update maintenance that still owed them.
 *
 * Output: `converged`, the services the maintenance recreated as the agent
 * recorded them; `deferred` and `leftAlone`, from this job's reading, the
 * services it did not recreate, each `{ id, reason }`; `links`, what became of
 * owed data links, `unknown` when that could not be read.
 */
import { adminPlatformConfirmationSchema } from "@openmapx/core/api-contracts";
import { COMPONENT_ID_PATTERN } from "@openmapx/core/component-id";
import { configurationGenerationRevisionSchema } from "@openmapx/core/ops";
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
  platformJobMatchesPreview,
  systemConvergePayloadSchema,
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
import { type ReleaseStatus, readReleaseStatus } from "./release-status";
import {
  completeTrustedConfigurationApply,
  parseTrustedConfigurationApplyOutcome,
} from "./trusted-config-outcome";

const serviceIdSchema = z.string().regex(COMPONENT_ID_PATTERN);
/**
 * A reason is a bounded string, as the CLI reads it: a checkpoint carrying a
 * reason a later release added still parses, and the job reports it as is.
 */
const noteSchema = z.strictObject({
  id: serviceIdSchema,
  reason: z.string().min(1).max(64),
});
/** Saved once the preview is made: what the job said it converges, and the preview it applies. */
const checkpointSchema = z.strictObject({
  version: z.literal(1),
  actorId: z.string().min(1).max(128),
  operationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
  /** The drifted services the job's own reading found to recreate. */
  converged: z.array(serviceIdSchema).max(256),
  deferred: z.array(noteSchema).max(256),
  leftAlone: z.array(noteSchema).max(256),
  /** Whether the newest update owed its data links before the maintenance. */
  linksOwed: z.boolean(),
  /** Whether that could not be read. */
  linksUnread: z.boolean(),
  previewFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  expectedCurrentRevisionId: configurationGenerationRevisionSchema.nullable(),
  confirmations: adminPlatformConfirmationSchema,
});
type ConvergeCheckpoint = z.infer<typeof checkpointSchema>;
/** `unknown`: whether the links are owed, or what became of them, could not be read. */
type LinksResult = "unchanged" | "applied" | "failed" | "unknown";
type Decision = Pick<
  ConvergeCheckpoint,
  "converged" | "deferred" | "leftAlone" | "linksOwed" | "linksUnread"
>;

/**
 * Whether the newest update still owes its data links: recorded `failed`, or
 * none recorded after an outcome that committed, as a host finish of a
 * partial update leaves them. An open update, or none, owes nothing here.
 * `unread` when an update committed and its maintenance record, which says
 * so, cannot be read.
 */
function linksOwed(status: ReleaseStatus): boolean | "unread" {
  if (!status.update || status.open) return false;
  if (status.hardlinks === undefined)
    return status.progress?.outcome === "committed" ? "unread" : false;
  if (status.hardlinks === "failed") return true;
  return status.hardlinks === null && status.progress?.outcome === "committed";
}

/**
 * What the newest update's maintenance records of its data links after the
 * converge; `unknown` when that cannot be read, nothing when no agent
 * recorded them (a finish the agent launched owns them).
 */
async function linksAfter(): Promise<LinksResult | undefined> {
  const status = await readReleaseStatus();
  if ("unavailable" in status || status.hardlinks === undefined) return "unknown";
  const value = status.hardlinks;
  return value === "unchanged" || value === "applied" || value === "failed" ? value : undefined;
}

/**
 * The services the converge's maintenance recreated, as the agent recorded
 * them; the job's own reading before it, for a job that applied without
 * recording them.
 */
function recreated(ctx: JobContext, fallback: string[]): string[] {
  const value = z
    .array(serviceIdSchema)
    .max(256)
    .safeParse(ctx.checkpointResult?._convergeRecreated);
  return value.success ? value.data : fallback;
}

/** Reads the drift, logs what the converge does with each service, and decides whether it runs. */
async function decide(ctx: JobContext): Promise<Decision> {
  const inspection = await executeAdminJobOperation(
    ctx,
    { kind: "services.inspect" },
    "admin-job.converge.inspect",
  );
  const drift: Record<string, services.ServiceDrift> = {};
  for (const service of inspection.services)
    if (service.drift) drift[service.serviceId] = service.drift;
  // A service without a drift entry and without a container is not one the
  // generation enables: it was never comparable.
  const covered = inspection.services
    .filter((service) => service.drift !== undefined || service.containerId !== undefined)
    .map((service) => service.serviceId);
  const states = Object.fromEntries(
    inspection.services.map((service) => [service.serviceId, service.state]),
  );
  const targets = services.convergeTargets(covered, drift, states);
  await ctx.log(
    targets.converge.length
      ? `Drifted services to recreate: ${targets.converge.join(", ")}`
      : "No drifted service to recreate",
  );
  for (const note of [...targets.deferred, ...targets.leftAlone])
    await ctx.log(`${note.id}: ${services.convergeNoteText(note.reason)}`);
  const status = await readReleaseStatus();
  const owed = "unavailable" in status ? "unread" : linksOwed(status);
  if (owed === "unread")
    await ctx.log(
      "Whether the newest update's data links are owed could not be read; they are not applied",
    );
  else if (owed)
    await ctx.log("The newest update's data links are owed; this converge applies them");
  return {
    converged: targets.converge,
    deferred: targets.deferred,
    leftAlone: targets.leftAlone,
    linksOwed: owed === true,
    linksUnread: owed === "unread",
  };
}

/** The job's output: what it recreated, what it left for later or alone, and the owed links. */
function convergeOutput(
  converged: string[],
  decision: Pick<Decision, "deferred" | "leftAlone">,
  links: LinksResult | undefined,
): Record<string, unknown> {
  return {
    converged,
    ...(decision.deferred.length ? { deferred: decision.deferred } : {}),
    ...(decision.leftAlone.length ? { leftAlone: decision.leftAlone } : {}),
    ...(links ? { links } : {}),
  };
}

export async function handleSystemConvergeJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = systemConvergePayloadSchema.parse(ctx.payload);
  if (ctx.jobType !== "system.converge" || !ctx.execution)
    throw new JobObservationPending("invalid_identity");
  const [job] = await db
    .select()
    .from(adminJob)
    .where(jobOwnership(ctx.jobId, ctx.execution, ["running", "cancel_pending"]));
  if (
    !job?.createdByUserId ||
    job.type !== "system.converge" ||
    job.createdByUserId !== payload.actorId
  )
    throw new JobObservationPending("invalid_identity");
  const actorId = job.createdByUserId,
    operationKey = createDurableOpsKey("admin-job.converge", ctx.jobId),
    candidate = readAdminJobProtocol(ctx.protocol).candidate,
    // As in an update: a candidate prepared but not yet saved continues on the
    // forward path; from the saved rows on, it continues as the agent holds it.
    continued =
      candidate?.phase === "candidate_prepared" && cancelRequestedAt(ctx.protocol) === undefined,
    retained = candidate && !continued ? candidate : undefined;
  let fixed: ConvergeCheckpoint | undefined =
    ctx.checkpointResult?._systemConverge === undefined
      ? undefined
      : checkpointSchema.parse(ctx.checkpointResult._systemConverge);
  if (!retained) {
    const [actor] = await db.select().from(user).where(eq(user.id, actorId));
    if (actor?.role !== "admin" || actor.banned === true)
      throw new AdminJobFailure("Converge administrator is unavailable", {
        errorCode: "FORBIDDEN",
      });
    if (!fixed) {
      const decided = await decide(ctx);
      if (decided.converged.length === 0 && !decided.linksOwed) {
        await ctx.setProgress(100);
        return convergeOutput([], decided, decided.linksUnread ? "unknown" : undefined);
      }
      const reviewed = await previewPlatformConfiguration({
        actorId,
        operationKey: createDurableOpsKey("admin-job.converge.preview", ctx.jobId),
        expectedCurrentRevisionId: (await inspectPlatformConfiguration()).expectedCurrentRevisionId,
        changes: { version: 1 },
      });
      fixed = checkpointSchema.parse({
        version: 1,
        actorId,
        operationKey,
        ...decided,
        previewFingerprint: reviewed.preview.previewFingerprint,
        expectedCurrentRevisionId: reviewed.preview.expectedCurrentRevisionId,
        confirmations: reviewed.preview.requiredConfirmation,
      });
      const result = { ...ctx.checkpointResult, _systemConverge: fixed };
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
  const converged = recreated(ctx, input.converged);
  if (!completeTrustedConfigurationApply(configuration))
    throw new AdminJobFailure("The converge did not apply completely", {
      ...convergeOutput(converged, input, undefined),
      configuration,
    });
  const links = input.linksOwed
    ? await linksAfter()
    : input.linksUnread
      ? ("unknown" as const)
      : undefined;
  const output = convergeOutput(converged, input, links);
  if (links === "failed")
    throw new AdminJobFailure("The newest update's data links could not be applied", output);
  await ctx.setProgress(100);
  return output;
}
