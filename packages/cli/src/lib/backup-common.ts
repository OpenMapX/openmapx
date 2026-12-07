import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { COMPONENT_ID_PATTERN } from "@openmapx/core/component-id";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { cliProcessOptions } from "./execution-deadline";
import { repoPaths } from "./paths";

const { BACKUP_FORMAT_VERSION, BACKUP_SCOPES, backupLabelsSchema, isSafePostgresIdentifier } =
  coreServices;

type BackupScope = coreServices.BackupScope;

export type BackupVolumeMode = "tar" | "pg_dump";

export interface BackupVolumeEntry {
  name: string;
  /**
   * Resolved on-host docker volume name at backup time (e.g.
   * `openmapx_openmapx-pgdata` for declared name `openmapx-pgdata`). Persisted
   * so restore works even if the compose project name changes between
   * backup and restore (different cwd, COMPOSE_PROJECT_NAME override, host
   * migration). tar-mode entries only.
   */
  resolvedName?: string;
  mode: BackupVolumeMode;
  file: string;
  sizeBytes: number;
  sha256: string;
  /**
   * Postgres credentials captured from the producer service's manifest at
   * backup time (`pg_dump`-mode entries only). Persisted so restore targets
   * the same database/user even if `services/postgis/service.json` changes
   * between backup and restore.
   */
  postgresUser?: string;
  postgresDb?: string;
}

export interface BackupServiceEntry {
  id: string;
  version: string;
  volumes: BackupVolumeEntry[];
}

/** The release an installation had applied, as its configuration generation pinned it. */
export interface BackupRelease {
  release: string;
  /** Digest of the applied release manifest. */
  manifestDigest: string;
}

/**
 * A migration the API database recorded: its `when`, which the migrator stores
 * as `created_at`, and its journal tag, or null when neither the applied
 * release nor the migration journal names it.
 */
export interface BackupDatabaseMigration {
  tag: string | null;
  when: number;
}

export interface BackupManifest {
  formatVersion: typeof BACKUP_FORMAT_VERSION;
  name: string;
  createdAt: string;
  scope: BackupScope;
  labels: Record<string, string>;
  /** Latest allowed expiry, portable and never extended by a longer policy. */
  expiresAt?: string;
  /** The applied release when the backup was taken; null when the configuration pinned none. */
  release: BackupRelease | null;
  /**
   * The newest migration the API database had applied when the backup was
   * taken; null when the backup holds no API database.
   */
  databaseMigration: BackupDatabaseMigration | null;
  services: BackupServiceEntry[];
}

// Leading char must be alphanumeric: this rejects "." / ".." (which, joined into
// the backups directory, resolve to the backups root or its parent) and
// leading-dash names. ISO-timestamp default names start with a digit, so they
// remain valid.
const NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

// Docker volume names, per Docker's grammar. This has no "/", so a manifest
// cannot turn `docker run -v <name>:/target` into an arbitrary host bind mount.
const VOLUME_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

// Backup archives are bare siblings of manifest.json, never paths or traversal.
const BACKUP_FILE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

// Compose service ids use the same grammar as service manifests.
const SERVICE_ID_REGEX = COMPONENT_ID_PATTERN;

export function isValidBackupName(name: string): boolean {
  return typeof name === "string" && name.length > 0 && NAME_REGEX.test(name);
}

export function assertValidBackupName(name: string): void {
  if (!isValidBackupName(name)) {
    throw new Error(`Invalid backup name "${name}" — must match ${NAME_REGEX.toString()}`);
  }
}

