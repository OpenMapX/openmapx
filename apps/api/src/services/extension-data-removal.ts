import type { OpsResultFor } from "@openmapx/core/ops";
import { dockerComposePs } from "../utils/docker-compose";
import { executeAdminJobOperation } from "./admin-job-ops";
import { ExtensionPreflightError } from "./extension-errors";
import type { JobContext } from "./job-runner";

/**
 * The typed operations that provision and remove what an extension's services
 * keep outside their containers: database roles, volumes and networks. The
 * operations agent finds each from its own records and Docker labels; these
 * wrappers turn the refusals it reports into messages the admin reads.
 */

export type OpsStepOptions = { ctx: JobContext; operationKey: string; signal?: AbortSignal };

type RefusedRoles = OpsResultFor<"extensionDatabase.remove">["refused"];
type ProvisionedRoles = OpsResultFor<"extensionDatabase.provision">["roles"];

function refusalMessage(refused: RefusedRoles): string | null {
  const first = refused[0];
  if (!first) return null;
  switch (first.reason) {
    case "foreign-owner":
      return `Database role "${first.role}" belongs to another extension`;
    case "busy":
      return `Database role "${first.role}" is in use: another session, such as a running backup, held a lock on its data for two minutes. Nothing was removed from it; remove the data again once that has finished`;
    default:
      return `Database role "${first.role}" was refused`;
  }
}

function assertNoRefusedRoles(refused: RefusedRoles): void {
  const message = refusalMessage(refused);
  if (message) throw new ExtensionPreflightError(message);
}

/**
 * A provisioning run the agent refused part-way: a role was taken after it
 * was inspected. `provisioned` holds the roles the run finished before that,
 * so the caller's rollback can remove the ones it created.
 */
export class ExtensionDatabaseRefusedError extends ExtensionPreflightError {
  constructor(
    message: string,
    readonly provisioned: ProvisionedRoles,
  ) {
    super(message);
  }
}

/** Creates or updates the database roles the extension's installation approved. */
export async function provisionExtensionDatabase(
  extensionId: string,
  options: OpsStepOptions,
): Promise<Array<{ name: string; created: boolean; schemas: string[] }>> {
  const database = (await dockerComposePs({ signal: options.signal })).find(
    (entry) => entry.service === "postgis",
  );
  if (database?.state !== "running")
    throw new ExtensionPreflightError("The database service is not running");
  const result = await executeAdminJobOperation(
    options.ctx,
    { kind: "extensionDatabase.provision", extensionId },
    "extension.database.provision",
    { operationKey: options.operationKey },
  );
  const message = refusalMessage(result.refused);
  if (message) throw new ExtensionDatabaseRefusedError(message, result.roles);
  return result.roles;
}

/**
 * Drops the extension's database roles with their schemas: the named ones, or,
 * when `roles` is omitted, those the agent recorded. An empty list names none.
 */
export async function removeExtensionDatabase(
  request: { extensionId: string; roles?: string[] },
  options: OpsStepOptions,
): Promise<{ removedRoles: string[]; removedSchemas: string[] }> {
  if (request.roles?.length === 0) return { removedRoles: [], removedSchemas: [] };
  const result = await executeAdminJobOperation(
    options.ctx,
    {
      kind: "extensionDatabase.remove",
      extensionId: request.extensionId,
      ...(request.roles ? { roles: request.roles } : {}),
    },
    "extension.database.remove",
    { operationKey: options.operationKey },
  );
  assertNoRefusedRoles(result.refused);
  return { removedRoles: result.removedRoles, removedSchemas: result.removedSchemas };
}

/** Removes the extension's labelled volumes; refuses one still in use or one the platform owns. */
export async function removeExtensionVolumes(
  extensionId: string,
  options: OpsStepOptions,
): Promise<{ removed: string[] }> {
  const result = await executeAdminJobOperation(
    options.ctx,
    { kind: "extensionVolumes.remove", extensionId },
    "extension.volumes.remove",
    { operationKey: options.operationKey },
  );
  const inUse = result.inUse[0];
  if (inUse) throw new ExtensionPreflightError(`Volume ${inUse} is still in use`);
  const platformOwned = result.platformOwned[0];
  if (platformOwned)
    throw new ExtensionPreflightError(`Volume ${platformOwned} belongs to the platform`);
  return { removed: result.removed };
}

/** Removes the extension's labelled networks that no container uses, and reports the others. */
export async function removeExtensionNetworks(
  extensionId: string,
  options: OpsStepOptions,
): Promise<{ removed: string[]; inUse: string[] }> {
  const result = await executeAdminJobOperation(
    options.ctx,
    { kind: "extensionNetworks.remove", extensionId },
    "extension.networks.remove",
    { operationKey: options.operationKey },
  );
  return { removed: result.removed, inUse: result.inUse };
}
