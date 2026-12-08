/**
 * `resolve` mode: continues the update's interrupted attempt from what it
 * observes. The pointer, the containers' generations, leftover migration
 * containers and the interrupted attempt's progress say where that attempt
 * stopped; the fingerprint, read with the five-minute retry, decides an
 * interrupted migration. Failures then end as an apply's do.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
  type ReleaseProgress,
  type ReleaseUpdateRecord,
  releaseAttemptRecordSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import {
  type AttemptState,
  beginAttempt,
  continueFromMigration,
  continueFromVerify,
  continueReplacement,
  continueRestore,
  continueSoak,
  endAttempt,
  messageOf,
  pendingServices,
  unrecordedCommit,
} from "./apply";
import { type HelperClock, systemClock } from "./attempt";
import { leftoverMigrations, stoppedApiContainer } from "./migrate";

export type ResumePoint =
  /** The pointer is at the original generation and nothing was committed. */
  | { from: "verify" }
  /** The pointer is at a generation this update committed that no progress recorded. */
  | { from: "commit-recorded"; revisionId: string }
  /** A leftover migration container, or the migration's phase, or a commit not yet migrated. */
  | { from: "migration" }
  /** The services of the affected set not yet verified. */
  | { from: "replace"; pending: string[] }
  | { from: "soak" }
  /** The interrupted attempt was restoring after a failure. */
  | { from: "restore" }
  /** The first step of an interrupted revert not yet done. */
  | { from: "revert-step"; step: 1 | 2 | 3 | 4 | 5 | 6 };

const ANOTHER_GENERATION = "another configuration generation is current";
const ATTEMPT_FILE = /^attempt-([1-9][0-9]{0,5})\.json$/;

/** A revert's phases, each mapped to the first step not yet done when it is the last one recorded. */
const REVERT_STEPS: Readonly<Record<string, 1 | 2 | 3 | 4 | 5 | 6>> = {
  reverting: 1,
  "revert-engines": 2,
  "revert-restore": 3,
  "revert-restored": 4,
  "revert-release-services": 4,
  "revert-start": 5,
  soaking: 6,
};

/**
 * The attempt `attemptId` continues: the newest attempt of the update before
 * it that is not itself a `resolve`. Throws when there is none.
 */
export function interruptedAttempt(
  infraDir: string,
  updateId: string,
  attemptId: string,
): ReleaseAttemptRecord {
  const directory = coreServices.releaseUpdateDirectory(infraDir, updateId);
  const attempts = readdirSync(directory)
    .flatMap((name) => {
      const number = ATTEMPT_FILE.exec(name)?.[1];
      return number === undefined ? [] : [{ number: Number(number), name }];
    })
    .sort((a, b) => a.number - b.number)
    .map(({ name }) =>
      releaseAttemptRecordSchema.parse(coreServices.readReleaseRecord(join(directory, name))),
    );
  const own = attempts.findIndex((entry) => entry.attemptId === attemptId);
  if (own < 0) throw Error("The resolve attempt is not among the update's attempts");
  const earlier = attempts
    .slice(0, own)
    .reverse()
    .find((entry) => entry.mode !== "resolve");
  if (!earlier || earlier.updateId !== updateId)
    throw Error("The update has no interrupted attempt to resolve");
  return earlier;
}

/**
 * Where the interrupted attempt stopped. For a revert: the step its last
 * phase leaves next. For an apply or finish, from the pointer and the
 * progress: a pointer at the original generation with nothing committed is
 * `verify`; a pointer at a generation no progress recorded is
 * `commit-recorded` only when it is an unrecorded commit of this update;
 * otherwise the pointer must be the recorded commit, and the phase, leftover
 * migration containers and the containers' generations say what follows.
 * Throws when another generation is current.
 */
