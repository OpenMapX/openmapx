/** Finite queued maintenance requests, retained in the existing admin job table. */
import { createHash } from "node:crypto";
import type { AdminJobType } from "@openmapx/core/jobs";
import { canonicalJson } from "@openmapx/core/ops";
import { and, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { actorUserIdOrNull } from "../utils/actor";
import {
  ActiveMaintenanceConflict,
  isActiveMaintenanceViolation,
} from "./active-maintenance-conflict";
import { JobOwnershipLost, jobOwnership } from "./admin-job-state";
import type { JobContext } from "./job-runner";
import { createDurableOpsKey } from "./ops-client";
import { requireBulkServiceAction } from "./service-batch-action";

// Service/backup additions share admission identity only. Their existing
// operation observers and coordinator recovery remain unchanged; they are not
// added to the finite retainedMaintenanceJob handler-replay routing list.
export type RetainedMaintenanceJobType = Extract<
  AdminJobType,
  | "backup.prune"
  | "compose.render"
  | "artifact.validate"
  | "artifact.import"
  | "artifact.export"
  | "service.start"
  | "service.stop"
  | "service.restart"
  | "service.core.restart"
  | "service.apply"
  | "service.batch.run"
  | "backup.operation.run"
  | "backup.copy.run"
  | "backup.verify.run"
>;
export class MaintenanceRequestConflict extends Error {}
function maintenanceRequestDigest(type: string, payload: unknown, actorId: string | null): string {
  return createHash("sha256")
    .update("openmapx-maintenance-request-v1\0")
    .update(canonicalJson({ type, payload, actorId }))
    .digest("hex");
}
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Retains one maintenance request. Given a caller's transaction, the request
 * lock and the row join it: the lock is held until that transaction ends and
 * the row is visible only once it commits.
 */
export async function retainMaintenanceJob(
  type: RetainedMaintenanceJobType,
  payload: Record<string, unknown>,
  actorId: string,
  key: string,
  intent: Record<string, unknown> = payload,
  transaction?: Transaction,
): Promise<string> {
  return retainRequest(type, payload, actorId, key, intent, transaction);
}

/** An extension change has no user account on the host. Require the running
 * workflow itself to own the request, even on a retry after a lost reply. */
export async function retainExtensionConsumerApply(
  ctx: JobContext,
  consumer: string,
): Promise<string> {
  if (
    !ctx.execution ||
    !ctx.jobType ||
    !["extension.install", "extension.enable", "extension.disable", "extension.remove"].includes(
      ctx.jobType,
    ) ||
    consumer !== "data-manager"
  )
    throw new Error("Expected an extension change and its platform consumer");
  return db.transaction(async (tx) => {
    const [parent] = await tx
      .select({ type: adminJob.type, createdByUserId: adminJob.createdByUserId })
      .from(adminJob)
      .where(jobOwnership(ctx.jobId, ctx.execution))
      .for("share");
    if (!parent || parent.type !== ctx.jobType) throw new JobOwnershipLost();
    const payload = { service: consumer };
    const key = createDurableOpsKey("capability-consumer.apply", `${ctx.jobId}:${consumer}`);
    return retainRequest("service.apply", payload, parent.createdByUserId, key, payload, tx);
  });
}

async function retainRequest(
  type: RetainedMaintenanceJobType,
  payload: Record<string, unknown>,
  actorId: string | null,
  key: string,
  intent: Record<string, unknown>,
  transaction?: Transaction,
): Promise<string> {
  if (type === "service.batch.run") requireBulkServiceAction(payload.action);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/.test(key))
    throw new MaintenanceRequestConflict("Invalid mutation key");
  const digest = maintenanceRequestDigest(type, intent, actorId);
  const retain = async (tx: Transaction) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`maintenance:${actorId}:${key}`},0))`,
    );
    const rows = await tx
      .select()
      .from(adminJob)
      .where(
        and(
          actorId === null
            ? sql`${adminJob.payload}->'_maintenanceRequest'->'actorId' = 'null'::jsonb`
            : sql`${adminJob.payload}->'_maintenanceRequest'->>'actorId' = ${actorId}`,
          sql`${adminJob.payload}->'_maintenanceRequest'->>'key' = ${key}`,
        ),
      )
      .limit(2);
    if (rows.length) {
      const old = rows[0],
        request = (old?.payload as { _maintenanceRequest?: { digest?: string } })
          ?._maintenanceRequest;
      if (rows.length !== 1 || old?.type !== type || request?.digest !== digest)
        throw new MaintenanceRequestConflict("Mutation key belongs to another maintenance request");
      return old.id;
    }
    let created: { id: string } | undefined;
    try {
      [created] = await tx
        .insert(adminJob)
        .values({
          type,
          status: "queued",
          createdByUserId: actorUserIdOrNull(actorId),
          payload: {
            ...payload,
            _maintenanceRequest: { actorId, key, digest },
          },
        })
        .returning({ id: adminJob.id });
    } catch (error) {
      // A request that raced past the caller's pre-check meets the active job's index.
      if (isActiveMaintenanceViolation(error)) throw new ActiveMaintenanceConflict();
      throw error;
    }
    if (!created) throw new Error("Maintenance job was not retained");
    return created.id;
  };
  return transaction ? retain(transaction) : db.transaction(retain);
}

/** Replay observes the original request before checking mutable stage state.
 * The retained row's actor/body digest still has to match exactly. */
export async function lookupMaintenanceJob(
  type: RetainedMaintenanceJobType,
  payload: Record<string, unknown>,
  actorId: string,
  key: string,
  database: Pick<typeof db, "select"> = db,
): Promise<string | null> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/.test(key))
    throw new MaintenanceRequestConflict("Invalid mutation key");
  const digest = maintenanceRequestDigest(type, payload, actorId);
  const rows = await database
    .select()
    .from(adminJob)
    .where(
      and(
        sql`${adminJob.payload}->'_maintenanceRequest'->>'actorId' = ${actorId}`,
        sql`${adminJob.payload}->'_maintenanceRequest'->>'key' = ${key}`,
      ),
    )
    .limit(2);
  if (!rows.length) return null;
  const old = rows[0],
    request = (old?.payload as { _maintenanceRequest?: { digest?: string } })?._maintenanceRequest;
  if (rows.length !== 1 || old?.type !== type || request?.digest !== digest)
    throw new MaintenanceRequestConflict("Mutation key belongs to another maintenance request");
  return old.id;
}
