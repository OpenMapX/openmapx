import { COMPONENT_ID_PATTERN } from "@openmapx/core/component-id";
import { loadConfiguredResourceAuthority } from "./configured-resource-authority";
import { installDataWorkflowRuntime, resolveDataDefaultRegion } from "./data-workflow-runtime";

export { loadConfiguredResourceAuthority } from "./configured-resource-authority";

import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
  compareServiceBuildOrder,
  createServiceBatchResult,
  type ExecutionRef,
  executionRefSchema,
  OPS_MAX_BACKUP_ID_LENGTH,
  OPS_MAX_BACKUP_INVENTORY_ENTRIES,
  type OpsOperationKind,
  type OpsResultFor,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { inspectReleaseExtensionCompatibility } from "./configuration-release-preflight";
import { inspectDataInventory } from "./data-inventory";
import {
  hashDescriptorAnchoredFile,
  listDescriptorAnchoredDirectory,
  readDescriptorAnchoredUtf8,
} from "./descriptor-file";
import {
  runContainedProcess,
  runContainedProcessWithExit,
  runContainedStreamingProcess,
} from "./docker-runtime";
import { strictReadFile } from "./durable-files";
import { safeProcessDiagnostic } from "./process-output";
import { createImageInspection } from "./release-images";
import {
  type OpsExecutionContext,
  OpsExecutionFailure,
  OpsHostUpdateRequiredError,
  OpsNotWiredError,
  type OpsRuntime,
} from "./runtime";

const MAX_BACKUP_MANIFEST_BYTES = 1024 * 1024;
const MAX_BACKUP_SERVICES = 256;
const MAX_BACKUP_VOLUMES = 4_096;
const MAX_CLI_OUTPUT_BYTES = 1024 * 1024;
const MAX_CLI_DURATION_MS = 30 * 60_000;
// data-manager on the stack's private network. The CLI's default, its
// published loopback port, is the host's; inside this container it reaches
// nothing.
const FIXED_CLI_DATA_MANAGER_URL = "http://openmapx-data-manager:4000";
const MAX_RELEASE_MANIFEST_BYTES = 32 * 1024;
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

type BackupKind = "backup.create" | "backup.restore" | "backup.delete";
type BackupInventoryEntry = OpsResultFor<"backup.list">["backups"][number];

interface FixedCliOptions {
  operationKind?: OpsOperationKind;
  execution?: ExecutionRef;
  /** The child the agent issued for this command; without a lease it runs under its parent's deadline. */
  child?: { leaseId: string | null; childKey: string };
  signal: AbortSignal;
  emitLog(stream: "stdout" | "stderr", message: string): void;
}

export type FixedCliRunner = (args: readonly string[], options: FixedCliOptions) => Promise<void>;

export interface AdministrativeRuntimeOptions {
  rootDir: string;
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
  name: string;
  createdAt: string;
  expiresAt?: string;
  /** The release the installation had applied, or null when it pinned none. */
  release: string | null;
  formatVersion: typeof coreServices.BACKUP_FORMAT_VERSION;
  manifestDigest: string;
  /** The backup's labels; none when it has none or they are not valid labels. */
  labels: Record<string, string>;
  services: Array<{
    id: string;
    version: string;
    volumes: Array<{
      name: string;
      file: string;
      mode: "tar" | "pg_dump";
      sizeBytes: number;
      sha256: string;
    }>;
  }>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The manifest's `release`: the applied release's id, or null when none was pinned. */
function parseBackupRelease(value: unknown): string | null {
  if (value === null) return null;
  if (
    !isPlainRecord(value) ||
    Object.keys(value).length !== 2 ||
    typeof value.release !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.release) ||
    typeof value.manifestDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.manifestDigest)
  )
    throw new Error("Backup authority rejected");
  return value.release;
}

