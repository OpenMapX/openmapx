/** `release.status`: the newest release update, or a named one, read from the update files. */
import {
  type ControlInstallation,
  leaseStoreDirectory,
  openLeaseStore,
} from "@openmapx/core/build-artifacts";
import {
  type OpsOperation,
  type OpsResultFor,
  type ReleaseAttemptRecord,
  type ReleaseMaintenance,
  type ReleaseProgress,
  type ReleaseRootHold,
  type ReleaseUpdateRecord,
  reportedReleaseProgress,
  reportedReleaseUpdate,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import {
  currentEngineHolds,
  environmentChanged,
  revertEnvironmentChanged,
} from "../../../packages/cli/src/lib/release-inspection";
import { releaseRootHeld } from "./host-release-admission";
import { readMaintenance } from "./maintenance";
import { runningReleaseHelperAttempts, type Source } from "./maintenance-source";
import { releaseRootHolds, releaseRootNotes } from "./release-root-notes";
import { OpsExecutionFailure, type OpsRuntime } from "./runtime";

type Hardlinks = ReleaseMaintenance["hardlinks"];

export interface ReleaseStatusDeps {
  infraDir: string;
  /** The attempt ids that release helper containers counting as running name in their label. */
  runningHelperAttempts(signal: AbortSignal): Promise<string[]>;
  /** Whether release admission is currently blocking backup operations. */
  releaseLeaseHeld(): boolean;
  /** A host command executes in its own launcher, without a labelled helper. */
  hostLease(
    id: string,
  ):
    | { ownerKind: string; owner: { executor: string; principal: string; deadlineAt: number } }
    | undefined;
  launcherRunning(id: string): Promise<boolean | undefined>;
  /** The data-link result of a maintenance's release, or undefined when its record cannot be read. */
  maintenanceHardlinks?(maintenanceId: string): Hardlinks | undefined;
  /** The finish and revert roots of the update held because something they need cannot be read. */
  rootHolds?(updateId: string): ReleaseRootHold[];
}

const hostKinds: Record<ReleaseAttemptRecord["mode"], readonly string[]> = {
  apply: ["release.apply"],
  finish: ["release.finish"],
  revert: ["release.revert"],
  resolve: ["release.finish", "release.revert"],
};

/** Only the last attempt's own lease can establish that the launcher still
 * holds the services. Its state is informational and never relaxes admission. */
async function hostAttemptState(
  deps: ReleaseStatusDeps,
  updateId: string,
): Promise<OpsResultFor<"release.status">["hostAttempt"]> {
  const attempt = services.newestReleaseAttempt(deps.infraDir, updateId);
  if (attempt?.launchedBy !== "host-cli") return;
  const held = () => {
    const lease = deps.hostLease(attempt.leaseId);
    return (
      lease &&
      lease.owner.executor === "host-cli" &&
      lease.owner.principal === "host-cli" &&
      hostKinds[attempt.mode].includes(lease.ownerKind) &&
      lease.owner.deadlineAt === Date.parse(attempt.deadlineAt)
    );
  };
  if (!held()) return;
  if (!attempt.launcherContainerId) return "unverified";
  const running = await deps.launcherRunning(attempt.launcherContainerId);
  // A normal exit can drop its lease during the Docker round trip.
  if (!held()) return;
  return running === undefined ? "unverified" : running ? "running" : "stopped";
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * The update and its parsed progress, whether it is the open update, and the
 * data-link result of the maintenance that started it. An update record,
 * attempt or progress that cannot be read, or a Docker that cannot tell
 * whether a helper runs, fails as needing recovery: a caller that fences on
 * an open update then refuses instead of proceeding.
 */
export async function releaseStatus(
  deps: ReleaseStatusDeps,
  operation: Extract<OpsOperation, { kind: "release.status" }>,
  signal: AbortSignal,
): Promise<OpsResultFor<"release.status">> {
  let update: ReleaseUpdateRecord | null;
  let progress: ReleaseProgress | null;
  let open: boolean;
  let revertRequired: boolean;
  let leaseHeld: boolean;
  let hostAttempt: OpsResultFor<"release.status">["hostAttempt"];
  try {
    const running = await deps.runningHelperAttempts(signal);

    if (operation.updateId === undefined) {
      update = services.listReleaseUpdates(deps.infraDir)[0] ?? null;
    } else {
      try {
        update = services.readReleaseUpdate(deps.infraDir, operation.updateId);
      } catch (error) {
        if (!isMissing(error)) throw error;
        update = null;
      }
    }
    // A previous launcher can finish and another update can start during
    // Docker inspection. Never return the old, closed record for a newer
    // open update. A named lookup still describes only the requested one.
    const readOpen = () =>
      services.openReleaseUpdate(deps.infraDir, {
        helperRunning: (updateId) =>
          services.releaseHelperRunning(deps.infraDir, updateId, running),
      });
    hostAttempt = update ? await hostAttemptState(deps, update.updateId) : undefined;
    let openUpdate = readOpen();
    if (
      operation.updateId === undefined &&
      openUpdate &&
      openUpdate.update.updateId !== update?.updateId
    ) {
      update = openUpdate.update;
      hostAttempt = await hostAttemptState(deps, update.updateId);
      openUpdate = readOpen();
      if (openUpdate && openUpdate.update.updateId !== update.updateId)
        throw new Error("The open update changed during inspection");
    }
    // A preparing apply has a lease but no record to finish or revert yet.
    // Never attribute that lease to an earlier update or change its open flag.
    leaseHeld = operation.updateId === undefined && deps.releaseLeaseHeld();
    if (update === null)
      return {
        update: null,
        progress: null,
        open: false,
        ...(leaseHeld ? { releaseLeaseHeld: true as const } : {}),
        ...currentEngineHolds(deps.infraDir),
        ...environmentChanged(deps.infraDir),
      };
    progress = services.readReleaseProgress(deps.infraDir, update.updateId);
    open = openUpdate?.update.updateId === update.updateId;
    revertRequired =
      open && services.releaseRevertRequired(deps.infraDir, update.updateId, progress);
  } catch {
    signal.throwIfAborted();
    throw new OpsExecutionFailure("recovery_required", {});
  }
  const hardlinks =
    update.maintenanceId === null ? undefined : deps.maintenanceHardlinks?.(update.maintenanceId);
  const heldRoots = deps.rootHolds?.(update.updateId) ?? [];
  return {
    update: reportedReleaseUpdate(update),
    progress: progress === null ? null : reportedReleaseProgress(progress),
    open,
    ...(leaseHeld ? { releaseLeaseHeld: true as const } : {}),
    ...(hostAttempt ? { hostAttempt } : {}),
    ...(revertRequired ? { revertRequired } : {}),
    ...(hardlinks === undefined ? {} : { hardlinks }),
    ...(heldRoots.length ? { heldRoots } : {}),
    ...currentEngineHolds(deps.infraDir),
    ...environmentChanged(deps.infraDir),
    ...(open ? revertEnvironmentChanged(deps.infraDir, update.from.revisionId) : {}),
  };
}

/** The data-link result of the maintenance's release; undefined when its record cannot be read. */
function maintenanceHardlinks(
  installation: ControlInstallation,
  maintenanceId: string,
): Hardlinks | undefined {
  try {
    return readMaintenance(installation, maintenanceId).record.release?.hardlinks ?? null;
  } catch {
    return undefined;
  }
}

/** The update's held roots; none when the notes cannot be listed. */
function rootHolds(installation: ControlInstallation, updateId: string): ReleaseRootHold[] {
  try {
    return releaseRootHolds(releaseRootNotes(installation).list(), updateId);
  } catch {
    return [];
  }
}

export function installReleaseStatusRuntime(
  runtime: OpsRuntime,
  options: {
    infraDir: string;
    execFile: Source["execFile"];
    installation?: ControlInstallation;
  },
): void {
  const { installation } = options;
  const leases = () =>
    openLeaseStore({
      directory: leaseStoreDirectory(options.infraDir),
      purpose: "release-status",
    });
  const deps: ReleaseStatusDeps = {
    infraDir: options.infraDir,
    hostLease: (id) => leases().get(id),
    releaseLeaseHeld: () => releaseRootHeld(leases()),
    launcherRunning: services.dockerContainerRunning,
    runningHelperAttempts: (signal) => runningReleaseHelperAttempts(options.execFile, signal),
    ...(installation
      ? {
          maintenanceHardlinks: (id: string) => maintenanceHardlinks(installation, id),
          rootHolds: (id: string) => rootHolds(installation, id),
        }
      : {}),
  };
  runtime["release.status"] = (operation, context) =>
    releaseStatus(deps, operation, context.signal);
}
