import { setTimeout as delay } from "node:timers/promises";
import type { HostExtensionRequest } from "@openmapx/core/api-contracts";
import { services } from "@openmapx/core/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, sql as pool } from "../db";
import {
  adminAuditLog,
  adminJob,
  installedExtension,
  installedIntegration,
  serviceRepository,
} from "../db/schema";
import { pendingErasureCount } from "../privacy/extension-subject-data";
import { writeAuditLog } from "../utils/audit-log";
import { resolveAttention } from "./attention";
import { assertExtensionActivated } from "./extension-activation";
import { releaseHeldBack } from "./extension-compatibility";
import { extensionDataDatabase, purgeExtensionRows } from "./extension-data-removal";
import {
  hostDecision,
  projectionMatches,
  refuseDecision,
  verifiedChildren,
} from "./extension-host-decision";
import {
  HOST_EXTENSION_ORIGIN,
  lockExtension,
  lockedExtensionState,
  UnconfirmedExtensionChange,
} from "./extension-host-lock";
import { writeExtensionInventory } from "./extension-inventory";
import {
  assertNoForeignConfigurationRows,
  claimNames,
  claimsOf,
  extensionNameClaims,
} from "./extension-name-claims";
import { assertNotRevoked, preflightExtensionInstall } from "./extension-preview";
import {
  extensionSettingProblems,
  extensionSettingValueProblems,
  stageExtensionSettings,
} from "./extension-settings";
import { type JobContext, jobRunner } from "./job-runner";
import { refuseWhileUpdateOpen } from "./open-update-guard";
import { initServiceRegistry } from "./service-registry";

type Target = Extract<HostExtensionRequest, { action: "reconcile" }>["target"];
type Transaction = ReturnType<typeof extensionDataDatabase>;

// Reconcile records the operator's original action, including on delivery after a restart.
const HOST_AUDIT = {
  install: "extension.install",
  update: "extension.update",
  enable: "extension.enable",
  disable: "extension.disable",
  remove: "extension.remove",
  purge: "extension.purge",
  settings: "extension.settings.update",
} as const;

async function checkActivation({ next, pending }: services.ExtensionRecord) {
  if (next.state !== "enabled") return;
  await preflightExtensionInstall(next);
  await assertNotRevoked(
    next.manifest.id,
    next.manifest.version,
    pending?.action !== "install" && pending?.action !== "update",
  );
}

async function projectInstalled(
  tx: Transaction,
  next: services.ExtensionDecision,
  children: ReturnType<typeof verifiedChildren>,
  deltas: Target["deltas"],
  duplicate: boolean,
) {
  const { manifest, transactionId } = next;
  const { manifests } = children;
  await assertNoForeignConfigurationRows(manifest.id, services.extensionComponentSummary(manifest));
  const added = await claimNames(tx, manifest.id, children.claims);
  const repair = !(await projectionMatches(tx, next, children));
  if (repair)
    await writeExtensionInventory(tx, {
      ...next,
      ...children,
      approved: next.approvedGrants,
      transactionId,
      enabled: next.state === "enabled",
      now: new Date(),
      installedByUserId: null,
    });
  if (!duplicate) {
    const plain: Record<string, string> = Object.create(null);
    if (new Set(deltas.map((d) => d.key)).size !== deltas.length) refuseDecision();
    for (const delta of deltas) {
      const entry = manifest.config?.find((c) => c.key === delta.key);
      const sealed = "sealed" in delta;
      if (!entry || (entry.secret === true) !== sealed) refuseDecision();
      if ("value" in delta) plain[delta.key] = delta.value;
    }
    if (
      extensionSettingProblems(manifest, manifests, children.schemas).length ||
      extensionSettingValueProblems(manifest, plain, manifests, children.schemas).length
    )
      refuseDecision();
    await stageExtensionSettings(tx, manifest, deltas, { restoreGenerated: true });
  }
  return repair || added.length > 0;
}

