import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  type Dirent,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { filesystemFor, measureStorage, storageLevel } from "@openmapx/core/storage";
import { type Command, Option } from "commander";
import kleur from "kleur";
import { runsInAgent } from "../lib/agent-integrations";
import {
  assertValidBackupName,
  type BackupComponent,
  type BackupDatabaseMigration,
  type BackupManifest,
  type BackupVolumeMode,
  backupIntegrityProblems,
  type ComposeContext,
  configuredBackupRetentionDays,
  ctxFromRepo,
  dockerCompose,
  isValidBackupName,
  manifestTotalBytes,
  readBackupManifest,
  recordBackupIntegrity,
  resolveBackupDir,
  sha256File,
} from "../lib/backup-common";
import { resolveBackupHelperImage } from "../lib/backup-helper-image";
import { nameAppliedMigration, readAppliedRelease } from "../lib/backup-release";
import { restoreBackup } from "../lib/backup-restore";
import {
  defaultRestoreTestDocker,
  RESTORE_TEST_BUSY_EXIT_CODE,
  RestoreTestBusyError,
  removeRestoreTestLeftovers,
  runRestoreTest,
  withRestoreTestLock,
} from "../lib/backup-restore-test";
import { completeCliCommand } from "../lib/control-context";
import { databaseClientExec } from "../lib/database-session";
import { assertCliExecutionAvailable, cliProcessOptions } from "../lib/execution-deadline";
import { withHostTargets, withServiceLease } from "../lib/host-effect";
import { log, table } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { replayErasuresCommand } from "../lib/restore-replay";
import { cliComposeRunner } from "../lib/rollback";
import { applyServiceSelection } from "../lib/service-selection";

import { BackupWriterUnresolvedError, pgDumpToFile, tarVolumeToFile } from "./backup-processes";
import { registerBackupTransferCommands } from "./backup-transfer";

const {
  BACKUP_FORMAT_VERSION,
  CORE_SERVICE_ID,
  ServiceRegistry,
  backupLabelsSchema,
  isSafePostgresIdentifier,
  serializeBackupManifest,
  serializeRecordableBackupManifest,
} = coreServices;

type BackupScope = coreServices.BackupScope;

/** Default backup name = ISO timestamp with `:` replaced by `-`. */
export const defaultBackupName = coreServices.defaultBackupName;

// ─── Service discovery ─────────────────────────────────────────────────────

export interface BackupableVolume {
  serviceId: string;
  volumeName: string;
  mode: BackupVolumeMode;
}

export interface BackupableService {
  id: string;
  version: string;
  postgresUser?: string;
  postgresDb?: string;
  volumes: BackupableVolume[];
}

interface DiscoverOptions {
  rootDir?: string;
  /** Explicit allow-list of service ids to consider. */
  serviceIds?: string[];
}

export async function discoverBackupableServices(
  opts: DiscoverOptions = {},
): Promise<BackupableService[]> {
  const paths = repoPaths(opts.rootDir);
  const registry = new ServiceRegistry({ rootDir: paths.root });
  await registry.load();
  applyServiceSelection(registry, { rootDir: paths.root });
  const enabled = registry.enabled();
  const wanted = opts.serviceIds ? new Set(opts.serviceIds) : null;

  const out: BackupableService[] = [];
  for (const svc of enabled) {
    if (wanted && !wanted.has(svc.manifest.id)) continue;
    const backupVolumes = (svc.manifest.volumes ?? []).filter((v) => v.backup === true);
    if (backupVolumes.length === 0) continue;
    const env = svc.manifest.container.environment ?? {};
    const missingMode = backupVolumes.find((volume) => volume.backupMode === undefined);
    if (missingMode) {
      throw new Error(
        `Service "${svc.manifest.id}" backup volume "${missingMode.name}" must declare backupMode`,
      );
    }
    const modes = backupVolumes.map((volume) => volume.backupMode as BackupVolumeMode);
    const postgresUser = env.POSTGRES_USER;
    const postgresDb = env.POSTGRES_DB;
    if (
      modes.includes("pg_dump") &&
      (!isSafePostgresIdentifier(postgresUser) || !isSafePostgresIdentifier(postgresDb))
    ) {
      throw new Error(
        `Service "${svc.manifest.id}" declares pg_dump backup data without safe literal POSTGRES_USER and POSTGRES_DB values`,
      );
    }
    out.push({
      id: svc.manifest.id,
      version: svc.manifest.version,
      postgresUser,
      postgresDb,
      volumes: backupVolumes.map((v) => ({
        serviceId: svc.manifest.id,
        volumeName: v.name,
        mode: v.backupMode as BackupVolumeMode,
      })),
    });
  }
  return out;
}

/**
 * Resolve the actual on-host docker volume name for a compose-declared volume.
 * Uses `docker compose config --format json` which reports `volumes.<key>.name`
 * with the project prefix applied. Falls back to `<project>_<key>` for the
 * stack's pinned project.
 */
export async function resolveVolumeNames(
  ctx: ComposeContext,
  declaredNames: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (declaredNames.length === 0) return out;
  try {
    const stdout = await dockerCompose(ctx, ["config", "--format", "json"]);
    const parsed = JSON.parse(stdout) as {
      name?: string;
      volumes?: Record<string, { name?: string }>;
    };
    for (const declared of declaredNames) {
      const entry = parsed.volumes?.[declared];
      if (entry?.name) {
        out.set(declared, entry.name);
      } else if (parsed.name) {
        out.set(declared, `${parsed.name}_${declared}`);
      } else {
        out.set(declared, declared);
      }
    }
  } catch {
    for (const declared of declaredNames) {
      out.set(declared, `${coreServices.STACK_PROJECT}_${declared}`);
    }
  }
  return out;
}

// ─── File-size helper ──────────────────────────────────────────────────────

