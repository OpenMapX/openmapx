import { createHash, randomUUID } from "node:crypto";
import type { ApprovedGrants } from "@openmapx/core/api-contracts";
import type { OpsResultFor } from "@openmapx/core/ops";
import { assertAllowedGitUrl, services as coreServices } from "@openmapx/core/server";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { serviceRepository } from "../db/schema";
import { JobObservationPending } from "./admin-job-failure";
import { executeAdminJobOperation } from "./admin-job-ops";
import { readProjection } from "./admin-job-projection";
import type { JobContext } from "./job-runner";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";

/**
 * Community service repositories, as the operations agent holds them.
 *
 * The agent owns the checkouts in its community store: it
 * fetches and validates repositories, swaps checkouts in, keeps the previous
 * checkout until a change is settled, and reports what is installed. The API
 * decides what to install and records it; nothing here touches the host
 * filesystem.
 */

/** Directory name of a repository's checkout: the first 16 hex digits of the SHA-256 of its canonical URL. */
export function hashUrl(canonicalUrl: string): string {
  return createHash("sha256").update(canonicalUrl).digest("hex").slice(0, 16);
}

/** What the API needs to undo an interrupted extension change; the agent keeps it with the transaction. */
export interface RepositoryRecovery {
  selectionBefore: string[] | null;
  touchedServiceIds: string[];
  previouslyEnabledServiceIds: string[];
}

export interface InspectedRepositoryService {
  manifest: coreServices.ServiceManifest;
  /** Directory holding the manifest, relative to the repository root. */
  path: string;
}

export interface RepositoryInspection {
  url: string;
  repository: string;
  commit: string;
  valid: boolean;
  problems: string[];
  /**
   * Host directories the services request that do not exist on the host;
   * null when the agent did not check them (one of an earlier release).
   */
  missingHostPaths: string[] | null;
  services: InspectedRepositoryService[];
}

export {
  type CommunityServicesSnapshot,
  readCommunityServices,
} from "./community-service-inventory";

import { readCommunityServices } from "./community-service-inventory";

interface OperationOptions {
  ctx?: JobContext;
  operationKey: string;
  signal?: AbortSignal;
}

function originalOwner(options: OperationOptions): JobContext {
  if (!options.ctx) throw new JobObservationPending("recovery_required");
  return options.ctx;
}

/**
 * Fetch and validate a repository at `ref` without installing it. With
 * `serviceIds`, only those services are read; the others are not validated.
 */
export async function inspectServiceRepository(
  request: { url: string; ref?: string; serviceIds?: readonly string[] },
  options: OperationOptions,
): Promise<RepositoryInspection> {
  const { canonical } = assertAllowedGitUrl(request.url);
  const result = await executeAndWait(
    createApiOpsClient(),
    {
      kind: "serviceRepository.inspect",
      url: canonical,
      ...(request.ref ? { ref: request.ref } : {}),
      ...(request.serviceIds ? { serviceIds: [...request.serviceIds] } : {}),
    },
    options.operationKey,
    { signal: options.signal },
  );
  if (result.url !== canonical || result.repository !== hashUrl(canonical)) {
    throw new Error("The operations agent inspected a different repository");
  }
  const problems = [...result.problems];
  const services: InspectedRepositoryService[] = [];
  for (const entry of result.services) {
    const label = entry.path ? `${entry.path}/service.json` : "service.json";
    const manifestProblems = coreServices.communityServiceManifestProblems(entry.manifest);
    if (manifestProblems.length > 0) {
      for (const problem of manifestProblems) problems.push(`${label}: ${problem}`);
      continue;
    }
    services.push({
      manifest: entry.manifest as unknown as coreServices.ServiceManifest,
      path: entry.path,
    });
  }
  return {
    url: canonical,
    repository: result.repository,
    commit: result.commit,
    valid: result.valid && problems.length === result.problems.length,
    problems,
    missingHostPaths: result.missingHostPaths ? [...result.missingHostPaths] : null,
    services,
  };
}

/** Install an exact commit; the agent keeps the previous checkout until the change is settled. */
export async function publishServiceRepository(
  request: {
    url: string;
    commit: string;
    ref?: string;
    extensionId: string;
    recovery: RepositoryRecovery;
    /** The services the extension declares from this repository; only these are installed. */
    serviceIds: string[];
    /** Must equal the grants each declared manifest requests, in stored form. */
    approvedGrants: ApprovedGrants;
  },
  options: OperationOptions,
): Promise<OpsResultFor<"serviceRepository.publish">> {
  const result = await executeAdminJobOperation(
    originalOwner(options),
    { kind: "serviceRepository.publish", ...request },
    "extension.repository.publish",
    { operationKey: options.operationKey },
  );
  if (result.repository !== hashUrl(request.url) || result.commit !== request.commit) {
    throw new Error("The operations agent installed a different repository");
  }
  return result;
}

export function settleServiceRepository(
  request: {
    repository: string;
    transactionId: string;
    outcome: "commit" | "rollback" | "release";
  },
  options: OperationOptions,
): Promise<OpsResultFor<"serviceRepository.settle">> {
  return executeAdminJobOperation(
    originalOwner(options),
    { kind: "serviceRepository.settle", ...request },
    "extension.repository.settle",
    { operationKey: options.operationKey },
  );
}

export function removeServiceRepository(
  request: { repository: string; extensionId: string },
  options: OperationOptions,
): Promise<OpsResultFor<"serviceRepository.remove">> {
  return executeAdminJobOperation(
    originalOwner(options),
    { kind: "serviceRepository.remove", ...request },
    "extension.repository.remove",
    { operationKey: options.operationKey },
  );
}

