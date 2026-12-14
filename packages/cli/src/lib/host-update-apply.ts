/**
 * `openmapx update apply`: applies a checked release from the host, without
 * the API, an administrator session or a receipt. It takes the steps the
 * admin panel's update job takes through the operations agent, in the same
 * order, and runs the candidate's release helper in this process, as `update
 * finish` and `update revert` do:
 *
 * 1. The guards the agent enforces: no open update, an enabled channel, the
 *    exact checked manifest, a running release to update from, ordering,
 *    upgrade floor and database schema. The release must also be the one the
 *    last check of the configured channel found, so a release checked on
 *    another channel is not applied.
 * 2. Free space, before any pull.
 * 3. Under the launcher, the command runs again in the candidate's release,
 *    named by the registry digest that check recorded and checked against the
 *    manifest digest, after the running release has checked that the
 *    candidate's helper image is the release's for this host and speaks an
 *    interface version it knows. A stop meanwhile hands nothing over. The
 *    guards then run again in the candidate's code.
 * 4. The candidate's five images by digest, each the release's image for this
 *    host's platform, before anything is committed: a registry outage costs
 *    nothing and no backup. Then the extensions the candidate cannot run.
 * 5. The lease of an earlier apply that stopped before it published its
 *    update is taken over once its launcher container has stopped.
 * 6. Under a host lease on every registered service, which keeps every other
 *    host apply and its planner out: first the attempt, which names the lease
 *    and this launcher container, recorded durably in the update's staging
 *    directory; then the candidate's plan, kept in this process, and the
 *    images it names; the guards once more, the pre-update backup unless
 *    declined, the guards and the candidate's images again, and the plan,
 *    update and progress records, published with the attempt while the
 *    backup store stays locked; then the candidate's apply and the data links
 *    a committed update changed.
 *
 * A killed apply leaves its attempt naming this launcher container, so
 * `update finish` and `update revert` take over its lease once it is gone.
 * One killed before it published its records leaves no update, only its
 * staged attempt: `update status` names it, and `update finish`, `update
 * revert` or the next apply take its lease over once its container stopped
 * (see `host-apply-staging.ts`).
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  leaseStoreDirectory,
  negotiateHelperInterface,
  openLeaseStore,
  parseHelperInterfaceVersions,
  releaseLeaseSettlement,
} from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  RELEASE_HELPER_BUDGET_MS,
  RELEASE_HELPER_IMAGE_LABEL,
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
  type ReleasePlanAttempt,
  type ReleasePlanRecord,
  type ReleaseProgress,
  type ReleaseUpdateRecord,
  releasePlanRecordSchema,
} from "@openmapx/core/ops";
import { fsyncDirectory } from "@openmapx/core/release-files";
import { services } from "@openmapx/core/server";
import {
  filesystemFor,
  type StorageStatus,
  storageLevel,
  type Unavailable,
} from "@openmapx/core/storage";
import { createBackup } from "../commands/backup";
import { runApplyMode } from "../release-helper/apply";
import { buildReleasePlan } from "../release-helper/plan";
import { helperDocker } from "../release-helper/render";
import { measureHelperStorage } from "../release-helper/revert";
import { runsInAgent } from "./agent-integrations";
import { appendControlAudit } from "./control-audit";
import {
  applyStagingDirectory,
  preUpdateBackupId,
  recordStagedApply,
  stagedApplies,
  takeOverStoppedApplies,
} from "./host-apply-staging";
import { HOST_APPLY_LEASE_KIND, ownContainerId } from "./host-attempt-takeover";
import {
  currentHostLease,
  guidedSettlementFailure,
  registeredServiceIds,
  withHostTargets,
} from "./host-effect";
import { imagePresent, pullGenerationImage } from "./host-release-attempt";
import type { HostReleaseFence } from "./host-release-fence";
import {
  isDigestImage,
  type LauncherContext,
  launcherContext,
  reexecInRelease,
} from "./launcher-reexec";
import { exitCommands, openUpdateExits, openUpdateRefusal } from "./open-update-guard";
import {
  recordedAttemptOutcome,
  releaseDataAdmission,
  settleReleaseData,
} from "./release-data-admission";
import { applyChangedDataLinks, applyCurrentDataLinks } from "./release-data-links";
import {
  EXTENSION_COMPATIBILITY_UNKNOWN,
  extensionCompatibilityLines,
  releaseIncompatibilities,
} from "./release-extension-compatibility";
import {
  ensureReleaseImage,
  type ReleaseImageDeps,
  releaseImageMismatchOf,
  releaseImageOps,
} from "./release-image-platform";
import { cliComposeRunner } from "./rollback";

const OUTSIDE_LAUNCHER =
  "Running the checkout's release helper; production hosts use the launcher.";
const NO_CONTAINER_ID = "Cannot identify this launcher container; run openmapx control status";
const NOTHING_CHANGED = "Nothing was changed.";
/** The filesystems an update writes to: images, the database and the host state. */
const UPDATE_FILESYSTEMS = ["docker", "data", "state"] as const;

/** A refusal before any effect; the message says why and what to do. */
export class UpdateApplyRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateApplyRefused";
  }
}

