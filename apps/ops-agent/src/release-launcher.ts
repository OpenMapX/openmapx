import { leaseStoreDirectory, openLeaseStore } from "@openmapx/core/build-artifacts";
import {
  RELEASE_ROOT_KINDS,
  type ReleaseAttemptRecord,
  type ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";

/** Only publish the status the host helper already recorded. */
export async function observeHostReleaseAttempts(
  deps: { infraDir: string },
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let update: ReleaseUpdateRecord | undefined;
  let attempts: ReleaseAttemptRecord[];
  try {
    // Throws when an update record that may be the newest cannot be read.
    services.openReleaseUpdate(deps.infraDir);
    update = services.listReleaseUpdates(deps.infraDir)[0];
    if (!update) return;
    attempts = services.listReleaseAttempts(deps.infraDir, update.updateId);
  } catch (error) {
    console.warn("Release update records cannot be read; no attempt is observed", error);
    return;
  }
  const attempt = attempts.at(-1);
  if (attempt?.launchedBy !== "host-cli") return;
  const { infraDir } = deps;
  const { updateId, attemptId } = attempt;
  const progress = services.readReleaseProgress(infraDir, updateId);
  if (progress?.attemptId !== attemptId || !progress.outcome) return;
  // The host may already have released its root. Serialize with admission
  // and defer to a newer holder even before it publishes its attempt file.
  const store = openLeaseStore({
    directory: leaseStoreDirectory(infraDir),
    purpose: "release-status",
  });
  await store.update((leases) => {
    if (
      leases.some(
        (lease) =>
          lease.leaseId !== attempt.leaseId &&
          (lease.ownerKind === "release.apply" ||
            (RELEASE_ROOT_KINDS as readonly string[]).includes(lease.ownerKind)),
      )
    )
      return;
    const { update } = services.assertCurrentReleaseAttempt(infraDir, updateId, attemptId);
    services.writeUpdateStatus(infraDir, update, progress.outcome, progress.updatedAt);
  });
}
