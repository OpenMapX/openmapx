/** The attempt a launcher wrote for this helper, read as interface version 1, and its lease. */
import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  leaseNodeForward,
  leaseRules,
  leaseStoreDirectory,
  openLeaseStore,
  releaseCommitRevisionId,
  releaseLeaseSettlement,
  type StoredLeaseRecord,
} from "@openmapx/core/build-artifacts";
import {
  executionRefSchema,
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
  type ReleasePlanAttempt,
  type ReleaseProgress,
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
 * services at all; `settle()` records the outcome on the helper's child.
 */
export interface AttemptLease {
  forward(): void;
  restoring(): void;
  settle(outcome: ReleaseOutcome): Promise<void>;
}

const STARTED = "Release helper already started";

/**
 * Adopts the attempt's lease child, in one store update, before the helper
 * makes any other effect. A child adopted or settled before is a helper that
 * ran already. A host-CLI attempt has no child: it checks the root its
 * launcher holds, which that launcher settles.
 */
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
  const key = attempt.leaseChild;
  let deadlineAt = Date.parse(attempt.deadlineAt);
  if (key !== null) {
    deadlineAt = await store.update((leases) => {
      const lease = leases.find((entry) => entry.leaseId === attempt.leaseId);
      const child = lease?.children.find((entry) => entry.key === key);
      if (child?.recipient !== "release-helper" || child.phase !== "release-helper")
        throw Error("The attempt names no release helper lease child");
      if (child.adopted || child.state === "settled") throw Error(STARTED);
      const execution = executionRefSchema.parse(child.execution);
      leaseRules.adopt(leases, { leaseId: attempt.leaseId, key, execution }, now());
      return execution.deadlineAt;
    });
  } else if (!store.get(attempt.leaseId)) throw Error("The attempt's lease is not held");
  const node = (lease: StoredLeaseRecord | undefined) =>
    key === null ? lease : lease?.children.find((entry) => entry.key === key);
  return {
    forward() {
      const lease = store.get(attempt.leaseId);
      const current = now();
      if (
        !lease ||
        !node(lease) ||
        !leaseNodeForward(lease, key, current) ||
        current >= deadlineAt - HELPER_FORWARD_MARGIN_MS
      )
        throw Error("The release helper may not begin forward work");
    },
    restoring() {
      const state = node(store.get(attempt.leaseId))?.state;
      if (state !== "held" && state !== "cancel_pending")
        throw Error("The release helper's lease no longer covers the services");
    },
    async settle(outcome) {
      if (key === null) return;
      await store.update((leases) => {
        const child = node(leases.find((entry) => entry.leaseId === attempt.leaseId));
        if (!child) throw Error("The release helper's lease child is gone");
        leaseRules.settle(leases, {
          leaseId: attempt.leaseId,
          key,
          settlement: releaseLeaseSettlement(executionRefSchema.parse(child.execution), {
            updateId: attempt.updateId,
            attemptId: attempt.attemptId,
            outcome,
          }),
        });
      });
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
 * The update's attempts, oldest first, from its `attempt-<n>.json` files.
 * Throws when one cannot be read or names another update.
 */
export function updateAttempts(infraDir: string, updateId: string): ReleaseAttemptRecord[] {
  const directory = coreServices.releaseUpdateDirectory(infraDir, updateId);
  return readdirSync(directory)
    .flatMap((name) => {
      const number = ATTEMPT_FILE.exec(name)?.[1];
      return number === undefined ? [] : [{ number: Number(number), name }];
    })
    .sort((a, b) => a.number - b.number)
    .map(({ name }) => {
      const attempt = releaseAttemptRecordSchema.parse(
        coreServices.readReleaseRecord(join(directory, name)),
      );
      if (attempt.updateId !== updateId) throw Error(`${name} names another update`);
      return attempt;
    });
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
  const attempts = updateAttempts(infraDir, updateId);
  const own = attempts.findIndex((entry) => entry.attemptId === attemptId);
  if (own < 0) throw Error("The resolve attempt is not among the update's attempts");
  const earlier = attempts
    .slice(0, own)
    .reverse()
    .find((entry) => entry.mode !== "resolve");
  if (!earlier) throw Error("The update has no interrupted attempt to resolve");
  return earlier;
}

export type RevertStep = 1 | 2 | 3 | 4 | 5 | 6;

/** A revert's phases, each mapped to the first step not yet done when it is the last one recorded. */
const REVERT_STEPS: Readonly<Record<string, RevertStep>> = {
  reverting: 1,
  "revert-engines": 2,
  "revert-restore": 3,
  "revert-restored": 4,
  "revert-release-services": 4,
  "revert-start": 5,
  soaking: 6,
};

/** The first revert step not yet done after a revert recorded `phase`; null for any other phase. */
function revertStepAfter(phase: string | null): RevertStep | null {
  return phase !== null && Object.hasOwn(REVERT_STEPS, phase)
    ? (REVERT_STEPS[phase] ?? null)
    : null;
}

/**
 * The phase the update's revert reached, from the progress an earlier
 * attempt left: a phase only a revert records counts as it is; `soaking`,
 * which an apply or finish records too, counts when the attempt that
 * recorded it was a revert, or a `resolve` of one; null otherwise. Throws
 * when the attempt files cannot be read.
 */
export function revertPhaseOf(
  infraDir: string,
  updateId: string,
  progress: Readonly<ReleaseProgress> | null,
): string | null {
  if (progress === null || revertStepAfter(progress.phase) === null) return null;
  if (progress.phase !== "soaking") return progress.phase;
  const owner = updateAttempts(infraDir, updateId).find(
    (attempt) => attempt.attemptId === progress.attemptId,
  );
  if (owner?.mode === "revert") return progress.phase;
  if (
    owner?.mode === "resolve" &&
    interruptedAttempt(infraDir, updateId, owner.attemptId).mode === "revert"
  )
    return progress.phase;
  return null;
}

/**
 * The first step the update's revert has not done, from the progress an
 * earlier attempt left (see `revertPhaseOf`); step 1 when no revert recorded
 * it. Throws when the attempt files cannot be read.
 */
export function earlierRevertStep(
  infraDir: string,
  updateId: string,
  progress: Readonly<ReleaseProgress> | null,
): RevertStep {
  return revertStepAfter(revertPhaseOf(infraDir, updateId, progress)) ?? 1;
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
