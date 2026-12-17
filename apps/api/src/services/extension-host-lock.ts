import type { HostExtensionResponse } from "@openmapx/core/api-contracts";
import { sql } from "drizzle-orm";
import type { db } from "../db";
/**
 * Who asks, where an administrator would: the update guard refuses a request
 * with an asker while an update is open, and the audit row names the host.
 */
export const HOST_EXTENSION_ORIGIN = "host";

export type RefusalReason = Extract<HostExtensionResponse, { outcome: "refused" }>["reason"];
/** A COMMIT failure can mean that only its reply was lost. */
export class UnconfirmedExtensionChange extends Error {}

/** A refusal decided here, answered with its reason. */
export class HostExtensionRefusal extends Error {
  constructor(readonly reason: RefusalReason) {
    super(reason);
  }
}

/** How long an admission waits for another one of the same extension before it is refused busy. */
const ADMISSION_LOCK_TIMEOUT = "10s";
export async function lockExtension(tx: Pick<typeof db, "execute">, id: string) {
  await tx.execute(sql`select set_config('lock_timeout', ${ADMISSION_LOCK_TIMEOUT}, true)`);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`extension-admission:${id}`},0))`,
  );
}