/** What the host apply does outside its own files; tests pass their own. */
export interface HostUpdateApplyDeps extends ReleaseImageDeps {
  launcher(): LauncherContext | null;
  ownContainerId(): Promise<string | null>;
  /** Whether the launcher container of an apply that stopped still runs; Docker's answer by default. */
  containerRunning?: (id: string) => Promise<boolean>;
  /** The image id of `reference` on the host; throws when it is not there. */
  imageIdOf(reference: string): Promise<string>;
  /** A label of an image on the host; "" when it has none. */
  imageLabel(reference: string, label: string): Promise<string>;
  /** The size of an image on the host, in bytes; throws when it cannot be read. */
  imageBytes(reference: string): Promise<number>;
  /** The services the applied generation `revisionId` runs; throws when it is not current or cannot be read. */
  appliedServiceIds(infraDir: string, revisionId: string): string[];
  imagePresent(reference: string): Promise<boolean>;
  /** Makes `reference` of the instance at `infraDir` present, by digest. */
  pullImage(reference: string, signal: AbortSignal, infraDir: string): Promise<void>;
  reexecInRelease: typeof reexecInRelease;
  readFingerprint(infraDir: string, signal: AbortSignal): Promise<services.DatabaseFingerprint>;
  storage(infraDir: string): Promise<StorageStatus | Unavailable>;
  /** Builds the candidate's plan in this process without publishing it. */
  plan(input: { rootDir: string; attempt: ReleasePlanAttempt }): Promise<ReleasePlanRecord>;
  /** The installed services and integrations the candidate cannot run, as lines; nothing when all can. */
  extensionCompatibility(rootDir: string, manifest: services.ReleaseManifest): string[];
  /** Runs `run` holding the backup store lock, which every create, restore, prune and delete of a backup takes. */
  backupStoreLock<T>(infraDir: string, run: () => Promise<T>, signal: AbortSignal): Promise<T>;
  /** Takes the pre-update backup of the platform database; the caller holds the backup store lock. */
  createBackup(input: {
    rootDir: string;
    hostUpdateId: string;
    name: string;
    labels: Record<string, string>;
  }): Promise<void>;
  fence: HostReleaseFence;
  serviceIds(): Promise<string[]>;
  runApply(input: {
    rootDir: string;
    attempt: ReleaseAttemptRecord;
    update: ReleaseUpdateRecord;
    signal: AbortSignal;
  }): Promise<ReleaseOutcome>;
  /** Applies the current generation's data links under the held lease; a line saying what it did. */
  applyLinks: typeof applyCurrentDataLinks;
  audit(infraDir: string, entry: Record<string, unknown>): void;
}

async function imageLabel(reference: string, label: string): Promise<string> {
  const value = (
    await helperDocker([
      "image",
      "inspect",
      "--format",
      `{{index .Config.Labels "${label}"}}`,
      reference,
    ])
  ).trim();
  return value === "<no value>" ? "" : value;
}

function defaultBackupStoreLock<T>(
  infraDir: string,
  run: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
  return services.withBackupStoreLock(infraDir, run, signal);
}

/**
 * The pre-update backup, under the apply's host lease and the backup store
 * lock its caller holds. A backup of the platform database alone dumps it
 * while it runs and stops no service, so it takes no service lease of its
 * own; a backup that archived a volume would wait for the service the apply
 * holds and fail busy, before any record is written.
 */
async function defaultCreateBackup(input: {
  rootDir: string;
  hostUpdateId: string;
  name: string;
  labels: Record<string, string>;
}): Promise<void> {
  await createBackup({
    rootDir: input.rootDir,
    hostUpdateId: input.hostUpdateId,
    name: input.name,
    serviceIds: [services.CORE_SERVICE_ID.postgis],
    labels: input.labels,
  });
}

const defaultDeps: HostUpdateApplyDeps = {
  launcher: () => launcherContext(),
  ownContainerId: () => ownContainerId(),
  imageIdOf: async (reference) =>
    (await helperDocker(["image", "inspect", "--format", "{{.Id}}", reference])).trim(),
  imageLabel,
  imageBytes: async (reference) =>
    Number((await helperDocker(["image", "inspect", "--format", "{{.Size}}", reference])).trim()),
  appliedServiceIds: (infraDir, revisionId) =>
    services.readAppliedComposeServiceIds(infraDir, revisionId),
  imagePresent,
  ...releaseImageOps,
  pullImage: pullGenerationImage,
  reexecInRelease,
  readFingerprint: (infraDir, signal) =>
    services.readDatabaseFingerprint(infraDir, { run: cliComposeRunner(), signal }),
  storage: measureHelperStorage,
  plan: buildReleasePlan,
  extensionCompatibility: (rootDir, manifest) =>
    extensionCompatibilityLines(releaseIncompatibilities(rootDir, manifest)),
  backupStoreLock: defaultBackupStoreLock,
  createBackup: defaultCreateBackup,
  serviceIds: registeredServiceIds,
  runApply: (input) => runApplyMode(input),
  fence: releaseDataAdmission,
  applyLinks: applyCurrentDataLinks,
  audit: appendControlAudit,
  print: (line) => console.log(line),
};