function assertBackupDatabaseMigration(value: unknown): void {
  if (value === null) return;
  if (
    !isPlainRecord(value) ||
    Object.keys(value).length !== 2 ||
    !(
      value.tag === null ||
      (typeof value.tag === "string" && /^\d{4}_[a-z0-9_]{1,120}$/.test(value.tag))
    ) ||
    typeof value.when !== "number" ||
    !Number.isSafeInteger(value.when) ||
    value.when <= 0
  )
    throw new Error("Backup authority rejected");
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
      maximumBytes: MAX_BACKUP_MANIFEST_BYTES,
    });
    candidate = JSON.parse(contents);
  } catch {
    throw new Error("Backup authority rejected");
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("Backup authority rejected");
  }
  const raw = candidate as Record<string, unknown>;
  if (
    raw.name !== backupId ||
    typeof raw.createdAt !== "string" ||
    !Number.isFinite(Date.parse(raw.createdAt)) ||
    !Array.isArray(raw.services) ||
    raw.services.length > MAX_BACKUP_SERVICES
  ) {
    throw new Error("Backup authority rejected");
  }
  if (raw.formatVersion !== coreServices.BACKUP_FORMAT_VERSION)
    throw new Error("Backup authority rejected");
  const release = parseBackupRelease(raw.release);
  assertBackupDatabaseMigration(raw.databaseMigration);
  if (raw.expiresAt !== undefined)
    coreServices.backupRetentionExpiry(String(raw.createdAt), 36500, raw.expiresAt);
  const seenServices = new Set<string>();
  let volumeCount = 0;
  const services = raw.services.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Backup authority rejected");
    }
    const service = value as Record<string, unknown>;
    if (
      typeof service.id !== "string" ||
      !SERVICE_ID.test(service.id) ||
      seenServices.has(service.id) ||
      typeof service.version !== "string" ||
      service.version.length < 1 ||
      service.version.length > 64 ||
      !Array.isArray(service.volumes)
    ) {
      throw new Error("Backup authority rejected");
    }
    seenServices.add(service.id);
    volumeCount += service.volumes.length;
    if (volumeCount > MAX_BACKUP_VOLUMES) throw new Error("Backup authority rejected");
    const volumes = service.volumes.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("Backup authority rejected");
      }
      const rawVolume = entry as Record<string, unknown>;
      const sizeBytes = rawVolume.sizeBytes;
      if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
        throw new Error("Backup authority rejected");
      }
      const name = rawVolume.name;
      const file = rawVolume.file;
      const mode = rawVolume.mode;
      const sha256 = rawVolume.sha256;
      const resolvedName = rawVolume.resolvedName;
      const postgresUser = rawVolume.postgresUser;
      const postgresDb = rawVolume.postgresDb;
      if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(name)) {
        throw new Error("Backup authority rejected");
      }
      if (mode !== "tar" && mode !== "pg_dump") throw new Error("Backup authority rejected");
      if (typeof file !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(file))
        throw new Error("Backup authority rejected");
      if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw new Error("Backup authority rejected");
      }
      if (
        mode === "tar" &&
        (typeof resolvedName !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(resolvedName))
      ) {
        throw new Error("Backup authority rejected");
      }
      if (
        mode === "pg_dump" &&
        (typeof postgresUser !== "string" ||
          !coreServices.isSafePostgresIdentifier(postgresUser) ||
          typeof postgresDb !== "string" ||
          !coreServices.isSafePostgresIdentifier(postgresDb))
      ) {
        throw new Error("Backup authority rejected");
      }
      return {
        name,
        file,
        mode: mode as "tar" | "pg_dump",
        sizeBytes,
        sha256,
      };
    });
    return { id: service.id, version: service.version, volumes };
  });
  return {
    name: backupId,
    createdAt: new Date(raw.createdAt).toISOString(),
    ...(raw.expiresAt !== undefined ? { expiresAt: String(raw.expiresAt) } : {}),
    release,
    formatVersion: coreServices.BACKUP_FORMAT_VERSION,
    manifestDigest: createHash("sha256").update(contents).digest("hex"),
    labels: coreServices.backupLabelsSchema.safeParse(raw.labels ?? {}).data ?? {},
    services,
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
    return parseManifest(rootDir, backupId).labels;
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

function inspectBackupInventory(rootDir: string): OpsResultFor<"backup.list"> {
  const root = backupRoot(rootDir);
  if (!strictDirectory(root)) return { backups: [], warningCount: 0 };
  const entries = listDescriptorAnchoredDirectory(backupRoot(rootDir), [], {
    maximumEntries: OPS_MAX_BACKUP_INVENTORY_ENTRIES,
  });
  const backups: BackupInventoryEntry[] = [];
  let warningCount = 0;
  for (const entry of entries) {
    if (!BACKUP_ID.test(entry.name) || entry.name.length > OPS_MAX_BACKUP_ID_LENGTH) {
      throw new Error("Backup authority rejected");
    }
    if (entry.type !== "directory") {
      backups.push(corruptEntry(entry.name, "unsafe_entry"));
      warningCount += 1;
      continue;
    }
    let manifest: ParsedBackupManifest;
    try {
      const children = listDescriptorAnchoredDirectory(backupRoot(rootDir), [entry.name], {
        maximumEntries: MAX_BACKUP_VOLUMES + 1,
      });
      if (!children.some((child) => child.name === "manifest.json" && child.type === "file")) {
        backups.push(corruptEntry(entry.name, "missing_manifest"));
        warningCount += 1;
        continue;
      }
      manifest = parseManifest(rootDir, entry.name);
    } catch {
      backups.push(corruptEntry(entry.name, "invalid_manifest"));
      warningCount += 1;
      continue;
    }
    const volumeDetails = manifest.services.flatMap((service) =>
      service.volumes.map((volume) => ({
        serviceId: service.id,
        volumeId: volume.name,
        mode: volume.mode,
        sizeBytes: volume.sizeBytes,
        sha256: volume.sha256,
      })),
    );
    let verified = true;
    if (verified) {
      for (const service of manifest.services) {
        for (const volume of service.volumes) {
          try {
            const measured = hashDescriptorAnchoredFile(
              backupRoot(rootDir),
              [entry.name, volume.file],
              {
                maximumBytes: Number.MAX_SAFE_INTEGER,
                expectedBytes: volume.sizeBytes,
                expectedSha256: volume.sha256,
              },
            );
            if (measured.sizeBytes !== volume.sizeBytes || measured.sha256 !== volume.sha256)
              verified = false;
          } catch {
            verified = false;
          }
          if (!verified) break;
        }
        if (!verified) break;
      }
    }
    backups.push({
      backupId: entry.name,
      createdAt: manifest.createdAt,
      ...(manifest.expiresAt ? { expiresAt: manifest.expiresAt } : {}),
      release: manifest.release,
      manifestDigest: manifest.manifestDigest,
      formatVersion: manifest.formatVersion,
      verified,
      volumes: volumeDetails,
      serviceCount: manifest.services.length,
      volumeCount: volumeDetails.length,
      totalBytes: volumeDetails.reduce((total, volume) => total + volume.sizeBytes, 0),
    });
  }
  backups.sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) || left.backupId.localeCompare(right.backupId),
  );
  return { backups, warningCount };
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
    const entries = listDescriptorAnchoredDirectory(backupRoot(rootDir), [], {
      maximumEntries: OPS_MAX_BACKUP_INVENTORY_ENTRIES,
    });
    const entry = entries.find((candidate) => candidate.name === backupId);
    if (kind === "backup.create") return entry === undefined;
    if (entry?.type !== "directory") return false;
    if (kind === "backup.delete") return true;
    const manifest = parseManifest(rootDir, backupId);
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

