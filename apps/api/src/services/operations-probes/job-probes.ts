import { ATTENTION_KEY_PATTERN } from "@openmapx/core/api-contracts";
import { dataJobMessage } from "@openmapx/core/diagnostics";
import { JOB_TYPES_WITH_OWN_ATTENTION, RESTORED_JOB_FAILURE_REASON } from "@openmapx/core/jobs";
import { sql } from "drizzle-orm";
import { db } from "../../db";
import type { KeyRule, Reading } from "../attention-observations";
import { dataJobFailureReason } from "../data-job-failure";
import type { Probe, ProbeOutput } from "../operations-sweep";
import { OPERATIONS_ITEM_TEXT, operationsItem } from "./item-text";

/** A failure older than this raises nothing; acknowledged items are kept as long. */
export const JOB_FAILURE_WINDOW_MS = 7 * 86_400_000;

/** How long Data Manager has to settle a cancelled or finished job by itself. */
const DATA_SETTLE_MINUTES = 5;

export interface JobRow {
  id: string;
  source: "application" | "data-manager";
  type: string;
  status: string;
  finishedAt: Date | null;
  error: string | null;
  initiator: string | null;
  observationReason: string | null;
}

const JOB_FAILED = "job-failed:";
const JOB_RECOVERY = "job-recovery-required:";
const JOB_RULE: KeyRule = { raiseAfter: 1, clearAfter: 1 };
const FINISHED_STATUSES = new Set(["succeeded", "partially_succeeded", "failed", "cancelled"]);
/** Types whose owning feature raises its own failure and recovery items, and a read-only job. */
const SKIPPED_TYPES = new Set<string>([
  ...JOB_TYPES_WITH_OWN_ATTENTION,
  "system.diagnostics.collect",
]);

/** Jobs another item covers: their owner's, the watchdog's or the restored-backup item. */
const skipped = (row: JobRow) =>
  SKIPPED_TYPES.has(row.type) ||
  row.initiator === "watchdog" ||
  row.error === RESTORED_JOB_FAILURE_REASON;

const inRecovery = (row: JobRow) =>
  row.source === "application"
    ? (row.status === "running" || row.status === "cancel_pending") &&
      row.observationReason === "recovery_required"
    : row.status === "interrupted" ||
      row.status === "cancel_pending" ||
      row.observationReason === "recovery_required";

/**
 * The job probe's readings. Per source and type, the newest finished job of
 * the last seven days decides `job-failed`: a failure is bad, a success or
 * partial success good, a cancellation gives no reading. Each job parked for
 * recovery, or each data job that Data Manager could not settle, raises its
 * own `job-recovery-required` until it leaves that state.
 */
export function jobReadings(
  rows: readonly JobRow[],
  now: Date,
  storedKeys: ReadonlySet<string>,
): ProbeOutput {
  const windowStart = now.getTime() - JOB_FAILURE_WINDOW_MS;
  const kept = rows.filter((row) => !skipped(row));

  const newest = new Map<string, JobRow>();
  for (const row of kept) {
    if (!FINISHED_STATUSES.has(row.status) || row.finishedAt === null) continue;
    if (row.finishedAt.getTime() < windowStart) continue;
    const key = `${JOB_FAILED}${row.source}:${row.type}`;
    const current = newest.get(key);
    if (!current?.finishedAt || current.finishedAt < row.finishedAt) newest.set(key, row);
  }

  const readings: Reading[] = [];
  for (const [key, row] of newest) {
    if (!ATTENTION_KEY_PATTERN.test(key)) continue;
    if (row.status === "failed") {
      const text = OPERATIONS_ITEM_TEXT["job-failed"]({
        type: row.type,
        jobId: row.id,
        source: row.source,
        error: row.error,
      });
      readings.push({
        key,
        kind: "bad",
        rule: JOB_RULE,
        item: operationsItem(key, "warning", text, {
          clearance: "acknowledge",
          occurrenceRef: row.id,
        }),
      });
    } else if (row.status === "succeeded" || row.status === "partially_succeeded") {
      readings.push({ key, kind: "good", rule: JOB_RULE });
    }
  }

  for (const row of kept) {
    const key = `${JOB_RECOVERY}${row.id}`;
    if (!ATTENTION_KEY_PATTERN.test(key)) continue;
    if (inRecovery(row)) {
      const text = OPERATIONS_ITEM_TEXT["job-recovery-required"]({
        type: row.type,
        jobId: row.id,
        source: row.source,
      });
      readings.push({
        key,
        kind: "bad",
        rule: JOB_RULE,
        item: operationsItem(key, "critical", text),
      });
    } else if (storedKeys.has(key)) {
      readings.push({ key, kind: "good", rule: JOB_RULE });
    }
  }

  const jobIds = new Set(rows.map((row) => row.id));
  const gone = [...storedKeys].filter(
    (key) =>
      (key.startsWith(JOB_FAILED) && !newest.has(key)) ||
      (key.startsWith(JOB_RECOVERY) && !jobIds.has(key.slice(JOB_RECOVERY.length))),
  );
  return { readings, gone };
}