function safeSize(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Flush a directory entry after an atomic rename.  Directory fsync is
 * supported by the Linux hosts used for deployments; if it is unavailable the
 * caller receives an error instead of reporting a manifest as durable. */
function fsyncDirectory(directory: string): void {
  const descriptor = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Write a backup manifest as one private, durable publication.  A partial
 * manifest must never be mistaken for a valid inventory entry, and a reader
 * must never observe a half-written JSON document. */
export function writeBackupManifestAtomically(filePath: string, manifest: BackupManifest): void {
  publishSerializedManifest(filePath, serializeBackupManifest(manifest));
}

/** Publishes a manifest serialized beforehand, so a serializer error never follows the decision to publish. */
function publishSerializedManifest(filePath: string, serialized: string): void {
  const directory = dirname(filePath);
  const temporary = join(
    directory,
    `.manifest-${process.pid}-${randomBytes(16).toString("hex")}.partial`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    writeFileSync(descriptor, serialized, "utf8");
    fsyncSync(descriptor);
    chmodSync(temporary, 0o400);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, filePath);
    fsyncDirectory(directory);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        /* best effort before removing this exact temporary name */
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      /* the rename may already have published the manifest */
    }
    throw error;
  }
}

// ─── Create ────────────────────────────────────────────────────────────────

/**
 * SHA-256 of the key files a restore needs, read as bytes, so a restore can
 * tell whether the instance still holds the keys the backup was taken with.
 * The keys themselves never reach the manifest or a log.
 */
function readKeyFingerprints(rootDir?: string): BackupManifest["keys"] {
  const secrets = join(repoPaths(rootDir).infraDir, "secrets");
  const fingerprint = (file: string) => {
    const { bytes } = coreServices.readKeyFile(join(secrets, file), `The key file secrets/${file}`);
    return createHash("sha256").update(bytes).digest("hex");
  };
  return {
    secretsKey: fingerprint("secrets-key"),
    erasureJournalKey: fingerprint("erasure-journal-key"),
  };
}

/**
 * The platform database's state before a backup stops or dumps anything, in
 * the one read-only `psql -c` the backup makes: the newest applied
 * migration, the data-manager fence, a restore's pending erasure replay and
 * the installed extensions with their versions.
 */
async function readBackupDatabaseState(
  rootDir?: string,
): Promise<coreServices.BackupDatabaseState> {
  const run = cliComposeRunner(rootDir);
  try {
    const { stdout } = await run(
      [
        ...databaseClientExec(CORE_SERVICE_ID.postgis),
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
        coreServices.BACKUP_DATABASE_STATE_SQL,
      ],
      {},
    );
    return coreServices.parseBackupDatabaseState(stdout);
  } catch (error) {
    throw new Error(
      `Database state unavailable: ${(error as Error).message}; postgis must be running`,
      { cause: error },
    );
  }
}

/** A backup refused before anything was written or stopped. */
export class BackupPreflightError extends Error {}

/** About how many bytes a backup of `scope` writes: 1.2 × the newest valid one of that scope, else 0. */
function estimateBackupBytes(rootDir: string | undefined, scope: BackupScope): number {
  const newest = listBackups({ rootDir, onWarning: () => {} })
    .filter((backup) => backup.manifest.scope === scope)
    .at(-1);
  return newest ? Math.ceil(newest.totalBytes * 1.2) : 0;
}

/** The nearest existing directory at or above `path`, which shares its filesystem. */
function existingAncestor(path: string): string {
  let current = path;
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  return current;
}

/**
 * Checks, before the backup directory exists, that a backup may start now:
 * no configuration maintenance holds the data-manager fence, no restored
 * database waits for its erasure replay (so no dump carries that marker),
 * and the backups filesystem keeps more than its critical reserve after
 * about `estimateBytes`. A backups filesystem that cannot be measured
 * refuses the backup. The database state is read only when the backup
 * dumps the platform database.
 */
export async function assertBackupPreflight(input: {
  infraDir: string;
  scope: BackupScope;
  estimateBytes: number;
  measure?: typeof measureStorage;
  readDatabaseState?: () => Promise<{ fenceHeld: boolean; replayPending: boolean }>;
}): Promise<void> {
  if (input.readDatabaseState) {
    const state = await input.readDatabaseState();
    if (state.fenceHeld)
      throw new BackupPreflightError(
        "A configuration maintenance holds the data-manager fence; take the backup after it settles",
      );
    if (state.replayPending)
      throw new BackupPreflightError(
        "A restored database is waiting for its erasures to be replayed; run openmapx backup replay-erasures first",
      );
  }
  const measure = input.measure ?? measureStorage;
  const measuredPath = existingAncestor(join(input.infraDir, "backups"));
  const backups = filesystemFor(await measure({ backups: measuredPath }), "backups");
  if (!backups)
    throw new BackupPreflightError(
      `The backups filesystem at ${measuredPath} could not be measured; its free space is unknown`,
    );
  const level = storageLevel({
    ...backups,
    freeBytes: Math.max(0, backups.freeBytes - input.estimateBytes),
  });
  if (level === "critical")
    throw new BackupPreflightError(
      `Not enough free space for a backup: ${formatBytes(backups.freeBytes)} free on the backups filesystem, about ${formatBytes(input.estimateBytes)} needed`,
    );
}

export interface CreateBackupOptions {
  rootDir?: string;
  name?: string;
  serviceIds?: string[];
  labels?: Record<string, string>;
  /** Tests only: how long to wait for a busy service, and how often to look. */
  leaseWaitMs?: number;
  leasePollMs?: number;
  /** Tests only: measures the backups filesystem. */
  measureStorage?: typeof measureStorage;
}

export interface CreateBackupResult {
  name: string;
  directory: string;
  manifest: BackupManifest;
}

class BackupInterruptedError extends Error {}

/**
 * The components a backup will record, in the order it writes them, each at
 * the widest size, digest and journal count format 1 records, so the planned
 * manifest is never smaller than the finished one.
 */
function plannedComponents(
  targets: BackupableService[],
  volumeNames: ReadonlyMap<string, string>,
  scope: BackupScope,
  extensions: Array<{ id: string; version: string }>,
  createdAt: string,
): BackupComponent[] {
  const widest = { sizeBytes: Number.MAX_SAFE_INTEGER, sha256: "f".repeat(64) };
  const components: BackupComponent[] = [];
  for (const svc of targets) {
    for (const v of svc.volumes.filter((volume) => volume.mode === "pg_dump"))
      components.push({
        kind: "database",
        service: svc.id,
        volume: v.volumeName,
        file: `${svc.id}__${v.volumeName}.dump`,
        ...widest,
        postgresUser: svc.postgresUser ?? "postgres",
        postgresDb: svc.postgresDb ?? "openmapx",
      });
  }
  for (const svc of targets) {
    for (const v of svc.volumes.filter((volume) => volume.mode === "tar"))
      components.push({
        kind: "volume",
        service: svc.id,
        volume: v.volumeName,
        resolvedName: volumeNames.get(v.volumeName) ?? v.volumeName,
        file: `${svc.id}__${v.volumeName}.tar.gz`,
        ...widest,
      });
  }
  if (scope === "instance") {
    components.push({
      kind: "extension-state",
      file: coreServices.EXTENSION_STATE_FILE,
      ...widest,
      extensions,
    });
    components.push({
      kind: "recovery-kit",
      file: coreServices.RECOVERY_KIT_FILE,
      ...widest,
      journal: { coverageStartedAt: createdAt, requests: Number.MAX_SAFE_INTEGER },
    });
  }
  return components;
}

