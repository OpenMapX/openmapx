import { and, eq, isNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { db as defaultDb } from "../db/index.js";
import { dataSubjectRequestPreservation } from "../db/schema.js";

type PreservationTransaction = Parameters<Parameters<typeof defaultDb.transaction>[0]>[0];

export interface PreservationCandidate {
  registrationId: string;
  sourceCutoffAt: Date;
  status: string;
  releasedAt: Date | null;
}

export function preservationHoldsCandidate(
  row: PreservationCandidate,
  registrationId: string,
  candidateTimestamp: Date,
): boolean {
  return (
    row.registrationId === registrationId &&
    row.status === "held" &&
    row.releasedAt === null &&
    candidateTimestamp.getTime() <= row.sourceCutoffAt.getTime()
  );
}

export function preservationReleaseTransition(
  status: string,
  releasedAt: Date | null,
  action: "capture" | "release",
): { status: string; released: boolean } {
  if (action === "capture")
    return status === "released"
      ? { status, released: false }
      : { status: "captured", released: false };
  return releasedAt || status === "released"
    ? { status: "released", released: false }
    : { status: "released", released: true };
}

export type PreservationBlockingStatus = "held" | "action_required";

const BLOCKING_STATUS_LITERALS: Record<PreservationBlockingStatus, string> = {
  held: "'held'",
  action_required: "'action_required'",
};

/** The closed set of statuses renders as fixed literals, never caller text. */
function blockingStatusCondition(statuses: readonly PreservationBlockingStatus[]): SQL {
  const literals = [...new Set(statuses)].map((status) => BLOCKING_STATUS_LITERALS[status]);
  return sql.raw(literals.length === 1 ? `= ${literals[0]}` : `in (${literals.join(", ")})`);
}

// An older assisted case can lack the separate reference. Until it closes,
// keep candidates in scope rather than guessing which account it names.
export function unresolvedAccount(alias: "preservation_request" | "active" | "handler_request") {
  const request = sql.raw(alias);
  return sql`(${request}.user_id is null and ${request}.preservation_user_id is null
    and ${request}.locator_type = 'user_id' and ${request}.locator_ciphertext is not null
    and ${request}.account_state <> 'deleted')`;
}

/**
 * SQL guard for a source retention DELETE. Keeping the hold check in the same
 * statement as the delete prevents a capture/release worker from creating a
 * check-then-delete window. Explicit account erasure does not use this guard.
 *
 * The request FK supplies the exact internal user ID. Callers with an opaque
 * or external locator must use a source-specific digest predicate instead of
 * treating this helper as evidence that preservation is enforced.
 */
export function preservationAllowsDeletion(input: {
  registrationId: string;
  candidateTimestamp: SQLWrapper;
  subjectIds: readonly SQLWrapper[];
  /**
   * Hold statuses that keep the rows. An `operator_task` registration's hold
   * becomes `action_required` while the operator still has to preserve the
   * rows by hand, so its source must also stay through that status.
   */
  blockingStatuses?: readonly PreservationBlockingStatus[];
}): SQL {
  if (input.subjectIds.length === 0)
    throw new Error("A preservation deletion guard requires an exact subject locator");
  const blockingStatuses = input.blockingStatuses ?? ["held"];
  if (blockingStatuses.length === 0)
    throw new Error("A preservation deletion guard requires a blocking hold status");
  const subjectMatch = sql.join(
    input.subjectIds.map(
      (subjectId) =>
        sql`preservation_request.user_id = ${subjectId} or preservation_request.preservation_user_id = ${subjectId}`,
    ),
    sql` or `,
  );
  return sql`not exists (
    select 1
    from data_subject_request_preservation preservation
    inner join data_subject_request preservation_request
      on preservation_request.id = preservation.request_id
    where preservation.registration_id = ${input.registrationId}
      and preservation.status ${blockingStatusCondition(blockingStatuses)}
      and preservation.released_at is null
      and preservation.source_cutoff_at >= ${input.candidateTimestamp}
      and (${subjectMatch} or ${unresolvedAccount("preservation_request")})
  )`;
}

/**
 * Serialize request intake with source retention. The lock is deliberately a
 * separate statement: under PostgreSQL READ COMMITTED, a DELETE statement
 * that waited inside a CTE would retain the snapshot taken before the hold
 * committed. The callback's first statement therefore sees the committed
 * preservation rows after acquiring the lock.
 */
export async function withPreservationRetentionLock<T>(
  database: typeof defaultDb,
  callback: (transaction: PreservationTransaction) => Promise<T>,
): Promise<T> {
  return database.transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(1330464848, 1380275027)`);
    return callback(transaction);
  });
}

export async function capturePreservation(input: {
  id: string;
  database?: typeof defaultDb;
}): Promise<void> {
  const database = input.database ?? defaultDb;
  await database
    .update(dataSubjectRequestPreservation)
    .set({ capturedAt: new Date(), status: "captured" })
    .where(
      and(
        eq(dataSubjectRequestPreservation.id, input.id),
        isNull(dataSubjectRequestPreservation.capturedAt),
        isNull(dataSubjectRequestPreservation.releasedAt),
      ),
    );
}

export async function releasePreservation(input: {
  id: string;
  database?: typeof defaultDb;
}): Promise<void> {
  const database = input.database ?? defaultDb;
  await database
    .update(dataSubjectRequestPreservation)
    .set({ releasedAt: new Date(), status: "released" })
    .where(
      and(
        eq(dataSubjectRequestPreservation.id, input.id),
        isNull(dataSubjectRequestPreservation.releasedAt),
      ),
    );
}
