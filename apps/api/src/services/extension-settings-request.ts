/**
 * The identity of one settings request. Its Idempotency-Key is bound to a
 * keyed digest of the values, so a retry with the same values answers the jobs
 * of the first attempt and a reuse with other values is refused. The digest is
 * keyed with the API's own secret: secret values never appear in a job row,
 * not even as an unkeyed hash.
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { adminAuditLog, adminJob } from "../db/schema";
import { actorUserIdOrNull } from "../utils/actor";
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

/**
 * Runs one settings request with its key held: two requests with the same key
 * run one after the other, so the second sees what the first stored, audited
 * and queued instead of storing again. The lock is transaction-scoped and is
 * released when `work` ends, however it ends. `work` uses its own connections;
 * the job queue's own lock has another key, so the two cannot deadlock.
 */
export async function withExtensionSettingsRequestLock<T>(
  actorId: string,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`extension-settings:${actorId}:${key}`},0))`,
    );
    return work();
  });
}

/** What a settings request's audit row records about its key. */
export function extensionSettingsRequestRecord(key: string, digest: string) {
  return { idempotency: { key, digest } };
}

/**
 * Whether an earlier attempt of this request stored its values, from the audit
 * row it wrote: a request that queues no job leaves no other trace. Throws when
 * the key was used for a request with other values.
 */
export async function findRecordedExtensionSettingsRequest(
  actorId: string,
  key: string,
  digest: string,
): Promise<boolean> {
  const actor = actorUserIdOrNull(actorId);
  if (!actor) return false;
  const rows = await db
    .select({ details: adminAuditLog.details })
    .from(adminAuditLog)
    .where(
      and(
        eq(adminAuditLog.action, "extension.settings.update"),
        eq(adminAuditLog.actorUserId, actor),
        sql`${adminAuditLog.details}->'idempotency'->>'key' = ${key}`,
      ),
    )
    .limit(2);
  if (rows.length === 0) return false;
  const recorded = (rows[0]?.details as { idempotency?: { digest?: unknown } } | null)?.idempotency
    ?.digest;
  if (rows.length !== 1 || recorded !== digest) throw new ExtensionSettingsRequestConflict();
  return true;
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
