import { services as coreServices } from "@openmapx/core/server";
import { readDesiredSelection } from "./desired-selection";

const { expandServiceSelection, SERVICE_SELECTION_ENV } = coreServices;

// Leading char must be alphanumeric: this rejects "." / ".." (path traversal
// when the name is joined into the backups directory) and leading-dash names
// (argument-injection-shaped when forwarded as a CLI argv element). Mirrors the
// slug guard used for other CLI arguments in admin-job-handlers.ts.
const BACKUP_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export interface ServiceSelectionSummary {
  source: "env" | "file" | "default";
  selectedRoots: string[];
  requestedIds: string[];
  effectiveIds: string[];
  warnings: string[];
  missingIds: string[];
  envVarName: string;
  envVarValue: string | null;
  selectionFilePath: string;
}

/** Where renders keep the operator's selection, relative to the checkout. */
const SELECTION_FILE_PATH = coreServices.serviceSelectionPath("infra/docker");

/**
 * The operator's selection, as the CLI's `services selected` reports it: the
 * host publishes the roots and their source separately from the generation.
 */
export async function getServiceSelectionSummary(
  registry: InstanceType<typeof coreServices.ServiceRegistry>,
): Promise<ServiceSelectionSummary> {
  const desired = await readDesiredSelection();
  const selection = expandServiceSelection(registry.list(), desired.roots, {
    allowMissingSelected: desired.source === "default",
  });
  return {
    source: desired.source,
    selectedRoots: desired.roots,
    requestedIds: selection.requestedIds,
    effectiveIds: selection.enabledIdsOrdered,
    warnings: selection.warnings,
    missingIds: selection.missingIds,
    envVarName: SERVICE_SELECTION_ENV,
    envVarValue: desired.source === "env" ? desired.roots.join(",") : null,
    selectionFilePath: SELECTION_FILE_PATH,
  };
}

export function assertValidBackupName(name: string): void {
  if (name.length > 128 || !BACKUP_NAME_RE.test(name)) {
    throw new Error(`Invalid backup name "${name}"`);
  }
}