/**
 * Writes a new backup and prunes expired ones. The caller holds the store
 * lock, which makes the room check and the closing prune safe against every
 * other backup operation.
 */
export async function createBackup(opts: CreateBackupOptions = {}): Promise<CreateBackupResult> {
  const name = opts.name ?? defaultBackupName();
  assertValidBackupName(name);
  const labels = opts.labels === undefined ? {} : backupLabelsSchema.parse(opts.labels);
  const scope: BackupScope = opts.serviceIds ? "services" : "instance";
  // Validate policy before creating files or stopping services.
  const retentionDays = configuredBackupRetentionDays(opts.rootDir);

  const backupDir = resolveBackupDir(opts.rootDir, name);

  if (existsSync(backupDir)) {
    throw new Error(`Backup directory already exists: ${backupDir}`);
  }
  // The store's inventories account for a bounded number of backups.
  coreServices.assertBackupStoreHasRoom(repoPaths(opts.rootDir).infraDir);

  const targets = await discoverBackupableServices({
    rootDir: opts.rootDir,
    serviceIds: opts.serviceIds,
  });
  if (opts.serviceIds) {
    const discoveredIds = new Set(targets.map((service) => service.id));
    for (const serviceId of opts.serviceIds) {
      if (!discoveredIds.has(serviceId)) {
        throw new Error(`Service ${serviceId} has no backup volume`);
      }
    }
  }
  if (targets.length === 0) {
    throw new Error(
      "No services with backup-enabled volumes were found (none have volumes[].backup = true).",
    );
  }

  const ctx = ctxFromRepo(opts.rootDir);
  const infraDir = repoPaths(opts.rootDir).infraDir;

  // Resolve docker-side volume names up-front so a missing compose file fails
  // before we mutate anything.
  const declaredNames: string[] = [];
  for (const svc of targets) {
    for (const v of svc.volumes) {
      if (v.mode === "tar") declaredNames.push(v.volumeName);
    }
  }
  const volumeNames = await resolveVolumeNames(ctx, declaredNames);

  // Name the release and the schema before anything is stopped: a restore
  // compares them with the release it restores onto.
  const appliedRelease = readAppliedRelease(opts.rootDir);
  // One read-only query also tells whether the database may be dumped now.
  const databaseState = targets.some(
    (service) =>
      service.id === CORE_SERVICE_ID.postgis &&
      service.volumes.some((volume) => volume.mode === "pg_dump"),
  )
    ? await readBackupDatabaseState(opts.rootDir)
    : null;
  await assertBackupPreflight({
    infraDir,
    scope,
    estimateBytes: estimateBackupBytes(opts.rootDir, scope),
    ...(opts.measureStorage ? { measure: opts.measureStorage } : {}),
    ...(databaseState ? { readDatabaseState: async () => databaseState } : {}),
  });
  let databaseMigration: BackupDatabaseMigration | null = null;
  if (databaseState) {
    const newest = databaseState.newestMigrationAt;
    if (newest === null)
      throw new Error("The API database has applied no migrations; start the API before a backup.");
    databaseMigration = nameAppliedMigration(newest, appliedRelease, opts.rootDir);
  }
  // Postgis-only backups, such as the one before an update, archive no volume.
  const helperImage = targets.some((service) =>
    service.volumes.some((volume) => volume.mode === "tar"),
  )
    ? await resolveBackupHelperImage(infraDir)
    : undefined;
  const keys = readKeyFingerprints(opts.rootDir);
  // The extensions as the dump records them, from the same read as the fence.
  const installedExtensions =
    databaseState?.installedExtensions.map(({ id, version }) => ({ id, version })) ?? [];
  // A kit or extension state that cannot be written fails the backup here,
  // before any service stops, and so does a version no manifest could record.
  if (scope === "instance") {
    // The manifest lists the extensions the dump records; without a dump it could list none truthfully.
    if (databaseState === null) {
      throw new BackupPreflightError("An instance backup needs the platform database dump");
    }
    coreServices.checkRecoveryKitSources(infraDir);
    coreServices.checkExtensionStateSources(infraDir, installedExtensions);
  }

  const createdAt = new Date().toISOString();
  const components: BackupComponent[] = [];
  const manifest: BackupManifest = {
    formatVersion: BACKUP_FORMAT_VERSION,
    name,
    createdAt,
    expiresAt: coreServices.backupRetentionExpiry(createdAt, retentionDays),
    scope,
    labels,
    release: appliedRelease
      ? {
          release: appliedRelease.manifest.release,
          manifestDigest: appliedRelease.manifestDigest,
          ociDigest: appliedRelease.ociDigest,
        }
      : null,
    databaseMigration,
    keys,
    services: targets.map((svc) => ({ id: svc.id, version: svc.version })),
    components,
    foreignComponents: [],
    componentOrder: [],
  };
  // The manifest without its components must already be one format 1 can
  // record, or the backup would fail only after every service was stopped.
  try {
    serializeRecordableBackupManifest(manifest);
    // Every reader refuses a manifest above the bound, so the finished one,
    // with each planned component at the widest size and digest, must fit.
    coreServices.assertBackupManifestFits({
      ...manifest,
      components: plannedComponents(targets, volumeNames, scope, installedExtensions, createdAt),
    });
  } catch (error) {
    throw new BackupPreflightError((error as Error).message, { cause: error });
  }

  const authoritySignal = cliProcessOptions().cancelSignal;
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const controller = new AbortController();
  let cancelledAt: number | undefined;
  let activeWriter: Promise<void> | undefined;
  let publicationAttempted = false;
  let rollbackPromise: Promise<void> | undefined;
  const requestAbort = (reason: unknown) => {
    if (controller.signal.aborted) return;
    cancelledAt = Date.now();
    controller.abort(reason);
  };
  const onSignal = () => requestAbort(new BackupInterruptedError("Backup interrupted"));
  const onDeadline = () => requestAbort(authoritySignal?.reason);
  const assertForward = () => {
    controller.signal.throwIfAborted();
    assertCliExecutionAvailable();
  };
  /**
   * Starts a service this backup stopped. The start remains subject to the
   * CLI's authority and deadline; only cancellation imposes the outer
   * process-group kill window, and a start that cancellation cut short is
   * tried once more within it.
   */
  const startStoppedService = async (id: string) => {
    if (cancelledAt === undefined) {
      let started = false;
      try {
        await dockerCompose(ctx, ["start", id], {
          signal: controller.signal,
          killGraceMs: 500,
          onSuccess: () => {
            started = true;
          },
        });
        return;
      } catch (error) {
        // A start acknowledged before cancellation arrived needs no second try.
        if (started) return;
        if (cancelledAt === undefined) throw error;
      }
    }
    const remaining = (cancelledAt ?? Date.now()) + 2000 - Date.now();
    if (remaining <= 50) throw Error("Backup rollback budget elapsed");
    await dockerCompose(ctx, ["start", id], { timeoutMs: remaining - 50, killGraceMs: 50 });
  };
  const rollback = (error: unknown) => {
    rollbackPromise ??= (async () => {
      if (activeWriter) await Promise.allSettled([activeWriter]);
      if (publicationAttempted || error instanceof BackupWriterUnresolvedError) {
        log.warn("Backup files retained; inspect the backup and service status before cleanup");
        return;
      }
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch (cause) {
        log.warn(`Failed to remove partial backup: ${(cause as Error).message}`);
      }
    })();
    return rollbackPromise;
  };

  try {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    authoritySignal?.addEventListener("abort", onDeadline, { once: true });
    if (authoritySignal?.aborted) onDeadline();
    // Every database dump first, while every service keeps running.
    for (const svc of targets) {
      const dumps = svc.volumes.filter((volume) => volume.mode === "pg_dump");
      if (dumps.length === 0) continue;
      assertForward();
      log.info(kleur.bold(`◆ ${svc.id}`));

      for (const v of dumps) {
        assertForward();
        // Postgres: pg_dump while running. One dump file per declared volume
        // keeps the manifest schema simple even though the volume is just a
        // marker for "this service has data to back up". The custom format
        // lets a restore load each table as its owner.
        const file = `${svc.id}__${v.volumeName}.dump`;
        const out = join(backupDir, file);
        const user = svc.postgresUser ?? "postgres";
        const db = svc.postgresDb ?? "openmapx";
        if (!isSafePostgresIdentifier(user) || !isSafePostgresIdentifier(db)) {
          throw new Error(
            `Service "${svc.id}" declares pg_dump backup data without safe literal POSTGRES_USER and POSTGRES_DB values`,
          );
        }
        log.dim(`  pg_dump ${db} (user=${user}) → ${file}`);
        activeWriter = pgDumpToFile(ctx, svc.id, user, db, out, controller.signal);
        await activeWriter;
        assertForward();
        components.push({
          kind: "database",
          service: svc.id,
          volume: v.volumeName,
          file,
          sizeBytes: safeSize(out),
          sha256: await sha256File(out),
          // Persist the credentials so restore can target the same
          // database/user even if the manifest changes later.
          postgresUser: user,
          postgresDb: db,
        });
        manifest.componentOrder.push(file);
      }
    }

    // Then one service at a time, under that service's lease: stop it,
    // archive its volumes and start it again before the next. The start
    // happens inside the lease, so it never races another operation that
    // took the service after the lease was released.
    for (const svc of targets) {
      const archives = svc.volumes.filter((volume) => volume.mode === "tar");
      if (archives.length === 0) continue;
      assertForward();
      log.info(kleur.bold(`◆ ${svc.id}`));
      await withServiceLease(
        {
          kind: "backup.create",
          serviceId: svc.id,
          signal: controller.signal,
          // An interrupted archive has stopped its writer and started the service again.
          contained: (error) => error instanceof BackupInterruptedError,
          ...(opts.leaseWaitMs === undefined ? {} : { waitMs: opts.leaseWaitMs }),
          ...(opts.leasePollMs === undefined ? {} : { pollMs: opts.leasePollMs }),
        },
        async () => {
          assertForward();
          let stopRequested = false;
          let failure: { error: unknown } | undefined;
          try {
            log.dim(`  stopping ${svc.id}…`);
            // A refused/lost stop acknowledgement may still have stopped it.
            stopRequested = true;
            await dockerCompose(ctx, ["stop", svc.id], {
              signal: controller.signal,
              killGraceMs: 500,
            });
            for (const v of archives) {
              assertForward();
              const realVol = volumeNames.get(v.volumeName) ?? v.volumeName;
              const file = `${svc.id}__${v.volumeName}.tar.gz`;
              if (helperImage === undefined) throw new Error("No archive helper image resolved");
              log.dim(`  tar ${realVol} → ${file}`);
              const archive = tarVolumeToFile(realVol, backupDir, file, controller.signal, {
                helperImage,
              });
              // The rollback only waits for the writer to settle.
              activeWriter = archive.then(
                () => undefined,
                () => undefined,
              );
              const { sizeBytes, sha256 } = await archive;
              assertForward();
              components.push({
                kind: "volume",
                service: svc.id,
                volume: v.volumeName,
                // Persist the resolved on-host volume name so restore works even
                // if the compose project name changes between backup and restore.
                resolvedName: realVol,
                file,
                sizeBytes,
                sha256,
              });
              manifest.componentOrder.push(file);
            }
          } catch (error) {
            failure = { error };
          }
          if (stopRequested) {
            log.dim(`  starting ${svc.id}…`);
            try {
              await startStoppedService(svc.id);
            } catch (cause) {
              if (failure)
                log.warn(`Backup of ${svc.id} failed: ${(failure.error as Error).message}`);
              // The service may still be stopped: its lease stays held with an
              // unknown outcome for `openmapx control resolve`.
              throw Object.assign(
                new Error(`${svc.id} could not be started again: ${(cause as Error).message}`, {
                  cause,
                }),
                { isTerminated: true },
              );
            }
          }
          if (failure) throw failure.error;
        },
      );
    }

    // An instance backup carries what a fresh host needs beyond the database:
    // the agent's extension records and files, then the kit, with the journal
    // read last so it covers every erasure in the dump.
    if (scope === "instance") {
      assertForward();
      const stateFile = coreServices.EXTENSION_STATE_FILE;
      const stateOut = join(backupDir, stateFile);
      log.dim(`  extension state → ${stateFile}`);
      const state = await coreServices.writeExtensionState(infraDir, stateOut, {
        readInstalledExtensions: async () => installedExtensions,
      });
      assertForward();
      components.push({
        kind: "extension-state",
        file: stateFile,
        sizeBytes: safeSize(stateOut),
        sha256: await sha256File(stateOut),
        extensions: state.extensions,
      });
      manifest.componentOrder.push(stateFile);

      assertForward();
      const file = coreServices.RECOVERY_KIT_FILE;
      const out = join(backupDir, file);
      log.dim(`  recovery kit → ${file}`);
      const kit = await coreServices.writeRecoveryKit(infraDir, out);
      assertForward();
      components.push({
        kind: "recovery-kit",
        file,
        sizeBytes: safeSize(out),
        sha256: await sha256File(out),
        journal: kit.journal,
      });
      manifest.componentOrder.push(file);
    }

    // No await between this final check and publication. A post-rename error
    // is ambiguous, so never delete the directory after attempting publication;
    // a serializer error comes before that decision and removes the directory.
    assertForward();
    const serializedManifest = serializeBackupManifest(manifest);
    publicationAttempted = true;
    publishSerializedManifest(join(backupDir, "manifest.json"), serializedManifest);
    // Each digest was computed by reading the finished file, so the new backup
    // starts verified without a second read.
    if (!(await recordBackupIntegrity(infraDir, manifest, true)))
      log.warn("Backup created but its integrity could not be recorded");

    log.ok(
      `Backup ${kleur.bold(name)} created — ${components.length} components, ${formatBytes(manifestTotalBytes(manifest))} total`,
    );

    try {
      const pruned = await pruneExpiredBackups({ rootDir: opts.rootDir, retentionDays });
      if (pruned.deleted.length > 0) {
        log.info(`Pruned ${pruned.deleted.length} backup(s) outside the retention period`);
      }
      for (const problem of pruned.problems)
        log.warn(`Backup created but the retention prune left ${problem}`);
    } catch (error) {
      // The completed backup remains valid; the scheduled operations-agent
      // prune will retry instead of rolling back the new backup.
      log.warn(`Backup created but retention prune failed: ${(error as Error).message}`);
    }

    return { name, directory: backupDir, manifest };
  } catch (err) {
    log.err(`Backup failed: ${(err as Error).message}`);
    await rollback(err);
    if (controller.signal.aborted) throw controller.signal.reason;
    throw err;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    authoritySignal?.removeEventListener("abort", onDeadline);
  }
}

