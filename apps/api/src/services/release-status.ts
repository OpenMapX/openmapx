import { lstatSync } from "node:fs";
import {
  type ReceivedOpsResultFor,
  reportedReleaseProgress,
  reportedReleaseUpdate,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { hostStatus, INFRA_DIR } from "./admin-ops";
export type ReleaseStatus = ReceivedOpsResultFor<"release.status">;
export type ReleaseStatusUnavailable = { unavailable: true; unreadable?: true };

/** Always read the open-update fence from its live directory. The timer supplies display details only. */
export async function readReleaseStatus(
  options: { updateId?: string; maxAgeMs?: number } = {},
): Promise<ReleaseStatus | ReleaseStatusUnavailable> {
  try {
    if (
      process.env.NODE_ENV === "production" &&
      !lstatSync(services.releaseUpdatesDirectory(INFRA_DIR)).isDirectory()
    )
      throw Error("Release status unavailable");
    const records = services.listReleaseUpdates(INFRA_DIR);
    const current = services.openReleaseUpdate(INFRA_DIR);
    const update = options.updateId
      ? records.find((record) => record.updateId === options.updateId)
      : (current?.update ?? records[0]);
    const { attempt, ...display } = hostStatus()?.release ?? {};
    if (!update) return { ...display, update: null, progress: null, open: false };
    const progress = services.readReleaseProgress(INFRA_DIR, update.updateId);
    const open = current?.update.updateId === update.updateId;
    const latest = open ? services.newestReleaseAttempt(INFRA_DIR, update.updateId) : null;
    const hostAttempt =
      latest?.launchedBy === "host-cli"
        ? attempt?.updateId === update.updateId && attempt.attemptId === latest.attemptId
          ? attempt.state
          : "unverified"
        : null;
    return {
      ...display,
      ...(hostAttempt ? { hostAttempt } : {}),
      update: reportedReleaseUpdate(update),
      progress: progress ? reportedReleaseProgress(progress) : null,
      open,
      ...(open && services.releaseRevertRequired(INFRA_DIR, update.updateId, progress)
        ? { revertRequired: true }
        : {}),
    };
  } catch {
    return { unavailable: true, unreadable: true };
  }
}