function formatBytes(bytes: number): string {
  const units = ["kB", "MB", "GB", "TB", "PB"];
  if (bytes < 1000) return `${bytes} B`;
  let value = bytes;
  let unit = "B";
  for (const next of units) {
    if (value < 1000) break;
    value /= 1000;
    unit = next;
  }
  return `${value.toFixed(1)} ${unit}`;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Appends to the host audit file; a failure is named and never stops the update. */
function auditBestEffort(
  deps: HostUpdateApplyDeps,
  infraDir: string,
  entry: Record<string, unknown>,
): void {
  try {
    deps.audit(infraDir, entry);
  } catch (error) {
    deps.print(`The host audit file could not be written: ${messageOf(error)}`);
  }
}

/** The checked release as the guards found it, with the release it updates from. */
interface Admitted {
  selection: Exclude<ReturnType<typeof services.releaseSelection>, { kind: "local" }>;
  /** The last check of the configured channel, which found this release. */
  check: services.ReleaseCheck;
  checked: services.CheckedConfigurationRelease;
  applied: NonNullable<ReturnType<typeof services.readAppliedRelease>>;
  fromRevisionId: string;
}

/**
 * The guards the agent enforces before it pulls anything, in its order:
 * no open update, an enabled channel, the exact checked manifest, a running
 * release, ordering and upgrade floor, then the database schema. A database
 * that does not answer refuses: this is the authoritative check. The
 * manifest must also be the one the last check of the configured channel
 * found, as the Updates page offers it: the cache keeps manifests checked on
 * other channels of the same repository.
 */
async function admit(
  infraDir: string,
  input: { releaseId: string; manifestDigest: string; signal: AbortSignal },
  deps: HostUpdateApplyDeps,
): Promise<Admitted> {
  const open = openUpdateRefusal(infraDir, "update apply");
  if (open) throw new UpdateApplyRefused(open);
  const selection = services.releaseSelection();
  if (selection.kind === "local") throw new services.ReleaseChannelDisabledError();
  let checked: services.CheckedConfigurationRelease;
  try {
    checked = services.readCheckedConfigurationRelease(
      infraDir,
      { releaseId: input.releaseId, manifestDigest: input.manifestDigest },
      selection,
    );
  } catch (error) {
    throw new UpdateApplyRefused(
      `Release ${input.releaseId} with manifest digest ${input.manifestDigest} is not a release this host checked on its configured channel (${messageOf(error)}). Run openmapx update check and use the release ID and digest it prints.`,
    );
  }
  const check = services.checkedRelease(infraDir, selection.selector);
  if (check?.manifestDigest !== input.manifestDigest)
    throw new UpdateApplyRefused(
      `Release ${input.releaseId} with manifest digest ${input.manifestDigest} is not the release the last check of the configured channel ${selection.selector} found: ${check ? `it found manifest digest ${check.manifestDigest}` : `no check of ${selection.selector} is recorded`}. Run openmapx update check and use the release ID and digest it prints. ${NOTHING_CHANGED}`,
    );
  const applied = services.readAppliedRelease(infraDir);
  const fromRevisionId = services.currentConfigurationGeneration(infraDir);
  if (!applied || !fromRevisionId)
    throw new UpdateApplyRefused(
      "The applied configuration pins no release, so there is no running release to update from. Select a release with openmapx compose release.",
    );
  if (services.releaseRelation(applied, checked) === "same")
    throw new UpdateApplyRefused(
      `Release ${checked.releaseId} is already running. ${NOTHING_CHANGED}`,
    );
  const ordering = services.releaseRefusal({
    current: applied,
    candidate: checked,
    fingerprint: null,
  });
  if (ordering) throw new services.ReleaseRefusedError(ordering);
  let fingerprint: services.DatabaseFingerprint;
  try {
    fingerprint = await deps.readFingerprint(infraDir, input.signal);
  } catch {
    input.signal.throwIfAborted();
    throw new services.ReleaseRefusedError({
      code: "schema_older",
      message: `The database could not be read, so ${services.releaseLabel(checked.manifest)} cannot be checked against its schema. Make sure PostgreSQL is running, then try again.`,
    });
  }
  const schema = services.releaseRefusal({ current: applied, candidate: checked, fingerprint });
  if (schema) throw new services.ReleaseRefusedError(schema);
  return { selection, check, checked, applied, fromRevisionId };
}

/**
 * The size of the running release's images that the applied configuration
 * runs, as the agent measures it for the Updates page: an unselected
 * service's image may have been pruned, and an image the host lacks is not
 * running. Each is inspected alone. Null when the selection cannot be read,
 * the size of an image the host has cannot be read, or no image is there.
 */
async function runningImagesBytes(
  infraDir: string,
  admitted: Admitted,
  deps: HostUpdateApplyDeps,
): Promise<number | null> {
  let selected: ReadonlySet<string>;
  try {
    selected = new Set(deps.appliedServiceIds(infraDir, admitted.fromRevisionId));
  } catch {
    return null;
  }
  const references = Object.entries(services.releaseServiceImages(admitted.applied.manifest))
    .filter(([serviceId]) => selected.has(serviceId))
    .map(([, reference]) => reference);
  let total = 0;
  let inspected = 0;
  for (const reference of new Set(references)) {
    if (!(await deps.imagePresent(reference))) continue;
    let bytes: number;
    try {
      bytes = await deps.imageBytes(reference);
    } catch {
      return null;
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
    total += bytes;
    if (!Number.isSafeInteger(total)) return null;
    inspected += 1;
  }
  // Nothing inspected means Docker did not answer, not that nothing runs.
  return inspected > 0 ? total : null;
}

/**
 * Why the host lacks room for the update, or null: storage must be readable,
 * none of `docker`, `data` and `state` may be critically full, and `docker`
 * needs twice the size of the running release's images that the applied
 * configuration runs free. Only when `docker` is not measured is the size
 * rule skipped, and said so.
 */
async function storageRefusal(
  infraDir: string,
  admitted: Admitted,
  deps: HostUpdateApplyDeps,
): Promise<string | null> {
  const status = await deps.storage(infraDir);
  if ("unavailable" in status)
    return `The update was refused: the host's free space could not be read (${status.unavailable}).`;
  const critical = new Set<NonNullable<ReturnType<typeof filesystemFor>>>();
  for (const id of UPDATE_FILESYSTEMS) {
    const filesystem = filesystemFor(status, id);
    if (filesystem && storageLevel(filesystem) === "critical") critical.add(filesystem);
  }
  if (critical.size > 0)
    return `The update was refused: too little free space. ${[...critical]
      .map(
        (filesystem) =>
          `${filesystem.id} has ${formatBytes(filesystem.freeBytes)} free of ${formatBytes(filesystem.totalBytes)}`,
      )
      .join("; ")}.`;
  const docker = filesystemFor(status, "docker");
  if (!docker) {
    deps.print("The docker filesystem was not measured; the image-size check was skipped.");
    return null;
  }
  const imagesBytes = await runningImagesBytes(infraDir, admitted, deps);
  if (imagesBytes === null)
    return "The update was refused: the size of the running release's images could not be read; try again.";
  const needed = 2 * imagesBytes;
  if (docker.freeBytes < needed)
    return `The update was refused: the docker filesystem has ${formatBytes(docker.freeBytes)} free and needs ${formatBytes(needed)}, twice the size of the running release's images.`;
  return null;
}

/** The highest helper interface version both `offered` and this release speak, or the refusal. */
function sharedInterface(
  label: string,
  current: services.ReleaseManifest,
  candidate: services.ReleaseManifest,
): number {
  const version = negotiateHelperInterface(parseHelperInterfaceVersions(label));
  if (version === null)
    throw new services.ReleaseRefusedError(services.helperInterfaceRefusal(current, candidate));
  return version;
}

/**
 * Makes each image the plan names present, pulling those the host lacks;
 * refuses one still absent after its pull. As in the agent, only the
 * candidate's own images are checked for the host's platform.
 */
async function pullMissing(
  references: readonly string[],
  infraDir: string,
  signal: AbortSignal,
  deps: HostUpdateApplyDeps,
): Promise<void> {
  for (const reference of references) {
    signal.throwIfAborted();
    if (!isDigestImage(reference))
      throw new UpdateApplyRefused(
        `The image ${reference} is not pinned by its digest. ${NOTHING_CHANGED}`,
      );
    if (await deps.imagePresent(reference)) continue;
    deps.print(`Pulling ${reference}`);
    try {
      await deps.pullImage(reference, signal, infraDir);
    } catch (error) {
      signal.throwIfAborted();
      throw new UpdateApplyRefused(
        `The image ${reference} could not be pulled, so the update did not start: ${messageOf(error)}`,
      );
    }
    if (!(await deps.imagePresent(reference)))
      throw new UpdateApplyRefused(
        `The image ${reference} is not on the host after its pull, so the update did not start.`,
      );
  }
}

const releaseImageRefusal = (reference: string, mismatch: string) =>
  `The image ${reference} is not the release's image for this host, so the update did not start: ${mismatch}.`;

/**
 * Makes each of the candidate's own images the release's image for this
 * host, as the agent does before an update: one that is not, because it is
 * absent, cached for another platform or found by its digest alone, is
 * pulled by its digest and checked again.
 */
async function pullReleaseImages(
  references: readonly string[],
  platform: string,
  signal: AbortSignal,
  deps: HostUpdateApplyDeps,
): Promise<void> {
  for (const reference of references) {
    signal.throwIfAborted();
    if (!isDigestImage(reference))
      throw new UpdateApplyRefused(
        `The image ${reference} is not pinned by its digest. ${NOTHING_CHANGED}`,
      );
    let mismatch: string | null;
    try {
      mismatch = await ensureReleaseImage(reference, platform, signal, deps);
    } catch (error) {
      signal.throwIfAborted();
      throw new UpdateApplyRefused(
        `The image ${reference} could not be pulled, so the update did not start: ${messageOf(error)}`,
      );
    }
    if (mismatch)
      throw new UpdateApplyRefused(
        `${releaseImageRefusal(reference, mismatch)} ${NOTHING_CHANGED}`,
      );
  }
}

/**
 * Removes what earlier applies staged and left behind once their lease was
 * gone, such as after `openmapx control resolve`: every staging directory but
 * this apply's own whose attempt names no lease the store holds. The caller
 * holds the lease on every service each apply takes, so none of them is
 * publishing. A failure is named and never stops the update.
 */
function removeStaleStaging(infraDir: string, own: string, deps: HostUpdateApplyDeps): void {
  try {
    const stale = stagedApplies(infraDir).filter(
      (staged) => staged.updateId !== own && staged.lease === undefined,
    );
    for (const { directory } of stale) {
      rmSync(directory, { recursive: true, force: true });
      deps.print(
        `Removed the unpublished records of an interrupted update apply (${basename(directory)}).`,
      );
    }
    if (stale.length > 0) fsyncDirectory(services.releaseUpdatesDirectory(infraDir));
  } catch (error) {
    deps.print(
      `The unpublished records of an interrupted update apply could not be removed: ${messageOf(error)}`,
    );
  }
}

/**
 * Removes this apply's staging directory after it ended without publishing,
 * once its lease is gone: while the lease stays held, its staged attempt names
 * it for a later take-over. One left behind is removed by the next apply.
 */
function removeOwnStaging(infraDir: string, updateId: string, leaseId: string | null): void {
  try {
    if (
      leaseId !== null &&
      openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "host-cli" }).get(leaseId)
    )
      return;
    const staging = applyStagingDirectory(infraDir, updateId);
    if (!existsSync(staging)) return;
    rmSync(staging, { recursive: true, force: true });
    fsyncDirectory(dirname(staging));
  } catch {
    // The next apply removes it.
  }
}

