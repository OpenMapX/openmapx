import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { EXTENSION_WORKFLOW_JOB_TYPES } from "./extension-workflow";

// Extension jobs carry an operator decision. A scheduled backup records work
// performed by the host. Neither can be cancelled from Admin.
const HOST_OWNED = [...EXTENSION_WORKFLOW_JOB_TYPES, "backup.schedule.run"] as const;

export function isHostOwnedJobType(type: string): boolean {
  return (HOST_OWNED as readonly string[]).includes(type);
}

/** SQL form of {@link isHostOwnedJobType} for the durable cancellation updates and Activity. */
export function hostOwnedJob() {
  return inArray(adminJob.type, [...HOST_OWNED]);
}

export async function isHostOwnedJob(id: string): Promise<boolean> {
  const [job] = await db
    .select({ id: adminJob.id })
    .from(adminJob)
    .where(and(eq(adminJob.id, id), hostOwnedJob()))
    .limit(1);
  return job !== undefined;
}
