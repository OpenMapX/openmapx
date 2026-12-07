/**
 * `apply` mode: verify the candidate's images and the original generation,
 * read the database fingerprint, render and commit the candidate's
 * generation, migrate, replace the affected services and soak them. Success
 * is `committed`. A failure ends by the fingerprint: `contained` restores,
 * `rolled_back` restores and recreates the replaced services from the
 * original generation, `partial` keeps the committed generation (and brings
 * back a working agent), `unknown` does nothing more.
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
import {
  candidateHead,
  failureOutcome,
  type RestoreResult,
  readDecidingFingerprint,
  restoreOriginal,
} from "./outcome";
import { ProgressWriter } from "./progress";
import { helperDocker, renderCandidate } from "./render";
import {
  affectedServices,
  agentHealthy,
  recreateAgentFromGeneration,
  replaceServices,
  rollbackServices,
  soakServices,
} from "./replace";
import { terminalUpdateState, writeUpdateStatus } from "./status-file";

const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const API = coreServices.CORE_SERVICE_ID.api;
const AGENT = coreServices.CORE_SERVICE_ID.opsAgent;
/** The service phases of a replacement that a rollback undoes. */
const REPLACEMENT_PHASES = new Set(["recreate_attempted", "verified"]);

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
      const affected = await affectedServices(infraDir, revisionId);
      observed = [...new Set([...observed, ...affected])];
      const replacement = await replaceServices({
        infraDir,
        revisionId,
        serviceIds: affected,
        lease,
        progress,
        signal,
        clock,
      });
      if (replacement.failed !== null) {
        progress.record({ failedService: replacement.failed });
        throw Error(replacement.message ?? `${replacement.failed} failed`);
      }
      forward();
      const soak = await soakServices({
        infraDir,
        serviceIds: replacement.replaced,
        verifiedAt: replacement.verifiedAt,
        restartCounts: replacement.restartCounts,
        progress,
        signal,
        clock,
      });
      if (soak.failed !== null) {
        progress.record({ failedService: soak.failed });
        throw Error(soak.message ?? `${soak.failed} failed`);
      }
      decided = { outcome: "committed", message: null };
    }
  } catch (error) {
    failure = error;
  }

  const touched = progress.current.services
    .filter((service) => REPLACEMENT_PHASES.has(service.phase))
    .map((service) => service.id);
  if (!decided) {
    const after = await readDecidingFingerprint(infraDir, update, clock);
    decided = {
      outcome: failureOutcome({
        before,
        after,
        replacedAny: touched.length > 0,
        candidateHead: candidateHead(update),
      }),
      message: messageOf(failure),
    };
  }
  const { outcome, message } = decided;
  if (outcome === "contained" || outcome === "rolled_back") {
    progress.record({ phase: "restoring" });
    let restore: RestoreResult;
    try {
      restore = await restoreOriginal({
        infraDir,
        update,
        // A replaced API container is recreated from the original generation instead.
        stoppedApiContainerId: touched.includes(API) ? null : stoppedApiContainerId,
        committedRevisionId,
        lease,
      });
    } catch (error) {
      return end("unknown", messageOf(`The restore failed: ${messageOf(error)}`));
    }
    const routes =
      restore.routesRestored === false
        ? "the original generation recorded no Traefik routes to restore"
        : null;
    const noted = (text: string | null) =>
      routes === null ? text : messageOf(text === null ? routes : `${text}; ${routes}`);
    if (outcome === "contained") return end(outcome, noted(message));
    if (restore.conflict)
      return end(
        "unknown",
        messageOf(
          `${message}; another configuration generation became current, so nothing was rolled back`,
        ),
      );
    const rolledBack = await rollbackServices({
      infraDir,
      fromRevisionId: update.from.revisionId,
      serviceIds: touched,
      lease,
      progress,
      signal,
      clock,
    });
    if (!rolledBack)
      return end("unknown", noted(messageOf(`${message}; a service could not be rolled back`)));
    return end(outcome, noted(message));
  }
  if (outcome === "partial" && touched.includes(AGENT) && !(await agentHealthy())) {
    try {
      await recreateAgentFromGeneration({
        infraDir,
        revisionId: update.from.revisionId,
        lease,
        clock,
      });
    } catch (error) {
      return end(
        "unknown",
        messageOf(`${message}; the agent could not be recreated: ${messageOf(error)}`),
      );
    }
  }
  return end(outcome, message);
}