type JobRowRecord = Omit<JobRow, "finishedAt" | "observationReason"> & {
  /** Milliseconds since the epoch. */
  finished_ms: number | null;
  observation_reason: string | null;
};

/**
 * The application and data jobs the job probe reads: every job finished in
 * the window, every running or cancel-pending application job with an observation and every
 * data job that Data Manager has yet to settle: an interrupted one, also once
 * its cancellation was requested, one that did not end within minutes of its
 * cancellation, and a finished one that still holds its services. A job that
 * was refused those services never started its effects and holds none.
 */
export async function readJobRows(now: Date, database: typeof db = db): Promise<JobRow[]> {
  const since = new Date(now.getTime() - JOB_FAILURE_WINDOW_MS).toISOString();
  const settledBy = new Date(now.getTime() - DATA_SETTLE_MINUTES * 60_000).toISOString();
  const unreleased = sql`(finished_at <= ${settledBy}::timestamptz AND released_at IS NULL
    AND execution_admission IS NOT NULL AND execution_progress ->> 'effectStartedAt' IS NOT NULL)`;
  const rows = await database.execute<JobRowRecord>(sql`
    SELECT id::text AS id, 'application' AS source, type, status,
      (extract(epoch FROM finished_at) * 1000)::float8 AS finished_ms, error,
      CASE WHEN payload ->> 'initiator' = 'watchdog' THEN 'watchdog' END AS initiator,
      result -> 'observation' ->> 'reason' AS observation_reason
    FROM admin_job
    WHERE (finished_at >= ${since}::timestamptz AND status IN ('succeeded', 'failed', 'cancelled'))
      OR (status IN ('running','cancel_pending') AND result -> 'observation' ->> 'reason' IS NOT NULL)
    UNION ALL
    SELECT id::text, 'data-manager', kind, status,
      (extract(epoch FROM finished_at) * 1000)::float8, ${dataJobFailureReason}, NULL,
      CASE WHEN ${unreleased} THEN 'recovery_required' END
    FROM data_manager.job
    WHERE (finished_at >= ${since}::timestamptz
        AND status IN ('succeeded', 'partially_succeeded', 'failed', 'cancelled'))
      OR status = 'interrupted'
      OR (status = 'cancel_pending' AND (execution_state ->> 'publication' = 'unknown'
        OR (execution_state ->> 'cancellationRequestedAt')::timestamptz <= ${settledBy}::timestamptz))
      OR ${unreleased}`);
  return [...rows].map((row) => {
    const finishedMs = row.finished_ms === null ? Number.NaN : Number(row.finished_ms);
    return {
      id: row.id,
      source: row.source,
      type: row.type,
      status: row.status,
      finishedAt: Number.isFinite(finishedMs) ? new Date(finishedMs) : null,
      error: row.source === "data-manager" && row.error ? dataJobMessage(row.error) : row.error,
      initiator: row.initiator,
      observationReason: row.observation_reason,
    };
  });
}

/** The probe that raises `job-failed:<source>:<type>` and `job-recovery-required:<jobId>`. */
export function createJobProbe(
  read: (now: Date) => Promise<JobRow[]> = (now) => readJobRows(now),
): Probe {
  return {
    name: "jobs",
    prefixes: [JOB_FAILED, JOB_RECOVERY],
    async run(context) {
      const rows = await read(context.now);
      const storedKeys = new Set([...context.observations.keys(), ...context.itemKeys]);
      return jobReadings(rows, context.now, storedKeys);
    },
  };
}