/**
 * Publishes an update's first records together: `update.json`,
 * `progress.json`, `attempt-1.json` and `plan.json` are written durably into the
 * update's staging directory beside the update directories, whose name no
 * reader lists and where the apply already recorded its attempt, which is
 * then renamed to the update's directory and the rename made durable. A
 * reader sees all four or none: an apply killed, or failing on a full disk,
 * before the rename leaves no update to finish or revert. What it staged
 * stays for the caller, which removes it once its lease is released.
 * `published` is called once the rename happened. `write` is the record
 * writer; tests pass a failing one.
 */
export function publishUpdateRecords(
  infraDir: string,
  records: {
    update: ReleaseUpdateRecord;
    progress: ReleaseProgress;
    attempt: ReleaseAttemptRecord;
    plan: ReleasePlanRecord;
  },
  published: () => void,
  write: (path: string, value: unknown) => void = services.writeReleaseRecordAtomically,
): void {
  const { updateId } = records.update;
  if (records.progress.updateId !== updateId || records.attempt.updateId !== updateId)
    throw new Error(`The first records of update ${updateId} name another update`);
  const directory = services.releaseUpdateDirectory(infraDir, updateId);
  const parent = dirname(directory);
  const staging = applyStagingDirectory(infraDir, updateId);
  // Each record is fsynced and so is the staging directory after each rename.
  write(join(staging, "update.json"), records.update);
  write(join(staging, "progress.json"), records.progress);
  write(join(staging, "attempt-1.json"), records.attempt);
  write(join(staging, "plan.json"), records.plan);
  renameSync(staging, directory);
  published();
  fsyncDirectory(parent);
}

