import { randomUUID } from "node:crypto";
import type { OpsOperation, OpsResultFor } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import {
  installedExtension,
  installedExtensionComponent,
  installedIntegration,
} from "../db/schema";
import { processLogger } from "../process-logger";
import { JobObservationPending } from "./admin-job-failure";
import { executeAdminJobOperation } from "./admin-job-ops";
import { readProjection } from "./admin-job-projection";
import type { JobContext } from "./job-runner";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";

/**
 * Installed integrations, as the operations agent holds them.
 *
 * The agent owns the integration store, which the API mounts read-only at
 * `custom_integrations`: it fetches and validates integration
 * archives, swaps an integration's files in, keeps the previous copy until a
 * change is settled and records the SHA-256 of every file it installed. The
 * API decides what to install and records it; nothing here writes the host
 * filesystem. What the API loads comes from the agent's records, which it
 * mounts read-only, so loading needs no running agent.
 */

export type IntegrationSource = Extract<
  OpsOperation,
  { kind: "catalogIntegration.publish" }
>["source"];
export type InstalledIntegrationsSnapshot = OpsResultFor<"installedIntegrations.inspect">;
export type AgentInstalledIntegration = InstalledIntegrationsSnapshot["integrations"][number];

interface OperationOptions {
  ctx: JobContext;
  operationKey: string;
  signal?: AbortSignal;
}

/**
 * Fetch and validate an integration archive without installing it. Without a
 * job (an install review), the request is the caller's own.
 */
export function inspectIntegration(
  source: IntegrationSource,
  options: Omit<OperationOptions, "ctx"> & { ctx?: JobContext },
): Promise<OpsResultFor<"catalogIntegration.inspect">> {
  if (!options.ctx)
    return executeAndWait(
      createApiOpsClient(),
      { kind: "catalogIntegration.inspect", source },
      options.operationKey,
      { signal: options.signal },
    );
  return executeAdminJobOperation(
    options.ctx,
    { kind: "catalogIntegration.inspect", source },
    "extension.catalog.inspect",
    { operationKey: options.operationKey },
  );
}

/**
 * Install an integration archive; the agent keeps the previous copy until the
 * transaction is settled. The result is returned as the agent gave it: the
 * caller records the transaction before it checks the reported id, so a
 * mismatching answer can still be rolled back.
 */
export function publishIntegration(
  request: { integrationId: string; source: IntegrationSource; extensionId?: string },
  options: OperationOptions,
): Promise<OpsResultFor<"catalogIntegration.publish">> {
  return executeAdminJobOperation(
    options.ctx,
    { kind: "catalogIntegration.publish", ...request },
    "extension.catalog.publish",
    { operationKey: options.operationKey },
  );
}

export async function settleIntegration(
  request: { integrationId: string; transactionId: string; outcome: "commit" | "rollback" },
  options: OperationOptions,
): Promise<OpsResultFor<"catalogIntegration.settle">> {
  const result = await executeAdminJobOperation(
    options.ctx,
    { kind: "catalogIntegration.settle", ...request },
    "extension.catalog.settle",
    { operationKey: options.operationKey },
  );
  if (result.integrationId !== request.integrationId || result.outcome !== request.outcome) {
    throw new Error("The operations agent settled a different integration change");
  }
  return result;
}

export async function removeIntegration(
  request: { integrationId: string; extensionId?: string },
  options: OperationOptions,
): Promise<OpsResultFor<"catalogIntegration.remove">> {
  const result = await executeAdminJobOperation(
    options.ctx,
    { kind: "catalogIntegration.remove", ...request },
    "extension.catalog.remove",
    { operationKey: options.operationKey },
  );
  if (result.integrationId !== request.integrationId) {
    throw new Error("The operations agent removed a different integration");
  }
  return result;
}

/** Every integration the agent records, with its file digests, and the directories it does not. */
export function readInstalledIntegrations(
  options: { signal?: AbortSignal } = {},
): Promise<InstalledIntegrationsSnapshot> {
  return executeAndWait(
    createApiOpsClient(),
    { kind: "installedIntegrations.inspect" },
    createDurableOpsKey("integrations.installed.inspect", randomUUID()),
    { signal: options.signal },
  );
}

// ---------------------------------------------------------------------------
// What the integration host loads
// ---------------------------------------------------------------------------

/** An installed integration the agent recorded intact, with the digest of every file it installed. */
export interface LoadableIntegration {
  integrationId: string;
  extensionId: string | null;
  files: Array<{ path: string; sha256: string }>;
}