// ─── List ──────────────────────────────────────────────────────────────────

export interface ListedBackup {
  name: string;
  manifest: BackupManifest;
  totalBytes: number;
}

export interface ListBackupsOptions {
  rootDir?: string;
  /**
   * Called once per skipped entry (missing/malformed manifest.json). Defaults
   * to `log.warn` so the CLI surfaces issues to stderr; a programmatic caller
   * (e.g. an admin endpoint) can pass a no-op or collect into an array.
   */
  onWarning?: (message: string) => void;
}

export function listBackups(opts: ListBackupsOptions = {}): ListedBackup[] {
  const paths = repoPaths(opts.rootDir);
  const backupsRoot = join(paths.infraDir, "backups");
  if (!existsSync(backupsRoot)) return [];

  const onWarning = opts.onWarning ?? ((msg: string) => log.warn(msg));

  const out: ListedBackup[] = [];
  for (const entry of readdirSync(backupsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(backupsRoot, entry.name, "manifest.json");
    if (!existsSync(manifestPath)) {
      onWarning(`skipping ${entry.name}: no manifest.json`);
      continue;
    }
    try {
      const manifest = readBackupManifest(manifestPath);
      out.push({ name: entry.name, manifest, totalBytes: manifestTotalBytes(manifest) });
    } catch (err) {
      onWarning(`skipping ${entry.name}: ${(err as Error).message}`);
    }
  }
  return out.sort((a, b) => a.manifest.createdAt.localeCompare(b.manifest.createdAt));
}

type BackupChecks = Omit<coreServices.BackupCheckEntry, "components">;

/** One entry of the backups directory as `backup list` shows it. */
export interface BackupInventoryRow {
  name: string;
  /** Null, like every field read from the manifest, when the manifest cannot be read. */
  createdAt: string | null;
  expiresAt: string | null;
  purpose: coreServices.BackupPurpose | null;
  /** As the manifest names it; a later release may write a scope this one does not know. */
  scope: string | null;
  totalBytes: number;
  release: string | null;
  checks: BackupChecks | null;
  corrupt?: true;
  corruptReason?: "missing_manifest" | "invalid_manifest" | "missing_file" | "unsafe_entry";
}

export interface BackupInventoryListing {
  /** Readable backups by creation time, then entries without a readable manifest by name. */
  backups: BackupInventoryRow[];
  importLeftovers: string[];
}

/** The entries of the backups directory, refused beyond what the store accounts for. */
function readStoreRoot(backupsRoot: string): Dirent[] {
  const directory = opendirSync(backupsRoot);
  const entries: Dirent[] = [];
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (entries.length >= coreServices.BACKUP_STORE_MAX_ENTRIES)
        throw new Error(
          `The backup store holds more than ${coreServices.BACKUP_STORE_MAX_ENTRIES} entries; remove what is not a backup first`,
        );
      entries.push(entry);
    }
  } finally {
    directory.closeSync();
  }
  return entries;
}