/** What the operator reads once the attempt ended. */
function outcomeLines(
  infraDir: string,
  update: ReleaseUpdateRecord,
  outcome: ReleaseOutcome,
): string[] {
  let progress: ReleaseProgress | null = null;
  try {
    progress = services.readReleaseProgress(infraDir, update.updateId);
  } catch {
    progress = null;
  }
  const lines = [`The update ${update.updateId} to ${update.to.releaseId} ended ${outcome}.`];
  if (progress?.failedService)
    lines.push(
      `Failed service: ${progress.failedService}${progress.message ? `: ${progress.message}` : ""}`,
    );
  else if (progress?.message) lines.push(`Message: ${progress.message}`);
  if (outcome === "committed")
    lines.push(
      "Verify the running container image digests and service health before declaring the update complete.",
    );
  else if (outcome === "contained" || outcome === "rolled_back")
    lines.push(
      `${update.from.releaseId} still runs. Fix the reported cause, then run openmapx update check again.`,
    );
  else
    lines.push(
      `The update is still open: run openmapx update status, then ${exitCommands(openUpdateExits(infraDir, { update, progress }))}.`,
    );
  return lines;
}

/**
 * What the operator reads when the attempt failed after it published its
 * update: an open update ends with finish, or revert with a backup; a closed
 * one whose data admission stayed closed keeps this attempt's lease, which
 * `update finish` only takes over and releases.
 */
function failedAfterPublishing(input: {
  error: unknown;
  updateId: string;
  outcome: ReleaseOutcome | null;
  backupId: string | null;
  admissionKept: boolean;
}): string {
  const failed = `${messageOf(input.error).replace(/\.$/, "")}. The update ${input.updateId}`;
  const exits = `openmapx update finish${input.backupId === null ? "" : " or openmapx update revert"}`;
  if (input.outcome === null)
    return `${failed} recorded no outcome and may be open: run openmapx update status, then ${exits}.`;
  if (input.outcome === "partial" || input.outcome === "unknown")
    return `${failed} recorded ${input.outcome} and is still open: run openmapx update status, then ${exits}.`;
  const committed = input.outcome === "committed";
  return input.admissionKept
    ? `${failed} recorded ${input.outcome}, but data jobs are still paused and this apply keeps the services. Run openmapx update status; once this launcher has stopped, restore database access and run openmapx update finish. It only releases the services of the closed update.${committed ? " Then run openmapx data link." : ""}`
    : `${failed} recorded ${input.outcome}. Run openmapx update status${committed ? ", then openmapx data link" : ""}.`;
}

export interface HostUpdateApplyInput {
  infraDir: string;
  releaseId: string;
  /** The canonical manifest digest `update check` printed, as 64 hex digits. */
  manifestDigest: string;
  createBackup: boolean;
  /** The command's own arguments, for a re-execution in the candidate's release. */
  argv: readonly string[];
  signal: AbortSignal;
}

