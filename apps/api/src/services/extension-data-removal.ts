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

type RefusedRoles = OpsResultFor<"extensionDatabase.provision">["refused"];

function assertNoRefusedRoles(refused: RefusedRoles): void {
  const first = refused[0];
  if (!first) return;
  throw new ExtensionPreflightError(
    first.reason === "foreign-owner"
      ? `Database role "${first.role}" belongs to another extension`
      : `Database role "${first.role}" was refused`,
  );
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
  assertNoRefusedRoles(result.refused);
  return result.roles;
}

/** Drops the extension's database roles with their schemas: the named ones, or those the agent recorded. */
export async function removeExtensionDatabase(
  request: { extensionId: string; roles?: string[] },
  options: OpsStepOptions,
): Promise<{ removedRoles: string[]; removedSchemas: string[] }> {
  const result = await executeAdminJobOperation(
    options.ctx,
    {
      kind: "extensionDatabase.remove",
      extensionId: request.extensionId,
      ...(request.roles?.length ? { roles: request.roles } : {}),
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
