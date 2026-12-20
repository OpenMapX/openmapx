/**
 * What an `update apply` stages before its update exists. Right after it took
 * its lease on every service, before it plans, pulls or takes the pre-update
 * backup, the apply durably records its attempt, which names that lease, its
 * deadline and the launcher container, as `attempt-1.json` in its staging
 * directory `release-updates/.host-apply-<updateId>/`. It publishes the
 * update by renaming that directory to the update's own. No reader of updates
 * lists a staging directory, so a staged apply is never an open update.
 *
 * An apply killed before it published leaves its lease and this record:
 * `update status` names it, and `update finish`, `update revert` and the next
 * `update apply` take the lease over once Docker confirms that the launcher
 * container it names has stopped. Nothing of the update ran, so the lease is
 * settled `contained`. A pre-update backup is kept and named, never deleted.
 */
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  leaseStoreDirectory,
  openLeaseStore,
  releaseLeaseSettlement,
  type StoredLeaseRecord,
} from "@openmapx/core/build-artifacts";
import {
  executionRefSchema,
  type ReleaseAttemptRecord,
  releaseAttemptRecordSchema,
} from "@openmapx/core/ops";
import { fsyncDirectory } from "@openmapx/core/release-files";
import { services } from "@openmapx/core/server";
import { readBackupManifest, resolveBackupDir } from "./backup-common";
import {
  HOST_APPLY_LEASE_KIND,
  type HostAttemptLease,
  HostAttemptStillRunning,
  hostLeaseMatches,
  launcherContainerRunning,
  takeOverDeadHostAttempt,
} from "./host-attempt-takeover";
import type { HostReleaseFence } from "./host-release-fence";

const STAGING_PREFIX = ".host-apply-";
const STAGING = /^\.host-apply-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const ATTEMPT_FILE = "attempt-1.json";

/** The backup `update apply` takes before the update `updateId`. */
export function preUpdateBackupId(updateId: string): string {
  return `pre-update-${updateId}`;
}

/** Where `update apply` stages the records of the update `updateId`, beside the update directories. */
export function applyStagingDirectory(infraDir: string, updateId: string): string {
  const directory = services.releaseUpdateDirectory(infraDir, updateId);
  return join(dirname(directory), `${STAGING_PREFIX}${updateId}`);
}

/**
 * Records the apply's attempt in its staging directory: the file and that
 * directory are fsynced, and so are the two directories above it, which its
 * creation may have changed.
 */
export function recordStagedApply(infraDir: string, attempt: ReleaseAttemptRecord): void {
  const staging = applyStagingDirectory(infraDir, attempt.updateId);
  services.writeReleaseRecordAtomically(join(staging, ATTEMPT_FILE), attempt);
  fsyncDirectory(dirname(staging));
  fsyncDirectory(dirname(dirname(staging)));
}

/** A staging directory of `update apply`. */
export interface StagedApply {
  directory: string;
  updateId: string;
  /** The attempt it records; null when it holds no readable attempt of an apply of this update. */
  attempt: ReleaseAttemptRecord | null;
  /** The lease that attempt names, while the store has it in any state. */
  lease: StoredLeaseRecord | undefined;
}

function stagedAttempt(directory: string, updateId: string): ReleaseAttemptRecord | null {
  let attempt: ReleaseAttemptRecord;
  try {
    attempt = releaseAttemptRecordSchema.parse(
      services.readReleaseRecord(join(directory, ATTEMPT_FILE)),
    );
  } catch {
    return null;
  }
  return attempt.updateId === updateId &&
    attempt.mode === "apply" &&
    attempt.launchedBy === "host-cli" &&
    attempt.leaseChild === null
    ? attempt
    : null;
}

