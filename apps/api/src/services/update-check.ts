/** Admin observes the host timer's last check and the mounted update records. */
import type { ReceivedOpsResultFor } from "@openmapx/core/ops";
import { hostStatus } from "./admin-ops";
import {
  type ReleaseStatus,
  type ReleaseStatusUnavailable,
  readReleaseStatus,
} from "./release-status";
import { registerPeriodicTask } from "./scheduler";
import { resolveSetting } from "./settings";
import { applyUpdateAttention, planUpdateAttention } from "./update-attention";
import { readInstalledAt, readUpdateCheck, writeUpdateCheck } from "./update-check-store";
export const UPDATE_CHECK_TASK_NAME = "updates-check";
type Inspection = ReceivedOpsResultFor<"release.inspect">;
export function scheduledUpdateCheckAt(last: Date | null) {
  return new Date((last?.getTime() ?? Date.now() - 86400000) + 86400000);
}
/**
 * Raises and resolves the update's attention items from this run's status
 * and inspection. The reported update is stored only once its items are
 * written, so a failed raise is tried again by the next run.
 */
async function deriveUpdateAttention(
  status: ReleaseStatus | ReleaseStatusUnavailable,
  inspection: Inspection | null,
): Promise<void> {
  const [row, installedAt, automaticCheck] = await Promise.all([
    readUpdateCheck(),
    readInstalledAt(),
    resolveSetting("updates.automaticCheck"),
  ]);
  const lastReportedUpdateId = row?.lastReportedUpdateId ?? null;
  const plan = planUpdateAttention({
    status,
    inspection,
    check: {
      lastAttemptAt: row?.lastAttemptAt ?? null,
      lastSuccessAt: row?.lastSuccessAt ?? null,
      lastError: row?.lastError ?? null,
      installedAt,
      lastReportedUpdateId,
      automaticCheck: automaticCheck === true,
    },
    now: new Date(),
  });
  await applyUpdateAttention(plan);
  if (plan.reportedUpdateId !== lastReportedUpdateId)
    await writeUpdateCheck({ lastReportedUpdateId: plan.reportedUpdateId });
}

export async function runUpdateCheck(context: { signal: AbortSignal }) {
  context.signal.throwIfAborted();
  await deriveUpdateAttention(await readReleaseStatus(), hostStatus()?.system?.release ?? null);
}
export function registerUpdateCheck() {
  registerPeriodicTask({ name: UPDATE_CHECK_TASK_NAME, intervalMs: 300000, run: runUpdateCheck });
}