async function projectRemoval(
  tx: Transaction,
  record: services.ExtensionRecord,
  installed: boolean,
  duplicate: boolean,
) {
  const { id, next, pending } = record;
  const expected = next.retainedClaims ?? [];
  const claims = await claimsOf(id, tx);
  const purge = pending?.action === "purge";
  if (purge && (installed || (duplicate && claims.length))) refuseDecision();
  if (purge && duplicate) return [];
  const contains = (a: typeof claims, b: typeof claims) =>
    b.every((c) => a.some((x) => x.kind === c.kind && x.name === c.name && x.source === c.source));
  if (
    !contains(expected, extensionNameClaims(next, new Map())) ||
    !contains(expected, claims) ||
    (pending && !contains(claims, expected))
  )
    refuseDecision();
  const integrations = expected.filter((c) => c.kind === "integration").map((c) => c.name);
  if (await pendingErasureCount(integrations)) refuseDecision();
  const rows = await tx
    .select()
    .from(installedIntegration)
    .where(inArray(installedIntegration.id, integrations));
  const repos = await tx
    .select()
    .from(serviceRepository)
    .where(inArray(serviceRepository.hash, Object.keys(next.repositories)));
  if (purge && (rows.length || repos.length)) refuseDecision();
  if (!purge) {
    await claimNames(tx, id, expected);
    for (const row of rows) {
      if (!installed || next.integrations[row.id]?.transactionId !== row.lastTransactionId)
        refuseDecision();
      await tx.delete(installedIntegration).where(eq(installedIntegration.id, row.id));
    }
    for (const repo of repos) {
      if (!installed || next.repositories[repo.hash]?.transactionId !== repo.lastTransactionId)
        refuseDecision();
      await tx.delete(serviceRepository).where(eq(serviceRepository.hash, repo.hash));
    }
    if (installed) await tx.delete(installedExtension).where(eq(installedExtension.id, id));
  }
  return integrations;
}

/** Only a published decision may change SQL. An audit row survives removal of
 * the parent projection and prevents replaying an edit when repairing it. */