function assertValidVolumeEntry(entry: BackupVolumeEntry, context: string): void {
  if (!entry || typeof entry !== "object") {
    throw new Error(`Invalid volume entry in ${context}`);
  }
  if (typeof entry.name !== "string" || !VOLUME_NAME_REGEX.test(entry.name)) {
    throw new Error(`Invalid volume name in ${context}`);
  }
  if (entry.mode !== "tar" && entry.mode !== "pg_dump") {
    throw new Error(`Invalid volume mode in ${context}`);
  }
  if (typeof entry.file !== "string" || !BACKUP_FILE_REGEX.test(entry.file)) {
    throw new Error(`Invalid backup file in ${context}`);
  }
  if (
    typeof entry.sizeBytes !== "number" ||
    !Number.isFinite(entry.sizeBytes) ||
    entry.sizeBytes < 0
  ) {
    throw new Error(`Invalid backup size in ${context}`);
  }
  if (
    entry.sha256 !== undefined &&
    (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256))
  ) {
    throw new Error(`Invalid backup digest in ${context}`);
  }
  if (
    entry.resolvedName !== undefined &&
    (typeof entry.resolvedName !== "string" || !VOLUME_NAME_REGEX.test(entry.resolvedName))
  ) {
    throw new Error(`Invalid docker volume name in ${context}`);
  }
  if (entry.postgresUser !== undefined && !isSafePostgresIdentifier(entry.postgresUser)) {
    throw new Error(`Invalid postgres user in ${context}`);
  }
  if (entry.postgresDb !== undefined && !isSafePostgresIdentifier(entry.postgresDb)) {
    throw new Error(`Invalid postgres database in ${context}`);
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

const RELEASE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MIGRATION_TAG_REGEX = /^\d{4}_[a-z0-9_]{1,120}$/;

function isBackupRelease(value: unknown): value is BackupRelease {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const release = value as Record<string, unknown>;
  return (
    Object.keys(release).length === 2 &&
    typeof release.release === "string" &&
    RELEASE_ID_REGEX.test(release.release) &&
    typeof release.manifestDigest === "string" &&
    /^[a-f0-9]{64}$/.test(release.manifestDigest)
  );
}

function isBackupDatabaseMigration(value: unknown): value is BackupDatabaseMigration {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const migration = value as Record<string, unknown>;
  return (
    Object.keys(migration).length === 2 &&
    (migration.tag === null ||
      (typeof migration.tag === "string" && MIGRATION_TAG_REGEX.test(migration.tag))) &&
    typeof migration.when === "number" &&
    Number.isSafeInteger(migration.when) &&
    migration.when > 0
  );
}

/**
 * Read and validate an untrusted, portable manifest from disk. Its fields reach
 * docker run volume mounts, database command argv, and filesystem joins, so
 * every field is shape-checked here rather than only at the sinks.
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
  let raw: Partial<BackupManifest>;
  try {
    // Validate and consume the same inode even if the directory entry is replaced.
    const manifestStat = fstatSync(fd);
    if (!manifestStat.isFile() || manifestStat.nlink !== 1) {
      throw new Error(`Backup manifest is not a private regular file: ${filePath}`);
    }
    raw = JSON.parse(readFileSync(fd, "utf-8")) as Partial<BackupManifest>;
  } finally {
    closeSync(fd);
  }
  if (
    !raw ||
    typeof raw.name !== "string" ||
    typeof raw.createdAt !== "string" ||
    !Array.isArray(raw.services)
  ) {
    throw new Error(`Malformed backup manifest at ${filePath}`);
  }
  if (raw.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new Error(`Malformed backup format version in ${filePath}`);
  }
  if (typeof raw.scope !== "string" || !(BACKUP_SCOPES as readonly string[]).includes(raw.scope)) {
    throw new Error(`Malformed backup scope in ${filePath}`);
  }
  if (!backupLabelsSchema.safeParse(raw.labels).success) {
    throw new Error(`Malformed backup labels in ${filePath}`);
  }
  if (raw.release !== null && !isBackupRelease(raw.release)) {
    throw new Error(`Malformed backup release in ${filePath}`);
  }
  if (raw.databaseMigration !== null && !isBackupDatabaseMigration(raw.databaseMigration)) {
    throw new Error(`Malformed backup database migration in ${filePath}`);
  }
  if (raw.expiresAt !== undefined)
    coreServices.backupRetentionExpiry(raw.createdAt, 36500, raw.expiresAt);
  if (!isValidBackupName(raw.name)) {
    throw new Error(`Malformed backup identity in ${filePath}`);
  }
  const serviceIds = new Set<string>();
  const files = new Set<string>();
  for (const s of raw.services) {
    if (typeof s.id !== "string" || typeof s.version !== "string" || !Array.isArray(s.volumes)) {
      throw new Error(`Malformed service entry in ${filePath}`);
    }
    if (!SERVICE_ID_REGEX.test(s.id)) {
      throw new Error(`Invalid service id in ${filePath}: ${s.id}`);
    }
    if (serviceIds.has(s.id)) throw new Error(`Duplicate service id in ${filePath}: ${s.id}`);
    serviceIds.add(s.id);
    for (const volume of s.volumes) {
      assertValidVolumeEntry(volume, filePath);
      if (files.has(volume.file)) throw new Error(`Duplicate backup file in ${filePath}`);
      files.add(volume.file);
      if (!volume.sha256) throw new Error(`Missing backup digest in ${filePath}`);
      if (volume.mode === "pg_dump" && (!volume.postgresUser || !volume.postgresDb)) {
        throw new Error(`Missing postgres credentials in ${filePath}`);
      }
      if (volume.mode === "tar" && !volume.resolvedName) {
        throw new Error(`Missing resolved docker volume name in ${filePath}`);
      }
    }
  }
  return raw as BackupManifest;
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(filePath, { flags: "r" });
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Filter a manifest down to a subset of services. Throws if any id is unknown. */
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
  return {
    ...manifest,
    services: manifest.services.filter((s) => wanted.has(s.id)),
  };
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
 * Returns the set of currently-running service ids in the compose project.
 */
export async function listRunningServices(ctx: ComposeContext): Promise<Set<string>> {
  const stdout = await dockerCompose(ctx, ["ps", "--status=running", "--format", "json"]);
  // Output that can't be read refuses the restore: reading it as no running
  // services would skip stopping the ones it needs stopped.
  const running = new Set<string>();
  for (const entry of coreServices.parseComposePsJson(stdout)) {
    if (typeof entry.Service === "string" && entry.Service) running.add(entry.Service);
  }
  return running;
}

export function configuredBackupRetentionDays(rootDir?: string): number {
  return coreServices.readAppliedPlatformValues(repoPaths(rootDir).infraDir).backupRetentionDays;
}
