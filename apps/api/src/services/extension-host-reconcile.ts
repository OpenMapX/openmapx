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
import { assertExtensionActivated, EXTENSION_ATTENTION_KEYS } from "./extension-activation";
import { releaseHeldBack } from "./extension-compatibility";
import { extensionDataDatabase, purgeExtensionRows } from "./extension-data-removal";
import {
  checkPendingActivation,
  hostDecision,
  projectionMatches,
  refuseDecision,
  verifiedChildren,
} from "./extension-host-decision";
import {
  HOST_EXTENSION_ORIGIN,
  HostExtensionRefusal,
  lockExtension,
  UnconfirmedExtensionChange,
} from "./extension-host-lock";
import { writeExtensionInventory } from "./extension-inventory";
import {
  assertNoForeignConfigurationRows,
  claimNames,
  claimsOf,
  extensionNameClaims,
} from "./extension-name-claims";
import { preflightExtensionInstall, settingUpdateProblem } from "./extension-preview";
import {
  extensionSettingProblems,
  extensionSettingValueProblems,
  readExtensionSettingRows,
  stageExtensionSettings,
} from "./extension-settings";
import { type JobContext, jobRunner } from "./job-runner";
import { refuseDuringReleaseUpdate } from "./open-update-guard";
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

async function checkActivation(record: services.ExtensionRecord) {
  if (record.next.state !== "enabled") return;
  await preflightExtensionInstall(record.next);
  await checkPendingActivation(record);
}

async function projectInstalled(
  tx: Transaction,
  next: services.ExtensionDecision,
  children: ReturnType<typeof verifiedChildren>,
  deltas: Target["deltas"],
  applyEdits: boolean,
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
  const projection = services.integrationSettingProjection(manifest);
  // A stable repair may fill a missing host-owned mixed value. Never
  // recreate a cleared Admin key or overwrite a later edit from a backup.
  if (!applyEdits) {
    if (!repair) return added.length > 0;
    projection.config = projection.config.filter(
      (entry) =>
        deltas.some((d) => d.key === entry.key) &&
        manifest.config?.some(
          (c) => c.key === entry.key && c.targets.length > entry.targets.length,
        ),
    );
    if (!projection.config.length) return true;
  }
  const supplied = deltas.filter((d) => projection.config.some((c) => c.key === d.key));
  const plain: Record<string, string> = Object.create(null);
  for (const delta of supplied) if ("value" in delta) plain[delta.key] = delta.value;
  if (
    extensionSettingProblems(projection, manifests, children.schemas).length ||
    extensionSettingValueProblems(projection, plain, manifests, children.schemas).length
  )
    refuseDecision();
  await stageExtensionSettings(tx, projection, supplied, {
    reconcile: applyEdits,
    restoreGenerated: true,
    // A mixed key can lose its final integration target while remaining
    // host-owned. Its old SQL projection must then stop supplying that target.
    hostOnlyKeys: new Set(
      manifest.config
        ?.filter((entry) => !projection.config.some((c) => c.key === entry.key))
        .map((entry) => entry.key),
    ),
  });
  return repair || added.length > 0;
}

function containsClaims(
  a: Awaited<ReturnType<typeof claimsOf>>,
  b: Awaited<ReturnType<typeof claimsOf>>,
) {
  return b.every((c) =>
    a.some((x) => x.kind === c.kind && x.name === c.name && x.source === c.source),
  );
}

async function removalRows(
  tx: Pick<typeof db, "select">,
  next: services.ExtensionDecision,
  integrations: string[],
) {
  const rows = await tx
    .select()
    .from(installedIntegration)
    .where(inArray(installedIntegration.id, integrations));
  const repos = await tx
    .select()
    .from(serviceRepository)
    .where(inArray(serviceRepository.hash, Object.keys(next.repositories)));
  return { rows, repos };
}

