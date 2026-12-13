import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { EXTENSION_WORKFLOW_JOB_TYPES } from "./extension-workflow";

/** Extension lifecycle jobs carry a host operator's decision (install or update,
 * enable, disable, remove, purge) or a local safety disable. Only the host ends
 * one, so Admin never cancels it. The stored job type decides, never request data. */
export function isHostOwnedJobType(type: string): boolean {
  return (EXTENSION_WORKFLOW_JOB_TYPES as readonly string[]).includes(type);
}

/** SQL form of {@link isHostOwnedJobType} for the durable cancellation updates and Activity. */
export function hostOwnedJob() {
  return inArray(adminJob.type, [...EXTENSION_WORKFLOW_JOB_TYPES]);
}

export async function isHostOwnedJob(id: string): Promise<boolean> {
  const [job] = await db
    .select({ id: adminJob.id })
    .from(adminJob)
    .where(and(eq(adminJob.id, id), hostOwnedJob()))
    .limit(1);
  return job !== undefined;
}
