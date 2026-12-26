import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { OPS_MAX_BACKUP_ID_LENGTH } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { z } from "zod";
import { databaseClientExec } from "./database-session";
import { cliProcessOptions } from "./execution-deadline";
import { repoPaths } from "./paths";
import { cliComposeRunner } from "./rollback";

export type BackupVolumeMode = "tar" | "pg_dump";

/** Match Compose on the host. */
export function backupRetentionDays(infraDir: string): number {
  return coreServices.hostBackupRetentionDays({
    RETENTION_BACKUP_DAYS: coreServices.readDeploymentSetting(
      infraDir,
      "RETENTION_BACKUP_DAYS",
      process.env.RETENTION_BACKUP_DAYS,
    ),
  });
}

export type BackupManifest = coreServices.BackupManifest;
export type BackupComponent = coreServices.BackupComponent;
export type BackupDatabaseComponent = coreServices.BackupDatabaseComponent;
export type BackupVolumeComponent = coreServices.BackupVolumeComponent;
export type BackupRelease = coreServices.BackupRelease;
export type BackupDatabaseMigration = coreServices.BackupDatabaseMigration;

export function assertRecoveryKitMatches(
  manifest: BackupManifest,
  kit: Pick<coreServices.RecoveryKit, "instanceId" | "keys">,
): void {
  const { foreign, incompatibleKeys } = coreServices.backupOwnership(
    manifest,
    kit.instanceId,
    kit.keys,
  );
  if (foreign) throw new Error("The recovery kit and manifest identify different instances");
  if (incompatibleKeys)
    throw new Error("The recovery kit and manifest have different key fingerprints");
}

/** A component that belongs to one service: its database dump or a volume archive. */
export type BackupServiceComponent = BackupDatabaseComponent | BackupVolumeComponent;

export function isServiceComponent(
  component: BackupComponent,
): component is BackupServiceComponent {
  return component.kind === "database" || component.kind === "volume";
}

// Leading char must be alphanumeric: this rejects "." / ".." (which, joined into
// the backups directory, resolve to the backups root or its parent) and
// leading-dash names. ISO-timestamp default names start with a digit, so they
// remain valid. The length is the manifest format's and the agent's bound.
const NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function isValidBackupName(name: string): boolean {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= OPS_MAX_BACKUP_ID_LENGTH &&
    NAME_REGEX.test(name)
  );
}

export function assertValidBackupName(name: string): void {
  if (!isValidBackupName(name)) {
    throw new Error(
      `Invalid backup name "${name}" — must match ${NAME_REGEX.toString()} and be at most ${OPS_MAX_BACKUP_ID_LENGTH} characters`,
    );
  }
}

/**
 * Resolve a named backup's directory under infra/docker/backups and assert the
 * result stays strictly inside that root. `assertValidBackupName` already rejects
 * traversal-shaped names; this is the shared defense-in-depth backstop (used by
 * create/restore/delete) so a future gap in that guard can neither escape the
 * backups root nor target the root itself.
 */
export function resolveBackupDir(rootDir: string | undefined, name: string): string {
  const backupsRoot = resolve(repoPaths(rootDir).infraDir, "backups");
  const backupDir = resolve(backupsRoot, name);
  if (!backupDir.startsWith(`${backupsRoot}/`)) {
    throw new Error(`Refusing to operate on a backup path outside backups/: ${backupDir}`);
  }
  return backupDir;
}

/**
 * Read an untrusted, portable manifest from disk: a private regular file,
 * parsed by the manifest format's one parser, which shape-checks every field
 * that reaches docker run volume mounts, database command argv and
 * filesystem joins.
 */
export function readBackupManifest(filePath: string): BackupManifest {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error(`Backup manifest is not a private regular file: ${filePath}`);
    }
    throw new Error(`Backup manifest not found: ${filePath}`);
  }
  let contents: string;
  try {
    // Validate and consume the same inode even if the directory entry is replaced.
    const manifestStat = fstatSync(fd);
    if (!manifestStat.isFile() || manifestStat.nlink !== 1) {
      throw new Error(`Backup manifest is not a private regular file: ${filePath}`);
    }
    contents = readFileSync(fd, "utf-8");
  } finally {
    closeSync(fd);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch {
    throw new Error(`Malformed backup manifest at ${filePath}`);
  }
  return coreServices.parseBackupManifest(raw, filePath);
}

