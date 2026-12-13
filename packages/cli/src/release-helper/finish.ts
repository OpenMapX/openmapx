/**
 * `finish` mode: completes an open update with the candidate's code. It makes
 * the generation the update committed current again if it is not, migrates
 * when the database is behind the candidate's head, replaces the services the
 * committed generation still has to replace and soaks them. Success is
 * `committed`; a failure ends `partial` or `unknown` and never moves the
 * pointer back.
 */
import type {
  ReleaseAttemptRecord,
  ReleaseOutcome,
  ReleaseProgress,
  ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { readInfraEnv } from "../lib/infra-env";
import {
  type AttemptRun,
  type AttemptState,
  beginAttempt,
  continueFromMigration,
  continueReplacement,
  continueSoak,
  endAttempt,
  messageOf,
  pendingServices,
  unrecordedCommit,
} from "./apply";
import { commitRevisionId, type HelperClock, systemClock } from "./attempt";
import { leftoverMigrations, stoppedApiContainer } from "./migrate";
import { candidateHead, readDecidingFingerprint } from "./outcome";

/**
 * Finishes the update from the progress `earlier` left. `resumed`: that
 * progress is an interrupted finish's own, so its phase says where to
 * continue; otherwise the finish starts at the pointer.
 */
export async function continueFinish(
  run: AttemptRun,
  earlier: Readonly<ReleaseProgress> | null,
  options: { resumed: boolean },
): Promise<ReleaseOutcome> {
  run.restoreOnFailure = false;
  let committed = earlier?.committedRevisionId ?? null;
  const recorded = earlier?.fingerprintBefore ?? null;
  if (
    committed === null &&
    earlier &&
    !earlier.failedService &&
    earlier.services.every((service) => service.phase === "observed")
  ) {
    try {
      const current = coreServices.currentConfigurationGeneration(run.infraDir);
      const attempts = coreServices.listReleaseAttempts(run.infraDir, run.update.updateId);
      const history = attempts.slice(0, -1);
      if (
        attempts.at(-1)?.attemptId === run.attemptId &&
        history[0]?.mode === "apply" &&
        history.some((attempt) => attempt.attemptId === earlier.attemptId) &&
        // Recovery attempts keep the checkpoint until their first effect.
        history.slice(1).every((attempt) => attempt.mode !== "apply")
      ) {
        const retained = new Set(coreServices.retainedRevisionIds(run.infraDir));
        if (
          current === run.update.from.revisionId &&
          (earlier.phase === "verifying" || (earlier.phase === "rendering" && recorded)) &&
          history.every((attempt) => {
            const id = commitRevisionId(run.update.updateId, attempt.attemptId);
            if (earlier.services.some((service) => service.generation === id)) return false;
            // Rendering saves a complete directory before switching the pointer.
            return (
              !retained.has(id) ||
              (earlier.phase === "rendering" &&
                (attempt.mode === "apply" || attempt.mode === "resolve") &&
                unrecordedCommit(run.infraDir, run.update, id))
            );
          })
        ) {
          if (recorded) {
            const now = await readDecidingFingerprint(run.infraDir, run.update, run.clock);
            if (!now || !coreServices.sameFingerprint(recorded, now))
              return endAttempt(
                run,
                "unknown",
                "Check database availability and migration state, then retry openmapx update finish.",
              );
          }
          return endAttempt(run, "contained", earlier.message);
        }
        if (
          current &&
          earlier.phase === "rendering" &&
          unrecordedCommit(run.infraDir, run.update, current)
        ) {
          committed = current;
          run.progress.record({ phase: "committed", committedRevisionId: committed });
        }
      }
    } catch (error) {
      return endAttempt(run, "unknown", messageOf(error));
    }
  }
  if (committed === null)
    return endAttempt(
      run,
      "unknown",
      "No safe commit was identified, so there is nothing to finish. Run openmapx update status and check the recorded generation and database before retrying.",
    );
  if (recorded === null)
    return endAttempt(run, "unknown", "The update recorded no database fingerprint");
  const services = earlier?.services ?? [];
  run.observed = [...new Set([...run.observed, ...services.map((service) => service.id)])];

  let state: AttemptState;
  let leftovers: boolean;
  try {
    const current = coreServices.currentConfigurationGeneration(run.infraDir);
    run.lease.forward();
    run.signal.throwIfAborted();
    await coreServices.makeGenerationCurrent(run.infraDir, committed, {
      expectedCurrentRevisionId: current,
      env: readInfraEnv(run.rootDir),
    });
    run.progress.record({
      phase: "committed",
      committedRevisionId: committed,
      failedService: null,
    });
    state = {
      before: {
        newestMigrationAt: recorded.newestMigrationAt,
        extensionMigrations: {
          count: recorded.extensionMigrations.count,
          newestAppliedAt: recorded.extensionMigrations.newestAppliedAt,
        },
      },
      committedRevisionId: committed,
      stoppedApiContainerId: await stoppedApiContainer(services),
    };
    leftovers = (await leftoverMigrations()).length > 0;
  } catch (error) {
    return endAttempt(run, "unknown", messageOf(error));
  }

  const phase = options.resumed ? (earlier?.phase ?? null) : null;
  if (phase !== "soaking" && (phase === "migrating" || leftovers))
    return continueFromMigration(run, state, { interrupted: true });
  let pending: string[];
  try {
    pending = await pendingServices(run.infraDir, committed, run.progress.current.services);
  } catch (error) {
    return endAttempt(run, "unknown", messageOf(error));
  }
  // The soak resumes only while the commit's own containers still run.
  if (phase === "soaking")
    return pending.length === 0
      ? continueSoak(run, state)
      : continueReplacement(run, state, pending);
  if (phase === "migrated" || phase === "replacing")
    return continueReplacement(run, state, pending);
  const now = await readDecidingFingerprint(run.infraDir, run.update, run.clock);
  if (!now) return endAttempt(run, "unknown", "The database fingerprint could not be read");
  const head = candidateHead(run.update);
  if (now.newestMigrationAt !== null && now.newestMigrationAt >= head.when)
    return continueReplacement(run, state, pending);
  return continueFromMigration(run, state, { interrupted: false });
}

export async function runFinishMode(input: {
  rootDir: string;
  attempt: ReleaseAttemptRecord;
  update: ReleaseUpdateRecord;
  signal: AbortSignal;
  clock?: HelperClock;
}): Promise<ReleaseOutcome> {
  if (input.attempt.mode !== "finish") throw Error("Not a finish attempt");
  const clock = input.clock ?? systemClock;
  const { run, earlier, unreadable } = await beginAttempt({
    ...input,
    clock,
    phase: "finishing",
    seed: true,
  });
  if (unreadable) return endAttempt(run, "unknown", "The update's progress is unreadable");
  // A finish that ends `committed` leaves the committed generation's data
  // links owed when the update's maintenance settled `partial` or `unknown`
  // with no links recorded. The helper has no network to reach data-manager,
  // so the agent applies them once it sees this outcome, whoever launched the
  // attempt, and never after the update was `reverted`.
  return continueFinish(run, earlier, { resumed: false });
}
