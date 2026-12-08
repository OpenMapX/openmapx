/** Job selectors are data, never host or configuration-participant authority. */
import type { AdminPlatformPreview } from "@openmapx/core/api-contracts";
import { configurationReleaseSelectionSchema } from "@openmapx/core/ops";
import { z } from "zod";

export const guardedSystemReleasePayloadSchema = z.strictObject({
  operation: z.literal("apply"),
  workflow: z.literal("guarded-release"),
  createBackup: z.boolean().optional(),
  releaseId: configurationReleaseSelectionSchema.shape.releaseId,
  expectedDigest: configurationReleaseSelectionSchema.shape.manifestDigest,
  /**
   * What the admission's free-space preflight noted, for the job's log. The
   * release that runs after an update resumes its job through this strict
   * schema, so later releases must keep accepting this field and its bounds.
   */
  preflightLog: z.array(z.string().min(1).max(512)).max(8).optional(),
});
/** `system.converge`: the administrator who requested it, as the job row also records. */
export const systemConvergePayloadSchema = z.strictObject({
  actorId: z.string().min(1).max(128),
});
/** Additional rejection predicate. The actual actor, owned row, original
 * candidate, preview and frozen controls must still pass their own checks. */
export function platformJobMatchesPreview(
  job: { type: string; payload: unknown },
  preview: Pick<AdminPlatformPreview, "release">,
) {
  if (job.type === "platform.apply") return true;
  if (["configuration.migration.apply", "credential.import"].includes(job.type))
    return !preview.release;
  if (job.type === "system.converge")
    return !preview.release && systemConvergePayloadSchema.safeParse(job.payload).success;
  if (job.type !== "system.update" || !preview.release) return false;
  const payload = guardedSystemReleasePayloadSchema.safeParse(job.payload);
  return (
    payload.success &&
    payload.data.releaseId === preview.release.releaseId &&
    payload.data.expectedDigest === preview.release.manifestDigest
  );
}