export async function observeResumePoint(input: {
  infraDir: string;
  update: ReleaseUpdateRecord;
  interrupted: ReleaseAttemptRecord;
  progress: ReleaseProgress | null;
}): Promise<ResumePoint> {
  const { infraDir, update, progress } = input;
  const phase = progress?.phase ?? null;
  if (input.interrupted.mode === "revert")
    return { from: "revert-step", step: (phase !== null && REVERT_STEPS[phase]) || 1 };
  if (phase === "restoring" || phase === "rolling_back") return { from: "restore" };
  const current = coreServices.currentConfigurationGeneration(infraDir);
  if (current === null) throw Error("No configuration generation is current");
  const committed = progress?.committedRevisionId ?? null;
  if (current === update.from.revisionId)
    return committed === null ? { from: "verify" } : { from: "restore" };
  if (committed === null) {
    if (unrecordedCommit(infraDir, update, current))
      return { from: "commit-recorded", revisionId: current };
    throw Error(`The update's commit is not current: ${ANOTHER_GENERATION}`);
  }
  if (current !== committed)
    throw Error(`The update's commit is not current: ${ANOTHER_GENERATION}`);
  if (phase === "soaking") return { from: "soak" };
  if (phase === "migrating" || (await leftoverMigrations()).length > 0)
    return { from: "migration" };
  if (phase === "migrated" || phase === "replacing")
    return {
      from: "replace",
      pending: await pendingServices(infraDir, committed, progress?.services ?? []),
    };
  return { from: "migration" };
}

export async function runResolveMode(input: {
  rootDir: string;
  attempt: ReleaseAttemptRecord;
  update: ReleaseUpdateRecord;
  signal: AbortSignal;
  clock?: HelperClock;
}): Promise<ReleaseOutcome> {
  const { attempt, update } = input;
  if (attempt.mode !== "resolve") throw Error("Not a resolve attempt");
  const clock = input.clock ?? systemClock;
  const { run, earlier } = await beginAttempt({ ...input, clock, phase: "resolving", seed: true });
  run.observed = [
    ...new Set([...run.observed, ...(earlier?.services ?? []).map((service) => service.id)]),
  ];

  let point: ResumePoint;
  let state: AttemptState | null = null;
  let migrationInterrupted = false;
  try {
    const interrupted = interruptedAttempt(run.infraDir, update.updateId, attempt.attemptId);
    if (earlier !== null && earlier.attemptId === interrupted.attemptId && earlier.outcome !== null)
      return endAttempt(run, earlier.outcome, earlier.message);
    point = await observeResumePoint({
      infraDir: run.infraDir,
      update,
      interrupted,
      progress: earlier,
    });
    if (point.from !== "verify" && point.from !== "revert-step") {
      const before = earlier?.fingerprintBefore;
      if (!before) throw Error("The interrupted attempt recorded no database fingerprint");
      const pointerMoved =
        coreServices.currentConfigurationGeneration(run.infraDir) !== update.from.revisionId;
      state = {
        before: {
          newestMigrationAt: before.newestMigrationAt,
          extensionMigrations: {
            count: before.extensionMigrations.count,
            newestAppliedAt: before.extensionMigrations.newestAppliedAt,
          },
        },
        // A pointer already back at the original generation need not move.
        committedRevisionId: pointerMoved ? (earlier?.committedRevisionId ?? null) : null,
        stoppedApiContainerId: await stoppedApiContainer(earlier?.services ?? []),
      };
      if (point.from === "migration")
        migrationInterrupted =
          earlier?.phase === "migrating" || (await leftoverMigrations()).length > 0;
    }
  } catch (error) {
    return endAttempt(run, "unknown", messageOf(error));
  }

  switch (point.from) {
    case "verify":
      return continueFromVerify(run);
    case "revert-step":
      return endAttempt(run, "unknown", "This helper cannot continue an interrupted revert");
  }
  if (state === null) return endAttempt(run, "unknown", "The interrupted attempt is not readable");
  switch (point.from) {
    case "commit-recorded":
      state.committedRevisionId = point.revisionId;
      run.progress.record({ committedRevisionId: point.revisionId, phase: "committed" });
      return continueFromMigration(run, state, { interrupted: false });
    case "migration":
      return continueFromMigration(run, state, { interrupted: migrationInterrupted });
    case "replace":
      return continueReplacement(run, state, point.pending);
    case "soak":
      return continueSoak(run, state);
    case "restore":
      return continueRestore(
        run,
        state,
        earlier?.message ?? "The interrupted attempt was restoring after a failure",
      );
  }
}