async function projectRemoval(
  tx: Transaction,
  record: services.ExtensionRecord,
  installed: boolean,
) {
  const { id, next, pending } = record;
  const expected = next.retainedClaims ?? [];
  const claims = await claimsOf(id, tx);
  const purge = pending?.action === "purge";
  if (purge && installed) refuseDecision();
  if (
    !containsClaims(expected, extensionNameClaims(next, new Map())) ||
    !containsClaims(expected, claims) ||
    (pending && !(purge && !claims.length) && !containsClaims(claims, expected))
  )
    refuseDecision();
  const integrations = expected.filter((c) => c.kind === "integration").map((c) => c.name);
  // Remove checked before publishing the decision. A later account deletion
  // must survive removal and restore so a reinstall can service it. Rechecking
  // here would strand the unloaded extension and prevent that reinstall.
  if (purge && (await pendingErasureCount(integrations))) refuseDecision();
  const { rows, repos } = await removalRows(tx, next, integrations);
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
  return { integrations, changed: purge ? claims.length > 0 : installed };
}

/** Repeat the deletion checks before the host drops any resource, including on replay. */
export async function admitRecordedPurge(id: string, transactionId: string) {
  return pool.begin(async (client) => {
    const tx = extensionDataDatabase(client);
    await lockExtension(tx, id);
    const record = hostDecision(id, transactionId);
    if (record.pending?.action !== "purge") refuseDecision();
    verifiedChildren(record.next);
    const [installed] = await tx
      .select()
      .from(installedExtension)
      .where(eq(installedExtension.id, id))
      .for("update");
    const { changed } = await projectRemoval(tx, record, !!installed);
    // No claims remain after a committed purge. A lost reply must never cause another local deletion.
    return changed ? (record.next.retainedClaims ?? []) : [];
  });
}