function inventoryRow(
  backupsRoot: string,
  name: string,
  record: coreServices.BackupCheckRecord,
): BackupInventoryRow {
  const corrupt = (
    reason: "missing_manifest" | "invalid_manifest" | "unsafe_entry",
  ): BackupInventoryRow => ({
    name,
    createdAt: null,
    expiresAt: null,
    purpose: null,
    scope: null,
    totalBytes: 0,
    release: null,
    checks: null,
    corrupt: true,
    corruptReason: reason,
  });
  const directory = join(backupsRoot, name);
  try {
    if (!lstatSync(directory).isDirectory()) return corrupt("unsafe_entry");
  } catch {
    return corrupt("unsafe_entry");
  }
  const manifestPath = join(directory, "manifest.json");
  if (!existsSync(manifestPath)) return corrupt("missing_manifest");
  let manifest: BackupManifest;
  try {
    manifest = readBackupManifest(manifestPath);
    if (manifest.name !== name) throw new Error("The manifest names another backup");
  } catch {
    return corrupt("invalid_manifest");
  }
  const present = [...manifest.components, ...manifest.foreignComponents].every((component) => {
    try {
      const stats = lstatSync(join(directory, component.file));
      return stats.isFile() && stats.size === component.sizeBytes;
    } catch {
      return false;
    }
  });
  const checks = coreServices.checksFor(record, manifest);
  return {
    name,
    createdAt: manifest.createdAt,
    expiresAt: manifest.expiresAt,
    purpose: coreServices.backupPurposeOf(manifest.labels),
    scope: manifest.scope,
    totalBytes: manifestTotalBytes(manifest),
    release: manifest.release?.release ?? null,
    checks: { integrity: checks?.integrity ?? null, restoreTest: checks?.restoreTest ?? null },
    ...(present ? {} : { corrupt: true as const, corruptReason: "missing_file" as const }),
  };
}