/** The deployed API has a fixed read-only mount for the records. */
export const DEPLOYED_INTEGRATION_RECORDS_DIR = "/var/lib/openmapx/integration-records";

/**
 * Set to `1` in an API run from a trusted checkout outside production to load
 * every installed integration directory as it is, without the agent's
 * records. A deployed API refuses it.
 */
export const TRUST_CHECKOUT_INTEGRATIONS_ENV = "OPENMAPX_TRUST_CHECKOUT_INTEGRATIONS";

/**
 * Where the integration host takes installed integrations from: the agent's
 * records in `directory`, against which every file is verified, or, for an
 * explicitly trusted checkout, the directory as it is.
 */
export type InstalledIntegrationTrust =
  | { kind: "records"; directory: string }
  | { kind: "development"; infraDir: string }
  | { kind: "checkout" };

/**
 * A deployed API (`NODE_ENV=production`) always verifies against the records
 * mounted at the fixed path, whether or not an agent is configured. Outside
 * production the checkout's own records are used, unless the checkout is
 * trusted explicitly.
 */
export function installedIntegrationTrust(
  env: NodeJS.ProcessEnv,
  checkoutInfraDir: string,
): InstalledIntegrationTrust {
  const trustCheckout = env[TRUST_CHECKOUT_INTEGRATIONS_ENV]?.trim() === "1";
  if (env.NODE_ENV === "production") {
    if (trustCheckout)
      processLogger.error(
        { component: "integrations" },
        `${TRUST_CHECKOUT_INTEGRATIONS_ENV} is ignored in production; installed integrations are verified against the operations agent's records`,
      );
    return { kind: "records", directory: DEPLOYED_INTEGRATION_RECORDS_DIR };
  }
  return trustCheckout ? { kind: "checkout" } : { kind: "development", infraDir: checkoutInfraDir };
}

/**
 * The installed integrations the integration host may load: those whose
 * record the agent wrote intact, with the files it recorded, which the host
 * verifies as it reads them. Read afresh on every load; nothing is cached and
 * the agent is not asked. A records directory that is missing or not the
 * agent's own yields none. A trusted checkout returns null, and the directory
 * is scanned as it is.
 */