/** Stable records repair inventory. Only an outstanding host decision may edit settings. */
export async function reconcileHostExtension({ id, transactionId, deltas }: Target) {
  // This command mutates extension state even when its only job is a reload.
  await refuseDuringReleaseUpdate();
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
      const [current] = await tx
        .select()
        .from(installedExtension)
        .where(eq(installedExtension.id, id))
        .for("update");
      if (
        current &&
        (current.installationKind !== "catalog" ||
          !current.lastOperationId ||
          (current.lastOperationId !== transactionId &&
            current.lastOperationId !== previous?.transactionId &&
            current.lastOperationId !== pending?.superseded))
      )
        refuseDecision();
      const { config } = services.integrationSettingProjection(next.manifest);
      if (new Set(deltas.map((d) => d.key)).size !== deltas.length) refuseDecision();
      for (const delta of deltas) {
        const entry = config.find((c) => c.key === delta.key);
        const sealed = "sealed" in delta;
        if (!entry || (entry.secret === true) !== sealed) refuseDecision();
      }
      let projectedChild = false;
      // Never replace a standalone or legacy child row, even if its parent is missing.
      for (const row of await tx
        .select()
        .from(installedIntegration)
        .where(inArray(installedIntegration.id, Object.keys(next.integrations)))
        .for("update")) {
        projectedChild ||= row.lastTransactionId === next.integrations[row.id]?.transactionId;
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
        projectedChild ||= row.lastTransactionId === next.repositories[row.hash]?.transactionId;
        if (
          !row.lastTransactionId ||
          (row.lastTransactionId !== next.repositories[row.hash]?.transactionId &&
            row.lastTransactionId !== previous?.repositories[row.hash]?.transactionId)
        )
          refuseDecision();
      }
      const children = verifiedChildren(next);
      if (action === "settings") {
        // Child pins survive both a lost projection and a new edit. Only
        // the locked parent can tell us which transaction was applied.
        if (!current?.lastOperationId) throw new HostExtensionRefusal("inventory-repair");
        // Even a self-consistent previous/next pair must describe the
        // installed version, including its enabled state and child pins.
        if (
          !(await projectionMatches(
            tx,
            { ...next, transactionId: current.lastOperationId },
            children,
          ))
        )
          refuseDecision();
      }
      await checkActivation(record);
      // The inventory commits atomically. A surviving pinned child with
      // no parent is a repair, even if audit retention removed the receipt.
      let duplicate =
        !pending || current?.lastOperationId === transactionId || (!current && projectedChild);
      if (!duplicate && previous && (action === "update" || action === "install")) {
        const rows = await readExtensionSettingRows(id, tx);
        if (
          settingUpdateProblem(previous.manifest, next.manifest, rows, previous.dormantGenerated) ||
          services.keptGeneratedSettingProblem(previous, next, rows)
        )
          refuseDecision();
      }
      let afterCommit: Array<() => Promise<void>> = [];
      let jobId: string | null = null;
      let repaired = false;
      if (next.state === "retained") {
        if (current?.enabled || (current && previous?.state !== "disabled")) refuseDecision();
        const { integrations, changed } = await projectRemoval(tx, record, !!current);
        duplicate = !changed;
        if (action === "purge" && !duplicate)
          ({ afterCommit } = await purgeExtensionRows(tx, client, id, integrations));
      } else {
        const applyEdits =
          !duplicate &&
          (action === "install" ||
            action === "update" ||
            action === "settings" ||
            (pending?.superseded &&
              current?.lastOperationId !== pending.superseded &&
              !!pending.deltaRef) === true);
        repaired = await projectInstalled(tx, next, children, deltas, applyEdits);
      }
      if (action !== "purge") {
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
        // The first disable reload unloads code. A second delivery after the
        // host changes selection must refresh the live registry as well.
        else if (job?.status !== "succeeded" || repaired || pending?.action === "disable")
          jobId = await jobRunner.enqueue(
            "integration.reload",
            { extensionId: id, hostTransactionId: transactionId },
            null,
            tx,
          );
      }
      if (next.state !== "retained" && !(await projectionMatches(tx, next, children)))
        refuseDecision();
      // An offline disable logs the same operation before the API can project it.
      // This only deduplicates the audit. It never authorizes or skips an edit.
      if (!duplicate && action === "disable") {
        const [logged] = await tx
          .select({ id: adminAuditLog.id })
          .from(adminAuditLog)
          .where(
            and(
              eq(adminAuditLog.action, HOST_AUDIT.disable),
              eq(adminAuditLog.targetId, id),
              sql`${adminAuditLog.details}->>'operationId' = ${transactionId}`,
            ),
          )
          .limit(1);
        duplicate = !!logged;
      }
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
    // Stable repair may reuse a completed reload. Purge needs no reload at all.
    await resolveAttention(`extension-reinstall:${id}`);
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
  const children = verifiedChildren(next);
  if (next.state === "retained") {
    const [installed] = await db
      .select({ id: installedExtension.id })
      .from(installedExtension)
      .where(eq(installedExtension.id, id));
    const claims = await claimsOf(id);
    const expected = next.retainedClaims ?? [];
    const { rows, repos } = await removalRows(
      db,
      next,
      expected.filter((c) => c.kind === "integration").map((c) => c.name),
    );
    if (
      rows.length ||
      repos.length ||
      record.pending?.action === "purge" ||
      installed ||
      !containsClaims(expected, children.claims) ||
      !containsClaims(claims, expected) ||
      !containsClaims(expected, claims)
    )
      refuseDecision();
  } else if (!(await projectionMatches(db, next, children))) refuseDecision();
  await initServiceRegistry({ strict: true });
  await checkActivation(record);
  const { reloadIntegrations } = await import("../integration-host");
  if (next.state !== "disabled") releaseHeldBack(id);
  const result = await reloadIntegrations();
  if (next.state === "enabled") {
    await assertExtensionActivated(ctx, Object.keys(next.integrations));
    await resolveAttention(`extension-incompatible:${id}`);
  }
  if (next.state === "retained")
    for (const kind of EXTENSION_ATTENTION_KEYS) await resolveAttention(`extension-${kind}:${id}`);
  return { ...result };
}
