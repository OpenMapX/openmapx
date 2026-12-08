import { randomUUID } from "node:crypto";
import type { ReceivedOpsResultFor } from "@openmapx/core/ops";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";

export type ReleaseStatus = ReceivedOpsResultFor<"release.status">;

const RELEASE_STATUS_TIMEOUT_MS = 15_000;
const MAX_KEPT_ANSWERS = 16;

/** The newest answer per update id ("" for the newest update), and when it arrived. */
const answers = new Map<string, { value: ReleaseStatus; fetchedAtMs: number }>();
let cacheGeneration = 0;

export function resetReleaseStatusCache(): void {
  answers.clear();
  cacheGeneration += 1;
}

/**
 * The operations agent's `release.status`: the newest update, or the one
 * named, whether it is open, and its progress. The API cannot read the
 * agent's state directory, so this is its only view of an open update. An
 * answer at most `maxAgeMs` old is reused (none by default); an agent that
 * cannot be asked, or that cannot read the update files, reads as unavailable,
 * which a caller fencing on an open update treats as refusal.
 */
export async function readReleaseStatus(
  options: { updateId?: string; maxAgeMs?: number } = {},
): Promise<ReleaseStatus | { unavailable: true }> {
  const key = options.updateId ?? "";
  const known = answers.get(key);
  if (known && options.maxAgeMs !== undefined && Date.now() - known.fetchedAtMs <= options.maxAgeMs)
    return known.value;
  const generation = cacheGeneration;
  try {
    const value = await executeAndWait(
      createApiOpsClient(),
      {
        kind: "release.status",
        ...(options.updateId === undefined ? {} : { updateId: options.updateId }),
      },
      createDurableOpsKey("admin.release.status", randomUUID()),
      { signal: AbortSignal.timeout(RELEASE_STATUS_TIMEOUT_MS) },
    );
    if (generation === cacheGeneration) {
      answers.delete(key);
      answers.set(key, { value, fetchedAtMs: Date.now() });
      // Keeps the newest answers only; the map is ordered by insertion.
      for (const stale of answers.keys()) {
        if (answers.size <= MAX_KEPT_ANSWERS) break;
        answers.delete(stale);
      }
    }
    return value;
  } catch {
    return { unavailable: true };
  }
}
