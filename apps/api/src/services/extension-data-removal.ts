import { randomUUID } from "node:crypto";
import type { OpsResultFor } from "@openmapx/core/ops";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import { db, sql } from "../db";
import * as schema from "../db/schema";
import {
  capabilityBinding,
  extensionSetting,
  installedExtension,
  integrationConfig,
  integrationSecret,
  serviceConfig,
  serviceSecret,
} from "../db/schema";
import { removeIntegrationData } from "../extension-migrations";
import { dockerComposePs } from "../utils/docker-compose";
import { executeAdminJobOperation } from "./admin-job-ops";
import { readCommunityServices } from "./community-service-inventory";
import { withExtensionChangeLock } from "./extension-change-lock";
import { ExtensionPreflightError } from "./extension-errors";
import { claimsOf, releaseNameClaims } from "./extension-name-claims";
import { deleteExtensionSettings } from "./extension-settings";
import type { JobContext } from "./job-runner";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";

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
      return `Database role "${first.role}" is in use: another session, such as a running backup, held a lock on its data for longer than the removal may wait. Nothing was removed from it; remove the data again once that has finished`;
    case "elsewhere":
      return `Database role "${first.role}" still owns objects in another database, such as the openmapx__previous database a restore kept. Nothing was removed from it; drop the kept previous database first, then remove the data again`;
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

/**
 * Docker's names of the volumes that carry the extension's label now, and
 * which of the `volumes` its services declare exist with another extension's
 * label. Changes nothing.
 */
export async function readExtensionVolumes(
  extensionId: string,
  options: { signal?: AbortSignal; volumes?: readonly string[] } = {},
): Promise<OpsResultFor<"extensionVolumes.inspect">> {
  return executeAndWait(
    createApiOpsClient(),
    {
      kind: "extensionVolumes.inspect",
      extensionId,
      ...(options.volumes && options.volumes.length > 0 ? { volumes: [...options.volumes] } : {}),
    },
    createDurableOpsKey("extension.volumes.inspect", randomUUID()),
    { signal: options.signal },
  );
}

/**
 * Removes the extension's labelled volumes, except those named in `keep`;
 * refuses one still in use or one the platform owns.
 */
