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
import { and, eq, type SQL, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";

/** What the retry action writes into the job's result; the job reads it on its next run. */
export interface RollbackRetryRequest {
  requestedAt: string;
}

export type RollbackRetryOutcome = "retried" | "not-found" | "not-pending" | "running";

/** An extension job whose rollback did not finish and that waits to be recovered. */
function pendingRecovery(): SQL | undefined {
  return and(
    eq(adminJob.type, "extension.install"),
    eq(adminJob.status, "running"),
    sql`${adminJob.result}->'rollback'->>'outcome' = 'incomplete'`,
    sql`${adminJob.result}->'observation'->>'reason' = 'recovery_required'`,
  );
}

/**
 * Re-arms the recovery of a job pending recovery. Refused for a job that is
 * not one, and while a run of the job holds it: that run would write its own
 * result over the request.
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
      result: sql`coalesce(${adminJob.result}, '{}'::jsonb) || ${JSON.stringify({
        rollbackRetry: request,
        observation: { state: "unknown", reason: "recovery_required", nextCheckAt: at },
      })}::jsonb`,
      // The next operation the job sends is admitted under a new parent
      // deadline, and the observation backoff starts again.
      protocol: sql`jsonb_set(${adminJob.protocol}, '{handler}', coalesce(${adminJob.protocol}->'handler', '{}'::jsonb) - '_parentExecution' - '_observationAttempts')`,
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
