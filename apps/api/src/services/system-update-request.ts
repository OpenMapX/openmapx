/** The caller-retained identity of an update request, kept with the job it started. */
import { createHash } from "node:crypto";
import { canonicalJson } from "@openmapx/core/ops";
import { and, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";

/** The key was first sent by this administrator with another request. */
export class SystemUpdateRequestConflict extends Error {
  constructor() {
    super("Idempotency-Key belongs to another update request");
    this.name = "SystemUpdateRequestConflict";
  }
}

export interface SystemUpdateRequest {
  actorId: string;
  key: string;
  digest: string;
}

/** Binds a key to the administrator and the request body as received. */
export function systemUpdateRequest(
  actorId: string,
  key: string,
  body: Record<string, unknown>,
): SystemUpdateRequest {
  const digest = createHash("sha256")
    .update("openmapx-system-update-request-v1\0")
    .update(canonicalJson({ actorId, body }))
    .digest("hex");
  return { actorId, key, digest };
}

/**
 * Decides a request against the jobs started under its administrator and key:
 * the job's id when one started from the same body, null when none did.
 * Throws {@link SystemUpdateRequestConflict} when the key names another
 * request.
 */
export function matchSystemUpdateRequest(
  request: SystemUpdateRequest,
  rows: ReadonlyArray<{ id: string; type: string; protocol: unknown }>,
): string | null {
  if (rows.length === 0) return null;
  const [row] = rows;
  const retained = (row?.protocol as { updateRequest?: { digest?: unknown } } | null)
    ?.updateRequest;
  if (rows.length !== 1 || row?.type !== "system.update" || retained?.digest !== request.digest)
    throw new SystemUpdateRequestConflict();
  return row.id;
}

/** The job an earlier request with this administrator and key started, if any. */
export async function findSystemUpdateRequest(
  request: SystemUpdateRequest,
  database: Pick<typeof db, "select"> = db,
): Promise<string | null> {
  const rows = await database
    .select({ id: adminJob.id, type: adminJob.type, protocol: adminJob.protocol })
    .from(adminJob)
    .where(
      and(
        sql`${adminJob.protocol}->'updateRequest'->>'actorId' = ${request.actorId}`,
        sql`${adminJob.protocol}->'updateRequest'->>'key' = ${request.key}`,
      ),
    )
    .limit(2);
  return matchSystemUpdateRequest(request, rows);
}
