/**
 * The migration step of an update: the candidate's own API image and command
 * migrate the database against the committed generation, before any
 * release-pinned service is replaced.
 */
import { RELEASE_MIGRATION_LABEL, type ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import type { AttemptLease, HelperClock } from "./attempt";
import { candidateHead, readDecidingFingerprint } from "./outcome";
import type { ProgressWriter } from "./progress";
import { helperDocker } from "./render";

export type MigrationResult = "skipped" | "migrated" | "restored" | "unknown";

const API = coreServices.CORE_SERVICE_ID.api;
/** The marker the installed CLI's migration step also stops; a label holds one value. */
const API_MIGRATION = `${RELEASE_MIGRATION_LABEL}=${API}`;
const UPDATE_LABEL = `${RELEASE_MIGRATION_LABEL}.update`;
/** The migration cancels its statement within seconds of SIGTERM; this allows for its rollback. */
const STOP_SECONDS = "60";
const POLL_MS = 5_000;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
/** The API image's migration entry point, run as the image runs its server. */
const MIGRATE_COMMAND = ["node", "--import", "tsx/esm", "dist/migrate.js"];

const PROJECT_FILTER = `label=com.docker.compose.project=${coreServices.STACK_PROJECT}`;

async function containersWith(filters: readonly string[]): Promise<string[]> {
  const ids = (
    await helperDocker([
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--quiet",
      ...[PROJECT_FILTER, ...filters].flatMap((filter) => ["--filter", filter]),
    ])
  )
    .split(/\s+/)
    .filter(Boolean);
  if (ids.some((id) => !CONTAINER_ID.test(id))) throw Error("Unreadable container list");
  return ids;
}

/**
 * Stops this update's migration container, if one runs; the transaction rolls
 * back. A restoring effect: it runs past the forward deadline and after a
 * cancel, and not at all once the lease no longer covers the services.
 */
async function stopMigration(updateId: string, lease: AttemptLease): Promise<void> {
  lease.restoring();
  const ids = await containersWith([`label=${UPDATE_LABEL}=${updateId}`]);
  if (ids.length > 0) await helperDocker(["stop", "-t", STOP_SECONDS, ...ids]);
}

/**
 * Migrates when the database is behind the candidate's head: stops leftover
 * migration containers (of any update, and the installed CLI's), stops the
 * running API container and reports its id, and runs the candidate's
 * migration with `docker compose run` against the committed generation. A
 * failed run, the forward deadline or a cancel stops the migration
 * container; the fingerprint, read with the five-minute retry, then decides:
 * unchanged is `restored`, at the candidate's head is `migrated`, anything
 * else `unknown`.
 */
export async function migrateDatabase(input: {
  infraDir: string;
  update: ReleaseUpdateRecord;
  committedRevisionId: string;
  before: coreServices.DatabaseFingerprint;
  lease: AttemptLease;
  progress: ProgressWriter;
  stoppedApi: (containerId: string) => void;
  signal: AbortSignal;
  clock: HelperClock;
}): Promise<MigrationResult> {
  const { infraDir, update, before, lease, progress, signal, clock } = input;
  const head = candidateHead(update);
  if (before.newestMigrationAt !== null && before.newestMigrationAt >= head.when) return "skipped";
  const forward = () => {
    lease.forward();
    signal.throwIfAborted();
  };

  const leftovers = await containersWith([`label=${API_MIGRATION}`]);
  if (leftovers.length > 0) {
    await helperDocker(["stop", "-t", STOP_SECONDS, ...leftovers]);
    await helperDocker(["rm", "-f", ...leftovers]).catch(() => undefined);
  }
  progress.record({ phase: "migrating" });

  forward();
  for (const id of await containersWith([
    `label=com.docker.compose.service=${API}`,
    "label=com.docker.compose.oneoff=False",
    "status=running",
  ])) {
    input.stoppedApi(id);
    progress.recordService(API, "stopped");
    await helperDocker(["stop", id]);
  }

  forward();
  const composePath = coreServices.configurationGenerationComposeFile(
    infraDir,
    input.committedRevisionId,
  );
  let exitCode: number | null = null;
  let settled = false;
  const done = execa(
    "docker",
    [
      ...coreServices.stackComposeArgs({ infraDir, composePath }),
      "run",
      "--rm",
      "-T",
      "--no-deps",
      // The candidate's images were pulled and verified before; a missing one fails here.
      "--pull",
      "never",
      "--label",
      API_MIGRATION,
      "--label",
      `${UPDATE_LABEL}=${update.updateId}`,
      API,
      ...MIGRATE_COMMAND,
    ],
    {
      env: coreServices.composeEnvironment(),
      extendEnv: false,
      reject: false,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  ).then(
    (result) => {
      exitCode = typeof result.exitCode === "number" ? result.exitCode : null;
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  let stopping = false;
  while (!settled) {
    if (!stopping) {
      try {
        forward();
      } catch {
        stopping = true;
      }
    }
    // A lease that no longer covers the services leaves the run to end by itself.
    if (stopping) await stopMigration(update.updateId, lease).catch(() => undefined);
    const wake = new AbortController();
    // Once stopping, an aborted signal no longer cuts the wait short.
    await Promise.race([
      done,
      clock.sleep(POLL_MS, stopping ? wake.signal : AbortSignal.any([wake.signal, signal])),
    ]);
    wake.abort();
  }

  if (exitCode === 0 && !stopping) {
    progress.record({ phase: "migrated" });
    return "migrated";
  }
  await stopMigration(update.updateId, lease).catch(() => undefined);
  const after = await readDecidingFingerprint(infraDir, update, clock);
  if (!after) return "unknown";
  if (coreServices.sameFingerprint(before, after)) return "restored";
  if (coreServices.fingerprintAtHead(after, head)) {
    progress.record({ phase: "migrated" });
    return "migrated";
  }
  return "unknown";
}
