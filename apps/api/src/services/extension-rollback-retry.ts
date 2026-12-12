/**
 * An administrator's way out of a stuck extension change. An install or
 * update whose rollback cannot finish stays pending recovery, retries its
 * undo steps a few times and then waits, and every other extension change is
 * refused meanwhile. Once the administrator has resolved what blocked it, the
 * retry action re-arms the job: its next run tries the rollback at once, the
 * retry schedule starts again from there, and it gets a fresh deadline for the
 * operations it sends, since the one it was admitted with has usually passed.
 * Nothing else about the job changes; the job runner's own reconciliation
 * picks it up.
 */
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";

/** What the retry action writes into the job's result; the job reads it on its next run. */
export interface RollbackRetryRequest {
  requestedAt: string;
}

export type RollbackRetryOutcome = "retried" | "not-found" | "not-pending" | "running";

/**
 * The statuses of a job pending recovery. A job is never cancelled while it
 * is pending recovery, but a cancellation that reached one before that was
 * refused left it `cancel_pending`, still holding what only it can settle.
 */
const RECOVERY_STATUSES = ["running", "cancel_pending"] as const;

/**
 * An extension job whose rollback did not finish and that waits to be
 * recovered. Such a job holds the operations agent's unfinished changes,
 * which only it can settle, so it cannot be cancelled.
 *
 * Decided from the job's own durable state: the unfinished rollback is
 * recorded by the job and replaced only when the job ends. The observation's
 * reason is not part of it: the job runner rewrites that at every API start
 * and whenever a run of the job is interrupted.
 */
export function extensionJobPendingRecovery(): SQL {
  return sql`(${and(
    eq(adminJob.type, "extension.install"),
    inArray(adminJob.status, [...RECOVERY_STATUSES]),
    sql`${adminJob.result}->'rollback'->>'outcome' IS NOT DISTINCT FROM 'incomplete'`,
  )})`;
}
const pendingRecovery = extensionJobPendingRecovery;

/** The same test as `extensionJobPendingRecovery` on a job row already read. */
export function isPendingRecoveryRow(job: {
  type: string;
  status: string;
  result: unknown;
}): boolean {
  const result = (job.result ?? {}) as { rollback?: { outcome?: unknown } };
  return (
    job.type === "extension.install" &&
    (RECOVERY_STATUSES as readonly string[]).includes(job.status) &&
    result.rollback?.outcome === "incomplete"
  );
}

/** Whether the job is an extension job pending recovery. */
export async function isExtensionJobPendingRecovery(jobId: string): Promise<boolean> {
  const [job] = await db
    .select({ id: adminJob.id })
    .from(adminJob)
    .where(and(eq(adminJob.id, jobId), pendingRecovery()))
    .limit(1);
  return job !== undefined;
}

/**
 * Re-arms the recovery of a job pending recovery. Refused for a job that is
 * not one, and while a run of the job holds it: that run would write its own
 * result over the request. A job a cancellation reached runs again: its
 * rollback cannot be cancelled, and the cancellation would refuse the undo
 * operations its next run sends.
 */
export async function retryExtensionJobRecovery(
  jobId: string,
  now = new Date(),
): Promise<RollbackRetryOutcome> {
  const at = now.toISOString();
  const request: RollbackRetryRequest = { requestedAt: at };
  const [retried] = await db
    .update(adminJob)
    .set({
      status: "running",
      result: sql`coalesce(${adminJob.result}, '{}'::jsonb) || ${JSON.stringify({
        rollbackRetry: request,
        observation: { state: "unknown", reason: "recovery_required", nextCheckAt: at },
      })}::jsonb`,
      // The next operation the job sends is admitted under a new parent
      // deadline, and the observation backoff starts again.
      protocol: sql`jsonb_set(${adminJob.protocol} - 'cancelRequestedAt', '{handler}', coalesce(${adminJob.protocol}->'handler', '{}'::jsonb) - '_parentExecution' - '_observationAttempts')`,
    })
    .where(
      and(
        eq(adminJob.id, jobId),
        pendingRecovery(),
        sql`coalesce(${adminJob.protocol}->>'observationLeaseUntil', '') <= ${at}`,
      ),
    )
    .returning({ id: adminJob.id });
  if (retried) return "retried";
  const [job] = await db
    .select({ pending: sql<boolean>`coalesce(${pendingRecovery()}, false)` })
    .from(adminJob)
    .where(eq(adminJob.id, jobId))
    .limit(1);
  if (!job) return "not-found";
  return job.pending ? "running" : "not-pending";
}

/** The extension job that is pending recovery, for a refusal that names it. */
export async function findExtensionJobPendingRecovery(): Promise<{
  id: string;
  extensionId: string | null;
} | null> {
  const [job] = await db
    .select({
      id: adminJob.id,
      extensionId: sql<string | null>`${adminJob.payload}->'manifest'->>'id'`,
    })
    .from(adminJob)
    .where(pendingRecovery())
    .orderBy(adminJob.createdAt)
    .limit(1);
  return job ?? null;
}