/** Every staging directory of `update apply`, with its attempt and that attempt's lease. */
export function stagedApplies(infraDir: string): StagedApply[] {
  const parent = services.releaseUpdatesDirectory(infraDir);
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let leases: StoredLeaseRecord[] | undefined;
  const staged: StagedApply[] = [];
  for (const name of names.sort()) {
    const updateId = STAGING.exec(name)?.[1];
    if (updateId === undefined) continue;
    const directory = join(parent, name);
    const attempt = stagedAttempt(directory, updateId);
    if (attempt !== null)
      leases ??= openLeaseStore({
        directory: leaseStoreDirectory(infraDir),
        purpose: "host-cli",
      }).list();
    const lease = attempt ? leases?.find((entry) => entry.leaseId === attempt.leaseId) : undefined;
    staged.push({ directory, updateId, attempt, lease });
  }
  return staged;
}

/** The lease the staged attempt recorded that it took. */
function recordedLease(attempt: ReleaseAttemptRecord): HostAttemptLease {
  return { ownerKinds: [HOST_APPLY_LEASE_KIND], deadlineAt: Date.parse(attempt.deadlineAt) };
}

type HeldApply = StagedApply & { attempt: ReleaseAttemptRecord; lease: StoredLeaseRecord };

/**
 * The staged applies whose lease is still held as the apply took it: a
 * `host-cli` lease of `update apply`'s kind with the recorded deadline. Any
 * other lease an attempt names is not its own and is left alone.
 */
function heldApplies(infraDir: string): HeldApply[] {
  return stagedApplies(infraDir).filter(
    (staged): staged is HeldApply =>
      staged.attempt !== null &&
      staged.lease !== undefined &&
      hostLeaseMatches(staged.lease, recordedLease(staged.attempt)),
  );
}

/** Never reconstruct this from a later check or another generation. */
export function stagedFenceIdentity(attempt: ReleaseAttemptRecord) {
  if (!attempt.dataFence)
    throw Error(
      `The staged apply for ${attempt.updateId} has no data fence identity. Its lease was kept.`,
    );
  return attempt.dataFence;
}

/** The pre-update backup of the update `updateId`, if the apply got as far as starting it. */
function backupLines(infraDir: string, updateId: string): string[] {
  const name = preUpdateBackupId(updateId);
  const directory = resolveBackupDir(dirname(dirname(infraDir)), name);
  try {
    if (!lstatSync(directory, { throwIfNoEntry: false })) return [];
    const manifest = join(directory, "manifest.json");
    // Only confirmed absence of the last file proves the backup did not finish.
    if (!lstatSync(manifest, { throwIfNoEntry: false }))
      return [
        `Its pre-update backup ${name} was not completed, so it cannot be restored; openmapx backup delete ${name} --yes removes it.`,
      ];
    readBackupManifest(manifest);
    return [`Its pre-update backup ${name} was kept.`];
  } catch {
    return [
      `Its pre-update backup ${name} could not be verified. Keep the backup and check its manifest and permissions.`,
    ];
  }
}

const notStarted = (key: string, updateId: string) =>
  `The update apply ${key} holds the services and has not started update ${updateId}.`;
const outsideLauncher =
  "It was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host,";
const resolveCommand = (key: string) => `openmapx control resolve --op ${key} --as failed`;

/**
 * What `update status` says of each apply that holds its lease without having
 * published its update: whether its launcher container still runs, has
 * stopped, so that finish, revert or the next apply take the lease over, or
 * cannot be checked. Reads only.
 */
export async function stagedApplyLines(
  infraDir: string,
  containerRunning: (id: string) => Promise<boolean> = launcherContainerRunning,
): Promise<string[]> {
  const lines: string[] = [];
  for (const { attempt, lease, updateId } of heldApplies(infraDir)) {
    const key = lease.owner.operationKey;
    const container = attempt.launcherContainerId;
    if (container === null) {
      lines.push(
        `${notStarted(key, updateId)} ${outsideLauncher} end it with ${resolveCommand(key)}.`,
      );
      continue;
    }
    let running: boolean;
    try {
      running = await containerRunning(container);
    } catch {
      lines.push(
        `${notStarted(key, updateId)} Docker cannot say whether its launcher container ${container} still runs.`,
      );
      continue;
    }
    if (running)
      lines.push(
        `The update apply ${key} is preparing update ${updateId} in launcher container ${container}; it holds the services and has not started the update yet.`,
      );
    else
      lines.push(
        `The update apply ${key} stopped before it started update ${updateId}: its launcher container ${container} has stopped, but its lease still holds the services. Run openmapx update finish to release them. To start over, run openmapx update check and review the apply command it prints.`,
        ...backupLines(infraDir, updateId),
      );
  }
  return lines;
}

