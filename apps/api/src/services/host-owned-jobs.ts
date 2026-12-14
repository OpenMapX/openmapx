import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { EXTENSION_WORKFLOW_JOB_TYPES } from "./extension-workflow";

// Extension jobs carry an operator decision. A scheduled backup and a watchdog
// restart record work performed by the host. None can be cancelled from Admin.
const HOST_OWNED = [...EXTENSION_WORKFLOW_JOB_TYPES, "backup.schedule.run"] as const;

/** Whether a job is a host's receipt of its own work, which the API never runs, adopts or ends. */
export function isHostReceipt(type: string, payload: unknown): boolean {
  return (
    type === "backup.schedule.run" ||
    (type === "service.restart" &&
      (payload as { initiator?: unknown } | null)?.initiator === "watchdog")
  );
}

/** SQL form of {@link isHostReceipt}. */
export function hostReceipt() {
  return sql`(${adminJob.type} = 'backup.schedule.run' OR (${adminJob.type} = 'service.restart'
    AND coalesce(${adminJob.payload}->>'initiator', '') = 'watchdog'))`;
}

export function isHostOwnedJobType(type: string, payload?: unknown): boolean {
  return (HOST_OWNED as readonly string[]).includes(type) || isHostReceipt(type, payload);
}

/** SQL form of {@link isHostOwnedJobType} for the durable cancellation updates and Activity. */
export function hostOwnedJob() {
  return sql`(${inArray(adminJob.type, [...HOST_OWNED])} OR ${hostReceipt()})`;
}

export async function isHostOwnedJob(id: string): Promise<boolean> {
  const [job] = await db
    .select({ id: adminJob.id })
    .from(adminJob)
    .where(and(eq(adminJob.id, id), hostOwnedJob()))
    .limit(1);
  return job !== undefined;
}
