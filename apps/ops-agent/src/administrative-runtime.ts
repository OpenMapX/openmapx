import { COMPONENT_ID_PATTERN } from "@openmapx/core/component-id";
import { loadConfiguredResourceAuthority } from "./configured-resource-authority";
import { installDataWorkflowRuntime, resolveDataDefaultRegion } from "./data-workflow-runtime";

export { loadConfiguredResourceAuthority } from "./configured-resource-authority";

import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  bindControlChildPhase,
  closeControlInstallation,
  consumeControlChildDispatch,
  fixedCliArguments as coreFixedCliArguments,
  isFixedSingleDataCommand,
  issueControlChildPhase,
  openFixedChildInstallation,
  readFixedCliSpawnIntent,
  readFixedSingleDataPlan,
  retainFixedCliSpawnIntent,
  verifyControlEffectSettlement,
} from "@openmapx/core/build-artifacts";
import {
  BACKUP_INVENTORY_MAX_IMPORT_LEFTOVERS,
  compareServiceBuildOrder,
  createServiceBatchResult,
  DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH,
  diagnosticCheckDocumentSchema,
  type ExecutionRef,
  executionRefSchema,
  OPS_BACKUP_LIST_ENVELOPE_RESERVE_BYTES,
  OPS_MAX_BACKUP_ID_LENGTH,
  OPS_MAX_BACKUP_INVENTORY_ENTRIES,
  OPS_MAX_RESULT_BYTES,
  type OpsOperation,
  type OpsOperationKind,
  type OpsResultFor,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { BACKUP_DELETE_CLAIM_WAIT_MS, BackupClaims } from "./backup-claims";
import type { BackupStreams } from "./backup-streams/store";
import { inspectReleaseExtensionCompatibility } from "./configuration-release-preflight";
import { inspectDataInventory } from "./data-inventory";
import {
  type DescriptorDirectoryEntry,
  hashDescriptorAnchoredFileAsync,
  listDescriptorAnchoredDirectory,
  readDescriptorAnchoredUtf8,
} from "./descriptor-file";
import {
  runContainedProcess,
  runContainedProcessWithExit,
  runContainedStreamingProcess,
} from "./docker-runtime";
import { safeProcessDiagnostic } from "./process-output";
import { createImageInspection } from "./release-images";
import {
  type OpsExecutionContext,
  OpsExecutionFailure,
  OpsHostUpdateRequiredError,
  OpsNotWiredError,
  type OpsRuntime,
} from "./runtime";

const MAX_BACKUP_VOLUMES = 4_096;
const MAX_CLI_OUTPUT_BYTES = 1024 * 1024;
const MAX_CLI_DURATION_MS = 30 * 60_000;
/** How long a cancelled restore test may take to remove its container and volume. */
const RESTORE_TEST_CLEANUP_MS = 60_000;
// data-manager on the stack's private network. The CLI's default, its
// published loopback port, is the host's; inside this container it reaches
// nothing.
const FIXED_CLI_DATA_MANAGER_URL = "http://openmapx-data-manager:4000";
const BACKUP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SERVICE_ID = COMPONENT_ID_PATTERN;
const _REGION_ID = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
const DATA_TYPE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATA_TYPE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  osm: ["osm-pbf"],
  "osm-bz2": ["osm-pbf-bz2"],
  overpass: ["osm-pbf-bz2"],
  fonts: ["tile-fonts"],
  mbtiles: ["tile-mbtiles"],
  tiles: ["tile-mbtiles", "tile-fonts"],
};

type BackupKind =
  | "backup.create"
  | "backup.restore"
  | "backup.delete"
  | "backup.verify"
  | "backup.export.open";
type BackupInventoryEntry = OpsResultFor<"backup.list">["backups"][number];

interface FixedCliOptions {
  operationKind?: OpsOperationKind;
  execution?: ExecutionRef;
  /** The child the agent issued for this command; without a lease it runs under its parent's deadline. */
  child?: { leaseId: string | null; childKey: string };
  /**
   * The caller runs this command inside its own hold of the backup-store
   * lock, so the CLI must not take it again. Only those callers set it.
   */
  storeLockHeld?: true;
  /** How long a cancelled command may take to clean up before it is killed; two seconds by default. */
  killGraceMs?: number;
  /**
   * Returns the command's stdout as it wrote it instead of emitting it as log
   * lines; for a command that prints a document there.
   */
  captureStdout?: boolean;
  signal: AbortSignal;
  emitLog(stream: "stdout" | "stderr", message: string): void;
}

export type FixedCliRunner = (
  args: readonly string[],
  options: FixedCliOptions,
) => Promise<{ stdout?: string } | void>;

/** The most stdout a fixed CLI command may print when it is captured. */
const FIXED_CLI_CAPTURE_MAX_BYTES = 2 * 1024 * 1024;

export interface AdministrativeRuntimeOptions {
  rootDir: string;
  /** The agent's read claims on backups; a restore cancels them, a delete waits for them. */
  backupClaims?: BackupClaims;
  /** Without it `backup.export.open` is not wired. */
  backupStreams?: BackupStreams;
  /**
   * Whether a release maintenance is prepared or applying. A restore test,
   * which can take three times a dump on the Docker filesystem, is refused
   * meanwhile.
   */
  releaseUpdatePending?: () => boolean;
  runFixedCli?: FixedCliRunner;
  releaseEffects?: AdministrativeReleaseEffects;
  loadBuildAuthority?: () => Promise<readonly BuildAuthorityService[]>;
}

interface BuildAuthorityService {
  serviceId: string;
  enabled: boolean;
  isBuiltIn: boolean;
  buildCommand?: string;
}

export interface AdministrativeReleaseEffects {
  initialize?(): Promise<void>;
  resolve(context: FixedCliOptions): Promise<string>;
  inspect(): Promise<OpsResultFor<"release.inspect">>;
  inspectSystem(context: FixedCliOptions): Promise<OpsResultFor<"system.inspect">>;
}

export interface AdministrativeReleaseRuntimeOptions {
  runDocker?: (args: readonly string[], context: FixedCliOptions) => Promise<string>;
  /** The uid the release state must belong to; the effective uid unless a test injects one. */
  uid?: number;
}

interface ParsedBackupManifest {
  manifest: coreServices.BackupManifest;
  /** SHA-256 of the exact manifest bytes that were parsed. */
  manifestDigest: string;
  manifestWithoutExpirySha256: string;
}

interface DataAuthorityService {
  manifest: {
    produces?: ReadonlyArray<{ type: string }>;
    consumes?: ReadonlyArray<{ type: string }>;
  };
}

export function inspectRegionAuthority(regionId: string): boolean {
  return loadConfiguredResourceAuthority().regions.has(regionId);
}

export function inspectDataTypeAuthority(
  services: readonly DataAuthorityService[],
  dataTypeId: string,
): boolean {
  if (dataTypeId === "all") return true;
  if (!DATA_TYPE_ID.test(dataTypeId)) return false;
  const types = new Set<string>();
  for (const service of services.slice(0, 256)) {
    for (const resource of [
      ...(service.manifest.produces ?? []),
      ...(service.manifest.consumes ?? []),
    ]) {
      if (DATA_TYPE_ID.test(resource.type)) types.add(resource.type);
    }
  }
  if (types.has(dataTypeId)) return true;
  const targets = DATA_TYPE_ALIASES[dataTypeId];
  return targets?.some((target) => types.has(target)) ?? false;
}

/**
 * Backup reads are anchored here, at the directory rendering creates owner-only,
 * not at the checkout root: git leaves the checkout's own directories
 * group-writable under a umask of 002, and they hold no backup.
 */
function backupRoot(rootDir: string): string {
  return join(rootDir, "infra", "docker", "backups");
}

function assertBackupId(backupId: string): void {
  if (
    backupId.length < 1 ||
    backupId.length > OPS_MAX_BACKUP_ID_LENGTH ||
    !BACKUP_ID.test(backupId)
  ) {
    throw new Error("Backup authority rejected");
  }
}

function strictDirectory(path: string): ReturnType<typeof lstatSync> | null {
  try {
    const stats = lstatSync(path);
    if (!stats.isDirectory() || stats.isSymbolicLink())
      throw new Error("Backup authority rejected");
    return stats;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Backup authority rejected");
  }
}

