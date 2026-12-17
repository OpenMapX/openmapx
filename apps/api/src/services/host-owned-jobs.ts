import { and, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";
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

export async function isHostOwnedJob(id: string): Promise<boolean> {
  const [job] = await db
    .select({ id: adminJob.id })
    .from(adminJob)
    .where(and(eq(adminJob.id, id), hostReceipt()))
    .limit(1);
  return job !== undefined;
}
