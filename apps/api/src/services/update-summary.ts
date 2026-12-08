import { randomUUID } from "node:crypto";
import { services as coreServices } from "@openmapx/core/server";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";
import { readReleaseStatus } from "./release-status";
import { readUpdateCheck } from "./update-check-store";

const SUMMARY_INSPECT_TIMEOUT_MS = 15_000;

/**
 * The last update check and the last update, as the Updates page, the
 * attention items and the diagnostics report read them.
 *
 * - `lastCheck` is null before the scheduled check first ran. `at` is its
 *   last attempt; `outcome` is `succeeded` when the last success is not older
 *   than that attempt, so an attempt still in flight reads as `failed` until
 *   it ends. `selector` is the channel of the applied platform configuration
 *   as the agent reads it, else the host's own setting. `releaseId` is the
 *   newest release the agent's cache holds for it, read without a registry
 *   request, or null when the agent cannot be read or has none.
 * - `lastUpdate` is the newest recorded update from `release.status`, or
 *   null. `outcome` and `phase` are null before the helper wrote progress
 *   (an unreadable phase also reads as null), and `at` is the progress time,
 *   else the update's creation.
 * - `lastUpdateUnreadable` is present, and `lastUpdate` null, when the agent
 *   did not say: that means unknown, not that no update was recorded.
 *
 * Readers must accept fields added later.
 */
export type ApiUpdateSummary = coreServices.UpdateSummary & { lastUpdateUnreadable?: true };

async function inspectCachedRelease() {
  try {
    return await executeAndWait(
      createApiOpsClient(),
      { kind: "release.inspect" },
      createDurableOpsKey("updates-summary.inspect", randomUUID()),
      { signal: AbortSignal.timeout(SUMMARY_INSPECT_TIMEOUT_MS) },
    );
  } catch {
    return null;
  }
}

function hostSelector(): string {
  try {
    return coreServices.resolvePlatformConfiguration({ env: process.env }).values.releaseSelector;
  } catch {
    return "stable";
  }
}

/** See {@link ApiUpdateSummary}. */
export async function readUpdateSummary(): Promise<ApiUpdateSummary> {
  const [row, inspection, status] = await Promise.all([
    readUpdateCheck(),
    inspectCachedRelease(),
    readReleaseStatus(),
  ]);
  const lastAttemptAt = row?.lastAttemptAt ?? null;
  const lastCheck: ApiUpdateSummary["lastCheck"] = lastAttemptAt
    ? {
        at: lastAttemptAt.toISOString(),
        outcome:
          row?.lastSuccessAt && row.lastSuccessAt.getTime() >= lastAttemptAt.getTime()
            ? "succeeded"
            : "failed",
        selector: inspection?.configuredSelector ?? hostSelector(),
        releaseId: inspection?.availableReleaseId ?? null,
      }
    : null;
  if ("unavailable" in status) return { lastCheck, lastUpdate: null, lastUpdateUnreadable: true };
  const { update, progress } = status;
  return {
    lastCheck,
    lastUpdate: update
      ? {
          updateId: update.updateId,
          fromRelease: update.from.releaseId,
          toRelease: update.to.releaseId,
          outcome: progress?.outcome ?? null,
          phase: progress?.phase ? progress.phase : null,
          at: progress?.updatedAt ?? update.createdAt,
        }
      : null,
  };
}