/**
 * SHA-256 of the key files a restore needs, read as bytes, so a restore can
 * tell whether the instance still holds the keys the backup was taken with.
 * The keys themselves never reach the manifest or a log.
 */
export function readKeyFingerprints(rootDir?: string): BackupManifest["keys"] {
  return coreServices.readBackupKeyFingerprints(repoPaths(rootDir).infraDir);
}

/** A host update's id, as `update apply` draws it: a lowercase UUID. */
const HOST_UPDATE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isHostUpdateId(value: unknown): value is string {
  return typeof value === "string" && HOST_UPDATE_ID.test(value);
}

/**
 * The update whose pre-update backup `manifest` is, by its labels: the job a
 * backup labelled `pre-update` names, when that is an update id. Labels stay
 * with a backup that was renamed or imported. The agent's pre-update backups
 * name their API job, whose dump holds no host update's fence.
 */
export function preUpdateBackupUpdateId(manifest: Pick<BackupManifest, "labels">): string | null {
  const { purpose, job } = coreServices.BACKUP_RESERVED_LABELS;
  const label = (key: string) =>
    Object.hasOwn(manifest.labels, key) ? manifest.labels[key] : undefined;
  const updateId = label(job);
  return label(purpose) === "pre-update" && isHostUpdateId(updateId) ? updateId : null;
}

const preparedFenceSchema = z.strictObject({
  maintenanceId: z.string(),
  candidateId: z.string(),
  fenceId: z.string(),
  operationKey: z.string(),
  executor: z.string().nullable(),
  principal: z.string().nullable(),
});

type PreparedConfigurationFence = z.infer<typeof preparedFenceSchema>;

export interface HostUpdateBackupDatabaseState extends coreServices.BackupDatabaseState {
  readonly preparedFences: readonly PreparedConfigurationFence[];
}

/** Parses the one row {@link coreServices.HOST_UPDATE_BACKUP_DATABASE_STATE_SQL} returns. */
function parseHostUpdateBackupDatabaseState(stdout: string): HostUpdateBackupDatabaseState {
  const line = stdout.trim();
  const cut = line.lastIndexOf("|");
  const listing = line.slice(cut + 1);
  const unexpected = () =>
    new Error(`Unexpected backup database state output: ${JSON.stringify(line)}`);
  if (cut < 0 || !/^(?:[0-9a-f]{2})*$/.test(listing)) throw unexpected();
  const state = coreServices.parseBackupDatabaseState(line.slice(0, cut));
  let fences: PreparedConfigurationFence[] = [];
  if (listing !== "") {
    try {
      fences = z
        .array(preparedFenceSchema)
        .min(1)
        .max(2)
        .parse(JSON.parse(Buffer.from(listing, "hex").toString("utf8")));
    } catch {
      throw unexpected();
    }
  }
  return { ...state, preparedFences: fences };
}

/**
 * The platform database's state, in one read-only `psql -c`: the newest
 * applied migration, the data-manager fence, a restore's pending erasure
 * replay and the installed extensions with their versions.
 */
export async function readBackupDatabaseState(
  rootDir?: string,
): Promise<coreServices.BackupDatabaseState> {
  return readDatabaseState(rootDir, coreServices.BACKUP_DATABASE_STATE_SQL, (stdout) =>
    coreServices.parseBackupDatabaseState(stdout),
  );
}

/** {@link readBackupDatabaseState} with the prepared fences, for a host update's pre-update backup. */
export async function readHostUpdateBackupDatabaseState(
  rootDir?: string,
): Promise<HostUpdateBackupDatabaseState> {
  return readDatabaseState(
    rootDir,
    coreServices.HOST_UPDATE_BACKUP_DATABASE_STATE_SQL,
    parseHostUpdateBackupDatabaseState,
  );
}