export async function reconcileHostExtension({ id, transactionId, deltas }: Target) {
  await refuseWhileUpdateOpen("integration.reload", HOST_EXTENSION_ORIGIN);
  let submitted = false;
  try {
    const result = await pool.begin(async (client) => {
      const tx = extensionDataDatabase(client);
      await lockExtension(tx, id);
      const record = hostDecision(id, transactionId);
      const { next, pending, previous } = record;
      const action =
        pending?.action ??
        (next.state === "retained" ? "remove" : next.state === "disabled" ? "disable" : "install");
      const state = await lockedExtensionState(tx, id, action);
      const [current] = await tx
        .select()
        .from(installedExtension)
        .where(eq(installedExtension.id, id))
        .for("update");
      if (
        state.active ||
        (current &&
          (current.installationKind !== "catalog" ||
            !current.lastOperationId ||
            (current.lastOperationId !== transactionId &&
              current.lastOperationId !== previous?.transactionId)))
      )
        refuseDecision();
      // Never replace a standalone or legacy child row, even if its parent is missing.
      for (const row of await tx
        .select()
        .from(installedIntegration)
        .where(inArray(installedIntegration.id, Object.keys(next.integrations)))
        .for("update")) {
        if (
          !row.lastTransactionId ||
          (row.lastTransactionId !== next.integrations[row.id]?.transactionId &&
            row.lastTransactionId !== previous?.integrations[row.id]?.transactionId)
        )
          refuseDecision();
      }
      for (const row of await tx
        .select()
        .from(serviceRepository)
        .where(inArray(serviceRepository.hash, Object.keys(next.repositories)))
        .for("update")) {
        if (
          !row.lastTransactionId ||
          (row.lastTransactionId !== next.repositories[row.hash]?.transactionId &&
            row.lastTransactionId !== previous?.repositories[row.hash]?.transactionId)
        )
          refuseDecision();
      }
      const children = verifiedChildren(next);
      await checkActivation(record);
      const [audit] = await tx
        .select({ id: adminAuditLog.id })
        .from(adminAuditLog)
        .where(
          and(
            eq(adminAuditLog.targetId, id),
            sql`${adminAuditLog.details}->>'operationId' = ${transactionId}`,
          ),
        )
        .limit(1);
      const duplicate = current?.lastOperationId === transactionId || !!audit;
      let afterCommit: Array<() => Promise<void>> = [];
      let jobId: string | null = null;
      if (next.state === "retained") {
        if (current?.enabled || (current && previous?.state !== "disabled")) refuseDecision();
        const integrations = await projectRemoval(tx, record, !!current, duplicate);
        if (action === "purge" && !duplicate)
          ({ afterCommit } = await purgeExtensionRows(tx, client, id, integrations));
      } else {
        const repaired = await projectInstalled(tx, next, children, deltas, duplicate);
        const [job] = await tx
          .select()
          .from(adminJob)
          .where(
            and(
              eq(adminJob.type, "integration.reload"),
              sql`${adminJob.payload}->>'hostTransactionId' = ${transactionId}`,
              sql`${adminJob.payload}->>'extensionId' = ${id}`,
            ),
          )
          .orderBy(desc(adminJob.createdAt))
          .limit(1);
        if (job && ["queued", "running", "cancel_pending"].includes(job.status)) jobId = job.id;
        else if (job?.status !== "succeeded" || repaired)
          jobId = await jobRunner.enqueue(
            "integration.reload",
            { extensionId: id, hostTransactionId: transactionId },
            null,
            tx,
          );
      }
      if (next.state !== "retained" && !(await projectionMatches(tx, next, children)))
        refuseDecision();
      if (!duplicate)
        await writeAuditLog(
          {
            actorId: null,
            action: HOST_AUDIT[action],
            targetId: id,
            details: { origin: HOST_EXTENSION_ORIGIN, operationId: transactionId, jobId },
          },
          tx,
        );
      if (
        services.fingerprintJson(hostDecision(id, transactionId)) !==
        services.fingerprintJson(record)
      )
        refuseDecision();
      submitted = true;
      return { jobId, afterCommit };
    });
    for (const finish of result.afterCommit) await finish();
    return result.jobId;
  } catch (error) {
    if (submitted) throw new UnconfirmedExtensionChange("Extension projection unconfirmed");
    throw error;
  }
}

export async function waitForExtensionReload(jobId: string) {
  const until = Date.now() + 120_000;
  while (Date.now() < until) {
    const [job] = await db
      .select({ status: adminJob.status })
      .from(adminJob)
      .where(eq(adminJob.id, jobId));
    if (job?.status === "succeeded") return;
    if (!job || job.status === "failed" || job.status === "cancelled") break;
    await delay(250);
  }
  throw new UnconfirmedExtensionChange("Extension reload unconfirmed");
}

/** Runs in the live API, never the short-lived exec worker. */
export async function reloadHostExtension(ctx: JobContext) {
  const { extensionId: id, hostTransactionId } = ctx.payload;
  if (typeof id !== "string" || typeof hostTransactionId !== "string" || !hostTransactionId)
    refuseDecision();
  const record = hostDecision(id, hostTransactionId);
  const { next } = record;
  if (next.state === "retained" || !(await projectionMatches(db, next, verifiedChildren(next))))
    refuseDecision();
  await initServiceRegistry({ strict: true });
  await checkActivation(record);
  const { reloadIntegrations } = await import("../integration-host");
  if (next.state === "enabled") releaseHeldBack(id);
  const result = await reloadIntegrations();
  if (next.state === "enabled") {
    await assertExtensionActivated(ctx, Object.keys(next.integrations));
    await resolveAttention(`extension-incompatible:${id}`);
  }
  return { ...result };
}
