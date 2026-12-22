/**
 * How a failed update ends: the database fingerprint decides whether the
 * previous release can run again, and "Restore" puts back what this attempt
 * changed before the first service was replaced.
 */
import { dirname } from "node:path";
import type { ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { readInfraEnv } from "../lib/infra-env";
import { requireRecoveryGeneration } from "../lib/provider-baseline";
import type { AttemptLease, HelperClock } from "./attempt";
import { helperDocker } from "./render";

export type FailureOutcome = "contained" | "rolled_back" | "partial" | "unknown";

/**
 * Unchanged and nothing replaced: `contained`; unchanged and something
 * replaced: `rolled_back`; changed with the newest migration at either head
 * (a migration committed, or the new release ran integration migrations):
 * `partial`; unreadable, or changed to match neither head: `unknown`.
 */
export function failureOutcome(input: {
  before: coreServices.DatabaseFingerprint;
  after: coreServices.DatabaseFingerprint | null;
  replacedAny: boolean;
  candidateHead: coreServices.ReleaseDatabaseMigrationHead;
}): FailureOutcome {
  const { before, after } = input;
  if (!after) return "unknown";
  if (coreServices.sameFingerprint(before, after))
    return input.replacedAny ? "rolled_back" : "contained";
  if (
    after.newestMigrationAt === before.newestMigrationAt ||
    coreServices.fingerprintAtHead(after, input.candidateHead)
  )
    return "partial";
  return "unknown";
}

/**
 * Reads the database fingerprint through the original generation's Compose
 * file, retrying for up to five minutes while the read fails; null when it
 * still fails. A cancel does not cut the read short: it decides a restore.
 */
export async function readDecidingFingerprint(
  infraDir: string,
  update: ReleaseUpdateRecord,
  clock: HelperClock,
): Promise<coreServices.DatabaseFingerprint | null> {
  try {
    const composePath = coreServices.configurationGenerationComposeFile(
      infraDir,
      update.from.revisionId,
    );
    return await coreServices.readDatabaseFingerprint(infraDir, {
      run: async (args) => ({
        stdout: await helperDocker([
          ...coreServices.stackComposeArgs({ infraDir, composePath }),
          ...args,
        ]),
      }),
      now: () => clock.now(),
      sleep: (ms) => clock.sleep(ms),
    });
  } catch {
    return null;
  }
}

/** The candidate's database migration head, from the manifest the update names. */
export function candidateHead(
  update: ReleaseUpdateRecord,
): coreServices.ReleaseDatabaseMigrationHead {
  return coreServices.parseReleaseManifest(update.to.manifest, update.to.imagePrefix)
    .databaseMigrationHead;
}

/**
 * Restore: makes the original generation current again while the pointer
 * still names this attempt's commit, checked under the generation writer's
 * lock (a generation someone else made current is left alone and reported as
 * a conflict), then starts the API container stopped for the migration. Both
 * are restoring effects, permitted past every deadline while the lease holds.
 */
export async function restoreOriginal(input: {
  infraDir: string;
  update: ReleaseUpdateRecord;
  stoppedApiContainerId: string | null;
  committedRevisionId: string | null;
  lease: AttemptLease;
}): Promise<RestoreResult> {
  const { infraDir, update, committedRevisionId } = input;
  requireRecoveryGeneration(infraDir, update);
  const result: RestoreResult = { conflict: false, routesRestored: null };
  if (committedRevisionId !== null) {
    input.lease.restoring();
    try {
      const made = await coreServices.makeGenerationCurrent(infraDir, update.from.revisionId, {
        expectedCurrentRevisionId: committedRevisionId,
        // A selection `.env` pins stays pinned: `service-selection.json` is left alone.
        env: readInfraEnv(dirname(dirname(infraDir))),
      });
      result.routesRestored = made.routesRestored;
    } catch (error) {
      if (!(error instanceof coreServices.ConfigurationGenerationConflictError)) throw error;
      result.conflict = true;
    }
  }
  if (input.stoppedApiContainerId !== null) {
    input.lease.restoring();
    await helperDocker(["start", input.stoppedApiContainerId]);
  }
  return result;
}

/**
 * What a restore did with the pointer: `conflict` when another generation was
 * current and was left alone, `routesRestored` as `makeGenerationCurrent`
 * reported it (null when the pointer did not have to move back).
 */
export interface RestoreResult {
  conflict: boolean;
  routesRestored: boolean | null;
}
