/**
 * `resolve` mode: continues the update's interrupted attempt from what it
 * observes. The pointer, the containers' generations, leftover migration
 * containers and the interrupted attempt's progress say where that attempt
 * stopped; the fingerprint, read with the five-minute retry, decides an
 * interrupted migration. Failures then end as an apply's do. An interrupted
 * finish continues from its own phase as a finish does, and an interrupted
 * revert from its first step not yet done.
 */

import { join } from "node:path";
import type {
  ReleaseAttemptRecord,
  ReleaseOutcome,
  ReleaseProgress,
  ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { readInfraEnv } from "../lib/infra-env";
import { requireProviderBaseline } from "../lib/provider-baseline";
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
import { type HelperClock, interruptedAttempt, systemClock } from "./attempt";
import { continueFinish } from "./finish";
import { leftoverMigrations, stoppedApiContainer } from "./migrate";
import { continueRevert, keptRevertPhase, revertPreflight, UNREADABLE_ATTEMPTS } from "./revert";

export type ResumePoint =
  /** The pointer is at the original generation and nothing was committed. */
  | { from: "verify" }
  /** The pointer is at a generation this update committed that no progress recorded. */
  | { from: "commit-recorded"; revisionId: string }
  /** A leftover migration container, or the migration's phase, or a commit not yet migrated. */
  | { from: "migration" }
  /**
   * The services of the affected set not yet verified, or no longer in the
   * container the committed generation created for them.
   */
  | { from: "replace"; pending: string[] }
  /** The soak, with every replaced service still in the committed generation's container. */
  | { from: "soak" }
  /** The interrupted attempt was restoring after a failure. */
  | { from: "restore" }
  /** The first step of an interrupted revert not yet done. */
  | { from: "revert-step"; step: coreServices.RevertStep };

const ANOTHER_GENERATION = "another configuration generation is current";

/**
 * Where the interrupted attempt stopped. For a revert: the first step the
 * update's revert has not done, by the progress a revert (this one, or an
 * earlier one when this one recorded nothing) left. For an apply, from the pointer and the
 * progress: a pointer at the original generation with nothing committed is
 * `verify`; a pointer at a generation no progress recorded is
 * `commit-recorded` only when it is an unrecorded commit of this update;
 * otherwise the pointer must be the recorded commit, and the phase, leftover
 * migration containers and the containers' generations say what follows: an
 * interrupted soak resumes only when nothing is pending, so a service whose
 * container another generation created since is replaced again first.
 * Throws when another generation is current, or when a container of the
 * stack was not created from this installation's configuration.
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
    return {
      from: "revert-step",
      step: coreServices.earlierRevertStep(infraDir, update.updateId, progress),
    };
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
  if (phase === "soaking") {
    // The soak resumes only while the commit's own containers still run.
    const pending = await pendingServices(infraDir, committed, progress?.services ?? []);
    return pending.length === 0 ? { from: "soak" } : { from: "replace", pending };
  }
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
  const infraDir = join(input.rootDir, "infra", "docker");
  let interruptedMode: ReleaseAttemptRecord["mode"] | null = null;
  try {
    interruptedMode = interruptedAttempt(infraDir, update.updateId, attempt.attemptId).mode;
  } catch {
    // Left unknown: once the attempt has begun, it ends at once as unreadable.
  }
  // A revert's phase says which step is next: it stays until a step records its
  // own. While the attempt files cannot be read, the interrupted attempt may be
  // a revert, so its phase is kept as well.
  const kept = keptRevertPhase(infraDir, update.updateId);
  const { run, earlier, unreadable } = await beginAttempt({
    ...input,
    clock,
    phase: interruptedMode === "revert" || interruptedMode === null ? kept.phase : "resolving",
    seed: true,
  });
  // Only a missing progress means the interrupted attempt recorded nothing.
  if (unreadable)
    return endAttempt(run, "unknown", "The interrupted attempt's progress is unreadable");
  if (interruptedMode === null || kept.unreadable())
    return endAttempt(run, "unknown", UNREADABLE_ATTEMPTS);
  run.observed = [
    ...new Set([...run.observed, ...(earlier?.services ?? []).map((service) => service.id)]),
  ];

  let point: ResumePoint;
  let state: AttemptState | null = null;
  let migrationInterrupted = false;
  try {
    const interrupted = interruptedAttempt(run.infraDir, update.updateId, attempt.attemptId);
    const own = earlier !== null && earlier.attemptId === interrupted.attemptId;
    // A revert killed before its first record leaves an earlier revert's progress, whose step counts.
    if (earlier !== null && !own && interrupted.mode !== "revert")
      throw Error("The update's progress belongs to another attempt than the interrupted one");
    if (own && earlier?.outcome) return endAttempt(run, earlier.outcome, earlier.message);
    if (interrupted.mode === "finish") return continueFinish(run, earlier, { resumed: true });
    point = await observeResumePoint({
      infraDir: run.infraDir,
      update,
      interrupted,
      progress: earlier,
    });
    if (point.from !== "verify" && point.from !== "revert-step") {
      const before = earlier?.fingerprintBefore;
      if (!before) throw Error("The interrupted attempt recorded no database fingerprint");
      requireProviderBaseline(before.newestMigrationAt);
      const pointerMoved =
        coreServices.currentConfigurationGeneration(run.infraDir) !== update.from.revisionId;
      if (
        point.from === "commit-recorded" ||
        (point.from === "migration" && earlier?.phase === "committed")
      ) {
        const revisionId =
          point.from === "commit-recorded" ? point.revisionId : earlier?.committedRevisionId;
        if (!revisionId) throw Error("No committed generation to publish");
        run.progress.record({ committedRevisionId: revisionId, phase: "committed" });
        run.lease.forward();
        run.signal.throwIfAborted();
        await coreServices.makeGenerationCurrent(run.infraDir, revisionId, {
          expectedCurrentRevisionId: revisionId,
          env: readInfraEnv(run.rootDir),
        });
      }
      state = {
        before: {
          newestMigrationAt: before.newestMigrationAt,
          extensionMigrations: {
            count: before.extensionMigrations.count,
            newestAppliedAt: before.extensionMigrations.newestAppliedAt,
          },
        },
        // Restore must republish even if the pointer already moved back.
        committedRevisionId: pointerMoved
          ? run.progress.current.committedRevisionId
          : update.from.revisionId,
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
    case "revert-step": {
      const refused = await revertPreflight(run, point.step);
      if (refused !== null) return refused;
      return continueRevert(run, point.step);
    }
  }
  if (state === null) return endAttempt(run, "unknown", "The interrupted attempt is not readable");
  switch (point.from) {
    case "commit-recorded":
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
