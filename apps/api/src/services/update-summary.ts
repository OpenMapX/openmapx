import { randomUUID } from "node:crypto";
import { services as coreServices } from "@openmapx/core/server";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";
import { readReleaseStatus } from "./release-status";
import {
  readSavedPlatformConfiguration,
  readUpdateCheck,
  type UpdateCheckRow,
} from "./update-check-store";

const SUMMARY_INSPECT_TIMEOUT_MS = 15_000;

/**
 * The last update check and the last update, as the Updates page, the
 * attention items and the diagnostics report read them.
 *
 * - `lastCheck` is null before the scheduled check first ran. `at` is its
 *   last attempt. `outcome` is `checking` while that attempt's registry
 *   request is in flight, `succeeded` when the last success is not older
 *   than the attempt, else `failed`. `lastSuccessAt` is the last success, or
 *   null. `error` is the error of the last finished attempt when it failed,
 *   at most 1000 characters, the agent's public message or its own
 *   diagnostic line with URLs, tokens and addresses blanked; a success
 *   clears it. `selector` is the channel of the applied platform
 *   configuration as the agent reads it, else the saved platform
 *   configuration's, else the host's own. `releaseId` is the newest release
 *   the agent's cache holds for it, read without a registry request, or null
 *   when the agent cannot be read or has none.
 * - `lastCheckUnreadable` is present, and `lastCheck` null, when the check's
 *   record could not be read: that means unknown, not that no check ran.
 * - `lastUpdate` is the newest recorded update from `release.status`, or
 *   null. `outcome` and `phase` are null before the helper wrote progress
 *   (an unreadable phase also reads as null), and `at` is the progress time,
 *   else the update's creation.
 * - `lastUpdateUnreadable` is present, and `lastUpdate` null, when the agent
 *   did not say: that means unknown, not that no update was recorded.
 *
 * Readers must accept fields added later, and read an `outcome` they do not
 * know as unknown.
 */
export type ApiUpdateSummary = coreServices.UpdateSummary & {
  lastCheckUnreadable?: true;
  lastUpdateUnreadable?: true;
};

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

/** The check's row; `unreadable` when the database could not be asked. */
async function readCheckRow(): Promise<UpdateCheckRow | null | "unreadable"> {
  try {
    return await readUpdateCheck();
  } catch {
    return "unreadable";
  }
}

/** The channel from the saved platform configuration, then the environment. */
async function configuredSelector(): Promise<string> {
  let saved: coreServices.PlatformConfiguration | undefined;
  try {
    const parsed = coreServices.platformConfigurationSchema.safeParse(
      await readSavedPlatformConfiguration(),
    );
    saved = parsed.success ? parsed.data : undefined;
  } catch {
    saved = undefined;
  }
  try {
    return coreServices.resolvePlatformConfiguration({ saved, env: process.env }).values
      .releaseSelector;
  } catch {
    return "stable";
  }
}

function checkOutcome(row: UpdateCheckRow, lastAttemptAt: Date) {
  if (row.resolveOperationKey) return "checking" as const;
  return row.lastSuccessAt && row.lastSuccessAt.getTime() >= lastAttemptAt.getTime()
    ? ("succeeded" as const)
    : ("failed" as const);
}

/**
 * The scheduled check's state without the channel and release
 * {@link ApiUpdateSummary} adds: the same `lastCheck` fields otherwise, and
 * `lastAttemptAt` for the next due time (null when unknown).
 */
export interface UpdateCheckState {
  lastCheck: {
    at: string;
    outcome: "succeeded" | "failed" | "checking";
    lastSuccessAt: string | null;
    error: string | null;
  } | null;
  lastCheckUnreadable?: true;
  lastAttemptAt: Date | null;
}

function checkState(row: UpdateCheckRow | null | "unreadable"): UpdateCheckState {
  if (row === "unreadable")
    return { lastCheck: null, lastCheckUnreadable: true, lastAttemptAt: null };
  const lastAttemptAt = row?.lastAttemptAt ?? null;
  return {
    lastCheck:
      row && lastAttemptAt
        ? {
            at: lastAttemptAt.toISOString(),
            outcome: checkOutcome(row, lastAttemptAt),
            lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
            error: row.resolveOperationKey ? null : row.lastError,
          }
        : null,
    lastAttemptAt,
  };
}

/** See {@link UpdateCheckState}; reads the database only. */
export async function readUpdateCheckState(): Promise<UpdateCheckState> {
  return checkState(await readCheckRow());
}

/** See {@link ApiUpdateSummary}. */
export async function readUpdateSummary(): Promise<ApiUpdateSummary> {
  const [row, inspection, status] = await Promise.all([
    readCheckRow(),
    inspectCachedRelease(),
    readReleaseStatus(),
  ]);
  const state = checkState(row);
  const lastCheck: ApiUpdateSummary["lastCheck"] = state.lastCheck
    ? {
        at: state.lastCheck.at,
        outcome: state.lastCheck.outcome,
        selector: inspection?.configuredSelector ?? (await configuredSelector()),
        releaseId: inspection?.availableReleaseId ?? null,
        lastSuccessAt: state.lastCheck.lastSuccessAt,
        error: state.lastCheck.error,
      }
    : null;
  const checkPart = state.lastCheckUnreadable
    ? { lastCheck, lastCheckUnreadable: true as const }
    : { lastCheck };
  if ("unavailable" in status)
    return { ...checkPart, lastUpdate: null, lastUpdateUnreadable: true };
  const { update, progress } = status;
  return {
    ...checkPart,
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