async function readDatabaseState<T>(
  rootDir: string | undefined,
  sql: string,
  parse: (stdout: string) => T,
): Promise<T> {
  const run = cliComposeRunner(rootDir);
  try {
    const { stdout } = await run(
      [
        ...databaseClientExec(coreServices.CORE_SERVICE_ID.postgis),
        "psql",
        "-U",
        "postgres",
        "-d",
        "openmapx",
        "-v",
        "ON_ERROR_STOP=1",
        "-At",
        "-F",
        "|",
        "-c",
        sql,
      ],
      {},
    );
    return parse(stdout);
  } catch (error) {
    throw new Error(
      `Database state unavailable: ${(error as Error).message}; postgis must be running`,
      { cause: error },
    );
  }
}

/** The note a restore and a restore test print when they cannot measure Docker's filesystem. */
export const UNMEASURED_DOCKER_MESSAGE =
  "Free space on the Docker filesystem could not be measured";

export { sha256File } from "./sha256-file";

/**
 * Records the integrity of a backup's component files, as last checked, in
 * the backup check record. A restore test recorded for the same files is
 * kept. Never throws: the record is advisory, and the backup is what it is
 * whether or not its check could be written down.
 */
export async function recordBackupIntegrity(
  infraDir: string,
  manifest: BackupManifest,
  ok: boolean,
): Promise<{ at: string; ok: boolean } | null> {
  const integrity = { at: new Date().toISOString(), ok };
  try {
    const components = coreServices.componentDigests(manifest);
    await coreServices.updateBackupChecks(infraDir, (record) => {
      const kept = coreServices.checksFor(record, manifest);
      record.backups[manifest.name] = {
        components,
        integrity,
        restoreTest: kept?.restoreTest ?? null,
      };
    });
    return integrity;
  } catch {
    return null;
  }
}

