/**
 * The restore test: loads a backup's platform database dump into a throwaway
 * PostgreSQL container and records whether it loads, without touching the
 * instance.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { services as coreServices } from "@openmapx/core/server";
import {
  filesystemFor,
  instanceStorageRoots,
  MEASURABLE_DOCKER_DRIVERS,
  measureStorage,
  storageLevel,
} from "@openmapx/core/storage";
import { execa } from "execa";
import { readBackupManifest, UNMEASURED_DOCKER_MESSAGE } from "./backup-common";
import { cliProcessOptions } from "./execution-deadline";

/** Every container and volume a restore test creates carries this label, its value the test's nonce. */
export const BACKUP_VERIFY_LABEL = "openmapx.backup-verify";
/** A test's container and volume are both named this, followed by its nonce. */
export const BACKUP_VERIFY_NAME_PREFIX = "openmapx-backup-verify-";
/** The exit code when a restore or another test holds the lock. */
export const RESTORE_TEST_BUSY_EXIT_CODE = 75;
export const IMAGE_MISSING_MESSAGE = "The postgis image is not present on this host";
/** The short name `openmapx control status` and `control clear --lock` give the restore-test lock. */
export const RESTORE_TEST_LOCK_NAME = "restore-test";
export const RESTORE_LOCK_PURPOSE = "backup-restore";
export const RESTORE_LOCK_RECOVERY =
  "If the holder has stopped, see https://docs.openmapx.org/administration/backup-and-restore/#if-a-restore-lock-remains";

export type RestoreTestResult = coreServices.RestoreTestResult;