/**
 * A Compose file must be a real, readable, non-symlinked regular file before it
 * can be treated as an input. Directories, dangling symlinks, and unreadable
 * entries are reported as absent rather than ready.
 */
function isRegularComposeFile(path: string): boolean {
  try {
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.isSymbolicLink()) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function parseManifest(rootDir: string, backupId: string): ParsedBackupManifest {
  let candidate: unknown;
  let contents: string;
  try {
    contents = readDescriptorAnchoredUtf8(backupRoot(rootDir), [backupId, "manifest.json"], {
      minimumBytes: 1,
      maximumBytes: coreServices.BACKUP_MANIFEST_MAX_BYTES,
    });
    candidate = JSON.parse(contents);
  } catch {
    throw new Error("Backup authority rejected");
  }
  let manifest: coreServices.BackupManifest;
  try {
    manifest = coreServices.parseBackupManifest(candidate, `backup ${backupId}`);
  } catch {
    throw new Error("Backup authority rejected");
  }
  if (manifest.name !== backupId) throw new Error("Backup authority rejected");
  return {
    manifest,
    manifestDigest: createHash("sha256").update(contents).digest("hex"),
    manifestWithoutExpirySha256: coreServices.backupManifestWithoutExpirySha256(
      candidate as Record<string, unknown>,
    ),
  };
}

/**
 * The labels of a backup in the instance's backup directory, as its manifest
 * names them; null when the backup does not exist or its manifest is not one
 * this agent reads.
 */
export function readBackupLabels(rootDir: string, backupId: string): Record<string, string> | null {
  try {
    assertBackupId(backupId);
    return { ...parseManifest(rootDir, backupId).manifest.labels };
  } catch {
    return null;
  }
}

function corruptEntry(
  backupId: string,
  reason: "missing_manifest" | "invalid_manifest" | "unsafe_entry",
): BackupInventoryEntry {
  return {
    backupId,
    createdAt: new Date(0).toISOString(),
    serviceCount: 0,
    volumeCount: 0,
    totalBytes: 0,
    corrupt: true,
    corruptReason: reason,
  };
}

/** A recorded time as the result writes it, to the millisecond. */
function resultTime(at: string): string {
  return new Date(at).toISOString();
}

/** The listing of the store's root, and what it left out. */
interface BackupStoreListing {
  /** Every directory with a backup's name, in code-unit order. */
  names: string[];
  /** Every link, file or other entry with a backup's name, in code-unit order, up to the bound. */
  unsafeNames: string[];
  importLeftovers: string[];
  /** Entries left out other than the store lock and import leftovers, up to the bound. */
  strays: number;
}

/** Code-unit order, the same in every agent whatever its locale. */
function codeUnitOrder(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Lists the backups in the store's root: the directories with a backup's
 * name. A link, file or other entry with a backup's name is listed apart as
 * unsafe. The store lock, which exists for the whole of every backup
 * operation, import leftovers and every other entry (a name outside the
 * backup-name pattern) are left out, and none of them fails the listing; more
 * backups than the store's bound does.
 */
function listBackupStore(rootDir: string): BackupStoreListing {
  const importLeftovers: string[] = [];
  const unsafeNames: string[] = [];
  let strays = 0;
  const entries = listDescriptorAnchoredDirectory(backupRoot(rootDir), [], {
    maximumEntries: coreServices.BACKUP_STORE_MAX_ENTRIES,
    skip: (name, type) => {
      if (coreServices.isBackupStoreLockEntry(name)) return true;
      if (coreServices.isBackupImportEntry(name)) {
        if (importLeftovers.length < BACKUP_INVENTORY_MAX_IMPORT_LEFTOVERS)
          importLeftovers.push(name);
        return true;
      }
      if (BACKUP_ID.test(name) && name.length <= OPS_MAX_BACKUP_ID_LENGTH) {
        if (type === "directory") return false;
        if (unsafeNames.length < coreServices.BACKUP_STORE_MAX_ENTRIES) {
          unsafeNames.push(name);
          return true;
        }
      }
      strays = Math.min(strays + 1, coreServices.BACKUP_STORE_MAX_ENTRIES);
      return true;
    },
  });
  importLeftovers.sort(codeUnitOrder);
  unsafeNames.sort(codeUnitOrder);
  return {
    names: entries.map(({ name }) => name).sort(codeUnitOrder),
    unsafeNames,
    importLeftovers,
    strays,
  };
}

/** Whether nothing at all, not even a stray file, has this name in the store's root. */
function storeEntryAbsent(rootDir: string, name: string): boolean {
  try {
    lstatSync(join(backupRoot(rootDir), name));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * Whether each component file is listed in the backup's directory as a
 * regular file with its recorded size. Nothing is read.
 */
function componentFilesPresent(
  rootDir: string,
  backupId: string,
  manifest: coreServices.BackupManifest,
  children: readonly DescriptorDirectoryEntry[],
): boolean {
  const files = new Set(children.filter((child) => child.type === "file").map(({ name }) => name));
  const directory = join(backupRoot(rootDir), backupId);
  for (const component of [...manifest.components, ...manifest.foreignComponents]) {
    if (!files.has(component.file)) return false;
    try {
      const stats = lstatSync(join(directory, component.file));
      if (!stats.isFile() || stats.size !== component.sizeBytes) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function inventoryComponents(
  manifest: coreServices.BackupManifest,
): NonNullable<BackupInventoryEntry["components"]> {
  const byFile = new Map<
    string,
    coreServices.BackupComponent | coreServices.ForeignBackupComponent
  >();
  for (const component of [...manifest.components, ...manifest.foreignComponents])
    byFile.set(component.file, component);
  return manifest.componentOrder.flatMap((file) => {
    const component = byFile.get(file);
    if (!component) return [];
    const ids =
      component.kind === "database" || component.kind === "volume"
        ? {
            serviceId: (component as coreServices.BackupDatabaseComponent).service,
            volumeId: (component as coreServices.BackupDatabaseComponent).volume,
          }
        : {};
    return [
      {
        kind: component.kind,
        ...ids,
        sizeBytes: component.sizeBytes,
        sha256: component.sha256,
      },
    ];
  });
}

function inventoryChecks(
  record: coreServices.BackupCheckRecord,
  manifest: coreServices.BackupManifest,
): NonNullable<BackupInventoryEntry["checks"]> {
  const checks = coreServices.checksFor(record, manifest);
  return {
    integrity: checks?.integrity
      ? { at: resultTime(checks.integrity.at), ok: checks.integrity.ok }
      : null,
    restoreTest: checks?.restoreTest
      ? {
          at: resultTime(checks.restoreTest.at),
          ok: checks.restoreTest.ok,
          durationMs: checks.restoreTest.durationMs,
          skipped: checks.restoreTest.skipped,
        }
      : null,
  };
}

function lastPruneOf(
  record: coreServices.BackupCheckRecord,
): OpsResultFor<"backup.list">["lastPrune"] {
  const prune = record.lastPrune;
  if (!prune) return null;
  return {
    at: resultTime(prune.at),
    ok: prune.ok,
    ...(prune.problems ? { problems: [...prune.problems] } : {}),
  };
}

function readInstanceIdOrNull(infraDir: string): string | null {
  try {
    return coreServices.readInstanceId(infraDir);
  } catch {
    return null;
  }
}

/** The applied retention ceiling, or null when the platform configuration cannot be read. */
function readRetentionDaysOrNull(infraDir: string): number | null {
  try {
    const days = coreServices.readAppliedPlatformValues(infraDir).backupRetentionDays;
    return Number.isSafeInteger(days) && days >= 1 && days <= 36_500 ? days : null;
  } catch {
    return null;
  }
}

/** The applied backup recipients, or undefined when the platform configuration cannot be read. */
function readRecipientsOrUndefined(infraDir: string): string[] | undefined {
  try {
    return coreServices.readAppliedPlatformValues(infraDir).backupRecipients;
  } catch {
    return undefined;
  }
}

/** One backup as the inventory lists it, from its directory listing and manifest. */
function inventoryEntry(
  rootDir: string,
  backupId: string,
  record: coreServices.BackupCheckRecord,
  instanceId: string | null,
  keys: coreServices.BackupManifest["keys"] | null,
): BackupInventoryEntry | null {
  let parsed: ParsedBackupManifest;
  let children: DescriptorDirectoryEntry[];
  try {
    children = listDescriptorAnchoredDirectory(backupRoot(rootDir), [backupId], {
      maximumEntries: MAX_BACKUP_VOLUMES + 1,
    });
    if (!children.some((child) => child.name === "manifest.json" && child.type === "file"))
      return corruptEntry(backupId, "missing_manifest");
    parsed = parseManifest(rootDir, backupId);
  } catch {
    if (storeEntryAbsent(rootDir, backupId)) return null;
    return corruptEntry(backupId, "invalid_manifest");
  }
  const { manifest } = parsed;
  const files = [...manifest.components, ...manifest.foreignComponents];
  const present = componentFilesPresent(rootDir, backupId, manifest, children);
  return {
    backupId,
    createdAt: resultTime(manifest.createdAt),
    expiresAt: resultTime(manifest.expiresAt),
    release: manifest.release?.release ?? null,
    manifestDigest: parsed.manifestDigest,
    manifestWithoutExpirySha256: parsed.manifestWithoutExpirySha256,
    formatVersion: manifest.formatVersion,
    scope: manifest.scope,
    labels: { ...manifest.labels },
    components: inventoryComponents(manifest),
    extensions: manifest.components.flatMap((component) =>
      component.kind === "extension-state"
        ? component.extensions.map(({ id, version }) => ({ id, version }))
        : [],
    ),
    checks: inventoryChecks(record, manifest),
    restorable: coreServices.fullRestoreRefusal(manifest) === null,
    ...coreServices.backupOwnership(manifest, instanceId, keys),
    serviceCount: manifest.services.length,
    volumeCount: manifest.components.filter(
      (component) => component.kind === "database" || component.kind === "volume",
    ).length,
    totalBytes: files.reduce((total, component) => total + component.sizeBytes, 0),
    ...(present ? {} : { corrupt: true, corruptReason: "missing_file" as const }),
  };
}

/**
 * One page of the inventory: the backups named after the cursor, in
 * code-unit order, while the page stays within its limit and, with the
 * envelope reserve, within the result budget. A page always carries at least
 * one backup when any follows the cursor; the contract's bounds guarantee
 * that one entry fits. The store-wide fields come from the whole root
 * listing and the check record, so every page carries the same.
 */
function inspectBackupInventory(
  rootDir: string,
  page: Pick<Extract<OpsOperation, { kind: "backup.list" }>, "cursor" | "limit">,
  verifying: boolean,
): OpsResultFor<"backup.list"> {
  const infraDir = infraDirectory(rootDir);
  const record = coreServices.readBackupChecks(infraDir);
  const recipients = readRecipientsOrUndefined(infraDir);
  const store = {
    retentionDays: readRetentionDaysOrNull(infraDir),
    ...(recipients === undefined ? {} : { recipients }),
    verifying,
    restoreTests: record.restoreTests.map((test) => ({ ...test, at: resultTime(test.at) })),
    instanceId: readInstanceIdOrNull(infraDir),
    lastPrune: lastPruneOf(record),
  };
  const root = backupRoot(rootDir);
  if (!strictDirectory(root))
    return { backups: [], nextCursor: null, warningCount: 0, importLeftovers: [], ...store };
  const { names, unsafeNames, importLeftovers, strays } = listBackupStore(rootDir);
  const unsafe = new Set(unsafeNames);
  const listed = [...names, ...unsafeNames].sort(codeUnitOrder);
  const { cursor } = page;
  const following = cursor === undefined ? listed : listed.filter((name) => name > cursor);
  const limit = page.limit ?? OPS_MAX_BACKUP_INVENTORY_ENTRIES;
  let keys: coreServices.BackupManifest["keys"] | null = null;
  try {
    keys = coreServices.readBackupKeyFingerprints(infraDir);
  } catch {
    // Without live keys, keep the store visible but exclude it from automatic use.
  }
  const backups: BackupInventoryEntry[] = [];
  let more = false;
  let entryBytes = 0;
  for (const name of following) {
    if (backups.length >= limit) {
      more = true;
      break;
    }
    const entry = unsafe.has(name)
      ? corruptEntry(name, "unsafe_entry")
      : inventoryEntry(rootDir, name, record, store.instanceId, keys);
    if (!entry) continue;
    // The entry and, after the first, the comma that separates it.
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + (backups.length > 0 ? 1 : 0);
    if (
      backups.length > 0 &&
      entryBytes + bytes + OPS_BACKUP_LIST_ENVELOPE_RESERVE_BYTES > OPS_MAX_RESULT_BYTES
    ) {
      more = true;
      break;
    }
    backups.push(entry);
    entryBytes += bytes;
  }
  const last = backups.at(-1);
  return {
    backups,
    nextCursor: more && last ? last.backupId : null,
    warningCount: strays,
    importLeftovers,
    ...store,
  };
}

export async function inspectBackupAuthority(
  rootDir: string,
  kind: BackupKind,
  backupId: string,
  serviceIds: readonly string[] = [],
): Promise<boolean> {
  try {
    assertBackupId(backupId);
    const root = backupRoot(rootDir);
    const rootStats = strictDirectory(root);
    if (!rootStats) return kind === "backup.create";
    const present = listBackupStore(rootDir).names.includes(backupId);
    if (kind === "backup.create") return !present && storeEntryAbsent(rootDir, backupId);
    if (!present) return false;
    if (kind === "backup.delete") return true;
    const { manifest } = parseManifest(rootDir, backupId);
    if (kind === "backup.verify" || kind === "backup.export.open") return true;
    const available = new Set(manifest.services.map((service) => service.id));
    return serviceIds.every((serviceId) => available.has(serviceId));
  } catch {
    return false;
  }
}

function emitLines(
  emitLog: OpsExecutionContext["emitLog"],
  stream: "stdout" | "stderr",
  contents: string,
): void {
  for (const line of contents.split(/\r?\n/).filter(Boolean)) {
    emitLog(stream, safeProcessDiagnostic(line));
  }
}

function infraDirectory(rootDir: string): string {
  return join(rootDir, "infra", "docker");
}

/** Whether a restore test, this agent's or a host CLI's, holds the restore-test lock. */
function restoreTestLockHeld(rootDir: string): Promise<boolean> {
  return coreServices.recoverableLockHeld(
    join(infraDirectory(rootDir), coreServices.BACKUP_RESTORE_TEST_LOCK_FILE),
  );
}

function stateOwner(uid?: number): number | undefined {
  return uid ?? process.geteuid?.();
}

/** Whether the agent has checked a release with this id, for a release operation's resource. */
export function inspectReleaseAuthority(rootDir: string, releaseId: string): boolean {
  try {
    const infraDir = infraDirectory(rootDir);
    const selection = coreServices.readAppliedReleaseSelection(infraDir);
    return (
      selection.kind !== "local" &&
      coreServices
        .cachedReleases(infraDir, selection.imagePrefix)
        .some(({ manifest }) => manifest.release === releaseId)
    );
  } catch {
    return false;
  }
}

function withBackupStoreLock<T>(
  rootDir: string,
  run: () => Promise<T>,
  waitMs?: number,
): Promise<T> {
  mkdirSync(backupRoot(rootDir), { recursive: true, mode: 0o700 });
  return coreServices.withBackupStoreLock(infraDirectory(rootDir), run, undefined, waitMs);
}

/**
 * The scheduled ceiling prune: `backup prune` under the store lock with the
 * applied retention. `"busy"` when another backup operation holds the store,
 * and nothing is recorded; a later run tries again. Any other failure is
 * recorded as a failed prune unless the CLI recorded this run itself. Read
 * claims on the backups the prune deletes are cancelled before it starts.
 */
export async function runScheduledBackupRetention(
  rootDir: string,
  runFixedCli: FixedCliRunner,
  options: {
    /** How long to wait for the store lock; a minute unless a test shortens it. */
    lockWaitMs?: number;
    claims?: Pick<BackupClaims, "cancel">;
  } = {},
): Promise<"done" | "busy"> {
  const { lockWaitMs, claims } = options;
  const infraDir = infraDirectory(rootDir);
  const startedAt = Date.now();
  try {
    const retentionDays = coreServices.readAppliedPlatformValues(infraDir).backupRetentionDays;
    if (!Number.isSafeInteger(retentionDays) || retentionDays <= 0 || retentionDays > 36_500) {
      throw new Error("Backup retention days must be an integer between 1 and 36500");
    }
    await withBackupStoreLock(
      rootDir,
      async () => {
        if (coreServices.readAppliedPlatformValues(infraDir).backupRetentionDays !== retentionDays)
          throw Error("Backup retention changed before the scheduled prune");
        if (claims) {
          let deleted: string[] = [];
          try {
            deleted = coreServices
              .backupPruneInventory(infraDir, retentionDays)
              .candidates.map((candidate) => candidate.backupId);
          } catch {
            // The prune reads the same store and reports what it could not read.
          }
          claims.cancel(deleted, "deletion");
        }
        await runFixedCli(["backup", "prune", "--retention-days", String(retentionDays)], {
          storeLockHeld: true,
          signal: new AbortController().signal,
          emitLog: () => {},
        });
      },
      lockWaitMs,
    );
    return "done";
  } catch (error) {
    if (error instanceof coreServices.LockBusyError) return "busy";
    try {
      const recorded = coreServices.readBackupChecks(infraDir).lastPrune;
      if (!recorded || Date.parse(recorded.at) < startedAt)
        await coreServices.updateBackupChecks(infraDir, (record) => {
          record.lastPrune = { at: new Date().toISOString(), ok: false };
        });
    } catch {
      // The record is read back by every listing; one that cannot be written
      // leaves the previous outcome in place until the next run.
    }
    return "done";
  }
}

/**
 * Removes, at agent start, the containers and volumes restore tests left when
 * an earlier agent stopped during one: `backup remove-test-leftovers` through
 * the fixed CLI, which holds the restore-test lock, so a host CLI's running
 * test keeps its own. Never fails; the next restore test removes what is left.
 */
export async function removeRestoreTestLeftovers(runFixedCli: FixedCliRunner): Promise<void> {
  try {
    await runFixedCli(["backup", "remove-test-leftovers"], {
      signal: new AbortController().signal,
      emitLog: () => {},
    });
  } catch {
    // A busy lock or an unreachable Docker leaves them to the next test.
  }
}

/**
 * Re-reads every component file of a backup, known and foreign, and compares
 * size and SHA-256 with its manifest; for the recovery kit also checks that
 * it reads as a kit. Nothing is changed. The files are read a chunk at a
 * time off the event loop; once the signal is aborted the inspection ends
 * with its reason and reaches no verdict.
 */
async function inspectBackupIntegrity(
  rootDir: string,
  backupId: string,
  manifest: coreServices.BackupManifest,
  signal: AbortSignal,
): Promise<boolean> {
  for (const component of [...manifest.components, ...manifest.foreignComponents]) {
    try {
      await hashDescriptorAnchoredFileAsync(backupRoot(rootDir), [backupId, component.file], {
        maximumBytes: Number.MAX_SAFE_INTEGER,
        expectedBytes: component.sizeBytes,
        expectedSha256: component.sha256,
        signal,
      });
    } catch {
      signal.throwIfAborted();
      return false;
    }
  }
  signal.throwIfAborted();
  for (const component of manifest.components) {
    if (component.kind !== "recovery-kit") continue;
    try {
      await coreServices.readRecoveryKit(join(backupRoot(rootDir), backupId, component.file));
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Digest of the exact canonical backup-manifest bytes, or null when the backup
 * is absent or unreadable. Used to prove that the bytes an effect acts on are
 * the bytes that were authorized.
 */
function inspectBackupManifestDigest(rootDir: string, backupId: string): string | null {
  try {
    assertBackupId(backupId);
    const raw = readDescriptorAnchoredUtf8(backupRoot(rootDir), [backupId, "manifest.json"], {
      minimumBytes: 1,
      maximumBytes: coreServices.BACKUP_MANIFEST_MAX_BYTES,
    });
    return createHash("sha256").update(raw).digest("hex");
  } catch {
    return null;
  }
}

function stackBindings(rootDir: string) {
  const infraDir = infraDirectory(rootDir);
  const repositoryPaths: coreServices.StackPaths = {
    infraDir,
    composePath: coreServices.currentConfigurationFile(
      infraDir,
      coreServices.GENERATED_COMPOSE_FILE,
    ),
  };
  return {
    repositoryPaths,
    stackArgs: () => coreServices.stackComposeArgs(repositoryPaths, isRegularComposeFile),
  };
}

const SOURCE_REVISION_PATTERN = /^[a-f0-9]{40}$/;
const MAX_FAILED_PULL_STDERR_CHARS = 8 * 1024;

/** A failed `docker pull`, carrying the tail of its stderr so the caller can tell why. */
class DockerPullFailure extends Error {
  constructor(readonly stderr: string) {
    super("Contained process failed");
    this.name = "DockerPullFailure";
  }
}

function collectAvailableReleases(input: {
  infraDir: string;
  imagePrefix: string;
  uid?: number;
  applied: coreServices.GenerationRelease | null;
  checked: { manifest: coreServices.ReleaseManifest; manifestDigest: string };
  relation: coreServices.ReleaseRelation | undefined;
}): string[] {
  const { infraDir, imagePrefix, uid, applied, checked, relation } = input;
  const candidateVersion = checked.manifest.product?.version;
  if (!applied) return candidateVersion ? [candidateVersion] : [];
  if (relation === "same" || relation === "older") return [];
  if (relation === "promoted") return candidateVersion ? [candidateVersion] : [];
  if (checked.manifest.sourceSequence === applied.manifest.sourceSequence) {
    return relation === "rebuild" && candidateVersion ? [candidateVersion] : [];
  }
  if (checked.manifest.sourceSequence < applied.manifest.sourceSequence) return [];
  const byVersion = new Map<string, coreServices.ReleaseManifest>();
  for (const entry of coreServices.cachedReleases(infraDir, imagePrefix, { uid })) {
    const version = entry.manifest.product?.version;
    if (!version) continue;
    if (
      entry.manifest.sourceSequence > applied.manifest.sourceSequence &&
      entry.manifest.sourceSequence <= checked.manifest.sourceSequence
    ) {
      byVersion.set(version, entry.manifest);
    }
  }
  if (candidateVersion) byVersion.set(candidateVersion, checked.manifest);
  const sorted = [...byVersion.entries()]
    .sort(([versionA, manifestA], [versionB, manifestB]) => {
      if (manifestA.sourceSequence !== manifestB.sourceSequence) {
        return manifestA.sourceSequence - manifestB.sourceSequence;
      }
      const timeDiff = Date.parse(manifestA.createdAt) - Date.parse(manifestB.createdAt);
      if (timeDiff !== 0) return timeDiff;
      return versionA.localeCompare(versionB);
    })
    .map(([version]) => version);
  return sorted.length > 64 ? sorted.slice(sorted.length - 64) : sorted;
}

export function createDefaultReleaseEffects(
  rootDir: string,
  runtimeOptions: AdministrativeReleaseRuntimeOptions = {},
): AdministrativeReleaseEffects {
  const infraDir = infraDirectory(rootDir);
  const uid = stateOwner(runtimeOptions.uid);
  const { repositoryPaths, stackArgs } = stackBindings(rootDir);
  const runDocker =
    runtimeOptions.runDocker ??
    (async (args: readonly string[], context: FixedCliOptions) => {
      const processOptions = {
        signal: context.signal,
        timeout: remainingCliTime(context),
        maxBuffer: MAX_CLI_OUTPUT_BYTES,
        ...(args[0] === "compose" ? { env: coreServices.composeEnvironment() } : {}),
      };
      if (args[0] === "image" && args[1] === "pull") {
        // A failed pull's stderr says whether the tag exists at all, which
        // decides what the operator is told.
        const result = await runContainedProcessWithExit("docker", args, processOptions);
        emitLines(context.emitLog, "stdout", result.stdout);
        emitLines(context.emitLog, "stderr", result.stderr);
        if (result.exitCode !== 0)
          throw new DockerPullFailure(result.stderr.slice(-MAX_FAILED_PULL_STDERR_CHARS));
        return `${result.stdout}\n${result.stderr}`;
      }
      const result = await runContainedProcess("docker", args, processOptions);
      emitLines(context.emitLog, "stdout", result.stdout);
      emitLines(context.emitLog, "stderr", result.stderr);
      return result.stdout;
    });
  /** The release last checked for the configured selector, which an update can apply. */
  const available = () => {
    const configured = coreServices.readAppliedReleaseSelection(infraDir);
    if (configured.kind === "local") return undefined;
    const check = coreServices.checkedRelease(infraDir, configured.selector, { uid });
    if (!check) return undefined;
    try {
      const manifest = coreServices.readCachedReleaseManifest(
        infraDir,
        check.manifestDigest,
        configured.imagePrefix,
        { uid },
      );
      return {
        manifest,
        manifestDigest: check.manifestDigest,
        checkedSelector: check.selector,
        checkedAt: check.checkedAt,
      };
    } catch {
      return undefined;
    }
  };
  const inspectCurrentImagesBytes = async (
    applied: coreServices.GenerationRelease,
  ): Promise<number | undefined> => {
    if (!runtimeOptions.runDocker && !isRegularComposeFile(repositoryPaths.composePath)) {
      return undefined;
    }
    // Only the images the applied configuration runs: an unselected
    // service's image may have been pruned, and a missing image is not
    // running. Each is inspected alone, so one absent reference does not hide
    // the others.
    let selected: ReadonlySet<string>;
    try {
      const revisionId = coreServices.currentConfigurationGeneration(infraDir);
      if (!revisionId) return undefined;
      selected = new Set(coreServices.readAppliedComposeServiceIds(infraDir, revisionId));
    } catch {
      return undefined;
    }
    const references = Object.entries(coreServices.releaseServiceImages(applied.manifest))
      .filter(([serviceId]) => selected.has(serviceId))
      .map(([, reference]) => reference);
    let total = 0;
    let inspected = 0;
    for (const reference of new Set(references)) {
      let output: string;
      try {
        output = await runDocker(["image", "inspect", "--format", "{{.Size}}", reference], {
          signal: AbortSignal.timeout(5_000),
          emitLog: () => {},
        });
      } catch {
        continue;
      }
      const line = output.trim();
      if (!/^\d+$/.test(line)) return undefined;
      const size = Number(line);
      if (!Number.isSafeInteger(size)) return undefined;
      total += size;
      if (!Number.isSafeInteger(total)) return undefined;
      inspected += 1;
    }
    // Nothing inspected means Docker did not answer, not that nothing runs.
    return inspected > 0 ? total : undefined;
  };
  const readInspectFingerprint = async (): Promise<coreServices.DatabaseFingerprint | null> => {
    if (!runtimeOptions.runDocker && !isRegularComposeFile(repositoryPaths.composePath)) {
      return null;
    }
    try {
      return await coreServices.readDatabaseFingerprint(infraDir, {
        retryForMs: 0,
        run: runtimeOptions.runDocker
          ? async (args, runOptions) => ({
              stdout: await runDocker([...stackArgs(), ...args], {
                signal: runOptions.signal ?? AbortSignal.timeout(5_000),
                emitLog: () => {},
              }),
            })
          : undefined,
      });
    } catch {
      return null;
    }
  };
  const inspectRelease = async (): Promise<OpsResultFor<"release.inspect">> => {
    const configured = coreServices.readAppliedReleaseSelection(infraDir);
    // The applied generation's pin is the current release.
    const applied = coreServices.readAppliedRelease(infraDir);
    const checked = available();
    const compatibility = checked
      ? inspectReleaseExtensionCompatibility({ rootDir, manifest: checked.manifest })
      : null;
    const relation =
      applied && checked ? coreServices.releaseRelation(applied, checked) : undefined;
    const fingerprint = checked ? await readInspectFingerprint() : null;
    // `release.inspect.refusal` is information for the Updates page only;
    // enforcement is the agent's `release_refused` at `release.images.pull`
    // and at prepare.
    const refusal =
      applied && checked
        ? coreServices.releaseRefusal({
            current: applied,
            candidate: checked,
            fingerprint,
          })
        : null;
    const migratesDatabase =
      checked && fingerprint !== null
        ? fingerprint.newestMigrationAt === null ||
          fingerprint.newestMigrationAt < checked.manifest.databaseMigrationHead.when
        : undefined;
    const availableReleases =
      checked && configured.kind !== "local"
        ? collectAvailableReleases({
            infraDir,
            imagePrefix: configured.imagePrefix,
            uid,
            applied,
            checked,
            relation,
          })
        : [];
    const sourceRevision = (raw: unknown) =>
      typeof raw === "string" && SOURCE_REVISION_PATTERN.test(raw) ? raw : undefined;
    const availableSourceRevision = sourceRevision(checked?.manifest.producer.sourceRevision);
    const currentSourceRevision = sourceRevision(applied?.manifest.producer.sourceRevision);
    const currentImagesBytes = applied ? await inspectCurrentImagesBytes(applied) : undefined;
    return {
      configuredSelector: configured.kind === "local" ? "local" : configured.selector,
      ...(applied
        ? {
            currentReleaseId: applied.manifest.release,
            ...(applied.manifest.product
              ? { currentVersion: applied.manifest.product.version }
              : {}),
            currentSequence: applied.manifest.sourceSequence,
            ...(currentSourceRevision ? { currentSourceRevision } : {}),
            currentCreatedAt: applied.manifest.createdAt,
            ...(currentImagesBytes !== undefined ? { currentImagesBytes } : {}),
          }
        : {}),
      ...(checked
        ? {
            availableReleaseId: checked.manifest.release,
            ...(checked.manifest.product
              ? {
                  availableVersion: checked.manifest.product.version,
                  availableImpacts: coreServices.releaseImpacts(checked.manifest),
                }
              : {}),
            availableDigest: checked.manifestDigest,
            checkedSelector: checked.checkedSelector,
            checkedAt: checked.checkedAt,
            availableSequence: checked.manifest.sourceSequence,
            availableCreatedAt: checked.manifest.createdAt,
            ...(availableSourceRevision ? { availableSourceRevision } : {}),
            ...(availableReleases.length > 0 ? { availableReleases } : {}),
            ...(relation ? { relation } : {}),
            ...(refusal
              ? {
                  refusal: {
                    code: refusal.code,
                    message: refusal.message.slice(0, 512),
                  },
                }
              : {}),
            ...(migratesDatabase !== undefined ? { migratesDatabase } : {}),
            ...(compatibility
              ? {
                  availableExtensionProtocols: compatibility.protocols,
                  availableIncompatibleExtensions: compatibility.incompatible,
                }
              : {}),
          }
        : {}),
    };
  };
  const { inspectImageId, observePinnedImage } = createImageInspection(runDocker);
  return {
    initialize: async () => {
      await inspectRelease();
    },
    resolve: async (context) => {
      const selection = coreServices.readAppliedReleaseSelection(join(rootDir, "infra", "docker"));
      if (selection.kind === "local") throw new coreServices.ReleaseChannelDisabledError();
      let resolved: coreServices.ResolvedReleaseManifest;
      try {
        resolved = await coreServices.resolveReleaseManifest(selection.selector, {
          repository: selection.manifestRepository,
          signal: context.signal,
          docker: async (args) => ({ stdout: await runDocker(args, context) }),
        });
      } catch (error) {
        if (error instanceof coreServices.StableReleaseUnpublishedError)
          context.emitLog("stderr", coreServices.STABLE_RELEASE_UNPUBLISHED_MESSAGE);
        throw error;
      }
      const { manifest, ociDigest } = resolved;
      const appliedDigest = coreServices.readAppliedRelease(infraDir)?.manifestDigest;
      const cached = coreServices.cacheReleaseManifest(infraDir, manifest, {
        uid,
        ociDigest,
        retain: appliedDigest ? [appliedDigest] : [],
      });
      coreServices.recordReleaseCheck(
        infraDir,
        {
          selector: selection.selector,
          manifestDigest: cached.manifestDigest,
          ociDigest,
          checkedAt: new Date().toISOString(),
        },
        { uid },
      );
      return manifest.release;
    },
    inspect: async () => {
      return inspectRelease();
    },
    inspectSystem: async (context) => {
      const release = await inspectRelease();
      const manifest = available()?.manifest;
      let dockerReachable = false;
      try {
        await runDocker(["info", "--format", "{{.ServerVersion}}"], context);
        dockerReachable = true;
      } catch {
        dockerReachable = false;
      }
      const composeArgs = stackArgs();
      // Path existence alone is not readiness: a directory, an unreadable file,
      // or an unparseable document would all report ready and then fail every
      // later maintenance action. Validate through the Compose boundary itself.
      let composeReady = isRegularComposeFile(repositoryPaths.composePath);
      if (composeReady && dockerReachable) {
        try {
          await runDocker([...composeArgs, "config", "-q"], context);
        } catch {
          composeReady = false;
        }
      } else if (composeReady) {
        composeReady = false;
      }
      const serviceImages = manifest ? coreServices.releaseServiceImages(manifest) : undefined;
      const services: OpsResultFor<"system.inspect">["services"] = [];
      for (const serviceId of coreServices.RELEASE_PINNED_SERVICE_IDS) {
        const pinnedImage = serviceImages?.[serviceId];
        let containerId: string | undefined;
        // A thrown or unparseable `ps -q` is an absent observation, not an
        // observed-absent container. Only an exact empty result proves the
        // service is not running.
        let observed = false;
        if (dockerReachable && composeReady) {
          try {
            const value = (
              await runDocker([...composeArgs, "ps", "-q", serviceId], context)
            ).trim();
            if (value === "") observed = true;
            else if (/^[a-f0-9]{12,64}$/.test(value)) {
              containerId = value;
              observed = true;
            }
          } catch {
            observed = false;
          }
        }
        const runningImageId = containerId
          ? await inspectImageId(
              ["container", "inspect", "--format", "{{.Image}}", containerId],
              context,
            )
          : undefined;
        const pin =
          pinnedImage && runningImageId
            ? await observePinnedImage(runningImageId, pinnedImage, context)
            : {};
        const localImageId =
          pin.localImageId ??
          (pinnedImage && !runningImageId
            ? await inspectImageId(
                ["image", "inspect", "--format", "{{.Id}}", pinnedImage],
                context,
              )
            : undefined);
        const state =
          !dockerReachable || !composeReady || !pinnedImage || !observed
            ? "unknown"
            : !containerId
              ? "not_running"
              : pin.matches === undefined
                ? "unknown"
                : pin.matches
                  ? "current"
                  : "update_available";
        services.push({
          serviceId,
          containerState: !observed ? "unknown" : containerId ? "running" : "stopped",
          ...(pinnedImage ? { pinnedImage } : {}),
          ...(runningImageId ? { runningImageId } : {}),
          ...(localImageId ? { localImageId } : {}),
          releaseMember: pinnedImage !== undefined,
          state,
        });
      }
      return {
        dockerReachable,
        composeReady,
        maintenanceReady: dockerReachable && composeReady,
        release,
        services,
      };
    },
  };
}

/**
 * The fixed CLI's environment: the agent's own, with data-manager at its
 * address on the private network. The CLI's data commands and its hardlink
 * step go there; the hardlink step refuses rather than linking itself. The
 * backup-store lock flag is never inherited; the runner sets it per call.
 */
function fixedCliEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const fixed: NodeJS.ProcessEnv = { ...env, DATA_MANAGER_URL: FIXED_CLI_DATA_MANAGER_URL };
  delete fixed.OPENMAPX_BACKUP_STORE_LOCK_HELD;
  return fixed;
}

/**
 * The fixed CLI the agent runs. In the image both are runtime bundles and
 * `cli.mjs` sits next to the agent's entry; in development the agent runs from
 * `src/` and the CLI runs from source under tsx.
 */
function remainingCliTime(options: FixedCliOptions): number {
  if (options.signal.aborted) throw new OpsExecutionFailure("runtime", {});
  if (!options.execution) {
    if (options.operationKind) throw new Error("Managed execution context is required");
    return MAX_CLI_DURATION_MS;
  }
  const execution = executionRefSchema.parse(options.execution);
  const remaining = execution.deadlineAt - Date.now();
  if (remaining <= 0) throw new OpsExecutionFailure("timeout", {});
  return remaining;
}

export function createDefaultFixedCli(
  _rootDir: string,
  entry: string = process.argv[1] ?? "",
): FixedCliRunner {
  const entryDirectory = dirname(entry);
  const bundled = join(entryDirectory, "cli.mjs");
  const runtimeRoot = join(entryDirectory, "..", "..", "..");
  const [executable, ...prefix] = existsSync(bundled)
    ? [process.execPath, bundled]
    : [
        join(runtimeRoot, "packages", "cli", "node_modules", ".bin", "tsx"),
        "--tsconfig",
        join(runtimeRoot, "packages", "cli", "tsconfig.json"),
        join(runtimeRoot, "packages", "cli", "src", "index.ts"),
      ];
  return async (args, options) => {
    const timeout = remainingCliTime(options);
    const env = fixedCliEnvironment();
    const platform = coreServices.readAppliedPlatformConfiguration(join(_rootDir, "infra/docker"));
    if (platform?.defaultRegion?.source === "database")
      env.OPENMAPX_REGION =
        coreServices.resolvePlatformConfiguration({ saved: platform, env }).values.defaultRegion ??
        undefined;
    for (const key of ["OPENMAPX_CONTROL_EXECUTION", "OPENMAPX_CONTROL_CHILD"]) delete env[key];
    if (options.execution) {
      const encoded = JSON.stringify(executionRefSchema.parse(options.execution));
      if (Buffer.byteLength(encoded) > 2048) throw new Error("Execution context exceeds budget");
      env.OPENMAPX_CONTROL_EXECUTION = encoded;
      if (options.child) {
        const installation = openFixedChildInstallation({
          infraDir: join(_rootDir, "infra/docker"),
          child: options.child,
        });
        try {
          readFixedCliSpawnIntent(installation, options.execution, args);
        } finally {
          closeControlInstallation(installation);
        }
        env.OPENMAPX_CONTROL_CHILD = JSON.stringify({
          leaseId: options.child.leaseId,
          childKey: options.child.childKey,
        });
      }
    } else if (options.child) throw new Error("Execution context is required");
    if (options.storeLockHeld) env.OPENMAPX_BACKUP_STORE_LOCK_HELD = "1";
    const result = await runContainedStreamingProcess(executable as string, [...prefix, ...args], {
      env,
      signal: options.signal,
      timeout,
      ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
      ...(options.captureStdout
        ? { captureStdout: { maxBytes: FIXED_CLI_CAPTURE_MAX_BYTES } }
        : {}),
      onLine: options.emitLog,
      redact: safeProcessDiagnostic,
    });
    return options.captureStdout ? { stdout: result.stdout ?? "" } : undefined;
  };
}

/**
 * The result of `system.diagnostics` from what `openmapx check --json`
 * printed: the last non-empty line is the document. Each message is redacted
 * again, since the CLI does not scrub what it prints.
 */
function diagnosticChecks(stdout: string): OpsResultFor<"system.diagnostics"> {
  const line = stdout
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .at(-1);
  let document: { checks: OpsResultFor<"system.diagnostics">["checks"] };
  try {
    document = diagnosticCheckDocumentSchema.parse(JSON.parse(line ?? ""));
  } catch {
    throw new OpsExecutionFailure("runtime", {});
  }
  const checks = document.checks.map((check) => {
    // A redaction marker can be longer than what it replaces.
    const message = safeProcessDiagnostic(check.message);
    return {
      ...check,
      message:
        message.length <= DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH
          ? message
          : `${message.slice(0, DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH - 1)}…`,
    };
  });
  return { ok: checks.every((check) => check.status !== "fail"), checks };
}

export function createAdministrativeRuntime(
  runtime: OpsRuntime,
  options: AdministrativeRuntimeOptions,
): OpsRuntime {
  const runFixedCli = options.runFixedCli ?? createDefaultFixedCli(options.rootDir);
  const claims = options.backupClaims ?? options.backupStreams?.claims ?? new BackupClaims();
  const releaseEffects = options.releaseEffects ?? createDefaultReleaseEffects(options.rootDir);
  const loadBuildAuthority = options.loadBuildAuthority ?? (async () => []);
  const buildArgs = (serviceId: string, regionId?: string): string[] => [
    "services",
    "build",
    serviceId,
    ...(regionId ? ["--region", regionId] : []),
  ];
  const loadBuildable = async (): Promise<BuildAuthorityService[]> => {
    const authority = [...(await loadBuildAuthority())];
    if (authority.length > 256) throw new Error("Build authority rejected");
    const seen = new Set<string>();
    for (const service of authority) {
      if (!SERVICE_ID.test(service.serviceId) || seen.has(service.serviceId)) {
        throw new Error("Build authority rejected");
      }
      seen.add(service.serviceId);
    }
    return authority
      .filter(
        (service) =>
          service.enabled &&
          service.isBuiltIn &&
          typeof service.buildCommand === "string" &&
          service.buildCommand.length > 0,
      )
      .sort((left, right) => compareServiceBuildOrder(left.serviceId, right.serviceId));
  };
  runtime["service.build"] = async (operation, context) => {
    const buildable = await loadBuildable();
    if (!buildable.some((service) => service.serviceId === operation.serviceId)) {
      throw new Error("Build authority rejected");
    }
    await runFixedCli(
      buildArgs(operation.serviceId, operation.regionId ?? resolveDataDefaultRegion(runtime)),
      context,
    );
    return { completed: true };
  };
  runtime["services.buildAll"] = async (operation, context) => {
    const plan = await loadBuildable();
    const serviceIds = plan.map((service) => service.serviceId);
    const completedServiceIds: string[] = [];
    const failedServiceIds: string[] = [];
    const batch = (skipped: string[]) =>
      createServiceBatchResult(serviceIds, completedServiceIds, failedServiceIds, skipped);
    if (plan.length === 0) throw new OpsExecutionFailure("runtime", { serviceBatch: batch([]) });
    for (const [index, service] of plan.entries()) {
      let attempted = false;
      let stop: OpsExecutionFailure | undefined;
      try {
        context.signal.throwIfAborted();
        attempted = true;
        await runFixedCli(
          buildArgs(service.serviceId, operation.regionId ?? resolveDataDefaultRegion(runtime)),
          context,
        );
        completedServiceIds.push(service.serviceId);
      } catch (error) {
        if (
          context.signal.aborted ||
          (error instanceof Error && error.name === "AbortError") ||
          (error instanceof OpsExecutionFailure && error.errorClass !== "runtime")
        ) {
          stop = new OpsExecutionFailure(
            error instanceof OpsExecutionFailure
              ? error.errorClass
              : Date.now() >= context.execution.deadlineAt
                ? "timeout"
                : "recovery_required",
            {
              ...(error instanceof OpsExecutionFailure ? error.failureResult : {}),
              serviceBatch: batch(serviceIds.slice(index + (attempted ? 1 : 0))),
            },
          );
        } else {
          failedServiceIds.push(service.serviceId);
          if (operation.failFast)
            stop = new OpsExecutionFailure("runtime", {
              ...(error instanceof OpsExecutionFailure ? error.failureResult : {}),
              serviceBatch: batch(serviceIds.slice(index + 1)),
            });
        }
      }
      const serviceBatch = stop?.failureResult.serviceBatch ?? batch(serviceIds.slice(index + 1));
      try {
        await context.checkpointServiceBatch?.(serviceBatch);
      } catch {
        throw new OpsExecutionFailure("recovery_required", { serviceBatch });
      }
      if (stop) throw stop;
    }
    if (failedServiceIds.length > 0)
      throw new OpsExecutionFailure("runtime", { serviceBatch: batch([]) });
    return { completedServiceIds, failedServiceIds };
  };
  // A restore test the agent runs now; the agent runs one at a time.
  let restoreTestRunning = false;
  runtime["backup.list"] = async (operation) =>
    inspectBackupInventory(
      options.rootDir,
      operation,
      restoreTestRunning || (await restoreTestLockHeld(options.rootDir)),
    );
  runtime["backup.create"] = async (operation, context) => {
    await withBackupStoreLock(options.rootDir, () =>
      runFixedCli(
        [
          "backup",
          "create",
          "--name",
          operation.backupId,
          ...(operation.scope?.serviceIds.length
            ? ["--services", ...operation.scope.serviceIds]
            : []),
          ...(operation.labels && Object.keys(operation.labels).length > 0
            ? ["--labels-json", JSON.stringify(operation.labels)]
            : []),
        ],
        {
          ...context,
          operationKind: context.claim.operation.kind,
          storeLockHeld: true,
        },
      ),
    );
    return { backupId: operation.backupId };
  };
  runtime["backup.restore"] = async (operation, context) => {
    // Authorization validated a manifest, but the CLI reopens the backup by ID.
    // Hold the backup-store lock across the whole effect and revalidate the
    // exact bytes immediately before dispatch, so a manifest replaced between
    // the resource claim and the effect cannot supply different service
    // authority under the same caller-visible backup ID.
    await withBackupStoreLock(options.rootDir, async () => {
      const digest = inspectBackupManifestDigest(options.rootDir, operation.backupId);
      if (digest === null) throw new Error("Backup authority rejected");
      const { manifest } = parseManifest(options.rootDir, operation.backupId);
      const available = new Set(manifest.services.map((service) => service.id));
      if (!(operation.serviceIds ?? []).every((serviceId) => available.has(serviceId))) {
        throw new Error("Backup authority rejected");
      }
      // A restore replaces what every reader reads from; none of them waits.
      claims.cancel("all", "restore");
      await runFixedCli(
        [
          "backup",
          "restore",
          operation.backupId,
          ...(operation.serviceIds?.length ? ["--services", ...operation.serviceIds] : []),
          ...(operation.stopRunning ? ["--stop-running"] : []),
          ...(operation.leaveStopped ? ["--leave-stopped"] : []),
        ],
        { ...context, operationKind: context.claim.operation.kind, storeLockHeld: true },
      );
      if (inspectBackupManifestDigest(options.rootDir, operation.backupId) !== digest) {
        throw new Error("Backup authority rejected");
      }
    });
    return { backupId: operation.backupId };
  };
  runtime["backup.delete"] = async (operation, context) => {
    // Readers get a minute to finish before the store is locked, so a delete
    // waiting for them never holds up a backup.
    if (!(await claims.waitReleased(operation.backupId, BACKUP_DELETE_CLAIM_WAIT_MS)))
      throw new OpsExecutionFailure("busy", {});
    await withBackupStoreLock(options.rootDir, () => {
      if (claims.isClaimed(operation.backupId)) throw new OpsExecutionFailure("busy", {});
      return runFixedCli(["backup", "delete", operation.backupId], {
        ...context,
        operationKind: context.claim.operation.kind,
        storeLockHeld: true,
      });
    });
    return { backupId: operation.backupId };
  };
  runtime["backup.export.open"] = async (operation) => {
    const streams = options.backupStreams;
    if (!streams) throw new OpsNotWiredError();
    assertBackupId(operation.backupId);
    return streams.open(options.rootDir, operation.backupId);
  };
  /**
   * Re-hashes the backup and records its integrity, under the caller's read
   * claim instead of the store lock, so backups are created meanwhile. Ends
   * with the signal's reason when the claim is cancelled.
   */
  const checkIntegrity = async (
    backupId: string,
    manifest: coreServices.BackupManifest,
    signal: AbortSignal,
  ) => {
    const ok = await inspectBackupIntegrity(options.rootDir, backupId, manifest, signal);
    const integrity = { at: new Date().toISOString(), ok };
    await coreServices.updateBackupChecks(infraDirectory(options.rootDir), (record) => {
      const kept = coreServices.checksFor(record, manifest);
      record.backups[backupId] = {
        components: coreServices.componentDigests(manifest),
        integrity,
        restoreTest: kept?.restoreTest ?? null,
      };
    });
    return integrity;
  };
  /** A read claim whose cancellation aborts the returned signal, together with the operation's. */
  const claimForRead = (backupId: string, kind: "verify" | "restore-test", signal: AbortSignal) => {
    const controller = new AbortController();
    let cancelled: "update" | "restore" | "deletion" | null = null;
    const claim = claims.claim(backupId, kind, (reason) => {
      cancelled = reason;
      controller.abort(new OpsExecutionFailure("busy", {}));
    });
    return {
      signal: AbortSignal.any([signal, controller.signal]),
      cancelled: () => cancelled,
      release: () => claim.release(),
    };
  };
  runtime["backup.verify"] = async (operation, context) => {
    assertBackupId(operation.backupId);
    if (operation.level === "integrity") {
      const { manifest } = parseManifest(options.rootDir, operation.backupId);
      const read = claimForRead(operation.backupId, "verify", context.signal);
      try {
        return { integrity: await checkIntegrity(operation.backupId, manifest, read.signal) };
      } catch (error) {
        // A restore, the backup's deletion or a prepared update ended the read.
        if (read.cancelled() !== null && !context.signal.aborted)
          throw new OpsExecutionFailure("busy", {});
        throw error;
      } finally {
        read.release();
      }
    }
    return runRestoreTest(operation.backupId, operation.manifestWithoutExpirySha256, context);
  };

  /**
   * The restore test: integrity first, then the fixed CLI's
   * `backup verify --restore-test`, which records its result; the claim's
   * cancellation stops the CLI, which removes its container and volume and
   * records nothing. One runs at a time, and none while a release update is
   * prepared or applying or another holds the restore-test lock.
   */
  async function runRestoreTest(
    backupId: string,
    selectedDigest: string | undefined,
    context: OpsExecutionContext,
  ): Promise<OpsResultFor<"backup.verify">> {
    const infraDir = infraDirectory(options.rootDir);
    if (restoreTestRunning || options.releaseUpdatePending?.())
      throw new OpsExecutionFailure("busy", {});
    restoreTestRunning = true;
    try {
      // A host CLI's test holds the lock without this agent knowing.
      if (await restoreTestLockHeld(options.rootDir)) throw new OpsExecutionFailure("busy", {});
    } catch (error) {
      restoreTestRunning = false;
      throw error;
    }
    const read = claimForRead(backupId, "restore-test", context.signal);
    const startedAt = Date.now();
    try {
      const { manifest, manifestWithoutExpirySha256 } = parseManifest(options.rootDir, backupId);
      if (manifestWithoutExpirySha256 !== selectedDigest)
        return { integrity: null, restoreTestCancelled: "replacement" };
      const recordedIntegrity = () => {
        const kept = coreServices.checksFor(coreServices.readBackupChecks(infraDir), manifest);
        return kept?.integrity
          ? { at: resultTime(kept.integrity.at), ok: kept.integrity.ok }
          : null;
      };
      let integrity: { at: string; ok: boolean };
      try {
        integrity = await checkIntegrity(backupId, manifest, read.signal);
      } catch (error) {
        const reason = read.cancelled();
        if (reason === null || context.signal.aborted) throw error;
        // Nothing completed: the last recorded check, or none. Never a pass nothing proved.
        return { integrity: recordedIntegrity(), restoreTestCancelled: reason };
      }
      if (!integrity.ok) return { integrity };
      let failure: unknown = null;
      try {
        await runFixedCli(["backup", "verify", backupId, "--restore-test"], {
          ...context,
          operationKind: context.claim.operation.kind,
          signal: read.signal,
          // The CLI removes its container and volume before it exits.
          killGraceMs: RESTORE_TEST_CLEANUP_MS,
        });
      } catch (error) {
        failure = error;
      }
      const reason = read.cancelled();
      if (reason !== null && !context.signal.aborted)
        return { integrity, restoreTestCancelled: reason };
      const { restoreTests, lastExcludedRestoreTest } = coreServices.readBackupChecks(infraDir);
      const recorded = [lastExcludedRestoreTest, ...restoreTests].find(
        (test) => test?.backup === backupId && Date.parse(test.at) >= startedAt,
      );
      if (recorded)
        return {
          integrity,
          restoreTest: {
            at: resultTime(recorded.at),
            ok: recorded.ok,
            durationMs: recorded.durationMs,
            skipped: recorded.skipped,
          },
        };
      if (failure !== null) throw failure;
      throw new OpsExecutionFailure("runtime", {});
    } finally {
      read.release();
      restoreTestRunning = false;
    }
  }
  runtime["data.inspect"] = async (operation) => inspectDataInventory(options.rootDir, operation);
  async function runMatchingDataCommand(
    operation: import("@openmapx/core/ops").OpsOperation,
    context: import("./runtime").OpsExecutionContext,
  ): Promise<void> {
    if (!isFixedSingleDataCommand(operation.kind) || !context.controlAuthority)
      throw new OpsHostUpdateRequiredError();
    const plan = readFixedSingleDataPlan(context.controlAuthority),
      bound = await bindControlChildPhase(context.controlAuthority, plan.rootReservation);
    await retainFixedCliSpawnIntent(context.controlAuthority, {
      childKey: plan.delegationId,
      execution: bound.execution,
      operation,
      args: coreFixedCliArguments(operation),
      reservations: plan.cliReservations,
    });
    const issued = await issueControlChildPhase(context.controlAuthority, {
      phase: "data-workflow",
      ordinal: 0,
      childKey: plan.delegationId,
    });
    await consumeControlChildDispatch(issued.dispatchTicket);
    const fixedChild = { leaseId: null, childKey: issued.delegation.childKey };
    await runFixedCli(coreFixedCliArguments(operation), {
      ...context,
      execution: bound.execution,
      child: fixedChild,
      operationKind: operation.kind,
    });
    const child = openFixedChildInstallation({
      infraDir: join(options.rootDir, "infra/docker"),
      child: fixedChild,
    });
    try {
      await verifyControlEffectSettlement(child, bound.execution);
    } finally {
      closeControlInstallation(child);
    }
  }
  runtime["data.downloadOsm"] = async (operation, context) => {
    await runMatchingDataCommand(operation, context);
    return { completed: true, ...(operation.regionId ? { resourceId: operation.regionId } : {}) };
  };
  runtime["data.downloadFonts"] = async (operation, context) => {
    await runMatchingDataCommand(operation, context);
    return { completed: true };
  };
  // Full Update owns its target-free data phase and one guarded finalization phase.
  installDataWorkflowRuntime(runtime, { rootDir: options.rootDir, runFixedCli });
  runtime["data.convertOverpass"] = async (operation, context) => {
    await runMatchingDataCommand(operation, context);
    return { completed: true, ...(operation.regionId ? { resourceId: operation.regionId } : {}) };
  };
  runtime["data.link"] = async (_operation, context) => {
    await runFixedCli(["data", "link"], {
      ...context,
      operationKind: context.claim.operation.kind,
    });
    return { completed: true };
  };
  runtime["data.clean"] = async (operation, context) => {
    await runFixedCli(["data", "clean", operation.dataTypeId], {
      ...context,
      operationKind: context.claim.operation.kind,
    });
    return { completed: true, resourceId: operation.dataTypeId };
  };
  // Historical decoding is retained; remote admission is forbidden. Never run
  // the host-owned file command from a browser/job, including old pending work.
  runtime["data.generateApiKeys"] = async () => {
    throw new OpsNotWiredError();
  };
  runtime["data.overtureSync"] = async (operation, context) => {
    await runMatchingDataCommand(operation, context);
    return { completed: true, resourceId: operation.regionId };
  };
  runtime["data.overturePull"] = async (operation, context) => {
    await runMatchingDataCommand(operation, context);
    return { completed: true, resourceId: operation.regionId };
  };
  runtime["data.overtureIngest"] = async (operation, context) => {
    await runMatchingDataCommand(operation, context);
    return { completed: true, resourceId: operation.regionId };
  };
  runtime["data.overtureExtract"] = async (operation, context) => {
    await runMatchingDataCommand(operation, context);
    return { completed: true, resourceId: operation.regionId };
  };
  runtime["data.overtureConflate"] = async (operation, context) => {
    await runMatchingDataCommand(operation, context);
    return { completed: true, resourceId: operation.regionId };
  };
  runtime["data.searchIndexBuild"] = async (operation, context) => {
    await runMatchingDataCommand(operation, context);
    return { completed: true, resourceId: operation.regionId };
  };
  runtime["data.notablePlacesBuild"] = async (operation, context) => {
    await runMatchingDataCommand(operation, context);
    return { completed: true };
  };
  runtime["system.diagnostics"] = async (_operation, context) => {
    const printed = await runFixedCli(["check", "--json"], {
      ...context,
      operationKind: context.claim.operation.kind,
      captureStdout: true,
    });
    return diagnosticChecks(printed?.stdout ?? "");
  };
  runtime["system.inspect"] = async (_operation, context) => releaseEffects.inspectSystem(context);
  runtime["release.resolve"] = async (_operation, context) => {
    return { releaseId: await releaseEffects.resolve(context) };
  };
  runtime["release.inspect"] = async () => releaseEffects.inspect();
  return runtime;
}
