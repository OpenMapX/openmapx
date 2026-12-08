/** What the Updates page and the update job say about an update's outcome. */
import type { MaintenanceRecord, ReleaseOutcome } from "@openmapx/core/ops";

/** An update's outcome as its settled release maintenance records it. */
export interface ReleaseMaintenanceOutcome {
  /** Null when the helper was never launched, so no update record exists. */
  updateId: string | null;
  outcome: ReleaseOutcome;
  /** The generation the helper committed, for `committed` and `partial`; never the candidate's. */
  revisionId: string | null;
  failedService: string | null;
  message: string | null;
  /** Why the helper's launch was refused before it started; the admin sees this message. */
  refusal?: string;
}

/**
 * The outcome of a settled release maintenance; null when the record is not
 * settled or contradicts itself. A maintenance that ended before its helper
 * was launched (a refused launch, or an abandon) changed nothing: `contained`,
 * with the refusal's message when it was refused.
 */
export function releaseMaintenanceOutcome(
  settled: MaintenanceRecord,
): ReleaseMaintenanceOutcome | null {
  if (settled.state !== "settled") return null;
  const release = settled.release;
  if (!release)
    return settled.generation === "not_committed" || settled.generation === "not_started"
      ? {
          updateId: null,
          outcome: "contained",
          revisionId: null,
          failedService: null,
          message: null,
          ...(settled.releaseRefusal ? { refusal: settled.releaseRefusal } : {}),
        }
      : null;
  const { outcome } = release;
  if (outcome === null) return null;
  const applied = outcome === "committed" || outcome === "partial";
  const revisionId = applied ? release.committedRevisionId : null;
  if (
    applied &&
    (revisionId === null ||
      settled.generation !== "committed" ||
      settled.appliedRevisionId !== revisionId)
  )
    return null;
  return {
    updateId: release.updateId,
    outcome,
    revisionId,
    failedService: release.failedService,
    message: release.message,
  };
}

export interface ReleaseOutcomeBannerInput {
  outcome: ReleaseOutcome;
  fromRelease: string;
  toRelease: string;
  failedService: string | null;
  reason: string | null;
  backupName: string | null;
  backupCreatedAt: string | null;
}

/** The banner the admin sees for an update's outcome. */
export function releaseOutcomeBanner(input: ReleaseOutcomeBannerInput): string {
  const { fromRelease, toRelease } = input;
  switch (input.outcome) {
    case "committed":
      return `Updated to ${toRelease}.`;
    case "contained":
      return `The update did not change any service${input.reason ? `: ${input.reason}` : ""}. ${fromRelease} is still running.`;
    case "rolled_back":
      return `The update failed${input.failedService ? ` at ${input.failedService}` : ""}; ${fromRelease} was restored automatically.`;
    case "partial":
      return input.backupName
        ? `The update stopped after the database migration. Finish it, or return to ${fromRelease} with the backup ${input.backupName}.`
        : "The update stopped after the database migration. Finish it.";
    case "reverted":
      return input.backupCreatedAt
        ? `${fromRelease} was restored from the backup of ${input.backupCreatedAt}.`
        : input.backupName
          ? `${fromRelease} was restored from the backup ${input.backupName}.`
          : `${fromRelease} was restored from its backup.`;
    case "unknown":
      return "The update's outcome is unknown. Run `openmapx update status` on the host.";
  }
}