/**
 * Applies a checked release from the host. Returns the exit code: 0 once the
 * update committed, otherwise 1 with what to do printed. A refusal changes
 * nothing.
 */
export async function runHostUpdateApply(
  input: HostUpdateApplyInput,
  partial: Partial<HostUpdateApplyDeps> = {},
): Promise<number> {
  const deps: HostUpdateApplyDeps = { ...defaultDeps, ...partial };
  try {
    return await applyFromHost(input, deps);
  } catch (error) {
    console.error(
      error instanceof services.ReleaseRefusedError
        ? `This release cannot be applied: ${error.message}`
        : messageOf(error),
    );
    return 1;
  }
}

async function applyFromHost(
  input: HostUpdateApplyInput,
  deps: HostUpdateApplyDeps,
): Promise<number> {
  const { infraDir, releaseId, signal } = input;
  if (runsInAgent())
    throw new UpdateApplyRefused(
      "openmapx update apply runs on the host only, never in the operations agent.",
    );
  const manifestDigest = input.manifestDigest.replace(/^sha256:/, "");
  if (!/^[a-f0-9]{64}$/.test(manifestDigest))
    throw new UpdateApplyRefused(
      "--digest must be the 64-hex manifest digest openmapx update check printed.",
    );
  const target = `sha256:${manifestDigest}`;
  const rootDir = dirname(dirname(infraDir));
  let admitted = await admit(infraDir, { releaseId, manifestDigest, signal }, deps);
  const candidateAgent = admitted.checked.manifest.images["ops-agent"];
  // Room for the update before the first pull, the candidate's
  // operations-agent image under the launcher included.
  const roomless = await storageRefusal(infraDir, admitted, deps);
  if (roomless) throw new UpdateApplyRefused(roomless);
  let platform: string;
  try {
    platform = await deps.releasePlatform();
  } catch (error) {
    throw new UpdateApplyRefused(
      `The host's platform could not be read, or no release is built for it: ${messageOf(error)}. ${NOTHING_CHANGED}`,
    );
  }

  // The candidate's own code applies it: under a launcher of another release,
  // the command runs again in the candidate's release.
  const context = deps.launcher();
  let launcherContainerId: string | null = null;
  if (context === null) deps.print(OUTSIDE_LAUNCHER);
  else {
    const idOrNull = (reference: string) => deps.imageIdOf(reference).catch(() => null);
    const launcherImageId = await idOrNull(context.image);
    const candidateImageId = await idOrNull(candidateAgent);
    const inCandidate =
      context.release === target ||
      (context.release === null &&
        launcherImageId !== null &&
        launcherImageId === candidateImageId);
    if (!inCandidate) {
      if (context.release !== null)
        throw new UpdateApplyRefused(
          `This launcher already runs release ${context.release}, not the checked release ${target}; nothing was re-executed.`,
        );
      // The registry digest the check of the configured channel recorded.
      const ociDigest = admitted.check.ociDigest;
      if (ociDigest === null)
        throw new UpdateApplyRefused(
          `The check of ${releaseId} recorded no registry digest, so the launcher cannot run its release. Run openmapx update check again. ${NOTHING_CHANGED}`,
        );
      // The running release decides whether it can hand the update to the
      // candidate's helper, as its agent does before launching one.
      await pullReleaseImages([candidateAgent], platform, signal, deps);
      sharedInterface(
        await deps.imageLabel(candidateAgent, RELEASE_HELPER_IMAGE_LABEL),
        admitted.applied.manifest,
        admitted.checked.manifest,
      );
      // Stopped meanwhile, nothing is handed over.
      signal.throwIfAborted();
      deps.print(`Running the update in release ${releaseId}.`);
      return deps.reexecInRelease(ociDigest, input.argv, { manifestDigest: target, signal });
    }
    // The release named by the launcher runs the candidate's own helper image.
    if (launcherImageId === null || launcherImageId !== candidateImageId)
      throw new UpdateApplyRefused(
        `This launcher runs ${context.image}, not the candidate's operations-agent image ${candidateAgent}. ${NOTHING_CHANGED}`,
      );
    launcherContainerId = await deps.ownContainerId();
    if (launcherContainerId === null) throw new UpdateApplyRefused(NO_CONTAINER_ID);
  }

  // The records this release writes must be ones the running release reads.
  const runningAgent = admitted.applied.manifest.images["ops-agent"];
  let fromAgentImageId: string;
  let runningLabel: string;
  try {
    fromAgentImageId = await deps.imageIdOf(runningAgent);
    runningLabel = await deps.imageLabel(runningAgent, RELEASE_HELPER_IMAGE_LABEL);
  } catch {
    throw new UpdateApplyRefused(
      `The running release's operations-agent image ${runningAgent} is not on the host. ${NOTHING_CHANGED}`,
    );
  }
  const version = sharedInterface(
    runningLabel,
    admitted.applied.manifest,
    admitted.checked.manifest,
  ) as ReleaseUpdateRecord["version"];

  // Download the release before anything is committed.
  const releaseImages = services.RELEASE_IMAGE_NAMES.map(
    (name) => admitted.checked.manifest.images[name],
  );
  await pullReleaseImages(releaseImages, platform, signal, deps);
  const helperImageId = await deps.imageIdOf(candidateAgent);

  const to: ReleaseUpdateRecord["to"] = {
    releaseId,
    manifestDigest: target,
    ociDigest: admitted.check.ociDigest,
    imagePrefix: admitted.selection.imagePrefix,
    manifest: services.canonicalReleaseManifest(admitted.checked.manifest),
    helperImageId,
  };
  let compatibility: string[];
  try {
    compatibility = deps.extensionCompatibility(rootDir, admitted.checked.manifest);
  } catch {
    // It informs and never stops the update.
    compatibility = [EXTENSION_COMPATIBILITY_UNKNOWN];
  }
  for (const line of compatibility) deps.print(line);

  const updateId = randomUUID();
  const attemptId = randomUUID();
  const backupId = input.createBackup ? preUpdateBackupId(updateId) : null;
  const selectionBefore = canonicalJson(admitted.selection);
  if (backupId === null)
    deps.print(
      "No pre-update backup is taken. This update cannot be reverted; if it fails, finish it with openmapx update finish.",
    );

  signal.throwIfAborted();
  // An earlier apply that stopped before it published its update still holds
  // every service: its lease is taken over once its launcher container has
  // stopped. One that may still run is refused at the lease below, which
  // names it; update status says more.
  await takeOverStoppedApplies({
    infraDir,
    fence: deps.fence,
    ...(deps.containerRunning ? { containerRunning: deps.containerRunning } : {}),
    print: deps.print,
  });
  const targets = await deps.serviceIds();
  let recorded = false;
  const dataFence = { fromRevisionId: admitted.fromRevisionId, manifestDigest: to.manifestDigest };
  let lastOutcome: ReleaseOutcome | null = null;
  // A closing outcome whose data admission could not be reopened: the lease stays held.
  let admissionKept = false;
  let requestedFence = false;
  // The lease this apply took, once it holds one.
  let leaseId: string | null = null;
  let result: { outcome: ReleaseOutcome; links: string[] };
  try {
    result = await withHostTargets<{ outcome: ReleaseOutcome; links: string[] }>(
      {
        kind: HOST_APPLY_LEASE_KIND,
        targets,
        budgetMs: RELEASE_HELPER_BUDGET_MS,
        releaseUpdateId: updateId,
        settlementOf: async (owner, ended) => {
          if (!recorded && requestedFence)
            await deps.fence.settle({ rootDir, updateId, outcome: "unused", owner, ...dataFence });
          if (recorded) {
            lastOutcome = ended?.outcome ?? recordedAttemptOutcome(infraDir, updateId, attemptId);
            try {
              await settleReleaseData(deps.fence, rootDir, updateId, lastOutcome);
            } catch (error) {
              admissionKept = true;
              // The error this apply ends with names the way on.
              throw guidedSettlementFailure(error);
            }
          }
          return releaseLeaseSettlement(owner, {
            updateId,
            attemptId,
            // Refused before its records: nothing of the update happened.
            outcome: lastOutcome ?? (recorded ? "unknown" : "contained"),
          });
        },
      },
      async () => {
        const held = currentHostLease();
        if (!held) throw new Error("The host apply holds no lease");
        leaseId = held.leaseId;
        const attempt: ReleaseAttemptRecord = {
          dataFence,
          version,
          updateId,
          attemptId,
          mode: "apply",
          leaseId: held.leaseId,
          leaseChild: null,
          deadlineAt: new Date(held.owner.deadlineAt).toISOString(),
          launchedBy: "host-cli",
          launcherContainerId,
        };
        // Recorded before anything else: killed from here on, the apply leaves
        // an attempt that names its lease and its launcher container.
        try {
          recordStagedApply(infraDir, attempt);
        } catch (error) {
          throw new UpdateApplyRefused(
            `The update apply could not record its lease, so the update did not start: ${messageOf(error).replace(/\.$/, "")}. ${NOTHING_CHANGED}`,
          );
        }
        removeStaleStaging(infraDir, updateId, deps);
        signal.throwIfAborted();
        requestedFence = true;
        await deps.fence.prepare({
          rootDir,
          updateId,
          owner: held.owner,
          ...dataFence,
        });
        // Keep the validated plan in memory until the update and its recovery
        // records can be published together.
        deps.print("Planning the update with the candidate's release helper");
        const planAttempt: ReleasePlanAttempt = {
          version,
          attemptId: randomUUID(),
          mode: "plan",
          to,
        };
        let plan: ReleasePlanRecord;
        try {
          plan = releasePlanRecordSchema.parse(await deps.plan({ rootDir, attempt: planAttempt }));
          if (plan.version !== version)
            throw new Error("The release helper's plan uses another interface version");
        } catch (error) {
          signal.throwIfAborted();
          throw new UpdateApplyRefused(
            `The release helper could not plan the update: ${messageOf(error).replace(/\.$/, "")}. ${NOTHING_CHANGED}`,
          );
        }
        deps.print(
          `The update will recreate: ${plan.recreate.length > 0 ? plan.recreate.join(", ") : "nothing"}`,
        );
        await pullMissing(plan.images, infraDir, signal, deps);

        // Nothing may have changed since the checks, nor change before the
        // records are published: another update, the configuration, the
        // running release, the channel, its last check, the database schema
        // or the candidate's images. The lease on every service keeps every
        // restore and every other update out.
        const unchanged = async (refusal: string, outcome: string) => {
          const again = await admit(infraDir, { releaseId, manifestDigest, signal }, deps);
          if (
            again.fromRevisionId !== admitted.fromRevisionId ||
            again.applied.manifestDigest !== admitted.applied.manifestDigest ||
            canonicalJson(again.selection) !== selectionBefore ||
            !isDeepStrictEqual(again.checked.manifest, admitted.checked.manifest)
          )
            throw new UpdateApplyRefused(refusal);
          for (const reference of releaseImages) {
            const mismatch = await releaseImageMismatchOf(reference, platform, deps);
            if (mismatch)
              throw new UpdateApplyRefused(
                `${releaseImageRefusal(reference, mismatch)} ${outcome}`,
              );
          }
          await deps.fence.verify({ rootDir, updateId, manifestDigest: to.manifestDigest });
          signal.throwIfAborted();
          admitted = again;
        };
        const changed = `The configuration or the running release changed while the update was prepared. ${NOTHING_CHANGED} Run openmapx update check, then apply again.`;
        const publish = () => {
          const update: ReleaseUpdateRecord = {
            version,
            updateId,
            apiJobId: null,
            maintenanceId: null,
            from: {
              releaseId: admitted.applied.manifest.release,
              manifestDigest: `sha256:${admitted.applied.manifestDigest}`,
              ociDigest: admitted.applied.ociDigest ? `sha256:${admitted.applied.ociDigest}` : null,
              revisionId: admitted.fromRevisionId,
              agentImageId: fromAgentImageId,
            },
            to,
            backupId,
            createdAt: new Date().toISOString(),
          };
          try {
            publishUpdateRecords(
              infraDir,
              {
                update,
                attempt,
                plan,
                progress: {
                  version,
                  updateId,
                  attemptId,
                  phase: "verifying",
                  outcome: null,
                  fingerprintBefore: null,
                  committedRevisionId: null,
                  failedService: null,
                  message: null,
                  services: [],
                  updatedAt: new Date().toISOString(),
                },
              },
              () => {
                recorded = true;
              },
            );
          } catch (error) {
            if (recorded) throw error;
            throw new UpdateApplyRefused(
              `The update records could not be written, so the update did not start: ${messageOf(error).replace(/\.$/, "")}.${backupId === null ? "" : ` The pre-update backup ${backupId} was kept.`}`,
            );
          }
          return update;
        };
        // Even with --no-backup, wait out a dump before publishing the open
        // update. A later create checks that record under this same lock.
        // Keep any rollback copy protected until the open update names it.
        const prepareAndPublish = async () => {
          await unchanged(changed, NOTHING_CHANGED);
          if (backupId !== null) {
            signal.throwIfAborted();
            deps.print(`Creating the pre-update backup ${backupId}`);
            try {
              await deps.createBackup({
                rootDir,
                hostUpdateId: updateId,
                name: backupId,
                labels: {
                  [services.BACKUP_RESERVED_LABELS.purpose]: "pre-update",
                  [services.BACKUP_RESERVED_LABELS.job]: updateId,
                  [services.BACKUP_RESERVED_LABELS.targetRelease]: releaseId,
                  [services.BACKUP_RESERVED_LABELS.generation]: admitted.fromRevisionId,
                },
              });
            } catch (error) {
              signal.throwIfAborted();
              throw new UpdateApplyRefused(
                `The pre-update backup failed, so the update did not start: ${messageOf(error)}`,
              );
            }
            signal.throwIfAborted();
            await unchanged(
              `The configuration or the running release changed while the pre-update backup ${backupId} was taken. No update was started; the backup was kept. Run openmapx update check, then apply again.`,
              `The pre-update backup ${backupId} was kept.`,
            );
          }
          return publish();
        };
        const update = await deps.backupStoreLock(infraDir, prepareAndPublish, signal);
        auditBestEffort(deps, infraDir, {
          action: "update.apply",
          updateId,
          from: update.from.releaseId,
          to: releaseId,
          manifestDigest: target,
          backupId,
          operationKey: held.owner.operationKey,
        });
        // Update directories stay bounded: the newest and every open one are kept.
        try {
          services.pruneReleaseUpdates(infraDir);
        } catch (error) {
          deps.print(`Earlier update records could not be pruned: ${messageOf(error)}`);
        }
        deps.print(`Applying ${releaseId} as update ${updateId}`);
        const outcome = await deps.runApply({ rootDir, attempt, update, signal });
        const links =
          outcome === "committed"
            ? await applyChangedDataLinks(rootDir, update, deps.applyLinks)
            : [];
        return { outcome, links };
      },
    );
  } catch (error) {
    if (!recorded) {
      removeOwnStaging(infraDir, updateId, leaseId);
      throw error;
    }
    auditBestEffort(deps, infraDir, {
      action: "update.apply.ended",
      updateId,
      error: messageOf(error),
      ...(lastOutcome === null ? {} : { outcome: lastOutcome }),
    });
    throw new Error(
      failedAfterPublishing({ error, updateId, outcome: lastOutcome, backupId, admissionKept }),
    );
  }
  const update = services.readReleaseUpdate(infraDir, updateId);
  auditBestEffort(deps, infraDir, {
    action: "update.apply.ended",
    updateId,
    outcome: result.outcome,
  });
  for (const line of outcomeLines(infraDir, update, result.outcome)) deps.print(line);
  for (const line of result.links) deps.print(line);
  return result.outcome === "committed" ? 0 : 1;
}
