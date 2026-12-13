/**
 * The only `system.update` request the API takes: a check of the release
 * channel. Applying, finishing and reverting an update are host operations.
 */
import { HOST_MUTATING_JOB_TYPES } from "@openmapx/core/api-contracts";
import { type AdminJobType, BACKUP_JOB_TYPES } from "@openmapx/core/jobs";
import { z } from "zod";

/** Both manual and scheduled checks read release metadata independently of backups. */
export const UPDATE_CHECK_BLOCKERS = (
  ["system.update", ...HOST_MUTATING_JOB_TYPES] satisfies AdminJobType[]
).filter((type) => !(BACKUP_JOB_TYPES as readonly string[]).includes(type));

const systemUpdateCheckSchema = z.strictObject({ operation: z.literal("check") });

/** A `system.update` payload other than exactly `{ operation: "check" }`. */
export class UnsupportedSystemUpdateOperation extends Error {
  constructor() {
    super("Unsupported system update operation");
    this.name = "UnsupportedSystemUpdateOperation";
  }
}

/** Returns the check, or throws {@link UnsupportedSystemUpdateOperation} for any other payload. */
export function parseSystemUpdateCheck(payload: unknown): { operation: "check" } {
  const parsed = systemUpdateCheckSchema.safeParse(payload);
  if (!parsed.success) throw new UnsupportedSystemUpdateOperation();
  return parsed.data;
}