export async function readLoadableIntegrations(
  trust: InstalledIntegrationTrust,
  options: { uid?: number } = {},
): Promise<LoadableIntegration[] | null> {
  if (trust.kind === "checkout") return null;
  let reading: coreServices.IntegrationRecordsReading;
  try {
    // A fresh checkout may lack the host store. In production the missing
    // mount is an installation error. Neither case authorizes a directory scan.
    reading =
      trust.kind === "development"
        ? coreServices.readIntegrationRecords(trust.infraDir, options.uid)
        : coreServices.readIntegrationRecordsAt(trust.directory, options.uid);
  } catch (error) {
    processLogger.error(
      { component: "integrations", err: error },
      "The operations agent's integration records cannot be read; no installed integration is loaded",
    );
    return [];
  }
  for (const integrationId of reading.unreadable) {
    processLogger.warn(
      { component: "integrations", integrationId },
      "An installed integration is not loaded: its record cannot be read; it needs to be reinstalled",
    );
  }
  const loadable: LoadableIntegration[] = [];
  for (const record of reading.records.values()) {
    if (record.status !== "ok") {
      processLogger.warn(
        { component: "integrations", integrationId: record.integrationId },
        `An installed integration is not loaded: ${record.reason ?? "it needs to be reinstalled"}`,
      );
      continue;
    }
    loadable.push({
      integrationId: record.integrationId,
      extensionId: record.extensionId,
      files: record.files,
    });
  }
  loadable.sort((left, right) => (left.integrationId < right.integrationId ? -1 : 1));
  return loadable;
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

export interface IntegrationRecoveryLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface IntegrationRecoveryOutcome {
  committed: string[];
  rolledBack: string[];
}

/**
 * Settle every integration transaction an interrupted extension change left
 * pending, then report installed integrations the agent holds no record of.
 *
 * The extension's database transaction is the commit point: it records the
 * agent transaction on the integration's row. A pending transaction the row
 * records is committed; every other one is rolled back.
 *
 * With a job, an `installed_integration` row the agent does not record is
 * reported, and so is a directory in its store that no row names; neither is
 * loaded until it is reinstalled. A standalone installation is managed outside
 * the agent's store, so its row is never reported. Must not run while an
 * extension change is in progress.
 */
export async function recoverAgentIntegrations(
  options: {
    signal?: AbortSignal;
    log?: IntegrationRecoveryLog;
    /** The running job. Settling needs one to own its operations; without it recovery only observes. */
    ctx?: JobContext;
  } = {},
): Promise<IntegrationRecoveryOutcome> {
  const log = options.log ?? {
    info: (message: string) => processLogger.info({ component: "extension-recovery" }, message),
    warn: (message: string) => processLogger.warn({ component: "extension-recovery" }, message),
  };
  const outcome: IntegrationRecoveryOutcome = { committed: [], rolledBack: [] };

  let snapshot = await readInstalledIntegrations({ signal: options.signal });
  for (const entry of snapshot.integrations) {
    if (!entry.pending) continue;
    if (!options.ctx) {
      log.warn(
        `Integration "${entry.integrationId}" has a retained transaction requiring its original administrative job; startup observation cannot settle it`,
      );
      continue;
    }
    const { transactionId } = entry.pending;
    const projection = readProjection(options.ctx.protocol, options.ctx.checkpointResult);
    const { jobId } = options.ctx;
    const original = Object.values(projection.operations).find(
      (operation) =>
        operation.kind === "catalogIntegration.publish" &&
        operation.attempt?.apiJobId === jobId &&
        operation.operation?.kind === "catalogIntegration.publish" &&
        operation.operation.integrationId === entry.integrationId,
    );
    if (!original?.operation || original.operation.kind !== "catalogIntegration.publish") {
      log.warn(
        `Integration "${entry.integrationId}" requires recovery by its original administrative job; its transaction cannot be settled by this job`,
      );
      throw new JobObservationPending("recovery_required");
    }
    const step = Object.entries(projection.steps).find(
      ([, value]) => value.operationKey === original.operationKey,
    )?.[0];
    if (!step) throw new JobObservationPending("recovery_required");
    const publication = await executeAdminJobOperation(
      options.ctx,
      original.operation,
      "extension.catalog.publish",
      { operationKey: step },
    );
    if (publication.transactionId !== transactionId)
      throw new JobObservationPending("recovery_required");
    const [row] = await db
      .select({ lastTransactionId: installedIntegration.lastTransactionId })
      .from(installedIntegration)
      .where(eq(installedIntegration.id, entry.integrationId))
      .limit(1);
    const settleOutcome = row?.lastTransactionId === transactionId ? "commit" : "rollback";
    await settleIntegration(
      { integrationId: entry.integrationId, transactionId, outcome: settleOutcome },
      {
        ctx: options.ctx,
        operationKey: createDurableOpsKey(
          `extension.integration.${settleOutcome}`,
          `${options.ctx.jobId}:${entry.integrationId}:${transactionId}`,
        ),
        signal: options.signal,
      },
    );
    if (settleOutcome === "commit") {
      outcome.committed.push(entry.integrationId);
      log.info(`Committed the interrupted install of integration "${entry.integrationId}"`);
    } else {
      outcome.rolledBack.push(entry.integrationId);
      log.warn(`Rolled back the interrupted install of integration "${entry.integrationId}"`);
    }
  }
  // A rollback of a fresh install drops its record; report from what is left.
  if (outcome.rolledBack.length > 0) {
    snapshot = await readInstalledIntegrations({ signal: options.signal });
  }

  if (!options.ctx) return outcome;
  const recorded = new Set(snapshot.integrations.map((entry) => entry.integrationId));
  const rows = await db
    .select({
      id: installedIntegration.id,
      installationKind: installedExtension.installationKind,
    })
    .from(installedIntegration)
    .leftJoin(
      installedExtensionComponent,
      and(
        eq(installedExtensionComponent.kind, "integration"),
        eq(installedExtensionComponent.componentId, installedIntegration.id),
      ),
    )
    .leftJoin(
      installedExtension,
      eq(installedExtension.id, installedExtensionComponent.extensionId),
    );
  for (const row of rows) {
    if (recorded.has(row.id) || row.installationKind === "standalone") continue;
    log.warn(
      `Integration "${row.id}" is not recorded by the operations agent; it is not loaded until it is reinstalled`,
    );
  }
  const rowIds = new Set(rows.map((row) => row.id));
  for (const integrationId of snapshot.unrecorded) {
    if (rowIds.has(integrationId)) continue;
    log.warn(
      `custom_integrations/${integrationId} is not recorded by the operations agent or by any installed extension; it is not loaded until it is reinstalled`,
    );
  }
  return outcome;
}