/**
 * Lists every backup with its purpose, scope, size and recorded checks, the
 * directories that are not restorable backups, and import leftovers. Reads
 * only: it takes no store lock, so a running backup never makes it wait.
 */
export function listBackupInventory(opts: { rootDir?: string } = {}): BackupInventoryListing {
  const infraDir = repoPaths(opts.rootDir).infraDir;
  const backupsRoot = join(infraDir, "backups");
  if (!existsSync(backupsRoot)) return { backups: [], importLeftovers: [] };
  const record = coreServices.readBackupChecks(infraDir);
  const readable: BackupInventoryRow[] = [];
  const unreadable: BackupInventoryRow[] = [];
  const importLeftovers: string[] = [];
  for (const entry of readStoreRoot(backupsRoot)) {
    if (coreServices.isBackupImportEntry(entry.name)) {
      importLeftovers.push(entry.name);
      continue;
    }
    // A symlink or another entry that is not a directory, under a backup's
    // name, is listed as unsafe, as the agent's inventory reports it.
    if (!isValidBackupName(entry.name)) continue;
    const row = inventoryRow(backupsRoot, entry.name, record);
    (row.createdAt === null ? unreadable : readable).push(row);
  }
  readable.sort(
    (a, b) =>
      (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  unreadable.sort((a, b) => (a.name < b.name ? -1 : 1));
  importLeftovers.sort();
  return { backups: [...readable, ...unreadable], importLeftovers };
}

function checksText(checks: BackupChecks | null): string {
  const parts: string[] = [];
  const { integrity, restoreTest } = checks ?? { integrity: null, restoreTest: null };
  if (integrity)
    parts.push(`integrity ${integrity.ok ? "ok" : "failed"} ${integrity.at.slice(0, 10)}`);
  if (restoreTest)
    parts.push(
      restoreTest.skipped
        ? `restore test skipped (${restoreTest.skipped}) ${restoreTest.at.slice(0, 10)}`
        : `restore test ${restoreTest.ok ? "ok" : "failed"} ${restoreTest.at.slice(0, 10)}`,
    );
  return parts.length > 0 ? parts.join(", ") : "none";
}

/** The listing as a table of restorable backups, then corrupt entries and import leftovers. */
export function formatBackupsTable(listing: BackupInventoryListing): string {
  const rows = listing.backups.filter((row) => !row.corrupt);
  const lines = [
    rows.length === 0
      ? "(no backups)"
      : table(
          [
            { key: "name", header: "Name" },
            { key: "createdAt", header: "Created" },
            { key: "purpose", header: "Purpose" },
            { key: "scope", header: "Scope" },
            { key: "size", header: "Size" },
            { key: "checks", header: "Checks" },
          ],
          rows.map((row) => ({
            name: row.name,
            createdAt: row.createdAt ?? "",
            purpose: row.purpose ?? "",
            scope: row.scope ?? "",
            size: formatBytes(row.totalBytes),
            checks: checksText(row.checks),
          })),
        ),
  ];
  for (const row of listing.backups.filter((entry) => entry.corrupt))
    lines.push(`Corrupt: ${row.name} (${row.corruptReason})`);
  for (const name of listing.importLeftovers) lines.push(`Import leftover: ${name}`);
  return lines.join("\n");
}

export interface PruneExpiredBackupsOptions {
  rootDir?: string;
  retentionDays: number;
  now?: Date;
  onWarning?: (message: string) => void;
}

export interface PruneExpiredBackupsResult {
  deleted: string[];
  retained: string[];
  /**
   * Entries the prune could not handle: skipped entries, failed deletions and
   * import leftovers it could not remove. At most sixteen; a name outside the
   * backup-name pattern is given as "unlisted entry".
   */
  problems: string[];
}

/**
 * Removes the import leftovers in the backups directory. An import holds the
 * store lock for its whole run, so a leftover seen under the lock is never in
 * use. Returns the names it could not remove: anything that is not a real
 * directory owned by this process's user is left alone.
 */
function removeImportLeftovers(backupsRoot: string): string[] {
  const failed: string[] = [];
  const uid = process.getuid?.();
  for (const name of readdirSync(backupsRoot).sort()) {
    if (!coreServices.isBackupImportEntry(name)) continue;
    const path = join(backupsRoot, name);
    try {
      const stats = lstatSync(path);
      if (!stats.isDirectory() || (uid !== undefined && stats.uid !== uid))
        throw Error("Import leftover is not a directory this user owns");
      rmSync(path, { recursive: true });
    } catch {
      failed.push(name);
    }
  }
  return failed;
}

/**
 * Deletes every backup whose expiry ceiling has passed. The caller holds the
 * store lock. One entry the inventory cannot trust, or one deletion that
 * fails, stops nothing else: each is reported in `problems`, and the outcome
 * is recorded as the last prune in the backup check record.
 */
export async function pruneExpiredBackups(
  opts: PruneExpiredBackupsOptions,
): Promise<PruneExpiredBackupsResult> {
  if (
    !Number.isSafeInteger(opts.retentionDays) ||
    opts.retentionDays <= 0 ||
    opts.retentionDays > 36_500
  ) {
    throw new Error("Backup retention days must be an integer between 1 and 36500");
  }
  const now = opts.now ?? new Date();
  const deleted: string[] = [];
  const retained: string[] = [];
  const failures: string[] = [];
  const infraDir = repoPaths(opts.rootDir).infraDir;
  const backupsRoot = join(infraDir, "backups");
  if (existsSync(backupsRoot)) {
    failures.push(...removeImportLeftovers(backupsRoot));
    failures.push(...coreServices.retainBackupExpiryCeilings(infraDir, opts.retentionDays).skipped);
    const plan = coreServices.backupPruneInventory(infraDir, opts.retentionDays, now);
    for (const name of plan.corruptBackups)
      opts.onWarning?.(`using directory age for ${name}: unreadable expiry metadata`);
    for (const entry of plan.skipped) failures.push(entry.backupId ?? "unlisted entry");
    const candidates = new Set(plan.candidates.map((entry) => entry.backupId));
    const skipped = new Set(plan.skipped.map((entry) => entry.backupId));
    for (const entry of readdirSync(backupsRoot, { withFileTypes: true })) {
      if (!isValidBackupName(entry.name) || !entry.isDirectory() || skipped.has(entry.name))
        continue;
      if (!candidates.has(entry.name)) {
        retained.push(entry.name);
        continue;
      }
      try {
        deleteBackup({ rootDir: opts.rootDir, name: entry.name });
        deleted.push(entry.name);
      } catch {
        failures.push(entry.name);
      }
    }
  }
  deleted.sort();
  retained.sort();
  const problems = [
    ...new Set(failures.map((name) => (isValidBackupName(name) ? name : "unlisted entry"))),
  ].slice(0, coreServices.BACKUP_PRUNE_MAX_PROBLEMS);
  await coreServices.updateBackupChecks(infraDir, (record) => {
    record.lastPrune = { at: now.toISOString(), ok: problems.length === 0, problems };
  });
  return { deleted, retained, problems };
}

export interface VerifyBackupResult {
  integrity: { at: string; ok: boolean };
  /** What did not match, one line each; empty when the backup is intact. */
  problems: string[];
  /** Whether the result is in the backup check record. */
  recorded: boolean;
}

/**
 * Checks a backup's integrity: re-reads every component file, known and
 * foreign, against the size and SHA-256 in its manifest and reads the
 * recovery kit, then records the result. The caller holds the store lock.
 */
export async function verifyBackup(
  name: string,
  opts: { rootDir?: string } = {},
): Promise<VerifyBackupResult> {
  assertValidBackupName(name);
  const backupDir = resolveBackupDir(opts.rootDir, name);
  const manifest = readBackupManifest(join(backupDir, "manifest.json"));
  if (manifest.name !== name)
    throw new Error(`The manifest of backup ${name} names another backup`);
  const problems = await backupIntegrityProblems(backupDir, manifest);
  const ok = problems.length === 0;
  const recorded = await recordBackupIntegrity(repoPaths(opts.rootDir).infraDir, manifest, ok);
  return {
    integrity: recorded ?? { at: new Date().toISOString(), ok },
    problems,
    recorded: recorded !== null,
  };
}

// ─── Delete ────────────────────────────────────────────────────────────────

export interface DeleteBackupOptions {
  rootDir?: string;
  name: string;
}

export function deleteBackup(opts: DeleteBackupOptions): void {
  assertValidBackupName(opts.name);
  const backupDir = resolveBackupDir(opts.rootDir, opts.name);
  if (!existsSync(backupDir)) {
    throw new Error(`Backup not found: ${opts.name}`);
  }
  const stats = lstatSync(backupDir);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`Backup is not a safe directory: ${opts.name}`);
  }
  rmSync(backupDir, { recursive: true, force: true });
  log.ok(`Deleted backup ${kleur.bold(opts.name)}`);
}