/** Why one component file of a backup does not match its manifest, or null when it does. */
export async function componentFileProblem(
  backupDir: string,
  component: { file: string; sizeBytes: number; sha256: string },
): Promise<string | null> {
  const file = resolve(backupDir, component.file);
  if (!file.startsWith(`${resolve(backupDir)}/`)) return `${component.file} is outside the backup`;
  let descriptor: number;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return `${component.file} is missing or not a regular file`;
  }
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || stats.nlink !== 1) return `${component.file} is not a regular file`;
    if (stats.size !== component.sizeBytes)
      return `${component.file} has ${stats.size} bytes, not ${component.sizeBytes}`;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream("", { fd: descriptor, autoClose: false, start: 0 }))
      hash.update(chunk as Buffer);
    if (hash.digest("hex") !== component.sha256) return `${component.file} has another digest`;
    return null;
  } catch (error) {
    return `${component.file} could not be read: ${(error as Error).message}`;
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Re-reads every component file of a backup, known and foreign, and compares
 * size and SHA-256 with its manifest; the recovery kit must also read as a
 * kit. Returns what does not match; nothing is changed.
 */
export async function backupIntegrityProblems(
  backupDir: string,
  manifest: BackupManifest,
  skip: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const problems: string[] = [];
  for (const component of [...manifest.components, ...manifest.foreignComponents]) {
    if (skip.has(component.file)) continue;
    const problem = await componentFileProblem(backupDir, component);
    if (problem) problems.push(problem);
  }
  for (const component of manifest.components) {
    if (component.kind !== "recovery-kit" || problems.length > 0) continue;
    try {
      await coreServices.readRecoveryKit(resolve(backupDir, component.file));
    } catch (error) {
      problems.push(
        `${component.file} does not read as a recovery kit: ${(error as Error).message}`,
      );
    }
  }
  return problems;
}

/**
 * Filter a manifest down to a subset of services and the components that
 * belong to them; components of no service are left out. Throws if any id is
 * unknown.
 */
export function filterManifestServices(
  manifest: BackupManifest,
  ids: readonly string[],
): BackupManifest {
  const known = new Set(manifest.services.map((s) => s.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new Error(
      `Backup does not contain service(s): ${missing.join(", ")}. ` +
        `Available: ${[...known].join(", ") || "(none)"}`,
    );
  }
  const wanted = new Set(ids);
  const components = manifest.components.filter(
    (component) => isServiceComponent(component) && wanted.has(component.service),
  );
  const files = new Set(components.map((component) => component.file));
  return {
    ...manifest,
    services: manifest.services.filter((s) => wanted.has(s.id)),
    components,
    foreignComponents: [],
    componentOrder: manifest.componentOrder.filter((file) => files.has(file)),
  };
}

/** The bytes of every file a manifest lists, of known and foreign components. */
export function manifestTotalBytes(manifest: BackupManifest): number {
  return [...manifest.components, ...manifest.foreignComponents].reduce(
    (total, component) => total + component.sizeBytes,
    0,
  );
}

export interface ComposeContext {
  /** `docker` arguments addressing the stack, up to the subcommand. */
  composeArgs: string[];
  cwd: string;
}

export function ctxFromRepo(rootDir?: string): ComposeContext {
  const paths = repoPaths(rootDir);
  return { composeArgs: coreServices.stackComposeArgs(paths), cwd: paths.infraDir };
}

export async function dockerCompose(
  ctx: ComposeContext,
  args: string[],
  control: {
    signal?: AbortSignal;
    timeoutMs?: number;
    killGraceMs?: number;
    onSuccess?: () => void;
  } = {},
): Promise<string> {
  control.signal?.throwIfAborted();
  const options = cliProcessOptions(control.timeoutMs);
  const cancelSignal = control.signal
    ? AbortSignal.any([control.signal, ...(options.cancelSignal ? [options.cancelSignal] : [])])
    : options.cancelSignal;
  const result = await execa("docker", [...ctx.composeArgs, ...args], {
    ...options,
    ...(cancelSignal ? { cancelSignal } : {}),
    ...(control.killGraceMs === undefined ? {} : { forceKillAfterDelay: control.killGraceMs }),
    cwd: ctx.cwd,
    env: coreServices.composeEnvironment(),
    extendEnv: false,
    reject: false,
  });
  // Keep a normal acknowledgement even if cancellation arrived while waiting.
  if (!result.failed && result.exitCode === 0) control.onSuccess?.();
  control.signal?.throwIfAborted();
  if (result.failed || result.exitCode !== 0) {
    throw new Error(
      `docker compose ${args.join(" ")} failed (exit ${result.exitCode}): ${
        result.stderr || result.stdout
      }`,
    );
  }
  return result.stdout ?? "";
}

/**
 * Returns the set of service ids that may still write to volumes in the compose project.
 */
export async function listRunningServices(ctx: ComposeContext): Promise<Set<string>> {
  const stdout = await dockerCompose(ctx, ["ps", "--all", "--format", "json"]);
  // Output that can't be read refuses the restore: reading it as no running
  // services would skip stopping the ones it needs stopped.
  const running = new Set<string>();
  for (const entry of coreServices.parseComposePsJson(stdout)) {
    if (entry.State === "exited" || entry.State === "created" || entry.State === "dead") continue;
    if (typeof entry.Service === "string" && entry.Service) running.add(entry.Service);
  }
  return running;
}

/**
 * The services whose own container is in state running. A paused or restarting
 * one cannot be dumped, and a `compose run` container is not the service. Its
 * name tells it apart, since Compose before 2.21 lists no labels.
 */
export async function listReadyServices(ctx: ComposeContext): Promise<Set<string>> {
  const stdout = await dockerCompose(ctx, ["ps", "--all", "--format", "json"]);
  const ready = new Set<string>();
  for (const { Service, State, Name } of coreServices.parseComposePsJson(stdout)) {
    if (State !== "running" || typeof Service !== "string") continue;
    if (Name === coreServices.serviceContainerName(Service)) ready.add(Service);
  }
  return ready;
}

/** The backup targets whose database has to run for its dump and does not. */
export function stoppedDatabases(
  targets: ReadonlyArray<{ id: string; volumes: ReadonlyArray<{ mode: string }> }>,
  ready: ReadonlySet<string>,
): string[] {
  return targets
    .filter(({ id, volumes }) => !ready.has(id) && volumes.some(({ mode }) => mode === "pg_dump"))
    .map(({ id }) => id);
}
