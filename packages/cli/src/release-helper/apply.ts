/**
 * `apply` mode: verify the candidate's images and the original generation,
 * read the database fingerprint, render and commit the candidate's
 * generation, and migrate. A failure before the first service is replaced
 * ends by the fingerprint: `contained` restores, `partial` keeps the
 * committed generation and leaves the API stopped, `unknown` does nothing
 * more.
 */
import { join } from "node:path";
import {
  RELEASE_PROGRESS_MESSAGE_BYTES,
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
  type ReleasePlanRecord,
  type ReleaseUpdateRecord,
  releasePlanRecordSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { adoptAttemptLease, type HelperClock, systemClock } from "./attempt";
import { migrateDatabase } from "./migrate";
import { candidateHead, failureOutcome, readDecidingFingerprint, restoreOriginal } from "./outcome";
import { ProgressWriter } from "./progress";
import { helperDocker, renderCandidate } from "./render";
import { terminalUpdateState, writeUpdateStatus } from "./status-file";

const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  let line = text.split(/\r?\n/).find((value) => value.trim()) ?? "failed";
  while (Buffer.byteLength(line) > RELEASE_PROGRESS_MESSAGE_BYTES) line = line.slice(0, -1);
  return line;
}

function readPlan(infraDir: string, update: ReleaseUpdateRecord): ReleasePlanRecord {
  return releasePlanRecordSchema.parse(
    coreServices.readReleaseRecord(
      join(coreServices.releasePlanDirectory(infraDir, update.to.manifestDigest), "plan.json"),
    ),
  );
}

/**
 * Every image of the candidate's five and of its plan is on the host, the
 * helper's own as the update names it, and the original generation is
 * current.
 */
async function verify(
  infraDir: string,
  update: ReleaseUpdateRecord,
  plan: ReleasePlanRecord,
): Promise<void> {
  const release = coreServices.parseReleaseManifest(update.to.manifest, update.to.imagePrefix);
  const references = new Set([
    ...coreServices.RELEASE_IMAGE_NAMES.map((name) => release.images[name]),
    ...plan.images,
  ]);
  for (const reference of references) {
    let id: string;
    try {
      id = (await helperDocker(["image", "inspect", "--format", "{{.Id}}", reference])).trim();
    } catch {
      throw Error(`Image ${reference} is not on the host`);
    }
    if (!IMAGE_ID.test(id)) throw Error(`Image ${reference} has no readable id`);
    if (reference === release.images["ops-agent"] && id !== update.to.helperImageId)
      throw Error(`Image ${reference} is not the helper image the update names`);
  }
  if (coreServices.currentConfigurationGeneration(infraDir) !== update.from.revisionId)
    throw Error("The current configuration generation is not the update's original");
}

export async function runApplyMode(input: {
  rootDir: string;
  attempt: ReleaseAttemptRecord;
  update: ReleaseUpdateRecord;
  signal: AbortSignal;
  clock?: HelperClock;
}): Promise<ReleaseOutcome> {
  const { rootDir, attempt, update, signal } = input;
  const clock = input.clock ?? systemClock;
  const infraDir = join(rootDir, "infra", "docker");
  const lease = await adoptAttemptLease({ infraDir, attempt, clock });
  const progress = new ProgressWriter(infraDir, attempt, clock);
  const status = (outcome: ReleaseOutcome | null) =>
    writeUpdateStatus(
      infraDir,
      {
        state: outcome === null ? "updating" : terminalUpdateState(outcome),
        fromRelease: update.from.releaseId,
        toRelease: update.to.releaseId,
        outcome,
      },
      clock,
    );
  status(null);
  progress.record({ phase: "verifying" });
  let observed: readonly string[] = coreServices.RELEASE_PINNED_SERVICE_IDS;

  const end = async (outcome: ReleaseOutcome, message: string | null): Promise<ReleaseOutcome> => {
    let final = outcome;
    let text = message;
    try {
      await progress.observeServices(observed);
    } catch (error) {
      final = "unknown";
      text = messageOf(`The services could not be observed: ${messageOf(error)}`);
    }
    progress.record({ outcome: final, message: text });
    status(final);
    await lease.settle(final);
    return final;
  };

  try {
    const plan = readPlan(infraDir, update);
    observed = plan.recreate;
    await verify(infraDir, update, plan);
  } catch (error) {
    return end("contained", messageOf(error));
  }
  const before = await readDecidingFingerprint(infraDir, update, clock);
  if (!before) return end("contained", "The database fingerprint could not be read");
  progress.record({
    fingerprintBefore: {
      newestMigrationAt: before.newestMigrationAt,
      extensionMigrations: { ...before.extensionMigrations },
    },
  });

  const forward = () => {
    lease.forward();
    signal.throwIfAborted();
  };
  let committedRevisionId: string | null = null;
  let stoppedApiContainerId: string | null = null;
  const committed = (revisionId: string) => {
    committedRevisionId = revisionId;
    progress.record({ committedRevisionId: revisionId, phase: "committed" });
  };

  let decided: { outcome: ReleaseOutcome; message: string | null } | null = null;
  let failure: unknown = null;
  try {
    forward();
    progress.record({ phase: "rendering" });
    let render: Awaited<ReturnType<typeof renderCandidate>>;
    try {
      render = await renderCandidate({
        rootDir,
        update,
        commit: true,
        expectedCurrentRevisionId: update.from.revisionId,
      });
    } catch (error) {
      if (
        error instanceof coreServices.ConfigurationGenerationError &&
        error.result.outcome === "committed"
      )
        committed(error.result.revisionId);
      throw error;
    }
    committed(render.revisionId);
    const revisionId = render.revisionId;
    const migration = await migrateDatabase({
      infraDir,
      update,
      committedRevisionId: revisionId,
      before,
      lease,
      progress,
      stoppedApi: (containerId) => {
        stoppedApiContainerId = containerId;
      },
      signal,
      clock,
    });
    if (migration === "unknown")
      decided = { outcome: "unknown", message: "The database migration's outcome is unknown" };
    else if (migration === "restored")
      decided = { outcome: "contained", message: "The database migration did not complete" };
    else {
      forward();
      throw Error("This release helper does not replace services");
    }
  } catch (error) {
    failure = error;
  }

  if (!decided) {
    const after = await readDecidingFingerprint(infraDir, update, clock);
    decided = {
      outcome: failureOutcome({
        before,
        after,
        replacedAny: false,
        candidateHead: candidateHead(update),
      }),
      message: messageOf(failure),
    };
  }
  if (decided.outcome === "contained") {
    progress.record({ phase: "restoring" });
    try {
      await restoreOriginal({
        infraDir,
        update,
        stoppedApiContainerId,
        committedRevisionId,
        lease,
      });
    } catch (error) {
      return end("unknown", messageOf(`The restore failed: ${messageOf(error)}`));
    }
  }
  return end(decided.outcome, decided.message);
}