// ─── Command registration ──────────────────────────────────────────────────

/**
 * Whether the operations agent runs this command inside its own hold of the
 * store lock. Only the agent's fixed CLI runner sets the flag, and only then;
 * a host run never counts as held, whatever it inherited. The flag is removed
 * once read, so no process the command starts inherits it.
 *
 * The flag counts only inside the agent's image. An agent run from source
 * (`pnpm dev` in `apps/ops-agent`) runs this CLI under tsx, where it is
 * ignored: the command then waits a minute for the lock its own agent holds
 * and fails busy, so such an agent cannot create, restore, delete or prune
 * backups. The bundled agent of a deployment is unaffected.
 */
function storeLockHeldByAgent(): boolean {
  const flagged = process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD === "1";
  delete process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD;
  return flagged && runsInAgent();
}

/** Runs a command's whole effect on the backup store under the store lock. */
async function withStoreLock<T>(run: () => Promise<T> | T): Promise<T> {
  if (storeLockHeldByAgent()) return run();
  const infraDir = repoPaths().infraDir;
  mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
  return coreServices.withBackupStoreLock(infraDir, run);
}

/**
 * `backup verify <name> --restore-test`: the restore test, holding its own
 * lock and never the store lock. An interrupt removes the throwaway
 * container and volume and records nothing. Exits 0 when the dump loaded,
 * 1 when it did not or the test was skipped, 75 when another test runs and
 * 130 when interrupted.
 */
