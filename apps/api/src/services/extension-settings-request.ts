/**
 * The identity of one settings request. Its Idempotency-Key is bound to a
 * keyed digest of the values, so a retry with the same values answers the jobs
 * of the first attempt and a reuse with other values is refused. The digest is
 * keyed with the API's own secret: secret values never appear in a job row,
 * not even as an unkeyed hash.
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { apiKeyedDigest } from "./admin-job-digest";

export class ExtensionSettingsRequestConflict extends Error {
  readonly code = "IDEMPOTENCY_KEY_REUSED" as const;
  constructor() {
    super("Idempotency-Key belongs to a settings request with other values");
  }
}

export function extensionSettingsRequestDigest(
  extensionId: string,
  values: Record<string, string>,
): string {
  return apiKeyedDigest("extension-settings-request", { extensionId, values });
}

/** The payload that binds an integration reload to the request that asked for it. */
export function extensionSettingsReloadPayload(actorId: string, key: string, digest: string) {
  return { extensionSettingsRequest: { actorId, key, digest } };
}

/**
 * The integration reload an earlier attempt of this request enqueued, or null.
 * Throws when the key was used for a request with other values.
 */
export async function findExtensionSettingsReload(
  actorId: string,
  key: string,
  digest: string,
): Promise<string | null> {
  const rows = await db
    .select({ id: adminJob.id, payload: adminJob.payload })
    .from(adminJob)
    .where(
      and(
        eq(adminJob.type, "integration.reload"),
        sql`${adminJob.payload}->'extensionSettingsRequest'->>'actorId' = ${actorId}`,
        sql`${adminJob.payload}->'extensionSettingsRequest'->>'key' = ${key}`,
      ),
    )
    .limit(2);
  if (rows.length === 0) return null;
  const recorded = (rows[0]?.payload as { extensionSettingsRequest?: { digest?: unknown } })
    ?.extensionSettingsRequest?.digest;
  if (rows.length !== 1 || recorded !== digest) throw new ExtensionSettingsRequestConflict();
  return rows[0]?.id ?? null;
}
