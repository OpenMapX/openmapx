/**
 * The migration step of an update: the candidate's own API image and command
 * migrate the database against the committed generation, before any
 * release-pinned service is replaced.
 */
import { realpathSync } from "node:fs";
import { RELEASE_MIGRATION_LABEL, type ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { type AttemptLease, commitRevisionId, type HelperClock } from "./attempt";
import { candidateHead, readDecidingFingerprint } from "./outcome";
import { generationOf } from "./plan";
import type { ProgressWriter } from "./progress";
import { helperDocker, inspectListedContainers } from "./render";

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

/** The migration containers of the stack, of any update and the installed CLI's. */
export function leftoverMigrations(): Promise<string[]> {
  return containersWith([`label=${API_MIGRATION}`]);
}

const MIGRATION_FORMAT =
  '{"id":{{json .Id}},"running":{{json .State.Running}},"labels":{{json .Config.Labels}}}';

/** The text that explains a failed Docker call: its standard error, else its message. */
function reasonOf(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text =
    typeof stderr === "string" && stderr.trim()
      ? stderr
      : error instanceof Error
        ? error.message
        : String(error);
  return text.split(/\r?\n/).find((line) => line.trim()) ?? "failed";
}

/**
 * The stack's migration containers that run, each with whether `update`
 * started it: labelled with the update, a one-off of the API service, and
 * created from a generation the update committed in this installation
 * (`infraDir`), as the migration step's `compose run` labels it. A
 * container removed since it was listed has stopped. Throws when the list
 * or a container's state or labels cannot be read.
 */
async function runningMigrations(
  infraDir: string,
  update: ReleaseUpdateRecord,
): Promise<{ id: string; own: boolean }[]> {
  const ids = await leftoverMigrations();
  if (ids.length === 0) return [];
  if (new Set(ids).size < ids.length) throw Error("Unreadable container list");
  const infra = realpathSync(infraDir);
  let commits: Set<string> | null = null;
  const committed = (revisionId: string) => {
    commits ??= new Set(
      coreServices
        .listReleaseAttempts(infraDir, update.updateId)
        .map((attempt) => commitRevisionId(update.updateId, attempt.attemptId)),
    );
    return commits.has(revisionId);
  };
  const listed = new Set(ids);
  const inspected = new Set<string>();
  const running: { id: string; own: boolean }[] = [];
  for (const line of await inspectListedContainers(ids, MIGRATION_FORMAT)) {
    const value = JSON.parse(line) as { id?: unknown; running?: unknown; labels?: unknown };
    const id = value.id;
    const labels = value.labels as Record<string, unknown> | null | undefined;
    if (
      typeof id !== "string" ||
      !listed.has(id) ||
      inspected.has(id) ||
      typeof value.running !== "boolean" ||
      !labels ||
      typeof labels !== "object" ||
      Array.isArray(labels)
    )
      throw Error("Unreadable migration container");
    inspected.add(id);
    if (!value.running) continue;
    const generation = generationOf(
      infra,
      labels["com.docker.compose.project.config_files"],
      labels["com.docker.compose.project.working_dir"],
    );
    running.push({
      id,
      own:
        labels["com.docker.compose.project"] === coreServices.STACK_PROJECT &&
        labels["com.docker.compose.service"] === API &&
        labels["com.docker.compose.oneoff"] === "True" &&
        labels[RELEASE_MIGRATION_LABEL] === API &&
        labels[UPDATE_LABEL] === update.updateId &&
        generation !== null &&
        committed(generation),
    });
  }
  return running;
}

function foreignMigration(id: string): Error {
  return Error(
    `The migration container ${id.slice(0, 12)} runs but this update did not start it from this installation's configuration, so nothing stops it. Check where it came from and stop it, then try again.`,
  );
}

/**
 * Stops the migration container `update` started, when one still runs. A
 * killed attempt's `docker compose run` outlives it, and a restore stops
 * only service containers, so a revert calls this before any effect. Any
 * other running migration container (another update's, the installed
 * CLI's, another installation's) refuses before any effect; stopped ones
 * are left as they are. The stop is a restoring effect, checked against the
 * lease just before it. Throws unless no migration container of the stack
 * is then seen running.
 */
export async function stopUpdateMigration(input: {
  infraDir: string;
  update: ReleaseUpdateRecord;
  lease: AttemptLease;
}): Promise<void> {
  const { infraDir, update, lease } = input;
  const running = await runningMigrations(infraDir, update);
  const foreign = running.find((container) => !container.own);
  if (foreign) throw foreignMigration(foreign.id);
  if (running.length === 0) return;
  lease.restoring();
  let failed: unknown = null;
  await helperDocker([
    "stop",
    "-t",
    STOP_SECONDS,
    ...running.map((container) => container.id),
  ]).catch((error: unknown) => {
    // One removed since the listing fails the stop; the reading below decides.
    failed = error;
  });
  const left = await runningMigrations(infraDir, update);
  const unproved = left.find((container) => container.own);
  if (unproved)
    throw Error(
      `The migration container ${unproved.id.slice(0, 12)} could not be proved stopped${failed === null ? "" : ` after docker stop failed: ${reasonOf(failed)}`}. Check that it no longer runs, then try again.`,
    );
  const appeared = left.find((container) => !container.own);
  if (appeared) throw foreignMigration(appeared.id);
}

/** Stops and removes every leftover migration container; returns their ids. */
async function stopLeftoverMigrations(): Promise<string[]> {
  const leftovers = await leftoverMigrations();
  if (leftovers.length > 0) {
    await helperDocker(["stop", "-t", STOP_SECONDS, ...leftovers]);
    await helperDocker(["rm", "-f", ...leftovers]).catch(() => undefined);
  }
  return leftovers;
}

/**
 * The API container an interrupted migration step stopped: the stack's
 * exited `api` service container, when the progress records the API as
 * stopped. Null otherwise.
 */
export async function stoppedApiContainer(
  services: readonly { id: string; phase: string }[],
): Promise<string | null> {
  if (services.find((service) => service.id === API)?.phase !== "stopped") return null;
  const ids = await containersWith([
    `label=com.docker.compose.service=${API}`,
    "label=com.docker.compose.oneoff=False",
    "status=exited",
  ]);
  if (ids.length > 1) throw Error("The stopped API containers cannot be told apart");
  return ids[0] ?? null;
}

/**
 * Decides a migration an earlier attempt left interrupted: stops leftover
 * migration containers, then reads the fingerprint with the five-minute
 * retry. Unchanged is `restored`, at the candidate's head `migrated`,
 * anything else, or unreadable, `unknown`.
 */
export async function decideInterruptedMigration(input: {
  infraDir: string;
  update: ReleaseUpdateRecord;
  before: coreServices.DatabaseFingerprint;
  lease: AttemptLease;
  progress: ProgressWriter;
  clock: HelperClock;
}): Promise<MigrationResult> {
  const { infraDir, update, before, progress, clock } = input;
  input.lease.restoring();
  await stopLeftoverMigrations();
  const after = await readDecidingFingerprint(infraDir, update, clock);
  if (!after) return "unknown";
  if (coreServices.sameFingerprint(before, after)) return "restored";
  if (coreServices.fingerprintAtHead(after, candidateHead(update))) {
    progress.record({ phase: "migrated" });
    return "migrated";
  }
  return "unknown";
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

  await stopLeftoverMigrations();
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