export async function removeExtensionVolumes(
  extensionId: string,
  options: OpsStepOptions & { keep?: readonly string[] },
): Promise<{ removed: string[] }> {
  const result = await executeAdminJobOperation(
    options.ctx,
    {
      kind: "extensionVolumes.remove",
      extensionId,
      ...(options.keep ? { keep: [...options.keep] } : {}),
    },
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

/**
 * Removes everything an extension keeps outside its containers: its volumes,
 * database roles with their schemas, networks, integration schemas and
 * bookkeeping, the configuration rows it owns, its settings and, last, its
 * name claims. Irreversible, so it refuses while the extension is installed
 * or still has a published service repository: the caller uninstalls first.
 *
 * Each agent operation runs under a key of the job and the extension, so a
 * resumed job reuses what the first attempt did; every step is idempotent.
 * The claims are read before the first step and released in the final
 * transaction, so a run that stops part-way finds the same names again. A
 * refusal (a volume or network in use, a busy role) stops the run before the
 * rows, which stay until a later run completes.
 *
 * Every check that the extension is gone runs before anything irreversible:
 * no bookkeeping row, no published repository, no container of a service it
 * claims, and then the networks, which hold no data, go first and refuse
 * while a container is still attached. The roles follow, and their refusals
 * come before anything is dropped; the volumes come last, so a refusal of
 * theirs (a container outside the extension still mounting one) is the only
 * one that can follow an irreversible step. It runs under the extension change
 * lock, the caller's when it holds it, so an install of the same id cannot
 * interleave with it.
 */
export function removeExtensionData(
  ctx: JobContext,
  extensionId: string,
): Promise<{ removed: string[] }> {
  return withExtensionChangeLock(() => removeExtensionDataLocked(ctx, extensionId));
}

async function removeExtensionDataLocked(
  ctx: JobContext,
  extensionId: string,
): Promise<{ removed: string[] }> {
  const [installed] = await db
    .select({ id: installedExtension.id })
    .from(installedExtension)
    .where(eq(installedExtension.id, extensionId))
    .limit(1);
  if (installed)
    throw new ExtensionPreflightError(
      `Extension "${extensionId}" is installed; its data is removed by uninstalling it`,
    );
  // The repository record names its extension in every release, also for a
  // repository this release sets aside; a service entry does not always.
  const published = (await readCommunityServices({ signal: ctx.signal })).repositories
    .filter((repository) => repository.extensionId === extensionId)
    .map((repository) => repository.repository);
  if (published.length > 0)
    throw new ExtensionPreflightError(
      `Extension "${extensionId}" still has a published service repository (${[...new Set(published)].join(", ")}); remove the extension first`,
    );

  const claims = await claimsOf(extensionId);
  const claimedServices = new Set(
    claims.filter((claim) => claim.kind === "service").map((claim) => claim.name),
  );
  if (claimedServices.size > 0) {
    const remaining = (await dockerComposePs({ signal: ctx.signal })).find((entry) =>
      claimedServices.has(entry.service),
    );
    if (remaining)
      throw new ExtensionPreflightError(
        `Service "${remaining.service}" of extension "${extensionId}" still has a container; remove the extension first`,
      );
  }
  const step = (verb: string): OpsStepOptions => ({
    ctx,
    operationKey: createDurableOpsKey(`extension.data.${verb}`, `${ctx.jobId}:${extensionId}`),
    signal: ctx.signal,
  });
  const removed: string[] = [];

  const networks = await removeExtensionNetworks(extensionId, step("networks"));
  const busyNetwork = networks.inUse[0];
  if (busyNetwork)
    throw new ExtensionPreflightError(
      `Network ${busyNetwork} is still in use; stop the containers attached to it and remove the data again`,
    );
  removed.push(...networks.removed.map((name) => `network ${name}`));

  // The roles before the volumes: the agent refuses a busy role, or one that
  // still owns objects in another database, before it drops that role, so such
  // a refusal arrives while every volume is still there. With several roles an
  // earlier one may already be gone; its claim stays, and a later removal
  // finds it absent and finishes.
  const roles = claims.filter((claim) => claim.kind === "database-role").map((c) => c.name);
  if (roles.length > 0) {
    const database = await removeExtensionDatabase({ extensionId, roles }, step("database"));
    removed.push(
      ...database.removedRoles.map((name) => `database role ${name}`),
      ...database.removedSchemas.map((name) => `database schema ${name}`),
    );
  }

  const volumes = await removeExtensionVolumes(extensionId, step("volumes"));
  removed.push(...volumes.removed.map((name) => `volume ${name}`));

  const integrations = claims.filter((claim) => claim.kind === "integration").map((c) => c.name);
  // One postgres.js transaction holds the schema drops and the row deletes,
  // so they commit together; Drizzle runs over the same transaction.
  const finished = await sql.begin(async (client) =>
    purgeExtensionRows(extensionDataDatabase(client), client, extensionId, integrations),
  );

  for (const afterCommit of finished.afterCommit) await afterCommit();
  removed.push(...integrations.map((id) => `integration data ${id}`));
  if (finished.storedRows > 0) removed.push("settings and stored configuration");
  return { removed };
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

/** Drizzle inventory writes and the extension schema drops share the same transaction. */
export function extensionDataDatabase(client: Pick<Sql, "unsafe">) {
  // A postgres.js transaction answers the queries Drizzle sends like the
  // pool does. Drizzle also sets its type parsers on the client's options,
  // which the transaction shares with the pool but does not expose.
  return drizzle(Object.assign(client, { options: sql.options }) as unknown as Sql, {
    schema,
  });
}
export async function purgeExtensionRows(
  tx: ReturnType<typeof extensionDataDatabase>,
  client: Pick<Sql, "unsafe">,
  extensionId: string,
  integrations: string[],
) {
  const afterCommit: Array<() => Promise<void>> = [];
  for (const integrationId of integrations) {
    const result = await removeIntegrationData(client, integrationId);
    afterCommit.push(result.afterCommit);
  }
  // Counted so the summary names only what there was: a removal that finds
  // nothing left, as a resumed or repeated one does, says so.
  let storedRows = 0;
  for (const table of [
    serviceConfig,
    serviceSecret,
    integrationConfig,
    integrationSecret,
    capabilityBinding,
  ])
    storedRows += (
      await tx
        .delete(table)
        .where(eq(table.ownerExtensionId, extensionId))
        .returning({ owner: table.ownerExtensionId })
    ).length;
  storedRows += (
    await tx
      .select({ key: extensionSetting.key })
      .from(extensionSetting)
      .where(eq(extensionSetting.extensionId, extensionId))
      .limit(1)
  ).length;
  await deleteExtensionSettings(tx, extensionId);
  await releaseNameClaims(tx, extensionId);
  return { afterCommit, storedRows };
}
