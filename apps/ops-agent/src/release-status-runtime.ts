/** `release.status`: the newest release update, or a named one, read from the update files. */
import type { ControlInstallation } from "@openmapx/core/build-artifacts";
import {
  type OpsOperation,
  type OpsResultFor,
  type ReleaseMaintenance,
  type ReleaseProgress,
  type ReleaseUpdateRecord,
  reportedReleaseProgress,
  reportedReleaseUpdate,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { readMaintenance } from "./maintenance";
import { runningReleaseHelperAttempts, type Source } from "./maintenance-source";
import { OpsExecutionFailure, type OpsRuntime } from "./runtime";

type Hardlinks = ReleaseMaintenance["hardlinks"];

export interface ReleaseStatusDeps {
  infraDir: string;
  /** The attempt ids that release helper containers counting as running name in their label. */
  runningHelperAttempts(signal: AbortSignal): Promise<string[]>;
  /** The data-link result of a maintenance's release, or undefined when its record cannot be read. */
  maintenanceHardlinks?(maintenanceId: string): Hardlinks | undefined;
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
  try {
    const running = await deps.runningHelperAttempts(signal);
    const openUpdate = services.openReleaseUpdate(deps.infraDir, {
      helperRunning: (updateId) => services.releaseHelperRunning(deps.infraDir, updateId, running),
    });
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
    if (update === null) return { update: null, progress: null, open: false };
    progress = services.readReleaseProgress(deps.infraDir, update.updateId);
    open = openUpdate?.update.updateId === update.updateId;
  } catch {
    signal.throwIfAborted();
    throw new OpsExecutionFailure("recovery_required", {});
  }
  const hardlinks =
    update.maintenanceId === null ? undefined : deps.maintenanceHardlinks?.(update.maintenanceId);
  return {
    update: reportedReleaseUpdate(update),
    progress: progress === null ? null : reportedReleaseProgress(progress),
    open,
    ...(hardlinks === undefined ? {} : { hardlinks }),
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

export function installReleaseStatusRuntime(
  runtime: OpsRuntime,
  options: {
    infraDir: string;
    execFile: Source["execFile"];
    installation?: ControlInstallation;
  },
): void {
  const { installation } = options;
  const deps: ReleaseStatusDeps = {
    infraDir: options.infraDir,
    runningHelperAttempts: (signal) => runningReleaseHelperAttempts(options.execFile, signal),
    ...(installation
      ? { maintenanceHardlinks: (id: string) => maintenanceHardlinks(installation, id) }
      : {}),
  };
  runtime["release.status"] = (operation, context) =>
    releaseStatus(deps, operation, context.signal);
}
