import type { ReleaseOutcome } from "@openmapx/core/ops";

export interface ReleaseOutcomeBannerInput {
  outcome: ReleaseOutcome;
  fromRelease: string;
  toRelease: string;
  failedService: string | null;
  reason: string | null;
  backupName: string | null;
  backupCreatedAt: string | null;
  /** A revert of the update began, so only `openmapx update revert` continues it. */
  revertRequired?: boolean;
}

/** What the admin sees for an update's outcome, naming the host command that goes on from it. */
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
      if (input.revertRequired)
        return "The update stopped after the database migration and its revert was interrupted. Run `openmapx update revert` on the host to continue it.";
      return input.backupName
        ? `The update stopped after the database migration. Run \`openmapx update finish\` on the host to finish it, or \`openmapx update revert\` to return to ${fromRelease} with the backup ${input.backupName}.`
        : "The update stopped after the database migration. Run `openmapx update finish` on the host to finish it.";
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