export interface ServiceRuntimeRecovery {
  runtimeRecoveryNeeded: boolean;
  orphanedServiceIds: string[];
  restartServiceIds: string[];
  incidentId?: string;
}

/**
 * Settle every repository transaction an interrupted extension change left
 * pending. The extension's database transaction is the commit point: it
 * records the agent transaction it installed. A published transaction the
 * database records is committed. Every other one is rolled back: first the
 * service runtimes to repair are recorded, then each previous checkout is
 * restored, then the selection from before the change is applied once those
 * checkouts are back, and only then does the agent drop its recovery notes.
 * Each step is safe to repeat, so a failure at any point is retried by the
 * next recovery. Must not run while an extension change is in progress.
 */
export async function reconcileCommunityRepositoryTransactions(
  options: {
    ctx?: JobContext;
    restoreSelection?: (roots: string[], recoveryId: string) => Promise<void>;
    persistRuntimeRecovery?: (recovery: ServiceRuntimeRecovery) => Promise<void>;
    signal?: AbortSignal;
  } = {},
): Promise<ServiceRuntimeRecovery> {
  const snapshot = await readCommunityServices({ signal: options.signal });
  const pending = snapshot.repositories.flatMap((repository) =>
    repository.pending ? [{ repository: repository.repository, pending: repository.pending }] : [],
  );
  if (pending.length === 0) {
    return { runtimeRecoveryNeeded: false, orphanedServiceIds: [], restartServiceIds: [] };
  }
  if (!options.ctx) throw new JobObservationPending("recovery_required");
  const projection = readProjection(options.ctx.protocol, options.ctx.checkpointResult);
  const { jobId } = options.ctx;
  for (const entry of pending) {
    const original = Object.values(projection.operations).find(
      (operation) =>
        operation.kind === "serviceRepository.publish" &&
        operation.attempt?.apiJobId === jobId &&
        operation.operation?.kind === "serviceRepository.publish" &&
        hashUrl(operation.operation.url) === entry.repository,
    );
    if (!original?.operation || original.operation.kind !== "serviceRepository.publish")
      throw new JobObservationPending("recovery_required");
    const step = Object.entries(projection.steps).find(
      ([, value]) => value.operationKey === original.operationKey,
    )?.[0];
    if (!step) throw new JobObservationPending("recovery_required");
    const publication = await executeAdminJobOperation(
      options.ctx,
      original.operation,
      "extension.repository.publish",
      { operationKey: step },
    );
    if (publication.transactionId !== entry.pending.transactionId)
      throw new JobObservationPending("recovery_required");
  }
  const incidentId = `recovery_${createHash("sha256")
    .update(
      pending
        .map(({ repository, pending: transaction }) => `${repository}:${transaction.transactionId}`)
        .sort()
        .join("\n"),
    )
    .digest("hex")}`;
  const settle = (
    repository: string,
    transactionId: string,
    outcome: "commit" | "rollback" | "release",
  ) =>
    settleServiceRepository(
      { repository, transactionId, outcome },
      {
        ctx: options.ctx,
        operationKey: createDurableOpsKey(
          `community.repository.${outcome}`,
          `${incidentId}:${repository}:${transactionId}`,
        ),
        signal: options.signal,
      },
    );

  const undone: typeof pending = [];
  for (const entry of pending) {
    if (entry.pending.phase === "published") {
      const [row] = await db
        .select({ lastTransactionId: serviceRepository.lastTransactionId })
        .from(serviceRepository)
        .where(eq(serviceRepository.hash, entry.repository))
        .limit(1);
      if (row?.lastTransactionId === entry.pending.transactionId) {
        await settle(entry.repository, entry.pending.transactionId, "commit");
        continue;
      }
    }
    undone.push(entry);
  }
  if (undone.length === 0) {
    return { runtimeRecoveryNeeded: false, orphanedServiceIds: [], restartServiceIds: [] };
  }

  const orphanedServiceIds = new Set<string>();
  const restartServiceIds = new Set<string>();
  for (const { pending: transaction } of undone) {
    for (const id of transaction.recovery.touchedServiceIds) orphanedServiceIds.add(id);
    for (const id of transaction.recovery.previouslyEnabledServiceIds) restartServiceIds.add(id);
  }
  const recovery: ServiceRuntimeRecovery = {
    runtimeRecoveryNeeded: orphanedServiceIds.size > 0 || restartServiceIds.size > 0,
    orphanedServiceIds: [...orphanedServiceIds].sort(),
    restartServiceIds: [...restartServiceIds].sort(),
    incidentId,
  };
  if (recovery.runtimeRecoveryNeeded) await options.persistRuntimeRecovery?.(recovery);
  // Newest changes were published last; undo them first.
  for (const { repository, pending: transaction } of [...undone].reverse()) {
    if (transaction.phase === "published") {
      await settle(repository, transaction.transactionId, "rollback");
    }
  }
  // Every pending transaction belongs to the one interrupted change, so they
  // share the selection from before it.
  const selectionBefore = undone.find(
    ({ pending: transaction }) => transaction.recovery.selectionBefore !== null,
  )?.pending.recovery.selectionBefore;
  if (selectionBefore) await options.restoreSelection?.(selectionBefore, incidentId);
  for (const { repository, pending: transaction } of undone) {
    await settle(repository, transaction.transactionId, "release");
  }
  return recovery.runtimeRecoveryNeeded
    ? recovery
    : { runtimeRecoveryNeeded: false, orphanedServiceIds: [], restartServiceIds: [] };
}