async function restoreTestCommand(name: string): Promise<void> {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let result: coreServices.RestoreTestResult | null;
  try {
    assertValidBackupName(name);
    result = await runRestoreTest({
      infraDir: repoPaths().infraDir,
      backupId: name,
      runDocker: defaultRestoreTestDocker,
      signal: controller.signal,
      log: (line) => log.dim(line),
    });
  } catch (err) {
    log.err((err as Error).message);
    process.exit(
      err instanceof RestoreTestBusyError
        ? RESTORE_TEST_BUSY_EXIT_CODE
        : controller.signal.aborted
          ? 130
          : 1,
    );
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
  if (result === null) {
    log.warn("The restore test was interrupted; nothing was recorded");
    process.exit(130);
  }
  if (result.ok) {
    log.ok(`The platform database of backup ${kleur.bold(name)} restores`);
    if (result.message) log.warn(result.message);
    return;
  }
  if (result.skipped) log.warn(`The restore test of ${name} was skipped: ${result.message ?? ""}`);
  else log.err(`The platform database of backup ${name} does not restore: ${result.message ?? ""}`);
  process.exit(1);
}

export function registerBackupCommands(program: Command): void {
  const backup = program
    .command("backup")
    .description(
      "Create, list, verify, restore, prune, and delete on-disk backups of service volumes",
    );

  backup
    .command("create")
    .description("Create a new backup of all backup-enabled service volumes")
    .option("--name <name>", "Backup name (default: ISO timestamp)")
    .option("--services <ids...>", "Restrict backup to a subset of service ids")
    .addOption(new Option("--labels-json <json>", "JSON object of backup labels").hideHelp())
    .action(async (options: { name?: string; services?: string[]; labelsJson?: string }) => {
      try {
        let labels: Record<string, string> | undefined;
        if (options.labelsJson !== undefined) {
          if (!runsInAgent() || !process.env.OPENMAPX_CONTROL_EXECUTION) {
            throw new Error("Labels are set by the operations agent");
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(options.labelsJson);
          } catch {
            throw new Error("Invalid --labels-json: expected a JSON object");
          }
          const validated = backupLabelsSchema.safeParse(parsed);
          if (!validated.success) {
            throw new Error("Invalid --labels-json: expected a map of backup labels");
          }
          labels = validated.data;
        }
        // The backup leases each service itself while it has it stopped. The
        // store lock also covers the room check and the closing prune.
        await withStoreLock(() =>
          createBackup({
            name: options.name,
            serviceIds: options.services,
            labels,
          }),
        );
      } catch (err) {
        log.err((err as Error).message);
        completeCliCommand(err instanceof BackupInterruptedError ? 130 : 1);
      }
    });

  backup
    .command("list")
    .description("List existing backups under infra/docker/backups/")
    .option("--json", "Print the listing as JSON")
    .action((options: { json?: boolean }) => {
      try {
        const listing = listBackupInventory();
        console.log(options.json ? JSON.stringify(listing, null, 2) : formatBackupsTable(listing));
      } catch (err) {
        log.err((err as Error).message);
        process.exit(1);
      }
    });

  backup
    .command("verify <name>")
    .description("Check a backup's files against its manifest and record the result")
    .option(
      "--restore-test",
      "Instead, load the backup's platform database dump into a throwaway database and record whether it loads",
    )
    .action(async (name: string, options: { restoreTest?: boolean }) => {
      if (options.restoreTest) {
        await restoreTestCommand(name);
        return;
      }
      let result: VerifyBackupResult;
      try {
        result = await withStoreLock(() => verifyBackup(name));
      } catch (err) {
        log.err((err as Error).message);
        process.exit(1);
      }
      if (!result.recorded) log.warn("The result could not be recorded in the backup checks");
      if (result.integrity.ok) {
        log.ok(`Backup ${kleur.bold(name)} is intact`);
        return;
      }
      for (const problem of result.problems) log.err(problem);
      process.exit(1);
    });

  backup
    .command("remove-test-leftovers", { hidden: true })
    .description("Remove the containers and volumes that interrupted restore tests left")
    .action(async () => {
      try {
        const removed = await withRestoreTestLock(repoPaths().infraDir, () =>
          removeRestoreTestLeftovers(defaultRestoreTestDocker),
        );
        if (removed > 0) log.ok(`Removed ${removed} leftovers of interrupted restore tests`);
      } catch (err) {
        log.err((err as Error).message);
        process.exit(err instanceof RestoreTestBusyError ? RESTORE_TEST_BUSY_EXIT_CODE : 1);
      }
    });

  backup
    .command("restore <name>")
    .description("Restore a previous backup")
    .option("--services <ids...>", "Restrict restore to a subset of service ids from the backup")
    .option("--stop-running", "Stop currently-running target services before restoring")
    .option("--leave-stopped", "Leave database client services stopped after restoring")
    .action(
      async (
        name: string,
        options: { services?: string[]; stopRunning?: boolean; leaveStopped?: boolean },
      ) => {
        try {
          const infraDir = repoPaths().infraDir;
          const run = () =>
            restoreBackup(infraDir, {
              backupId: name,
              serviceIds: options.services,
              stopRunning: Boolean(options.stopRunning),
              leaveStopped: Boolean(options.leaveStopped),
            });
          // Services first, then the store: a restore that waits for a create
          // fails busy after the store lock's wait.
          await withHostTargets({ kind: "backup.restore", targets: "all" }, () =>
            withStoreLock(run),
          );
        } catch (err) {
          log.err((err as Error).message);
          process.exit(1);
        }
      },
    );

  backup
    .command("replay-erasures")
    .description(
      "Finish a restore: replay the erasure journal into the restored database, close the jobs it caught in progress and clear its replay marker",
    )
    .action(async () => {
      try {
        await replayErasuresCommand();
      } catch (err) {
        log.err((err as Error).message);
        process.exit(1);
      }
    });

  backup
    .command("prune")
    .description("Delete backups older than the configured retention period")
    .option("--retention-days <days>", "Retention period in days")
    .action(async (options: { retentionDays?: string }) => {
      let result: PruneExpiredBackupsResult;
      try {
        const retentionDays =
          options.retentionDays === undefined
            ? configuredBackupRetentionDays()
            : Number(options.retentionDays);
        result = await withStoreLock(() => pruneExpiredBackups({ retentionDays }));
      } catch (err) {
        log.err((err as Error).message);
        process.exit(1);
      }
      log.ok(`Pruned ${result.deleted.length} expired backup(s)`);
      if (result.problems.length > 0) {
        for (const problem of result.problems) log.err(`Could not prune ${problem}`);
        process.exit(1);
      }
    });

  backup
    .command("delete <name>")
    .description("Delete a backup directory")
    .action(async (name: string) => {
      try {
        await withStoreLock(() => deleteBackup({ name }));
      } catch (err) {
        log.err((err as Error).message);
        process.exit(1);
      }
    });

  registerBackupTransferCommands(backup);
}
