/**
 * `revert` mode: returns an open update to the release it started from, with
 * the database of the backup taken before it. Every refusal is checked before
 * any effect. The six steps each check whether they are done before acting,
 * so a revert run again after `unknown`, or a `resolve` of an interrupted
 * one, continues where it stopped. Compose acts on a service's container by
 * its labels alone, so every run, and each step that acts on containers,
 * first reads the stack's containers (`stackContainers`), which refuses one
 * another installation created. Before its first effect, every run stops
 * the migration container the update started, which a killed attempt's
 * `compose run` leaves running and the restore does not stop
 * (`stopUpdateMigration`):
 *
 * 1. `reverting`: the original generation becomes current.
 * 2. `revert-engines`: services outside the release that the update replaced
 *    are recreated from it in reverse order.
 * 3. `revert-restore`: the database is restored from the backup, its clients
 *    left stopped; `revert-restored` records that it is done.
 * 4. `revert-release-services`: the release-pinned services are recreated
 *    from it.
 * 5. `revert-start`: every service it enables that has no running container
 *    is started.
 * 6. `soaking`: the services are watched; success is `reverted`.
 */
import { dirname, join } from "node:path";
import type {
  ReleaseAttemptRecord,
  ReleaseOutcome,
  ReleaseProgress,
  ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import {
  filesystemFor,
  instanceStorageRoots,
  measureStorage,
  type StorageStatus,
  storageLevel,
  type Unavailable,
} from "@openmapx/core/storage";
import {
  assertValidBackupName,
  type BackupManifest,
  readBackupManifest,
  resolveBackupDir,
} from "../lib/backup-common";
import { restoreBackup } from "../lib/backup-restore";
import { readInfraEnv } from "../lib/infra-env";
import { providerBaselineRefusal, requireRecoveryGeneration } from "../lib/provider-baseline";
import { type AttemptRun, beginAttempt, endAttempt, messageOf } from "./apply";
import { type HelperClock, systemClock } from "./attempt";
import { stopUpdateMigration } from "./migrate";
import { stackContainers } from "./plan";
import { helperDocker, inspectListedContainers } from "./render";
import { observeVerified, rollbackServices, soakServices } from "./replace";

export type RevertRefusal =
  | "provider_baseline"
  | "no_backup"
  | "backup_missing"
  | "backup_expired"
  | "backup_release"
  | "backup_generation"
  | "generation_pruned"
  | "images_missing"
  | "storage_low";

const POSTGIS = coreServices.CORE_SERVICE_ID.postgis;
const PINNED: readonly string[] = coreServices.RELEASE_PINNED_SERVICE_IDS;
const GENERATION_LABEL = coreServices.BACKUP_RESERVED_LABELS.generation;
/** How many times the database dump the restore may take on the Docker filesystem. */
const DUMP_FACTOR = 3;
/** The service phases of a service an update replaced, or a rollback or revert recreated since. */
const REPLACED_PHASES = new Set([
  "recreate_attempted",
  "verified",
  "rollback_attempted",
  "rollback_failed",
  "rolled_back",
  "removal_attempted",
]);
const LABELS_FORMAT = '{"labels":{{json .Config.Labels}}}';
const NOT_MEASURED =
  "The Docker filesystem is not measured, so the free-space check before the restore was skipped";

/**
 * The phase a revert attempt, or a `resolve` of one, carries until it enters
 * its first step: the revert's phase the earlier progress records, so an
 * attempt that ends before its first step (a refusal, a failed check, a
 * kill) keeps the revert step or the apply checkpoint. If the attempt files
 * cannot be read, keep the phase and end the attempt as unknown.
 */
export function keptRevertPhase(
  infraDir: string,
  updateId: string,
): { phase: (earlier: Readonly<ReleaseProgress> | null) => string; unreadable(): boolean } {
  let unreadable = false;
  return {
    phase: (earlier) => {
      try {
        return (
          coreServices.revertPhaseOf(infraDir, updateId, earlier) ??
          coreServices.preCommitPhase(earlier) ??
          "started"
        );
      } catch {
        unreadable = true;
        return earlier?.phase ?? "started";
      }
    },
    unreadable: () => unreadable,
  };
}

/** Why an attempt whose kept phase could not be decided ends unknown. */
export const UNREADABLE_ATTEMPTS = "The update's attempt files cannot be read";

/** The sentence a revert is confirmed with. */
export function revertConfirmation(manifest: BackupManifest): string {
  return `The database returns to ${manifest.createdAt}. Later changes are lost. Everyone must sign in again. Share links, invitations, shared list access and stored provider approvals are cleared. Check environment overrides first.`;
}

/**
 * The image reference of every service a generation enables, as `docker
 * compose config --images` lists them for its compose file. Throws when the
 * generation is not retained or Compose fails.
 */
export async function generationImages(infraDir: string, revisionId: string): Promise<string[]> {
  const composePath = coreServices.configurationGenerationComposeFile(infraDir, revisionId);
  const listed = await helperDocker([
    ...coreServices.stackComposeArgs({ infraDir, composePath }),
    "config",
    "--images",
  ]);
  return [
    ...new Set(
      listed
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
}

/** The references of `images` that are not on the host. */
async function absentImages(images: readonly string[]): Promise<string[]> {
  const absent: string[] = [];
  for (const reference of images) {
    try {
      await helperDocker(["image", "inspect", "--format", "{{.Id}}", reference]);
    } catch {
      absent.push(reference);
    }
  }
  return absent;
}

function generationRetained(infraDir: string, revisionId: string): boolean {
  try {
    coreServices.configurationGenerationComposeFile(infraDir, revisionId);
    return true;
  } catch {
    return false;
  }
}

/** The bytes of the database dump the restore reads. */
function dumpBytes(manifest: BackupManifest): number {
  return manifest.components
    .filter((component) => component.kind === "database" && component.service === POSTGIS)
    .reduce((total, component) => total + component.sizeBytes, 0);
}

/**
 * Why the update cannot be reverted, or null when it can. With `restored`
 * (the restore was done by an earlier attempt) only the original generation
 * and its images are checked. The Docker filesystem's free space, less three
 * times the database dump, must not be critical; a status that is unavailable
 * refuses, one that does not measure `docker` skips the rule.
 */
export function revertRefusal(input: {
  infraDir: string;
  update: ReleaseUpdateRecord;
  missingImages: readonly string[];
  storage: StorageStatus | Unavailable;
  now: Date;
  restored?: boolean;
}): { code: RevertRefusal; message: string } | null {
  const { infraDir, update } = input;
  const originalRevisionId = update.from.revisionId;
  if (!input.restored) {
    const backupId = update.backupId;
    if (backupId === null)
      return {
        code: "no_backup",
        message: "The update has no pre-update backup to revert to. Run openmapx update finish.",
      };
    const rootDir = dirname(dirname(infraDir));
    let manifest: BackupManifest;
    try {
      assertValidBackupName(backupId);
      manifest = readBackupManifest(join(resolveBackupDir(rootDir, backupId), "manifest.json"));
    } catch {
      return {
        code: "backup_missing",
        message: `The backup ${backupId} is missing or cannot be read`,
      };
    }
    const { expiresAt } = manifest;
    if (
      Date.parse(expiresAt) <= input.now.getTime() &&
      coreServices.requiredRevertBackup(infraDir) !== backupId
    )
      return {
        code: "backup_expired",
        message: `The backup ${backupId} expired at ${expiresAt}`,
      };
    if (manifest.release?.manifestDigest !== update.from.manifestDigest.slice("sha256:".length))
      return {
        code: "backup_release",
        message: `The backup ${backupId} was not taken of release ${update.from.releaseId}`,
      };
    if (manifest.labels[GENERATION_LABEL] !== originalRevisionId)
      return {
        code: "backup_generation",
        message: `The backup ${backupId} was not taken of the update's original configuration generation`,
      };
    const baseline = providerBaselineRefusal(manifest.databaseMigration?.when);
    if (baseline) return { code: "provider_baseline", message: baseline.message };
    if (!generationRetained(infraDir, originalRevisionId)) return pruned(originalRevisionId);
    if (input.missingImages.length > 0) return missing(input.missingImages);
    if ("unavailable" in input.storage)
      return {
        code: "storage_low",
        message: `Free space could not be measured (${input.storage.unavailable})`,
      };
    const docker = filesystemFor(input.storage, "docker");
    if (docker) {
      const freeBytes = Math.max(0, docker.freeBytes - DUMP_FACTOR * dumpBytes(manifest));
      if (storageLevel({ ...docker, freeBytes }) === "critical")
        return {
          code: "storage_low",
          message: `The Docker filesystem would be critically full while the backup ${backupId} is restored: ${docker.freeBytes} bytes free, the database dump takes up to ${DUMP_FACTOR * dumpBytes(manifest)}`,
        };
    }
    return null;
  }
  if (!generationRetained(infraDir, originalRevisionId)) return pruned(originalRevisionId);
  if (input.missingImages.length > 0) return missing(input.missingImages);
  return null;
}

function pruned(revisionId: string): { code: RevertRefusal; message: string } {
  return {
    code: "generation_pruned",
    message: `The original configuration generation ${revisionId} is no longer retained`,
  };
}

function missing(images: readonly string[]): { code: RevertRefusal; message: string } {
  return {
    code: "images_missing",
    message: `These images of the original configuration generation are not on the host: ${images.join(", ")}`,
  };
}

/** The instance's storage as the helper sees it, measuring `docker` when Docker's driver allows. */
export async function measureHelperStorage(infraDir: string): Promise<StorageStatus | Unavailable> {
  let driver: string | null = null;
  try {
    driver = (await helperDocker(["info", "--format", "{{.Driver}}"])).trim() || null;
  } catch {
    driver = null;
  }
  try {
    return await measureStorage(instanceStorageRoots(infraDir, driver));
  } catch {
    return { unavailable: "measurement_failed" };
  }
}

/** The services of the stack with a running container. */
async function runningServiceIds(): Promise<Set<string>> {
  const ids = (
    await helperDocker([
      "container",
      "ls",
      "--no-trunc",
      "--quiet",
      "--filter",
      `label=com.docker.compose.project=${coreServices.STACK_PROJECT}`,
      "--filter",
      "status=running",
    ])
  )
    .split(/\s+/)
    .filter(Boolean);
  if (ids.some((id) => !/^[a-f0-9]{64}$/.test(id))) throw Error("Unreadable container list");
  const running = new Set<string>();
  for (const line of await inspectListedContainers(ids, LABELS_FORMAT)) {
    const labels = (JSON.parse(line) as { labels?: Record<string, unknown> | null }).labels ?? {};
    const serviceId = labels["com.docker.compose.service"];
    if (typeof serviceId === "string" && labels["com.docker.compose.oneoff"] !== "True")
      running.add(serviceId);
  }
  return running;
}

/**
 * The services outside the release that the update replaced and that still
 * need the original generation: one it defines whose container it did not
 * create, or one it does not define that still has a container. Reads the
 * stack's containers even when the update replaced none.
 */
async function pendingEngines(
  infraDir: string,
  revisionId: string,
  services: readonly { id: string; phase: string }[],
): Promise<string[]> {
  const containers = await stackContainers(infraDir);
  const pinned = new Set(PINNED);
  const replaced = [
    ...new Set(
      services
        .filter((service) => !pinned.has(service.id) && REPLACED_PHASES.has(service.phase))
        .map((service) => service.id),
    ),
  ];
  if (replaced.length === 0) return [];
  const original = new Set(coreServices.readAppliedComposeServiceIds(infraDir, revisionId));
  return replaced.filter((id) => {
    const own = containers.filter((container) => container.serviceId === id);
    return original.has(id)
      ? !(own.length === 1 && own[0]?.revisionId === revisionId)
      : own.length > 0;
  });
}

/** The release-pinned services the original generation enables whose container it did not create from its own image. */
async function pendingReleaseServices(infraDir: string, revisionId: string): Promise<string[]> {
  const original = new Set(coreServices.readAppliedComposeServiceIds(infraDir, revisionId));
  const images = coreServices.readGenerationImageIds(infraDir, revisionId);
  const containers = await stackContainers(infraDir);
  return PINNED.filter((id) => original.has(id)).filter((id) => {
    const own = containers.filter((container) => container.serviceId === id);
    const container = own.length === 1 ? own[0] : undefined;
    return !(
      container?.revisionId === revisionId &&
      (images[id] === undefined || container.imageId === images[id])
    );
  });
}

function observe(run: AttemptRun, serviceIds: readonly string[]): void {
  run.observed = [...new Set([...run.observed, ...serviceIds])];
}

/**
 * Runs the revert from `fromStep`, each step checking first whether it is
 * done, after stopping the update's own migration container. Every effect
 * is a restoring one, permitted while the attempt's lease covers the
 * services; a cancel stops it between steps. A failed step ends `unknown`
 * naming the phase it failed in; a migration container that refuses or
 * cannot be proved stopped ends it `unknown` before any step.
 */
export async function continueRevert(
  run: AttemptRun,
  fromStep: coreServices.RevertStep,
): Promise<ReleaseOutcome> {
  const { infraDir, update, lease, progress, clock } = run;
  const originalRevisionId = update.from.revisionId;
  run.restoreOnFailure = false;
  try {
    requireRecoveryGeneration(infraDir, update);
    await stopUpdateMigration({ infraDir, update, lease });
  } catch (error) {
    return endAttempt(run, "unknown", messageOf(error));
  }
  let phase = "reverting";
  const enter = (next: string) => {
    if (run.signal.aborted) throw Error("The revert was stopped");
    phase = next;
    progress.record({ phase });
  };
  try {
    if (fromStep <= 1) {
      enter("reverting");
      const current = coreServices.currentConfigurationGeneration(infraDir);
      lease.restoring();
      await coreServices.makeGenerationCurrent(infraDir, originalRevisionId, {
        expectedCurrentRevisionId: current,
        env: readInfraEnv(run.rootDir),
      });
    }
    if (fromStep <= 2) {
      enter("revert-engines");
      const engines = await pendingEngines(infraDir, originalRevisionId, progress.current.services);
      observe(run, engines);
      const recreated = await rollbackServices({
        infraDir,
        fromRevisionId: originalRevisionId,
        serviceIds: engines,
        lease,
        progress,
        signal: run.signal,
        clock,
        phase: null,
      });
      if (!recreated) throw Error("a service could not be recreated from the original generation");
    }
    if (fromStep <= 3) {
      const backupId = update.backupId;
      if (backupId === null) throw Error("The update has no pre-update backup");
      enter("revert-restore");
      // The restore stops and restores the database's container by its service.
      await stackContainers(infraDir);
      lease.restoring();
      await coreServices.withBackupStoreLock(infraDir, () =>
        restoreBackup(infraDir, {
          backupId,
          hostRevertUpdateId: update.updateId,
          ...(fromStep > 1 ? { resumingRevert: true } : {}),
          serviceIds: [POSTGIS],
          stopRunning: true,
          leaveStopped: true,
        }),
      );
      progress.record({ phase: "revert-restored" });
    }
    if (fromStep <= 4) {
      enter("revert-release-services");
      const pending = await pendingReleaseServices(infraDir, originalRevisionId);
      const recreated = await rollbackServices({
        infraDir,
        fromRevisionId: originalRevisionId,
        serviceIds: pending,
        lease,
        progress,
        signal: run.signal,
        clock,
        phase: null,
      });
      if (!recreated) throw Error("a service could not be recreated from the original generation");
    }
    const enabled = coreServices.readAppliedComposeServiceIds(infraDir, originalRevisionId);
    // A service started before an interrupted soak may have stopped again.
    enter("revert-start");
    await stackContainers(infraDir);
    const running = await runningServiceIds();
    const stopped = enabled.filter((id) => !running.has(id));
    if (stopped.length > 0) {
      lease.restoring();
      for (const id of stopped) progress.recordService(id, "revert_started");
      await helperDocker([
        ...coreServices.stackComposeArgs({
          infraDir,
          composePath: coreServices.configurationGenerationComposeFile(
            infraDir,
            originalRevisionId,
          ),
        }),
        "up",
        "-d",
        "--no-deps",
        "--pull",
        "never",
        ...stopped,
      ]);
    }
    if (run.signal.aborted) throw Error("The revert was stopped");
    phase = "soaking";
    const original = new Set(enabled);
    const restored = progress.current.services
      .filter((service) => service.phase === "rolled_back" || service.phase === "revert_started")
      .map((service) => service.id);
    const soaked = [...new Set([...PINNED, ...restored])].filter((id) => original.has(id));
    observe(run, soaked);
    const verified = await observeVerified(soaked, clock);
    const soak = await soakServices({
      infraDir,
      serviceIds: soaked,
      ...verified,
      beforePoll: () => lease.restoring(),
      progress,
      signal: run.signal,
      clock,
    });
    if (soak.failed !== null) {
      progress.record({ failedService: soak.failed });
      throw Error(soak.message ?? `${soak.failed} failed`);
    }
  } catch (error) {
    return endAttempt(
      run,
      "unknown",
      messageOf(`The revert failed at ${phase}: ${messageOf(error)}`),
    );
  }
  return endAttempt(run, "reverted", null);
}

export async function runRevertMode(input: {
  rootDir: string;
  attempt: ReleaseAttemptRecord;
  update: ReleaseUpdateRecord;
  signal: AbortSignal;
  fromStep?: coreServices.RevertStep;
  clock?: HelperClock;
}): Promise<ReleaseOutcome> {
  const { update } = input;
  if (input.attempt.mode !== "revert") throw Error("Not a revert attempt");
  const clock = input.clock ?? systemClock;
  const kept = keptRevertPhase(join(input.rootDir, "infra", "docker"), update.updateId);
  const { run, earlier, unreadable } = await beginAttempt({
    ...input,
    clock,
    phase: kept.phase,
    seed: true,
  });
  if (unreadable) return endAttempt(run, "unknown", "The update's progress is unreadable");
  if (kept.unreadable()) return endAttempt(run, "unknown", UNREADABLE_ATTEMPTS);
  let fromStep: coreServices.RevertStep;
  try {
    fromStep =
      input.fromStep ?? coreServices.earlierRevertStep(run.infraDir, update.updateId, earlier);
  } catch (error) {
    return endAttempt(run, "unknown", messageOf(error));
  }
  const refused = await revertPreflight(run, fromStep);
  if (refused !== null) return refused;
  return continueRevert(run, fromStep);
}

/**
 * The checks before a revert's first effect, for a revert and for a
 * `resolve` of one: the original generation's images on the host, the
 * storage the helper measures itself, every refusal, the stack's containers
 * (none another installation created), then the lease. From
 * step 4 the restore is done, so only the original generation and its images
 * still apply. Ends the attempt and returns its outcome when the revert may
 * not continue; null when it may.
 */
export async function revertPreflight(
  run: AttemptRun,
  fromStep: coreServices.RevertStep,
): Promise<ReleaseOutcome | null> {
  const { infraDir, update } = run;
  const originalRevisionId = update.from.revisionId;
  let refusal: ReturnType<typeof revertRefusal>;
  let storage: StorageStatus | Unavailable;
  try {
    const images = generationRetained(infraDir, originalRevisionId)
      ? await generationImages(infraDir, originalRevisionId)
      : [];
    storage = await measureHelperStorage(infraDir);
    refusal = revertRefusal({
      infraDir,
      update,
      missingImages: await absentImages(images),
      storage,
      now: new Date(run.clock.now()),
      restored: fromStep >= 4,
    });
  } catch (error) {
    return endAttempt(run, "unknown", messageOf(error));
  }
  if (refusal !== null)
    return endAttempt(
      run,
      "unknown",
      messageOf(`The revert was refused (${refusal.code}): ${refusal.message}`),
    );
  if (fromStep <= 3 && !("unavailable" in storage) && !filesystemFor(storage, "docker"))
    run.progress.record({ message: NOT_MEASURED });
  try {
    // Whichever step it resumes at, no effect precedes this reading.
    await stackContainers(infraDir);
    // Every revert effect, the pointer moving back included, is a restoring one.
    run.lease.restoring();
    run.signal.throwIfAborted();
  } catch (error) {
    return endAttempt(run, "unknown", messageOf(error));
  }
  return null;
}
