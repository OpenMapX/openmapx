import { createReadStream, existsSync, lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { assertErasureJournalKey, readErasureJournal } from "@openmapx/core/erasure-journal";
import { services as coreServices } from "@openmapx/core/server";
import {
  filesystemFor,
  instanceStorageRoots,
  MEASURABLE_DOCKER_DRIVERS,
  measureStorage,
  storageLevel,
} from "@openmapx/core/storage";
import { execa } from "execa";
import kleur from "kleur";
import {
  assertValidBackupName,
  type BackupDatabaseComponent,
  type BackupManifest,
  type BackupServiceComponent,
  type BackupVolumeComponent,
  backupIntegrityProblems,
  type ComposeContext,
  configuredBackupRetentionDays,
  ctxFromRepo,
  dockerCompose,
  filterManifestServices,
  formatBytes,
  isServiceComponent,
  listRunningServices,
  readBackupDatabaseState,
  readBackupManifest,
  readKeyFingerprints,
  recordBackupIntegrity,
  resolveBackupDir,
  sha256File,
} from "./backup-common";
import { resolveBackupHelperImage } from "./backup-helper-image";
import { readAppliedRelease, runningMigrationHead } from "./backup-release";
import { UNMEASURED_DOCKER_MESSAGE } from "./backup-restore-test";
import { databaseClientExec } from "./database-session";
import { cliProcessOptions } from "./execution-deadline";
import { log } from "./output";
import { repoPaths } from "./paths";
import {
  erasureJournalPaths,
  insertReplayMarkerScript,
  PLATFORM_DATABASE,
  readErasureJournalKey,
  replayAndClose,
  waitForPostgres,
} from "./restore-replay";
import { hasMigrationsNewerThan } from "./rollback";

export { replayErasureRequests } from "./restore-replay";

const { API_DATABASE_ROLE, CORE_SERVICE_ID } = coreServices;

export interface RestoreBackupInput {
  backupId: string;
  serviceIds?: readonly string[];
  stopRunning: boolean;
  leaveStopped: boolean;
  /** Called once the platform database was swapped in, its replay marker set and not yet replayed. */
  onSwapped?: (database: string) => void;
}

/** A service of the backup and the components that restore its data. */
export interface RestoreTarget {
  id: string;
  databases: BackupDatabaseComponent[];
  volumes: BackupVolumeComponent[];
}

export interface RestorePreflight {
  manifest: BackupManifest;
  /** The manifest as stored, before any `--services` filter. */
  stored: BackupManifest;
  backupDir: string;
  /** Services from the (possibly --services-filtered) manifest. */
  targets: RestoreTarget[];
  /** Why the backup's database cannot be restored onto the running release. */
  versionError?: string;
}

function restoreTargets(manifest: BackupManifest): RestoreTarget[] {
  return manifest.services.map((service) => {
    const own = manifest.components.filter(
      (component): component is BackupServiceComponent =>
        isServiceComponent(component) && component.service === service.id,
    );
    return {
      id: service.id,
      databases: own.filter((c): c is BackupDatabaseComponent => c.kind === "database"),
      volumes: own.filter((c): c is BackupVolumeComponent => c.kind === "volume"),
    };
  });
}

function resolveRestoreRoot(infraDir: string): string {
  const resolvedInfraDir = resolve(infraDir);
  const rootDir = resolve(resolvedInfraDir, "..", "..");
  let expectedInfraDir: string;
  try {
    expectedInfraDir = repoPaths(rootDir).infraDir;
  } catch {
    throw new Error("Restore needs the instance's infra/docker directory");
  }
  if (resolvedInfraDir !== expectedInfraDir) {
    throw new Error("Restore needs the instance's infra/docker directory");
  }
  return rootDir;
}

/** A component's backup file, which must exist inside the backup directory. */
function backupFilePath(backupDir: string, component: BackupServiceComponent): string {
  // Defense-in-depth backstop for the filename validation in readBackupManifest.
  const file = resolve(backupDir, component.file);
  if (!file.startsWith(`${resolve(backupDir)}/`)) {
    throw new Error(`Refusing to read a backup file outside ${backupDir}: ${file}`);
  }
  if (!existsSync(file)) throw new Error(`Backup file missing: ${file}`);
  return file;
}

async function verifyBackupComponentFile(
  volume: BackupServiceComponent,
  backupDir: string,
): Promise<string> {
  const file = resolve(backupDir, volume.file);
  if (!file.startsWith(`${resolve(backupDir)}/`) || !existsSync(file))
    throw new Error("Backup file is unavailable");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    throw new Error("Backup file is not a regular file");
  if (stat.size !== volume.sizeBytes || (await sha256File(file)) !== volume.sha256)
    throw new Error("Backup file digest changed");
  return file;
}

function containsOpenMapXDatabase(manifest: BackupManifest): boolean {
  return manifest.components.some(
    (component) => component.kind === "database" && component.postgresDb === PLATFORM_DATABASE,
  );
}

/**
 * Services outside the restore manifest that must be stopped while the
 * account database is restored: every client of the platform database, whose
 * sessions would keep the restored database from replacing it. Keeping the
 * API stopped also prevents a deleted account from becoming observable
 * between pg_restore and erasure replay.
 */
export function requiredDependentStops(
  manifest: BackupManifest,
  running: ReadonlySet<string>,
): string[] {
  if (!containsOpenMapXDatabase(manifest)) return [];
  return [CORE_SERVICE_ID.api, CORE_SERVICE_ID.dataManager, "martin"].filter((id) =>
    running.has(id),
  );
}

export function validateRestoreDataProtection(
  manifest: BackupManifest,
  opts: { rootDir?: string; retentionDays?: number; now?: Date } = {},
): void {
  const retentionDays = opts.retentionDays ?? configuredBackupRetentionDays(opts.rootDir);
  if (!Number.isSafeInteger(retentionDays) || retentionDays <= 0 || retentionDays > 36_500) {
    throw new Error("Backup retention days must be an integer between 1 and 36500");
  }
  const createdAt = Date.parse(manifest.createdAt);
  if (!Number.isFinite(createdAt)) throw new Error("Backup has an invalid creation timestamp");
  const now = (opts.now ?? new Date()).getTime();
  if (
    Date.parse(
      coreServices.backupRetentionExpiry(manifest.createdAt, retentionDays, manifest.expiresAt),
    ) < now
  ) {
    throw new Error(
      `Backup exceeds the ${retentionDays}-day retention policy and cannot be restored`,
    );
  }
  if (!containsOpenMapXDatabase(manifest)) return;
  const { journalPath } = erasureJournalPaths(opts.rootDir);
  const key = readErasureJournalKey(opts.rootDir);
  const journal = readErasureJournal(journalPath, key);
  assertErasureJournalKey(journal, key);
  if (createdAt < journal.coverageStartedAt.getTime()) {
    throw new Error("Backup predates erasure journal coverage and cannot be restored safely");
  }
}

/**
 * Refuses a backup taken under other key files than the live ones. Only
 * their fingerprints are compared; no key is read into a message.
 */
function assertSameKeySet(manifest: BackupManifest, rootDir: string): void {
  const live = readKeyFingerprints(rootDir);
  if (
    live.secretsKey !== manifest.keys.secretsKey ||
    live.erasureJournalKey !== manifest.keys.erasureJournalKey
  )
    throw new Error("This backup belongs to another key set; use restore-instance on a fresh host");
}

/**
 * Refuses a restore whose scratch databases would leave the Docker
 * filesystem critically full: each restored database is held twice until
 * its swap, estimated as three times its dump. Prints a note and skips the
 * check when Docker's storage driver keeps that filesystem unmeasured.
 */
async function assertRoomToRestore(infraDir: string, targets: RestoreTarget[]): Promise<void> {
  const dumps = targets.flatMap((target) => target.databases);
  if (dumps.length === 0) return;
  const needed = 3 * dumps.reduce((total, dump) => total + dump.sizeBytes, 0);
  const info = await execa("docker", ["info", "--format", "{{.Driver}}"], {
    ...cliProcessOptions(),
    reject: false,
  });
  const driver = info.exitCode === 0 ? String(info.stdout ?? "").trim() || null : null;
  let docker: ReturnType<typeof filesystemFor>;
  if (driver && (MEASURABLE_DOCKER_DRIVERS as readonly string[]).includes(driver)) {
    try {
      docker = filesystemFor(
        await measureStorage(instanceStorageRoots(infraDir, driver)),
        "docker",
      );
    } catch {
      docker = undefined;
    }
  }
  if (!docker) {
    log.warn(UNMEASURED_DOCKER_MESSAGE);
    return;
  }
  if (storageLevel({ ...docker, freeBytes: Math.max(0, docker.freeBytes - needed) }) === "critical")
    throw new Error(
      `Not enough free space to restore: ${formatBytes(docker.freeBytes)} free on the Docker filesystem, about ${formatBytes(needed)} needed`,
    );
}

/**
 * The extensions the operations agent's records hold: its community
 * repositories' and its integrations'. A record the agent did not write
 * vouches for nothing and is passed over.
 */
function recordedExtensionIds(infraDir: string): Set<string> {
  const ids = new Set<string>();
  const community = coreServices.agentStatePaths(infraDir).community;
  let names: string[] = [];
  try {
    names = readdirSync(community);
  } catch {
    names = [];
  }
  for (const name of names) {
    const repository = coreServices.communityRecordRepository(name);
    if (repository === null) continue;
    try {
      const record = coreServices.readCommunityRepositoryRecord(community, repository);
      if (record?.extensionId) ids.add(record.extensionId);
      if (record?.pending && record.pending.phase !== "rolledBack")
        ids.add(record.pending.next.extensionId);
    } catch {
      /* passed over */
    }
  }
  try {
    for (const record of coreServices.readIntegrationRecords(infraDir).records.values())
      if (record.extensionId) ids.add(record.extensionId);
  } catch {
    /* passed over */
  }
  return ids;
}

/** The extension list of a backup's extension state, or null when it has none. */
function extensionStateList(
  manifest: BackupManifest,
): Array<{ id: string; version: string }> | null {
  const state = manifest.components.find(
    (component): component is coreServices.BackupExtensionStateComponent =>
      component.kind === "extension-state",
  );
  return state ? state.extensions.map(({ id, version }) => ({ id, version })) : null;
}

/**
 * The extensions a backup names: its extension state's list and the
 * extension its label names, whose version no backup records.
 */
function backupExtensions(manifest: BackupManifest): Array<{ id: string; version: string | null }> {
  const named: Array<{ id: string; version: string | null }> = extensionStateList(manifest) ?? [];
  const label = coreServices.BACKUP_RESERVED_LABELS.extension;
  const labelled = Object.hasOwn(manifest.labels, label) ? manifest.labels[label] : undefined;
  if (labelled !== undefined && !named.some((extension) => extension.id === labelled))
    named.push({ id: labelled, version: null });
  return named;
}

/**
 * How the installed extensions differ from a backup's list, one line each:
 * `<id> <version in backup> → <installed version or "not installed">`, then
 * the installed extensions the backup does not list. An extension is
 * installed when the agent's records or the live database hold it; its
 * version is the live database's.
 */
function extensionDriftLines(
  listed: ReadonlyArray<{ id: string; version: string }>,
  recorded: ReadonlySet<string>,
  live: ReadonlyArray<{ id: string; version: string }>,
): string[] {
  const liveVersions = new Map(live.map(({ id, version }) => [id, version]));
  const installed = (id: string): string | null =>
    liveVersions.get(id) ?? (recorded.has(id) ? "installed, version unknown" : null);
  const lines: string[] = [];
  for (const { id, version } of listed) {
    const now = installed(id);
    if (now !== version) lines.push(`${id} ${version} → ${now ?? "not installed"}`);
  }
  const inBackup = new Set(listed.map(({ id }) => id));
  for (const id of [...new Set([...recorded, ...liveVersions.keys()])].sort())
    if (!inBackup.has(id)) lines.push(`${id} not in the backup → ${installed(id)}`);
  return lines;
}

/**
 * Synchronous, no-docker preflight: validates the backup name, loads + filters
 * the manifest, and checks that the running release knows the backed-up
 * database schema. Tested directly.
 */
export function preflightRestore(
  infraDir: string,
  input: Pick<RestoreBackupInput, "backupId" | "serviceIds">,
): RestorePreflight {
  const rootDir = resolveRestoreRoot(infraDir);
  assertValidBackupName(input.backupId);
  const backupDir = resolveBackupDir(rootDir, input.backupId);
  const manifestPath = join(backupDir, "manifest.json");
  const stored = readBackupManifest(manifestPath);
  let manifest = stored;

  if (input.serviceIds && input.serviceIds.length > 0) {
    manifest = filterManifestServices(manifest, input.serviceIds);
  } else {
    // A full restore would leave out what this release cannot restore; the
    // known components of named services can still be restored.
    const refusal = coreServices.fullRestoreRefusal(manifest);
    if (refusal) throw new Error(`${refusal}. Restore selected services instead.`);
  }

  // The migrator only applies migrations newer than the newest applied one, so
  // an API older than the restored schema would start against it without
  // complaint. Rollback refuses the same case.
  let versionError: string | undefined;
  const backedUp = manifest.databaseMigration;
  if (backedUp && manifest.services.some((service) => service.id === CORE_SERVICE_ID.postgis)) {
    const release = readAppliedRelease(rootDir);
    const head = runningMigrationHead(release, rootDir);
    if (hasMigrationsNewerThan(backedUp.when, head))
      versionError =
        `The backup's database has migrations newer than the running ${release ? `release ${release.manifest.release}` : "checkout (no release is pinned, so this compares with the checkout's migrations, or where there is no checkout, as in the operations agent, with the ones this tool was built with)"} ` +
        `(backup ${backedUp.tag ?? `created_at ${backedUp.when}`}, running ${head.tag}). Apply the backup's release${manifest.release ? ` (${manifest.release.release})` : ""} first, then restore.`;
  }

  return {
    manifest,
    stored,
    backupDir,
    targets: restoreTargets(manifest),
    versionError,
  };
}

/**
 * No lease and no store lock: the caller holds a lease on every service this may stop and holds
 * `withBackupStoreLock(infraDir, ...)` across the call. `stopped` lists the services this call
 * stopped that are not running when it returns.
 */
export async function restoreBackup(
  infraDir: string,
  input: RestoreBackupInput,
): Promise<{ stopped: string[] }> {
  const rootDir = resolveRestoreRoot(infraDir);
  const pre = preflightRestore(infraDir, {
    backupId: input.backupId,
    serviceIds: input.serviceIds,
  });
  if (pre.versionError) throw new Error(pre.versionError);
  assertSameKeySet(pre.stored, rootDir);
  validateRestoreDataProtection(pre.manifest, { rootDir });
  await assertRoomToRestore(infraDir, pre.targets);
  // Resolved only when a volume archive is restored, before anything is stopped.
  const helperImage = pre.targets.some((service) => service.volumes.length > 0)
    ? await resolveBackupHelperImage(infraDir)
    : undefined;

  const ctx = ctxFromRepo(rootDir);
  const running = await listRunningServices(ctx);
  const runningTarTargets = pre.targets
    .filter((service) => service.volumes.length > 0)
    .map((service) => service.id)
    .filter((id) => running.has(id));
  const dependentStops = requiredDependentStops(pre.manifest, running);
  const requiredStops = [...new Set([...runningTarTargets, ...dependentStops])];
  if (requiredStops.length > 0 && !input.stopRunning) {
    throw new Error(
      `Refusing to restore — these services must be stopped: ${requiredStops.join(
        ", ",
      )}. Pass --stop-running to stop them automatically.`,
    );
  }

  const active = new Set(running);
  const startedForRestore = new Set<string>();
  // Check every file and plan every database restore before anything is
  // stopped or changed, so a backup that cannot be restored leaves the
  // deployment as it was.
  const plans = new Map<BackupDatabaseComponent, coreServices.RestorePass[]>();
  let extensionDrift: string[] = [];
  try {
    const verified = new Set<string>();
    for (const svc of pre.targets) {
      for (const component of [...svc.databases, ...svc.volumes]) {
        try {
          backupFilePath(pre.backupDir, component);
          await verifyBackupComponentFile(component, pre.backupDir);
        } catch (error) {
          await recordBackupIntegrity(infraDir, pre.stored, false);
          throw error;
        }
        verified.add(component.file);
      }
    }
    // A full restore has checked the files it restores; the rest are checked
    // too, so the whole backup's integrity can be recorded. The kit and the
    // extension state are not restored here, so a problem there is reported
    // and does not refuse the restore.
    if (!input.serviceIds?.length) {
      const problems = await backupIntegrityProblems(pre.backupDir, pre.stored, verified);
      for (const problem of problems) log.warn(`Backup integrity: ${problem}`);
      await recordBackupIntegrity(infraDir, pre.stored, problems.length === 0);
    }
    for (const svc of pre.targets) {
      for (const vol of svc.databases) {
        const file = backupFilePath(pre.backupDir, vol);
        // Database restores require a live server. A service can hold a
        // database regardless of its id, so never infer the behavior from `postgis`.
        if (!active.has(svc.id)) {
          log.dim(`  starting ${svc.id} for restore…`);
          await dockerCompose(ctx, ["start", svc.id]);
          active.add(svc.id);
          startedForRestore.add(svc.id);
        }
        try {
          plans.set(
            vol,
            await planDatabaseRestore(ctx, svc.id, file, vol.postgresUser, vol.postgresDb),
          );
        } catch (error) {
          // Only provisioning an installed extension creates its database roles.
          if (error instanceof coreServices.MissingRestoreRoleError) {
            const recorded = recordedExtensionIds(infraDir);
            const missing = backupExtensions(pre.stored).find(({ id }) => !recorded.has(id));
            if (missing)
              throw new Error(
                `This backup contains data of ${missing.id}${missing.version === null ? "" : ` ${missing.version}`}, which is not installed. Install it again, then restore.`,
              );
          }
          throw error;
        }
        const listed = extensionStateList(pre.stored);
        if (vol.postgresDb === PLATFORM_DATABASE && listed !== null) {
          // Read before the restored database replaces the live one's extensions.
          const live = await readBackupDatabaseState(rootDir);
          extensionDrift = extensionDriftLines(
            listed,
            recordedExtensionIds(infraDir),
            live.installedExtensions,
          );
        }
      }
    }
  } catch (err) {
    log.err(`Restore refused, nothing was changed: ${(err as Error).message}`);
    for (const id of startedForRestore) {
      try {
        await dockerCompose(ctx, ["stop", id]);
      } catch (e) {
        log.warn(`Failed to stop ${id}: ${(e as Error).message}`);
      }
    }
    throw err;
  }

  const stopped: string[] = [];
  const protectedDatabases: Array<{
    serviceId: string;
    postgresUser: string;
    database: string;
  }> = [];
  let protectedDatabaseSafe = true;
  try {
    for (const id of dependentStops) {
      log.dim(`  stopping ${id} to isolate account-database restore…`);
      await dockerCompose(ctx, ["stop", id]);
      active.delete(id);
      stopped.push(id);
    }

    // The API is now isolated. Re-read the key-bound journal immediately
    // before restoring the account database so a swapped key/journal cannot
    // pass the earlier no-Docker preflight and then disable replay.
    validateRestoreDataProtection(pre.manifest, { rootDir });

    for (const svc of pre.targets) {
      log.info(kleur.bold(`◆ ${svc.id}`));
      const tarVolumes = svc.volumes;

      for (const vol of svc.databases) {
        const file = backupFilePath(pre.backupDir, vol);
        if (!active.has(svc.id)) {
          log.dim(`  starting ${svc.id} for restore…`);
          await dockerCompose(ctx, ["start", svc.id]);
          active.add(svc.id);
          if (!running.has(svc.id)) startedForRestore.add(svc.id);
        }
        const user = vol.postgresUser;
        const db = vol.postgresDb;
        log.dim(`  restoring database ${db} (user=${user}) from ${vol.file}…`);
        const passes = plans.get(vol);
        if (passes === undefined) throw new Error(`No restore plan for ${vol.file}`);
        // The live database stays in place until the restored one replaces it.
        const platform = db === PLATFORM_DATABASE;
        await pgRestoreFromFile(ctx, svc.id, file, user, db, passes, {
          // The marker arrives with the restored data in the swap's transaction.
          ...(platform ? { marker: input.backupId } : {}),
          before: () => {
            if (platform) protectedDatabaseSafe = false;
          },
          failed: () => {
            if (platform) protectedDatabaseSafe = true;
          },
        });
        if (platform) {
          protectedDatabases.push({ serviceId: svc.id, postgresUser: user, database: db });
          input.onSwapped?.(db);
        }
      }

      if (tarVolumes.length > 0 && active.has(svc.id)) {
        log.dim(`stopping ${svc.id}…`);
        await dockerCompose(ctx, ["stop", svc.id]);
        active.delete(svc.id);
        if (running.has(svc.id)) stopped.push(svc.id);
      }

      for (const vol of tarVolumes) {
        backupFilePath(pre.backupDir, vol);
        log.dim(`  restoring volume ${vol.resolvedName} from ${vol.file}…`);
        if (helperImage === undefined) throw new Error("No archive helper image resolved");
        await tarRestoreFromFile(vol.resolvedName, pre.backupDir, vol.file, helperImage);
      }
    }

    // Replay only after every archive has been restored. This prevents a tar
    // target later in the manifest from reintroducing state after quarantine.
    for (const target of protectedDatabases) {
      if (!active.has(target.serviceId)) {
        log.dim(`  starting ${target.serviceId} for erasure replay…`);
        await dockerCompose(ctx, ["start", target.serviceId]);
        active.add(target.serviceId);
        await waitForPostgres(ctx, target.serviceId, target.postgresUser, target.database);
      }
      await replayAndClose(ctx, {
        infraDir,
        serviceId: target.serviceId,
        database: target.database,
        backup: input.backupId,
        createdAt: pre.stored.createdAt,
        extensionDrift,
      });
      if (startedForRestore.has(target.serviceId)) {
        log.dim(`  stopping ${target.serviceId} after erasure replay…`);
        await dockerCompose(ctx, ["stop", target.serviceId]);
        active.delete(target.serviceId);
      }
    }
    protectedDatabaseSafe = true;

    const leaveClientsStopped = new Set(
      input.leaveStopped ? dependentStops.filter((id) => !runningTarTargets.includes(id)) : [],
    );
    for (const id of [...stopped].reverse()) {
      if (active.has(id) || leaveClientsStopped.has(id)) continue;
      log.dim(`  starting ${id}…`);
      await dockerCompose(ctx, ["start", id]);
      active.add(id);
    }

    const componentCount = pre.targets.reduce(
      (n, s) => n + s.databases.length + s.volumes.length,
      0,
    );
    log.ok(
      `Restore of ${kleur.bold(input.backupId)} complete — ${pre.targets.length} services, ${componentCount} components`,
    );
    return { stopped: [...new Set(stopped)].filter((id) => !active.has(id)) };
  } catch (err) {
    log.err(`Restore failed: ${(err as Error).message}`);
    if (!input.leaveStopped) {
      // Best-effort restart of everything we stopped, even on failure.
      for (const id of [...stopped].reverse()) {
        // Both refuse to start on the unreplayed database anyway.
        if (
          (id === CORE_SERVICE_ID.api || id === CORE_SERVICE_ID.dataManager) &&
          !protectedDatabaseSafe
        ) {
          log.warn(
            `Leaving ${id} stopped because the account database was not safely replayed after restore; run \`openmapx backup replay-erasures\``,
          );
          continue;
        }
        try {
          await dockerCompose(ctx, ["start", id]);
        } catch (e) {
          log.warn(`Failed to restart ${id}: ${(e as Error).message}`);
        }
      }
    }
    throw err;
  }
}

/**
 * Checks a database backup against the live server before anything changes
 * and returns the passes that restore its custom-format archive. Throws when
 * the backup cannot be restored safely.
 */
async function planDatabaseRestore(
  ctx: ComposeContext,
  serviceId: string,
  file: string,
  user: string,
  db: string,
): Promise<coreServices.RestorePass[]> {
  coreServices.restoreDatabaseNames(db);
  return coreServices.planArchiveRestore(databaseContainer(ctx, serviceId, file), user);
}

/** The service's database container, as the restore reaches it. */
function databaseContainer(
  ctx: ComposeContext,
  serviceId: string,
  archive: string,
): coreServices.RestoreContainer {
  return {
    async run(command, stdin, catalogsOnly) {
      const result =
        stdin && "preamble" in stdin
          ? await execWithArchive(ctx, serviceId, [...command], archive, stdin.preamble)
          : await execa(
              "docker",
              [
                ...ctx.composeArgs,
                ...databaseClientExec(
                  serviceId,
                  catalogsOnly ? [`PGOPTIONS=${coreServices.SUPERUSER_PGOPTIONS}`] : [],
                ),
                ...command,
              ],
              {
                ...cliProcessOptions(),
                cwd: ctx.cwd,
                env: coreServices.composeEnvironment(),
                extendEnv: false,
                reject: false,
                ...(stdin ? { input: stdin.input } : {}),
              },
            );
      return {
        exitCode: result.exitCode ?? 1,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    },
  };
}

/**
 * Restores a database backup into a scratch database, then swaps it in for
 * the live one; see `restoreIntoScratchDatabase`. The custom-format archive
 * is restored entry by entry in sessions of each entry's owner.
 */
async function pgRestoreFromFile(
  ctx: ComposeContext,
  serviceId: string,
  file: string,
  user: string,
  db: string,
  passes: readonly coreServices.RestorePass[],
  swap: { marker?: string; before(): void; failed(): void },
): Promise<void> {
  const container = databaseContainer(ctx, serviceId, file);
  const kept = await coreServices.restoreIntoScratchDatabase(container, {
    superuser: user,
    db,
    load: async (scratch) => {
      await coreServices.restoreArchivePasses(container, passes, user, scratch);
      if (swap.marker === undefined) return;
      // As the API's role, which owns the table.
      const marked = await container.run(
        ["psql", "-X", "-U", API_DATABASE_ROLE, "-d", scratch, "-v", "ON_ERROR_STOP=1"],
        { input: insertReplayMarkerScript(swap.marker) },
        false,
      );
      if (marked.exitCode !== 0)
        throw new Error(`Setting the restore's replay marker failed: ${marked.stderr}`);
    },
    beforeSwap: swap.before,
    swapFailed: swap.failed,
  });
  if (kept)
    log.warn(
      `The replaced database is kept as ${coreServices.restoreDatabaseNames(db).previous}; drop it once you no longer need it. A later release that removes an extension's data refuses to while that extension's database role owns objects in it.`,
    );
}

/** Runs a command in the service container with `preamble` and the archive on stdin. */
async function execWithArchive(
  ctx: ComposeContext,
  serviceId: string,
  command: string[],
  archive: string,
  preamble: string,
): Promise<{ exitCode?: number; stdout?: string; stderr?: string }> {
  const sub = execa("docker", [...ctx.composeArgs, ...databaseClientExec(serviceId), ...command], {
    ...cliProcessOptions(),
    cwd: ctx.cwd,
    env: coreServices.composeEnvironment(),
    extendEnv: false,
    reject: false,
    stdin: "pipe",
  });
  // The command may stop reading once it has what it needs, so a stdin that
  // closes early is no failure; its exit status decides.
  const feed = sub.stdin
    ? pipeline(
        Readable.from(
          (async function* () {
            yield Buffer.from(preamble);
            yield* createReadStream(archive);
          })(),
        ),
        sub.stdin,
      ).catch((error: NodeJS.ErrnoException) => {
        if (
          !["EPIPE", "ERR_STREAM_PREMATURE_CLOSE", "ERR_STREAM_DESTROYED"].includes(
            error.code ?? "",
          )
        )
          throw error;
      })
    : Promise.resolve();
  const [result] = await Promise.all([sub, feed]);
  return result;
}

/**
 * Restores a volume with the pinned archive helper, as root so it can write
 * every file back with its owner, without network. It reads the archive
 * through a read-only bind of the backup directory.
 */
async function tarRestoreFromFile(
  volumeName: string,
  backupDir: string,
  fileName: string,
  helperImage: string,
): Promise<void> {
  const result = await execa(
    "docker",
    [
      "run",
      "--rm",
      "--init",
      "--pull=never",
      "--user",
      "0:0",
      "--network",
      "none",
      "--entrypoint",
      "sh",
      "-v",
      `${volumeName}:/target`,
      "-v",
      `${backupDir}:/backup:ro`,
      helperImage,
      "-c",
      // Wipe the volume contents (including dotfiles), then untar. We do NOT
      // swallow `find` errors here — a permission/read-only failure during
      // the wipe is a real problem and we want it to surface rather than
      // silently leaving stale files for tar to layer on top of. The archive's
      // numeric owners are restored, not the helper image's users of the same name.
      `cd /target && find . -mindepth 1 -delete && ` +
        `tar --numeric-owner -xzf /backup/${shellEscape(fileName)} -C /target`,
    ],
    { ...cliProcessOptions(), reject: false },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `tar restore of volume ${volumeName} failed (exit ${result.exitCode}): ${result.stderr ?? ""}`,
    );
  }
}

/**
 * Minimal shell escape for a filename embedded in the `sh -c` payload above.
 * We already validate filenames via the `<name>` regex (and the file name
 * itself is `<id>__<volname>.tar.gz` — controlled), but defense-in-depth.
 */
function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}
