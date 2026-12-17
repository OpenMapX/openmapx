import { type ControlInstallation, readPrivateRecord } from "@openmapx/core/build-artifacts";
import { isReleaseMaintenance } from "@openmapx/core/ops";
import {
  maintenanceFileName as fileName,
  type MaintenanceFile,
  MAINTENANCE_NAMESPACE as NAMESPACE,
  parseMaintenanceFile,
} from "../../../packages/core/src/build-artifacts/maintenance-file";
import { installationState } from "../../../packages/core/src/build-artifacts/private-records";
export function readMaintenance(
  installation: ControlInstallation,
  maintenanceId: string,
): MaintenanceFile {
  return parseMaintenanceFile(
    readPrivateRecord(installationState(installation), NAMESPACE, fileName(maintenanceId)),
    maintenanceId,
  );
}

export function pendingHandoffs(installation: ControlInstallation): ReadonlySet<string> {
  return new Set(
    listMaintenance(installation)
      .filter(
        ({ record }) =>
          record.state === "applying" &&
          isReleaseMaintenance(record) &&
          record.steps[0]?.state === "attempted",
      )
      .map((file) => file.record.maintenanceId),
  );
}

function recordNames(installation: ControlInstallation): string[] {
  const state = installationState(installation);
  let directory: ReturnType<typeof state.privateRoot.directory>;
  try {
    directory = state.privateRoot.directory(NAMESPACE, false, true);
  } catch (error) {
    // No maintenance was ever admitted.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    return directory.list().filter((name) => /^[0-9a-f-]{36}\.json$/.test(name));
  } finally {
    directory.close();
  }
}

function listMaintenance(installation: ControlInstallation): MaintenanceFile[] {
  return recordNames(installation).map((name) => readMaintenance(installation, name.slice(0, -5)));
}