function withBackupStoreLock<T>(rootDir: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(backupRoot(rootDir), { recursive: true, mode: 0o700 });
  return coreServices.withBackupStoreLock(infraDirectory(rootDir), run);
}

export async function pruneBackupRetention(
  rootDir: string,
  retentionDays: number,
  runFixedCli: FixedCliRunner,
): Promise<void> {
  if (!Number.isSafeInteger(retentionDays) || retentionDays <= 0 || retentionDays > 36_500) {
    throw new Error("Backup retention days must be an integer between 1 and 36500");
  }
  await withBackupStoreLock(rootDir, async () => {
    if (
      coreServices.readAppliedPlatformValues(join(rootDir, "infra", "docker"))
        .backupRetentionDays !== retentionDays
    )
      throw Error("Backup retention changed before the scheduled prune");
    await runFixedCli(["backup", "prune", "--retention-days", String(retentionDays)], {
      signal: new AbortController().signal,
      emitLog: () => {},
    });
  });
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
      maximumBytes: MAX_BACKUP_MANIFEST_BYTES,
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

function isMissingManifestError(error: unknown): boolean {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.message);
      const stderr = (current as { stderr?: unknown }).stderr;
      if (typeof stderr === "string") parts.push(stderr);
      current = current.cause;
    } else if (typeof current === "string") {
      parts.push(current);
      break;
    } else {
      break;
    }
  }
  return coreServices.isMissingReleaseManifestOutput(parts.join("\n"));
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
      if (args[0] === "pull") {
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
    const references = coreServices.RELEASE_IMAGE_NAMES.map(
      (name) => applied.manifest.images[name],
    );
    try {
      const output = await runDocker(["image", "inspect", "--format", "{{.Size}}", ...references], {
        signal: AbortSignal.timeout(5_000),
        emitLog: () => {},
      });
      const lines = output
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length !== references.length) return undefined;
      let total = 0;
      for (const line of lines) {
        if (!/^\d+$/.test(line)) return undefined;
        const size = Number(line);
        if (!Number.isSafeInteger(size)) return undefined;
        total += size;
        if (!Number.isSafeInteger(total)) return undefined;
      }
      return total;
    } catch {
      return undefined;
    }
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
    const rawRevision = checked?.manifest.producer.sourceRevision;
    const availableSourceRevision =
      typeof rawRevision === "string" && SOURCE_REVISION_PATTERN.test(rawRevision)
        ? rawRevision
        : undefined;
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
      const image = selection.manifestImage;
      let pulled: string;
      try {
        pulled = await runDocker(["pull", image], context);
      } catch (error) {
        if (selection.kind === "stable" && isMissingManifestError(error)) {
          context.emitLog("stderr", coreServices.STABLE_RELEASE_UNPUBLISHED_MESSAGE);
          throw new coreServices.StableReleaseUnpublishedError({ cause: error });
        }
        throw error;
      }
      const ociDigest = coreServices.releaseDigestFromPull(pulled);
      const imageId = (
        await runDocker(
          [
            "image",
            "inspect",
            "--format",
            "{{.Id}}",
            `${selection.manifestRepository}@${ociDigest}`,
          ],
          context,
        )
      ).trim();
      if (!/^sha256:[a-f0-9]{64}$/.test(imageId))
        throw new Error("Invalid resolved manifest image ID");
      const containerId = (await runDocker(["create", imageId, "true"], context)).trim();
      if (!/^[a-f0-9]{64}$/.test(containerId)) throw new Error("Release resolution failed");
      const temporaryDirectory = mkdtempSync(join(tmpdir(), "openmapx-agent-release-"));
      const temporaryManifest = join(temporaryDirectory, "release.json");
      try {
        await runDocker(
          [
            "cp",
            `${containerId}:${coreServices.RELEASE_MANIFEST_CONTAINER_PATH}`,
            temporaryManifest,
          ],
          context,
        );
        const raw = strictReadFile(temporaryManifest, MAX_RELEASE_MANIFEST_BYTES);
        const manifest = coreServices.parseReleaseManifest(raw, selection.imagePrefix);
        coreServices.validateResolvedSelection(selection, manifest, ociDigest);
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
      } finally {
        await runDocker(["rm", "-f", containerId], context).catch(() => undefined);
        rmSync(temporaryDirectory, { recursive: true, force: true });
      }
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
 * step go there; the hardlink step refuses rather than linking itself.
 */
function fixedCliEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, DATA_MANAGER_URL: FIXED_CLI_DATA_MANAGER_URL };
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
    await runContainedStreamingProcess(executable as string, [...prefix, ...args], {
      env,
      signal: options.signal,
      timeout,
      onLine: options.emitLog,
      redact: safeProcessDiagnostic,
    });
  };
}

export function createAdministrativeRuntime(
  runtime: OpsRuntime,
  options: AdministrativeRuntimeOptions,
): OpsRuntime {
  const runFixedCli = options.runFixedCli ?? createDefaultFixedCli(options.rootDir);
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
  runtime["backup.list"] = async () => inspectBackupInventory(options.rootDir);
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
      const manifest = parseManifest(options.rootDir, operation.backupId);
      const available = new Set(manifest.services.map((service) => service.id));
      if (!(operation.serviceIds ?? []).every((serviceId) => available.has(serviceId))) {
        throw new Error("Backup authority rejected");
      }
      await runFixedCli(
        [
          "backup",
          "restore",
          operation.backupId,
          ...(operation.serviceIds?.length ? ["--services", ...operation.serviceIds] : []),
          ...(operation.stopRunning ? ["--stop-running"] : []),
          ...(operation.leaveStopped ? ["--leave-stopped"] : []),
        ],
        { ...context, operationKind: context.claim.operation.kind },
      );
      if (inspectBackupManifestDigest(options.rootDir, operation.backupId) !== digest) {
        throw new Error("Backup authority rejected");
      }
    });
    return { backupId: operation.backupId };
  };
  runtime["backup.delete"] = async (operation, context) => {
    await withBackupStoreLock(options.rootDir, () =>
      runFixedCli(["backup", "delete", operation.backupId], {
        ...context,
        operationKind: context.claim.operation.kind,
      }),
    );
    return { backupId: operation.backupId };
  };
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
    await runFixedCli(["check"], {
      ...context,
      operationKind: context.claim.operation.kind,
    });
    return { ok: true, checks: [] };
  };
  runtime["system.inspect"] = async (_operation, context) => releaseEffects.inspectSystem(context);
  runtime["release.resolve"] = async (_operation, context) => {
    return { releaseId: await releaseEffects.resolve(context) };
  };
  runtime["release.inspect"] = async () => releaseEffects.inspect();
  return runtime;
}
