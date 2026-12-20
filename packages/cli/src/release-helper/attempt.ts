/** The attempt a launcher wrote for this helper, read as interface version 1, and its lease. */
import { basename, dirname, join } from "node:path";
import {
  leaseNodeForward,
  leaseStoreDirectory,
  openLeaseStore,
  releaseCommitRevisionId,
} from "@openmapx/core/build-artifacts";
import {
  type ReleaseAttemptRecord,
  type ReleasePlanAttempt,
  type ReleaseUpdateRecord,
  releaseAttemptRecordSchema,
  releasePlanAttemptSchema,
  releaseUpdateRecordSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";

/**
 * Forward work (migration, replacement, soak) ends by the child's
 * `deadlineAt` minus this margin. The rule is this helper's own: any later
 * release may change it.
 */
export const HELPER_FORWARD_MARGIN_MS = 2 * 3_600_000;

/** The helper's time and waits, passed to every step; tests pass their own. */
export interface HelperClock {
  now(): number;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: HelperClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener("abort", done, { once: true });
    }),
};

/**
 * The helper's lease checks. `forward()` throws when forward work may no
 * longer begin; `restoring()` throws only when the lease no longer covers the
 * services at all. The launcher settles the root.
 */
export interface AttemptLease {
  forward(): void;
  restoring(): void;
}

export async function adoptAttemptLease(input: {
  infraDir: string;
  attempt: ReleaseAttemptRecord;
  clock: HelperClock;
}): Promise<AttemptLease> {
  const now = () => input.clock.now();
  const { attempt } = input;
  const store = openLeaseStore({
    directory: leaseStoreDirectory(input.infraDir),
    purpose: "release-helper",
  });
  const deadlineAt = Date.parse(attempt.deadlineAt);
  if (!store.get(attempt.leaseId)) throw Error("The attempt's lease is not held");
  return {
    forward() {
      const lease = store.get(attempt.leaseId);
      const current = now();
      if (
        !lease ||
        !leaseNodeForward(lease, null, current) ||
        current >= deadlineAt - HELPER_FORWARD_MARGIN_MS
      )
        throw Error("The release helper may not begin forward work");
    },
    restoring() {
      const state = store.get(attempt.leaseId)?.state;
      if (state !== "held" && state !== "cancel_pending")
        throw Error("The release helper's lease no longer covers the services");
    },
  };
}

/**
 * The revision id under which an attempt of an update commits the
 * candidate's generation. It depends on the update and the attempt alone, so
 * a later attempt recognises that commit when no progress recorded it.
 */
export function commitRevisionId(updateId: string, attemptId: string): string {
  return releaseCommitRevisionId(updateId, attemptId);
}

/**
 * The attempt the `resolve` attempt `attemptId` continues: the newest attempt
 * of the update before it that is not itself a `resolve`. Throws when there
 * is none.
 */
export function interruptedAttempt(
  infraDir: string,
  updateId: string,
  attemptId: string,
): ReleaseAttemptRecord {
  const attempts = coreServices.listReleaseAttempts(infraDir, updateId);
  const own = attempts.findIndex((entry) => entry.attemptId === attemptId);
  if (own < 0) throw Error("The resolve attempt is not among the update's attempts");
  const earlier = attempts
    .slice(0, own)
    .reverse()
    .find((entry) => entry.mode !== "resolve");
  if (!earlier) throw Error("The update has no interrupted attempt to resolve");
  return earlier;
}

export type LoadedAttempt =
  | { kind: "plan"; attempt: ReleasePlanAttempt }
  | { kind: "update"; attempt: ReleaseAttemptRecord; update: ReleaseUpdateRecord };

const ATTEMPT_FILE = /^attempt-([1-9][0-9]{0,5})\.json$/;

/**
 * Reads `plans/<canonical hex>/attempt.json` or `<updateId>/attempt-<n>.json`
 * with the `update.json` beside it. Throws on a missing, unreadable or invalid
 * file, on an interface version this release does not speak, and on an
 * attempt that is not where its own contents say it belongs.
 */
export function loadAttempt(path: string): LoadedAttempt {
  const name = basename(path);
  if (name === "attempt.json") {
    const attempt = releasePlanAttemptSchema.parse(coreServices.readReleaseRecord(path));
    if (basename(dirname(path)) !== attempt.to.manifestDigest.slice("sha256:".length))
      throw new Error("The plan attempt is not in its candidate's directory");
    return { kind: "plan", attempt };
  }
  if (!ATTEMPT_FILE.test(name)) throw new Error("Not a release helper attempt file");
  const attempt = releaseAttemptRecordSchema.parse(coreServices.readReleaseRecord(path));
  const update = releaseUpdateRecordSchema.parse(
    coreServices.readReleaseRecord(join(dirname(path), "update.json")),
  );
  if (attempt.updateId !== update.updateId || basename(dirname(path)) !== update.updateId)
    throw new Error("The attempt names another update");
  if (attempt.version !== update.version)
    throw new Error("The attempt and its update use different interface versions");
  return { kind: "update", attempt, update };
}