export interface DockerCallOptions {
  /** Bytes for the command's standard input. */
  stdin?: Readable;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** A removal that must run even after the command's deadline or cancellation. */
  cleanup?: true;
}
export type DockerRunner = (
  args: string[],
  options?: DockerCallOptions,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

/** A live restore or a restore test holds the lock. */
export class RestoreTestBusyError extends Error {}

/** No session of the superuser searches a schema whose owner could name its own code there. */
const CATALOGS_ONLY = `PGOPTIONS=${coreServices.SUPERUSER_PGOPTIONS}`;
const READY_TIMEOUT_MS = 2 * 60_000;
const STEP_TIMEOUT_MS = 60_000;
const NONCE = /^[a-f0-9]{16}$/;
const LOCK_PURPOSE = "backup-restore-test";

/** Docker through execa, feeding `stdin` when given; a closed stdin is no failure, the exit status decides. */
export const defaultRestoreTestDocker: DockerRunner = async (args, options = {}) => {
  const base = options.cleanup
    ? {
        timeout: options.timeoutMs ?? STEP_TIMEOUT_MS,
        env: { OPENMAPX_CONTROL_EXECUTION: undefined, OPENMAPX_CONTROL_CHILD: undefined },
      }
    : cliProcessOptions(options.timeoutMs);
  const deadline = "cancelSignal" in base ? base.cancelSignal : undefined;
  const signals = [deadline, options.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const sub = execa("docker", args, {
    ...base,
    ...(signals.length > 0 ? { cancelSignal: AbortSignal.any(signals) } : {}),
    forceKillAfterDelay: 2_000,
    reject: false,
    stdin: options.stdin ? "pipe" : "ignore",
  });
  const feed =
    options.stdin && sub.stdin
      ? pipeline(options.stdin, sub.stdin).catch((error: NodeJS.ErrnoException) => {
          if (
            !["EPIPE", "ERR_STREAM_PREMATURE_CLOSE", "ERR_STREAM_DESTROYED"].includes(
              error.code ?? "",
            )
          )
            throw error;
        })
      : Promise.resolve();
  const [result] = await Promise.all([sub, feed]);
  return {
    exitCode: typeof result.exitCode === "number" ? result.exitCode : 1,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
};

function names(stdout: string): string[] {
  return [
    ...new Set(
      stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
}

async function labelledContainers(runDocker: DockerRunner): Promise<string[]> {
  const listed = await runDocker(
    ["ps", "-aq", "--no-trunc", "--filter", `label=${BACKUP_VERIFY_LABEL}`],
    { cleanup: true },
  );
  if (listed.exitCode !== 0) throw Error("Docker could not list the restore test's containers");
  return names(listed.stdout);
}

async function labelledVolumes(runDocker: DockerRunner): Promise<string[]> {
  const listed = await runDocker(
    ["volume", "ls", "-q", "--filter", `label=${BACKUP_VERIFY_LABEL}`],
    { cleanup: true },
  );
  if (listed.exitCode !== 0) throw Error("Docker could not list the restore test's volumes");
  return names(listed.stdout);
}

/**
 * Removes every container and volume an earlier restore test left, found by
 * their label, and returns how many it removed. A removal that names one
 * already gone is no failure; what is still listed afterwards is. The
 * caller holds the restore-test lock, so no running test loses its own.
 */
export async function removeRestoreTestLeftovers(runDocker: DockerRunner): Promise<number> {
  let removed = 0;
  const containers = await labelledContainers(runDocker);
  if (containers.length > 0) {
    await runDocker(["rm", "-f", "-v", ...containers], { cleanup: true });
    const left = await labelledContainers(runDocker);
    if (left.some((id) => containers.includes(id)))
      throw Error("Docker could not remove a container an earlier restore test left");
    removed += containers.length;
  }
  const volumes = await labelledVolumes(runDocker);
  if (volumes.length > 0) {
    await runDocker(["volume", "rm", "-f", ...volumes], { cleanup: true });
    const left = await labelledVolumes(runDocker);
    if (left.some((name) => volumes.includes(name)))
      throw Error("Docker could not remove a volume an earlier restore test left");
    removed += volumes.length;
  }
  return removed;
}

/** Runs `run` holding the restore-test lock; another holder refuses it at once as busy. */
export async function withRestoreTestLock<T>(
  infraDir: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const path = join(infraDir, coreServices.BACKUP_RESTORE_TEST_LOCK_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    return await coreServices.withRecoverableLock(
      path,
      {
        purpose: LOCK_PURPOSE,
        name: RESTORE_TEST_LOCK_NAME,
        waitMs: 0,
        ...(signal ? { signal } : {}),
      },
      run,
    );
  } catch (error) {
    if (error instanceof coreServices.LockBusyError) {
      const cause =
        error.holder?.purpose === RESTORE_LOCK_PURPOSE
          ? "A backup restore is running"
          : error.holder?.purpose === LOCK_PURPOSE
            ? "Another restore test is running"
            : "The restore-test lock is held";
      const details = error.holder ? ` (${coreServices.lockHolderDetails(error.holder)})` : "";
      throw new RestoreTestBusyError(
        `${cause}${details}. Check openmapx control status on the host and wait for the operation to finish. ${RESTORE_LOCK_RECOVERY}`,
      );
    }
    throw error;
  }
}

/** A pinned `postgis` reference, read from its built-in service file. */
function referencePostgisImage(infraDir: string): string {
  const source = coreServices.builtInServiceManifestSource(dirname(dirname(infraDir)));
  const manifest = JSON.parse(readFileSync(source.manifestPath("postgis"), "utf8")) as {
    container?: { image?: unknown; digest?: unknown };
  };
  const image = manifest.container?.image;
  const digest = manifest.container?.digest;
  if (
    typeof image !== "string" ||
    !/^[a-z0-9][a-z0-9._/:-]*$/.test(image) ||
    typeof digest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(digest)
  )
    throw Error("The postgis service file pins no image");
  return `${image}@${digest}`;
}

/**
 * The image the current generation's `postgis` container runs, by image id;
 * before a generation recorded one, the reference its service file pins.
 */
export function restoreTestImage(infraDir: string): string {
  const current = coreServices.currentConfigurationGeneration(infraDir);
  const recorded = current
    ? coreServices.readGenerationImageIds(infraDir, current).postgis
    : undefined;
  return recorded ?? referencePostgisImage(infraDir);
}

/**
 * Makes `image` present through the one pull function: an image id is only
 * inspected, and the reference the postgis service file pins is pulled when
 * missing, as the built-in image it is, within what remains of the command's
 * deadline. "missing" when it is absent and cannot be pulled; "unknown" when
 * Docker could not even say whether it is there.
 */
async function ensureRestoreTestImage(
  runDocker: DockerRunner,
  infraDir: string,
  image: string,
  signal: AbortSignal,
): Promise<"present" | "missing" | "unknown"> {
  let inspectFailed = false;
  // The need is a built-in one, so the host's configuration, this process's own, applies.
  const run: coreServices.PullRunner = async (args, options) => {
    const result = await runDocker([...args], {
      signal,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    if (args[1] === "inspect" && result.exitCode !== 0 && !/no such image/i.test(result.stderr))
      inspectFailed = true;
    return { exitCode: result.exitCode, stderr: result.stderr };
  };
  try {
    await coreServices.ensureImages([{ image, credentials: "host" }], {
      run,
      infraDir,
      env: process.env,
      signal,
    });
    return "present";
  } catch (error) {
    if (signal.aborted || !(error instanceof coreServices.ImagePullError)) throw error;
    return inspectFailed ? "unknown" : "missing";
  }
}

function formatGiB(bytes: number): string {
  return `${(bytes / 2 ** 30).toFixed(1)} GiB`;
}

/** Counts and hashes the bytes passing through. */
function digestPassThrough(): { stream: Transform; digest(): { sha256: string; bytes: number } } {
  const hash = createHash("sha256");
  let bytes = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      bytes += chunk.byteLength;
      done(null, chunk);
    },
  });
  return { stream, digest: () => ({ sha256: hash.digest("hex"), bytes }) };
}

/** The `pg_restore` error lines, without the statements and details that may carry data. */
function restoreErrorLines(stderr: string): string[] {
  return stderr
    .split("\n")
    .filter((line) => line.startsWith("pg_restore: error:"))
    .slice(0, 3)
    .map((line) => line.slice(0, 200));
}

async function recordRestoreTest(
  infraDir: string,
  manifest: coreServices.BackupManifest,
  result: RestoreTestResult,
  excludeFromHealth: boolean,
): Promise<void> {
  await coreServices.updateBackupChecks(infraDir, (record) => {
    const kept = coreServices.checksFor(record, manifest);
    record.backups[manifest.name] = {
      components: coreServices.componentDigests(manifest),
      integrity: kept?.integrity ?? null,
      restoreTest: {
        at: result.at,
        ok: result.ok,
        durationMs: result.durationMs,
        skipped: result.skipped,
      },
    };
    if (!excludeFromHealth) record.restoreTests.unshift(result);
  });
}

interface LoadOutcome {
  ok: boolean;
  message: string | null;
  /** Why it failed; absent when it loaded. */
  reason?: coreServices.RestoreTestResult["reason"];
}

/**
 * Creates the throwaway volume and container, waits for PostgreSQL, and
 * loads the dump from `dump` into an empty database. The caller removes the
 * container and volume.
 */
async function loadIntoThrowaway(input: {
  runDocker: DockerRunner;
  name: string;
  nonce: string;
  image: string;
  dump: Readable;
  backup: { backup: string; takenAt: string };
  signal: AbortSignal;
  log: (line: string) => void;
}): Promise<LoadOutcome> {
  const { runDocker, name, nonce, image, signal } = input;
  const label = `${BACKUP_VERIFY_LABEL}=${nonce}`;
  const step = { signal, timeoutMs: STEP_TIMEOUT_MS };
  const volume = await runDocker(["volume", "create", "--label", label, name], step);
  if (volume.exitCode !== 0)
    return { ok: false, message: "Docker could not create the volume", reason: "docker_error" };
  const run = await runDocker(
    [
      "run",
      // The image is never fetched here: its id or pinned reference was made present.
      coreServices.NO_PULL_FLAG,
      "-d",
      "--name",
      name,
      "--label",
      label,
      "--network",
      "none",
      // As the instance's service: parallel index builds during the load need more than Docker's 64 MiB.
      "--shm-size",
      "1g",
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      "-v",
      `${name}:/var/lib/postgresql`,
      image,
    ],
    step,
  );
  if (run.exitCode !== 0)
    return {
      ok: false,
      message: "Docker could not start the PostgreSQL container",
      reason: "docker_error",
    };
  // Over TCP, which the server initialisation's own temporary server does not listen on.
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const ready = await runDocker(
      ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"],
      { signal, timeoutMs: 10_000 },
    );
    if (ready.exitCode === 0) break;
    if (signal.aborted) return { ok: false, message: null, reason: "cancelled" };
    if (Date.now() >= deadline)
      return {
        ok: false,
        message: "PostgreSQL did not become ready within two minutes",
        reason: "docker_error",
      };
    await delay(1_000, undefined, { signal }).catch(() => undefined);
  }
  // From the pristine template, so nothing an image's init script put into template1 shadows the dump's extensions.
  const created = await runDocker(
    ["exec", name, "createdb", "-U", "postgres", "-T", "template0", "verify"],
    step,
  );
  if (created.exitCode !== 0)
    return {
      ok: false,
      message: "The empty database could not be created",
      reason: "docker_error",
    };
  input.log("Loading the platform database dump into the throwaway database");
  const restored = await runDocker(
    [
      "exec",
      "-i",
      name,
      "pg_restore",
      "--exit-on-error",
      "--no-owner",
      "--no-privileges",
      "-U",
      "postgres",
      "-d",
      "verify",
    ],
    { signal, stdin: input.dump },
  );
  if (restored.exitCode !== 0) {
    for (const line of restoreErrorLines(restored.stderr)) input.log(line);
    return {
      ok: false,
      message: `pg_restore exited with code ${restored.exitCode}`,
      reason: "restore_failed",
    };
  }
  // A restore tells each schema that it is one, and fails where a schema cannot take it.
  try {
    await coreServices.announceRestore(
      {
        run: (command, stdin) =>
          runDocker(["exec", "-i", "-e", CATALOGS_ONLY, name, ...command], {
            ...step,
            ...(stdin && "input" in stdin ? { stdin: Readable.from([stdin.input]) } : {}),
          }),
      },
      { superuser: "postgres", database: "verify", ...input.backup },
    );
  } catch {
    return {
      ok: false,
      message: "A schema of the restored database could not be told of the restore",
      reason: "restore_failed",
    };
  }
  return { ok: true, message: null };
}

export interface RestoreTestInput {
  infraDir: string;
  backupId: string;
  runDocker: DockerRunner;
  measure?: typeof measureStorage;
  now?: () => Date;
  signal: AbortSignal;
  log?: (line: string) => void;
}

/**
 * Runs the test; on `signal` abort it removes the container and volume and
 * records nothing. It holds the restore-test lock, never the backup-store
 * lock, so backups are created meanwhile; another test refuses with
 * `RestoreTestBusyError`. The test is skipped, and recorded as skipped,
 * when three times the dump would leave the Docker filesystem below its
 * warning level. Leftovers of earlier tests are removed first. The result
 * is recorded in the backup's entry and, for local tests, in the health history.
 */
export function runRestoreTest(input: RestoreTestInput): Promise<RestoreTestResult | null> {
  return withRestoreTestLock(input.infraDir, () => restoreTestUnderLock(input), input.signal);
}

/** The test itself, for a caller that already holds the restore-test lock. */
export async function restoreTestUnderLock(
  input: RestoreTestInput,
): Promise<RestoreTestResult | null> {
  const { infraDir, backupId, runDocker, signal } = input;
  const now = input.now ?? (() => new Date());
  const measure = input.measure ?? measureStorage;
  const log = input.log ?? (() => {});
  const directory = join(infraDir, "backups", backupId);
  const manifest = readBackupManifest(join(directory, "manifest.json"));
  if (manifest.name !== backupId)
    throw Error(`The manifest of backup ${backupId} names another backup`);
  const dump = manifest.components.find(
    (component): component is coreServices.BackupDatabaseComponent =>
      component.kind === "database" && component.postgresDb === coreServices.PLATFORM_DATABASE_NAME,
  );
  if (!dump) throw Error(`Backup ${backupId} holds no platform database dump`);
  let excludeFromHealth = true;
  try {
    const { foreign, incompatibleKeys } = coreServices.backupOwnership(
      manifest,
      coreServices.readInstanceId(infraDir),
      coreServices.readBackupKeyFingerprints(infraDir),
    );
    excludeFromHealth = foreign || incompatibleKeys;
  } catch {
    // A manual test can still run when host identity is unavailable.
  }
  // Opened now, so a backup deleted while it is tested is still read whole.
  const descriptor = openSync(
    join(directory, dump.file),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  let streamed = false;
  try {
    const startedAt = now();
    const finish = async (
      outcome: Pick<RestoreTestResult, "ok" | "skipped" | "message" | "reason">,
    ): Promise<RestoreTestResult> => {
      const { reason, ...rest } = outcome;
      const result: RestoreTestResult = {
        at: startedAt.toISOString(),
        backup: backupId,
        durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
        ...rest,
        ...(reason && !outcome.ok ? { reason } : {}),
      };
      await recordRestoreTest(infraDir, manifest, result, excludeFromHealth);
      return result;
    };
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || stats.size !== dump.sizeBytes)
      return finish({
        ok: false,
        skipped: null,
        message: "The platform database dump does not match its manifest",
        reason: "digest_mismatch",
      });

    const info = await runDocker(["info", "--format", "{{.Driver}}"], {
      signal,
      timeoutMs: STEP_TIMEOUT_MS,
    });
    const driver = info.exitCode === 0 ? info.stdout.trim() || null : null;
    let note: string | null = UNMEASURED_DOCKER_MESSAGE;
    if (driver && (MEASURABLE_DOCKER_DRIVERS as readonly string[]).includes(driver)) {
      const docker = filesystemFor(await measure(instanceStorageRoots(infraDir, driver)), "docker");
      if (docker) {
        note = null;
        const needed = 3 * dump.sizeBytes;
        const level = storageLevel({
          ...docker,
          freeBytes: Math.max(0, docker.freeBytes - needed),
        });
        if (level !== "ok")
          return finish({
            ok: false,
            skipped: "disk",
            message: `${formatGiB(docker.freeBytes)} free on the Docker filesystem; the test needs about ${formatGiB(needed)} and would leave less than its warning level`,
          });
      }
    }
    if (signal.aborted) return null;

    const removed = await removeRestoreTestLeftovers(runDocker);
    if (removed > 0) log(`Removed ${removed} leftovers of an earlier restore test`);
    const image = restoreTestImage(infraDir);
    let present: Awaited<ReturnType<typeof ensureRestoreTestImage>>;
    try {
      present = await ensureRestoreTestImage(runDocker, infraDir, image, signal);
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    }
    if (signal.aborted) return null;
    if (present !== "present")
      return finish({
        ok: false,
        skipped: null,
        message:
          present === "missing"
            ? IMAGE_MISSING_MESSAGE
            : "Docker could not inspect the postgis image",
        reason: present === "missing" ? "image_missing" : "docker_error",
      });
    const nonce = randomBytes(8).toString("hex");
    if (!NONCE.test(nonce)) throw Error("Restore test nonce is malformed");
    const name = `${BACKUP_VERIFY_NAME_PREFIX}${nonce}`;
    const digest = digestPassThrough();
    // The stream owns the descriptor from here and closes it when destroyed.
    streamed = true;
    const source = createReadStream("", { fd: descriptor, start: 0 });
    // A read that fails ends the restore's input with the failure, never with a short dump.
    source.on("error", (error) => digest.stream.destroy(error));
    source.pipe(digest.stream);
    let outcome: LoadOutcome;
    try {
      outcome = await loadIntoThrowaway({
        runDocker,
        name,
        nonce,
        image,
        dump: digest.stream,
        backup: { backup: backupId, takenAt: manifest.createdAt },
        signal,
        log,
      });
    } finally {
      source.destroy();
      await runDocker(["rm", "-f", "-v", name], { cleanup: true });
      await runDocker(["volume", "rm", "-f", name], { cleanup: true });
    }
    if (signal.aborted) return null;
    if (outcome.ok) {
      const read = digest.digest();
      if (read.bytes !== dump.sizeBytes || read.sha256 !== dump.sha256)
        outcome = {
          ok: false,
          message: "The platform database dump does not match its manifest",
          reason: "digest_mismatch",
        };
    }
    return finish({
      ok: outcome.ok,
      skipped: null,
      message: outcome.message ?? note,
      reason: outcome.reason,
    });
  } finally {
    if (!streamed) closeSync(descriptor);
  }
}
