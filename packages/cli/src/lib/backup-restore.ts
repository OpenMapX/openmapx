import { createReadStream, existsSync, lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { assertErasureJournalKey, readErasureJournal } from "@openmapx/core/erasure-journal";
import { services as coreServices } from "@openmapx/core/server";
import {
  type FilesystemStatus,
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
  backupRetentionDays,
  type ComposeContext,
  ctxFromRepo,
  dockerCompose,
  filterManifestServices,
  isHostUpdateId,
  isServiceComponent,
  listRunningServices,
  preUpdateBackupUpdateId,
  readBackupManifest,
  readKeyFingerprints,
  recordBackupIntegrity,
  resolveBackupDir,
  sha256File,
  UNMEASURED_DOCKER_MESSAGE,
} from "./backup-common";
import { resolveBackupHelperImage } from "./backup-helper-image";
import { readAppliedRelease, runningMigrationHead } from "./backup-release";
import { databaseClientExec } from "./database-session";
import { cliProcessOptions } from "./execution-deadline";
import { formatBytes, log } from "./output";
import { repoPaths } from "./paths";
import { providerBaselineRefusal } from "./provider-baseline";
import {
  erasureJournalPaths,
  insertReplayMarkerScript,
  PLATFORM_DATABASE,
  psqlMetaArgument,
  readErasureJournalKey,
  replayAndClose,
  waitForPostgres,
} from "./restore-replay";
import { hasMigrationsNewerThan } from "./rollback";
import {
  discardUnpackedArchives,
  restoreServiceVolumes,
  unpackedArchiveBytes,
  VolumesNotWholeError,
} from "./volume-restore";

export { replayErasureRequests } from "./restore-replay";

const { API_DATABASE_ROLE, CORE_SERVICE_ID } = coreServices;

export interface RestoreBackupInput {
  backupId: string;
  serviceIds?: readonly string[];
  stopRunning: boolean;
  leaveStopped: boolean;
  /** Only the release helper resuming an interrupted database restore. */
  resumingRevert?: boolean;
  /** Called once the platform database was swapped in, its replay marker set and not yet replayed. */
  onSwapped?: (database: string) => void;
  /**
   * Internal, for the release helper's revert of host update
   * `hostRevertUpdateId` alone: that update's pre-update backup keeps the
   * update's prepared data-manager fence, which the revert settles. Every
   * other restore of a host update's pre-update backup drops that fence from
   * the restored database before the swap, since no update runs on it.
   */
  hostRevertUpdateId?: string;
}

/**
 * Drops from a restored platform database the fence that host update
 * `updateId` prepared before its pre-update backup: the one prepared row the
 * host CLI owns as that update's maintenance and candidate. Nothing else is
 * touched, and a database without the fence table is left as it is. Run in
 * the scratch database as the API's role, which owns the table.
 */
function dropHostUpdateFenceScript(updateId: string): string {
  if (!isHostUpdateId(updateId)) throw new Error("A host update id is a lowercase UUID");
  return [
    "SELECT to_regclass('data_manager.configuration_fence') IS NOT NULL AS openmapx_fence_table \\gset",
    "\\if :openmapx_fence_table",
    `DELETE FROM data_manager.configuration_fence WHERE status = 'prepared' AND maintenance_id = $1::uuid AND candidate_id = $1::uuid AND input->'ownerPrepare'->>'executor' = 'host-cli' AND input->'ownerPrepare'->>'principal' = 'host-cli' \\bind ${psqlMetaArgument(updateId)} \\g`,
    "\\endif",
    "",
  ].join("\n");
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
 * The services besides the databases themselves that a restore of `databases`
 * stops: every client of each, as the running stack describes them. Their
 * sessions would keep the restored database from replacing the live one, and
 * a client that stayed up would go on with what it read before, such as a
 * permission that the restored data has to ask for again. Keeping the API
 * stopped also prevents a deleted account from becoming observable between
 * pg_restore and erasure replay.
 */
async function databaseClientsOf(
  ctx: ComposeContext,
  databases: readonly string[],
): Promise<Map<string, string[]>> {
  if (databases.length === 0) return new Map();
  const model = coreServices.parseStackModel(
    await dockerCompose(ctx, ["config", "--format", "json"]),
  );
  return new Map(
    databases.map((id) => [
      id,
      coreServices.databaseClients(model, id).filter((client) => !databases.includes(client)),
    ]),
  );
}

/** How long the sessions of stopped clients have to end. */
const CLIENTS_GONE_MS = 10_000;

/**
 * Refuses to go on while a role still has a session in the database although
 * every client this stack describes is stopped: something else uses it, and
 * would go on with the restored data without having been told.
 */
async function assertNoClients(
  ctx: ComposeContext,
  serviceId: string,
  { postgresUser, postgresDb }: Pick<BackupDatabaseComponent, "postgresUser" | "postgresDb">,
): Promise<void> {
  const deadline = Date.now() + CLIENTS_GONE_MS;
  for (;;) {
    const roles = await readLiveDatabase(
      ctx,
      serviceId,
      postgresUser,
      "postgres",
      `SELECT DISTINCT a.usename FROM pg_stat_activity a JOIN pg_roles r ON r.oid = a.usesysid WHERE a.datname = '${postgresDb}' AND a.backend_type = 'client backend' AND NOT r.rolsuper ORDER BY 1`,
    );
    if (roles === null) throw new Error(`The sessions in ${postgresDb} could not be read`);
    const connected = roles.split("\n").filter(Boolean);
    if (connected.length === 0) return;
    if (Date.now() >= deadline)
      throw new Error(
        `Something outside this stack is still connected to ${postgresDb} as ${connected.join(", ")}. Stop it, then run the restore again`,
      );
    await delay(500);
  }
}

export function validateRestoreDataProtection(
  manifest: BackupManifest,
  opts: {
    rootDir?: string;
    retentionDays?: number;
    now?: Date;
    requiredRevertBackup?: string | null;
  } = {},
): void {
  const retentionDays = opts.retentionDays ?? backupRetentionDays(repoPaths(opts.rootDir).infraDir);
  if (!Number.isSafeInteger(retentionDays) || retentionDays <= 0 || retentionDays > 36_500) {
    throw new Error("Backup retention days must be an integer between 1 and 36500");
  }
  const createdAt = Date.parse(manifest.createdAt);
  if (!Number.isFinite(createdAt)) throw new Error("Backup has an invalid creation timestamp");
  const now = (opts.now ?? new Date()).getTime();
  if (
    manifest.name !== opts.requiredRevertBackup &&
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

/** One top-level field of `docker info`, or null when Docker does not answer it. */
async function dockerInfo(field: "Driver" | "DockerRootDir"): Promise<string | null> {
  const info = await execa("docker", ["info", "--format", `{{.${field}}}`], {
    ...cliProcessOptions(),
    reject: false,
  });
  return info.exitCode === 0 ? String(info.stdout ?? "").trim() || null : null;
}

/** Whether this process runs in a container, where Docker's own directory is out of sight. */
function runsInContainer(): boolean {
  return existsSync("/.dockerenv") || existsSync("/run/.containerenv");
}

/**
 * The filesystem Docker keeps its data on, or undefined when it cannot be
 * measured. Docker's root directory is measured where this process sees it,
 * as the host CLI does. Inside a container (the operations agent, the
 * release helper) it is out of sight, and the container's overlay root
 * reports the figures of the filesystem it lives on, which is Docker's. A
 * storage driver whose layers are not on an overlay leaves it unmeasured.
 */
async function measureDockerFilesystem(infraDir: string): Promise<FilesystemStatus | undefined> {
  const driver = await dockerInfo("Driver");
  if (!driver || !(MEASURABLE_DOCKER_DRIVERS as readonly string[]).includes(driver))
    return undefined;
  try {
    const rootDir = await dockerInfo("DockerRootDir");
    if (rootDir && isAbsolute(rootDir)) {
      const docker = filesystemFor(await measureStorage({ docker: rootDir }), "docker");
      if (docker) return docker;
    }
    if (runsInContainer())
      return filesystemFor(await measureStorage(instanceStorageRoots(infraDir, driver)), "docker");
  } catch {
    return undefined;
  }
  return undefined;
}

/** Whether a restore that needs so much would not leave the Docker filesystem critically full. */
function hasRoomToRestore(docker: FilesystemStatus, needed: number): boolean {
  const freeBytes = Math.max(0, docker.freeBytes - needed);
  return storageLevel({ ...docker, freeBytes }) !== "critical";
}

/**
 * The extensions the installation records hold: its community
 * repositories' and its integrations'. `complete` is false when a record, or
 * a directory holding them, could not be read, so a missing id may be one
 * whose record this process cannot read.
 */
function recordedExtensions(infraDir: string): { ids: Set<string>; complete: boolean } {
  const ids = new Set<string>();
  let complete = true;
  const community = coreServices.hostStatePaths(infraDir).community;
  let names: string[] = [];
  try {
    names = readdirSync(community);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") complete = false;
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
      complete = false;
    }
  }
  try {
    const integrations = coreServices.readIntegrationRecords(infraDir);
    if (integrations.unreadable.length > 0) complete = false;
    for (const record of integrations.records.values())
      if (record.extensionId) ids.add(record.extensionId);
  } catch {
    complete = false;
  }
  return { ids, complete };
}

/** The drift line that stands for every other when the live extensions cannot be read. */
const UNREAD_EXTENSIONS_DRIFT = "installed extension versions could not be read";

/** A role name that can stand in an SQL literal as it is. */
const PLAIN_ROLE_NAME = /^[a-z][a-z0-9_]{0,62}$/;

/**
 * Runs one read-only query as the superuser in a live database, searching
 * only the catalogs, and returns its output; null when it fails.
 */
async function readLiveDatabase(
  ctx: ComposeContext,
  serviceId: string,
  user: string,
  database: string,
  query: string,
): Promise<string | null> {
  const result = await execa(
    "docker",
    [
      ...ctx.composeArgs,
      ...databaseClientExec(serviceId, [`PGOPTIONS=${coreServices.SUPERUSER_PGOPTIONS}`]),
      "psql",
      "-X",
      "-U",
      user,
      "-d",
      database,
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
      "-c",
      query,
    ],
    {
      ...cliProcessOptions(),
      cwd: ctx.cwd,
      env: coreServices.composeEnvironment(),
      extendEnv: false,
      reject: false,
    },
  );
  return result.exitCode === 0 ? String(result.stdout ?? "") : null;
}

/**
 * The extension that claimed the database role `role` in the live platform
 * database; the claim outlives an uninstall that keeps the data. Null when
 * no claim names it or it cannot be read.
 */
async function roleClaimant(
  ctx: ComposeContext,
  serviceId: string,
  user: string,
  database: string,
  role: string,
): Promise<string | null> {
  if (!PLAIN_ROLE_NAME.test(role)) return null;
  const output = await readLiveDatabase(
    ctx,
    serviceId,
    user,
    database,
    [
      "SELECT CASE",
      "WHEN to_regclass('public.extension_name_claim') IS NULL THEN ''",
      `ELSE coalesce(substring(query_to_xml('SELECT encode(convert_to(extension_id, ''UTF8''), ''hex'') AS v FROM public.extension_name_claim WHERE kind = ''database-role'' AND name = ''${role}''', false, true, '')::text from '<v>([^<]*)</v>'), '')`,
      "END",
    ].join(" "),
  );
  const hex = output?.trim() ?? "";
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) return null;
  const id = Buffer.from(hex, "hex").toString("utf8");
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ? id : null;
}

/**
 * The refusal that names the uninstalled extension whose data needs the
 * missing role: the one that claimed the role, else the first extension the
 * backup names that the installation records lack. Null when the records cannot
 * all be read or every extension in question is installed.
 */
async function missingExtensionRefusal(
  infraDir: string,
  manifest: BackupManifest,
  claimant: () => Promise<string | null>,
): Promise<Error | null> {
  const records = recordedExtensions(infraDir);
  if (!records.complete) return null;
  const named = backupExtensions(manifest);
  const owner = await claimant();
  const missing =
    owner === null
      ? named.find(({ id }) => !records.ids.has(id))
      : records.ids.has(owner)
        ? undefined
        : (named.find(({ id }) => id === owner) ?? { id: owner, version: null });
  if (!missing) return null;
  return new Error(
    `This backup contains data of ${missing.id}${missing.version === null ? "" : ` ${missing.version}`}, which is not installed. Install it again, then restore.`,
  );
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
 * installed when the installation records or the live database hold it; its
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
  if (manifest.services.some((service) => service.id === CORE_SERVICE_ID.postgis)) {
    const release = readAppliedRelease(rootDir);
    const head = runningMigrationHead(release, rootDir);
    versionError = providerBaselineRefusal(backedUp?.when, head.when)?.message;
    if (backedUp && hasMigrationsNewerThan(backedUp.when, head))
      versionError =
        `The backup's database has migrations newer than the running ${release ? `release ${release.manifest.release}` : "checkout (no release is pinned, so this compares with the checkout's migrations, or where there is no checkout, in the CLI image, with the ones this tool was built with)"} ` +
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
  if (input.hostRevertUpdateId !== undefined && !isHostUpdateId(input.hostRevertUpdateId))
    throw new Error("The reverted host update id must be a lowercase UUID");
  // The fence a host update's pre-update dump holds stays only for that update's revert.
  const fenceUpdate = preUpdateBackupUpdateId(pre.stored);
  const dropFenceOf = fenceUpdate === input.hostRevertUpdateId ? null : fenceUpdate;
  assertSameKeySet(pre.stored, rootDir);
  const protection = {
    rootDir,
    requiredRevertBackup: input.resumingRevert ? coreServices.requiredRevertBackup(infraDir) : null,
  };
  validateRestoreDataProtection(pre.manifest, protection);
  let docker = await measureDockerFilesystem(infraDir);
  if (!docker) log.warn(UNMEASURED_DOCKER_MESSAGE);
  // Resolved only when a volume archive is restored, before anything is stopped.
  const helperImage = pre.targets.some((service) => service.volumes.length > 0)
    ? await resolveBackupHelperImage(infraDir)
    : undefined;
  // Each restored database is held twice until its swap, estimated as three times its dump.
  let neededBytes =
    3 *
    pre.targets
      .flatMap((target) => target.databases)
      .reduce((total, dump) => total + dump.sizeBytes, 0);
  const assertRoom = async (): Promise<void> => {
    if (!docker || hasRoomToRestore(docker, neededBytes)) return;
    if (helperImage !== undefined) {
      const volumes = pre.targets.flatMap((target) => target.volumes);
      await discardUnpackedArchives(volumes, helperImage);
      docker = (await measureDockerFilesystem(infraDir)) ?? docker;
      if (hasRoomToRestore(docker, neededBytes)) return;
    }
    throw new Error(
      `Not enough free space to restore: ${formatBytes(docker.freeBytes)} free on the Docker filesystem, about ${formatBytes(neededBytes)} needed`,
    );
  };
  await assertRoom();

  const ctx = ctxFromRepo(rootDir);
  const running = await listRunningServices(ctx);
  const runningTarTargets = pre.targets
    .filter((service) => service.volumes.length > 0)
    .map((service) => service.id)
    .filter((id) => running.has(id));
  const databaseIds = pre.targets
    .filter((target) => target.databases.length > 0)
    .map((target) => target.id);
  const clients = await databaseClientsOf(ctx, databaseIds);
  const dependentStops = [...new Set([...clients.values()].flat())].filter((id) => running.has(id));
  /** The clients that may not see the platform database before its replay. */
  const platformClients = new Set(
    pre.targets
      .filter(({ databases }) =>
        databases.some(({ postgresDb }) => postgresDb === PLATFORM_DATABASE),
      )
      .flatMap(({ id }) => clients.get(id) ?? []),
  );
  const requiredStops = [...new Set([...runningTarTargets, ...dependentStops])];
  if (requiredStops.length > 0 && !input.stopRunning) {
    throw new Error(
      `Refusing to restore: these services must be stopped: ${requiredStops.join(
        ", ",
      )}. Pass --stop-running to stop them automatically.`,
    );
  }

  const active = new Set(running);
  const startedForRestore = new Set<string>();
  const startDatabase = async (
    id: string,
    purpose: string,
    { postgresUser, postgresDb }: Pick<BackupDatabaseComponent, "postgresUser" | "postgresDb">,
  ): Promise<void> => {
    log.dim(`  starting ${id} for ${purpose}…`);
    await dockerCompose(ctx, ["start", id]);
    active.add(id);
    if (!running.has(id)) startedForRestore.add(id);
    // The container runs before its server accepts connections.
    await waitForPostgres(ctx, id, postgresUser, postgresDb);
  };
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
          const file = await verifyBackupComponentFile(component, pre.backupDir);
          // A volume keeps its old contents until its archive is unpacked beside them.
          if (docker && component.kind === "volume")
            neededBytes += await unpackedArchiveBytes(file);
        } catch (error) {
          await recordBackupIntegrity(infraDir, pre.stored, false);
          throw error;
        }
        verified.add(component.file);
      }
    }
    await assertRoom();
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
        if (!active.has(svc.id)) await startDatabase(svc.id, "restore", vol);
        try {
          plans.set(
            vol,
            await planDatabaseRestore(ctx, svc.id, file, vol.postgresUser, vol.postgresDb),
          );
        } catch (error) {
          // Only provisioning an installed extension creates its database roles.
          if (error instanceof coreServices.MissingRestoreRoleError) {
            const role = error.role;
            const refusal = await missingExtensionRefusal(infraDir, pre.stored, async () =>
              vol.postgresDb === PLATFORM_DATABASE
                ? roleClaimant(ctx, svc.id, vol.postgresUser, vol.postgresDb, role)
                : null,
            );
            if (refusal) throw refusal;
          }
          throw error;
        }
        const listed = extensionStateList(pre.stored);
        if (vol.postgresDb === PLATFORM_DATABASE && listed !== null) {
          // Read before the restored database replaces the live one's
          // extensions. The difference is reported, never refused, so a live
          // database without the table, or one that cannot answer, only
          // leaves it unknown.
          const output = await readLiveDatabase(
            ctx,
            svc.id,
            vol.postgresUser,
            vol.postgresDb,
            coreServices.INSTALLED_EXTENSIONS_SQL,
          );
          let live: ReturnType<typeof coreServices.parseInstalledExtensionsOutput> | null = null;
          try {
            live = output === null ? null : coreServices.parseInstalledExtensionsOutput(output);
          } catch {
            live = null;
          }
          if (live === null) {
            log.warn(
              "The installed extensions could not be read; the restored item will not say how they differ from the backup",
            );
            extensionDrift = [UNREAD_EXTENSIONS_DRIFT];
          } else {
            extensionDrift = extensionDriftLines(listed, recordedExtensions(infraDir).ids, live);
          }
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
  const protectedDatabases: Array<{ serviceId: string; component: BackupDatabaseComponent }> = [];
  let protectedDatabaseSafe = true;
  /** What the restored data asks of the operator. Nothing else says it. */
  const notices: string[] = [];
  const passOnNotices = () => {
    for (const notice of notices.splice(0)) log.warn(notice);
  };
  const servicesWithBrokenVolumes = new Set<string>();
  try {
    for (const id of dependentStops) {
      log.dim(`  stopping ${id}, which uses a database to restore…`);
      await dockerCompose(ctx, ["stop", id]);
      active.delete(id);
      stopped.push(id);
    }

    for (const svc of pre.targets)
      for (const database of svc.databases) await assertNoClients(ctx, svc.id, database);

    // The API is now isolated. Re-read the key-bound journal immediately
    // before restoring the account database so a swapped key/journal cannot
    // pass the earlier no-Docker preflight and then disable replay.
    validateRestoreDataProtection(pre.manifest, protection);

    for (const svc of pre.targets) {
      log.info(kleur.bold(`◆ ${svc.id}`));
      const tarVolumes = svc.volumes;

      for (const vol of svc.databases) {
        const file = backupFilePath(pre.backupDir, vol);
        if (!active.has(svc.id)) await startDatabase(svc.id, "restore", vol);
        const user = vol.postgresUser;
        const db = vol.postgresDb;
        log.dim(`  restoring database ${db} (user=${user}) from ${vol.file}…`);
        const passes = plans.get(vol);
        if (passes === undefined) throw new Error(`No restore plan for ${vol.file}`);
        // The live database stays in place until the restored one replaces it.
        const platform = db === PLATFORM_DATABASE;
        const told = await pgRestoreFromFile(ctx, svc.id, file, user, db, passes, {
          backup: input.backupId,
          takenAt: pre.stored.createdAt,
          // The marker arrives with the restored data in the swap's transaction.
          ...(platform ? { marker: true, dropFenceOf } : {}),
          before: () => {
            if (platform) protectedDatabaseSafe = false;
          },
          failed: () => {
            if (platform) protectedDatabaseSafe = true;
          },
        });
        notices.push(...told);
        if (platform) {
          protectedDatabases.push({ serviceId: svc.id, component: vol });
          input.onSwapped?.(db);
        }
      }

      if (tarVolumes.length > 0 && active.has(svc.id)) {
        log.dim(`stopping ${svc.id}…`);
        await dockerCompose(ctx, ["stop", svc.id]);
        active.delete(svc.id);
        if (running.has(svc.id)) stopped.push(svc.id);
      }

      if (tarVolumes.length > 0) {
        for (const vol of tarVolumes) {
          backupFilePath(pre.backupDir, vol);
          log.dim(`  restoring volume ${vol.resolvedName} from ${vol.file}…`);
        }
        if (helperImage === undefined) throw new Error("No archive helper image resolved");
        try {
          await restoreServiceVolumes(tarVolumes, pre.backupDir, helperImage);
        } catch (error) {
          if (error instanceof VolumesNotWholeError) servicesWithBrokenVolumes.add(svc.id);
          throw error;
        }
      }
    }

    // Replay only after every archive has been restored. This prevents a tar
    // target later in the manifest from reintroducing state after quarantine.
    for (const target of protectedDatabases) {
      if (!active.has(target.serviceId))
        await startDatabase(target.serviceId, "erasure replay", target.component);
      await replayAndClose(ctx, {
        infraDir,
        serviceId: target.serviceId,
        database: target.component.postgresDb,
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

    const leaveClientsStopped = new Set(input.leaveStopped ? dependentStops : []);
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
      `Restore of ${kleur.bold(input.backupId)} complete: ${pre.targets.length} services, ${componentCount} components`,
    );
    passOnNotices();
    return { stopped: [...new Set(stopped)].filter((id) => !active.has(id)) };
  } catch (err) {
    log.err(`Restore failed: ${(err as Error).message}`);
    passOnNotices();
    if (!input.leaveStopped) {
      // Best-effort restart of everything we stopped, even on failure.
      for (const id of [...stopped].reverse()) {
        // The restored database still holds what has to be erased again.
        if (platformClients.has(id) && !protectedDatabaseSafe) {
          log.warn(
            `Leaving ${id} stopped because the account database was not safely replayed after restore; run \`openmapx backup replay-erasures\``,
          );
          continue;
        }
        if (servicesWithBrokenVolumes.has(id)) {
          log.warn(
            `Leaving ${id} stopped because its volumes may hold only part of the backup; run the restore again`,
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
 * Drops the `<db>__previous` that an interrupted restore left beside each live
 * database of backup `backupId`, in the database services that run, so its
 * swap can move the live database aside again. Returns the databases whose
 * leftover was dropped. No lease and no store lock, as `restoreBackup`.
 */
export async function dropLeftoverPreviousDatabases(
  infraDir: string,
  backupId: string,
): Promise<string[]> {
  const rootDir = resolveRestoreRoot(infraDir);
  assertValidBackupName(backupId);
  const manifest = readBackupManifest(join(resolveBackupDir(rootDir, backupId), "manifest.json"));
  const ctx = ctxFromRepo(rootDir);
  const running = await listRunningServices(ctx);
  const dropped: string[] = [];
  for (const target of restoreTargets(manifest)) {
    if (!running.has(target.id)) continue;
    for (const component of target.databases) {
      const db = component.postgresDb;
      const result = await databaseContainer(ctx, target.id, "").run(
        ["psql", "-X", "-U", component.postgresUser, "-d", "postgres", "-v", "ON_ERROR_STOP=1"],
        { input: coreServices.leftoverPreviousDatabaseDropSql(db) },
        true,
      );
      if (result.exitCode !== 0)
        throw new Error(
          `Dropping the leftover ${coreServices.restoreDatabaseNames(db).previous} failed: ${result.stderr}`,
        );
      if (result.stdout.split("\n").includes("dropped")) {
        log.dim(
          `  dropped ${coreServices.restoreDatabaseNames(db).previous}, an earlier restore's leftover`,
        );
        dropped.push(db);
      }
    }
  }
  return dropped;
}

/**
 * How to remove the replaced database an earlier restore of `db` kept. A name
 * may hold a `$`, which the shell would expand outside single quotes; it never
 * holds a quote (`isSafePostgresIdentifier`).
 */
function removePreviousHint(serviceId: string, user: string, db: string): string {
  const { previous } = coreServices.restoreDatabaseNames(db);
  return `remove it with \`docker exec ${coreServices.serviceContainerName(serviceId)} dropdb --force -U '${user}' '${previous}'\` while ${serviceId} is running`;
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
  const { previous } = coreServices.restoreDatabaseNames(db);
  const container = databaseContainer(ctx, serviceId, file);
  // The swap renames the live database to this name, after the whole dump was loaded.
  const leftover = await container.run(
    [
      ...["psql", "-X", "-U", user, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-Atc"],
      `SELECT datname FROM pg_database WHERE datname = '${previous}'`,
    ],
    undefined,
    true,
  );
  if (leftover.exitCode !== 0)
    throw new Error(`Looking for a leftover ${previous} failed: ${leftover.stderr}`);
  if (leftover.stdout.trim() === previous)
    throw new Error(
      `Database ${previous} still exists. An earlier restore replaced it but did not remove it, and this restore needs the name. Once you no longer need its data, ${removePreviousHint(serviceId, user, db)}, and run the restore again`,
    );
  return coreServices.planArchiveRestore(container, user);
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
 * is restored entry by entry in sessions of each entry's owner. Its schemas
 * are told of the restore before anything can connect to them. Resolves with
 * what they ask of the operator.
 */
async function pgRestoreFromFile(
  ctx: ComposeContext,
  serviceId: string,
  file: string,
  user: string,
  db: string,
  passes: readonly coreServices.RestorePass[],
  swap: {
    backup: string;
    takenAt: string;
    marker?: boolean;
    dropFenceOf?: string | null;
    before(): void;
    failed(): void;
  },
): Promise<string[]> {
  const container = databaseContainer(ctx, serviceId, file);
  let notices: string[] = [];
  const kept = await coreServices.restoreIntoScratchDatabase(container, {
    superuser: user,
    db,
    load: async (scratch) => {
      await coreServices.restoreArchivePasses(container, passes, user, scratch);
      const told = await coreServices.announceRestore(container, {
        superuser: user,
        database: scratch,
        backup: swap.backup,
        takenAt: swap.takenAt,
      });
      notices = told.map(({ notice }) => notice);
      if (!swap.marker) return;
      if (swap.dropFenceOf) {
        log.dim(
          `  dropping host update ${swap.dropFenceOf}'s prepared fence, if any, from the restored database`,
        );
        const dropped = await container.run(
          ["psql", "-X", "-U", API_DATABASE_ROLE, "-d", scratch, "-v", "ON_ERROR_STOP=1"],
          { input: dropHostUpdateFenceScript(swap.dropFenceOf) },
          false,
        );
        if (dropped.exitCode !== 0)
          throw new Error(
            `Dropping the prepared fence of host update ${swap.dropFenceOf} from the restored database failed: ${dropped.stderr}`,
          );
      }
      // As the API's role, which owns the table.
      const marked = await container.run(
        ["psql", "-X", "-U", API_DATABASE_ROLE, "-d", scratch, "-v", "ON_ERROR_STOP=1"],
        { input: insertReplayMarkerScript(swap.backup) },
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
      `The replaced database is kept as ${coreServices.restoreDatabaseNames(db).previous}, because it could not be removed. Once you no longer need it, ${removePreviousHint(serviceId, user, db)}; the next restore of ${db} refuses until then. A later release that removes an extension's data refuses to while that extension's database role owns objects in it.`,
    );
  return notices;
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