/**
 * Takes over the lease of each apply that stopped before it published its
 * update: only a lease held as the apply took it, and only once Docker
 * confirms that the launcher container its attempt names has stopped. The
 * lease is settled `contained` and released, then the staging directory is
 * removed and a pre-update backup named. An apply whose container still runs,
 * or that was started outside the launcher, keeps its lease and records:
 * `stillHeld` says why and what to do. Throws when Docker cannot say.
 */
export async function takeOverStoppedApplies(input: {
  infraDir: string;
  fence: HostReleaseFence;
  containerRunning?: (id: string) => Promise<boolean>;
  print(line: string): void;
}): Promise<{ tookOver: boolean; stillHeld: string[] }> {
  const { infraDir } = input;
  let tookOver = false;
  const stillHeld: string[] = [];
  for (const { attempt, directory, updateId } of heldApplies(infraDir)) {
    let taken: Awaited<ReturnType<typeof takeOverDeadHostAttempt>>;
    try {
      taken = await takeOverDeadHostAttempt({
        infraDir,
        leaseId: attempt.leaseId,
        launcherContainerId: attempt.launcherContainerId,
        attemptLease: recordedLease(attempt),
        containerRunning: async (id) => {
          if (await (input.containerRunning ?? launcherContainerRunning)(id)) return true;
          // The launcher could publish the update while Docker was checking it.
          // Only a still-unpublished attempt can be settled as contained.
          if (
            !isDeepStrictEqual(stagedAttempt(directory, updateId), attempt) ||
            lstatSync(services.releaseUpdateDirectory(infraDir, updateId), {
              throwIfNoEntry: false,
            })
          )
            throw new Error(
              `Update ${updateId} changed while checking the launcher. Run openmapx update status before continuing.`,
            );
          return false;
        },
        beforeRelease: async ({ owner }) => {
          await input.fence.settle({
            rootDir: dirname(dirname(infraDir)),
            updateId,
            outcome: "unused",
            owner: executionRefSchema.parse(owner),
            ...stagedFenceIdentity(attempt),
          });
        },
        // Unpublished, nothing of the update ran.
        settlement: (owner) =>
          releaseLeaseSettlement(owner, {
            updateId,
            attemptId: attempt.attemptId,
            outcome: "contained",
          }),
      });
    } catch (error) {
      if (!(error instanceof HostAttemptStillRunning)) throw error;
      const key = error.operationKey;
      stillHeld.push(
        error.containerId === null
          ? `${notStarted(key, updateId)} ${outsideLauncher} run ${resolveCommand(key)}, then run openmapx update check.`
          : `The update apply ${key} is still preparing update ${updateId} in launcher container ${error.containerId}. Wait for it to end, then run openmapx update status.`,
      );
      continue;
    }
    // A lease gone before it was read was not checked: the next apply removes
    // what it staged, under its own lease.
    if (taken.operationKey === null) continue;
    rmSync(directory, { recursive: true, force: true });
    fsyncDirectory(dirname(directory));
    if (!taken.tookOver) continue;
    tookOver = true;
    input.print(
      `Took over the lease of the update apply ${taken.operationKey}, which stopped before it started update ${updateId}.`,
    );
    for (const line of backupLines(infraDir, updateId)) input.print(line);
  }
  return { tookOver, stillHeld };
}
