import {
  DATA_JOB_STATUSES,
  DATA_JOB_TRIGGERS,
  type DataJobStatus,
  type DataJobTrigger,
  JOB_STAGE_STATUSES,
  type JobStageStatus,
} from "@openmapx/core/jobs";
import { type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * `data_manager` Postgres schema — owned by the `services/data-manager`
 * container. The `apps/api` Drizzle config generates and applies the
 * migrations because the migration toolchain currently lives there; the
 * data-manager binary connects to the same database, writes its job and feed
 * rows, and also creates and owns the PostGIS index schemas it builds.
 */
export const dataManager = pgSchema("data_manager");

/** An explicit discovery choice survives rebuilding the ambient_places schema.
 * With no row, discovery is enabled for fresh publications. */
export const ambientPlacesSetting = dataManager.table(
  "ambient_places_setting",
  {
    singleton: smallint("singleton").primaryKey().default(1),
    enabled: boolean("enabled").notNull(),
  },
  (table) => [check("ambient_places_setting_singleton_check", sql`${table.singleton} = 1`)],
);

export const job = dataManager.table(
  "job",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    /** e.g. "transit-sync", "download-osm" */
    kind: text("kind").notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    status: text("status").$type<DataJobStatus>().notNull(),
    /** What started the job. */
    trigger: text("trigger").$type<DataJobTrigger>().notNull(),
    /**
     * The administrator the API started the job for. Personal data: the API
     * clears it 90 days after the job finished, and a foreign key to "user"
     * (declared in 0001_database_objects.sql, since this schema package does
     * not see the API's tables) sets it to NULL when the account is deleted.
     */
    triggeredByUserId: text("triggered_by_user_id"),
    /**
     * Client-supplied idempotency token of a local transit sync. Replaying the
     * same key within 24 hours returns the original job instead of starting a
     * second one. NULL when the caller did not supply a key.
     */
    idempotencyKey: text("idempotency_key"),
    /** Notes outside the execution: a backup restore that closed the job
     * records `{ failureReason }`. */
    metadata: jsonb("metadata"),
    operationKey: text("operation_key").notNull().unique("job_operation_key_key"),
    operationFingerprint: text("operation_fingerprint").notNull(),
    executionFingerprint: text("execution_fingerprint").notNull(),
    admittedAt: timestamp("admitted_at", { withTimezone: true }).notNull(),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    requestedDeadlineAt: timestamp("requested_deadline_at", { withTimezone: true }),
    executionParent: jsonb("execution_parent"),
    executionInput: jsonb("execution_input").notNull(),
    executionState: jsonb("execution_state").notNull(),
    /** The execution data-manager admitted and the child bodies it reserved
     * with it: `{ execution, childReservations }`, fixed at admission. */
    executionRef: jsonb("execution_ref").notNull(),
    /** Agent operations of in-process work: reserved at admission, recorded as
     * attempted before the request and as terminal once the agent answers. */
    executionAgentOperations: jsonb("execution_agent_operations").notNull().default([]),
    /** The execution row, inserted with the job row: the parts of its admission
     * the columns above do not carry (targets, planned and reserved children,
     * origin), fixed when recorded. */
    executionAdmission: jsonb("execution_admission"),
    /** The execution row's progress: phase, effect start, settlement (with the
     * terminal it committed) and one cell per reserved child, the job's only
     * record of its children: what the child acts on, its binding and grant,
     * and data-manager's record of it (cancellation, how it last observed the
     * child). The control kernel's changes never touch `ownership_version`;
     * data-manager's own child records change it like the job's status. */
    executionProgress: jsonb("execution_progress"),
    /** How the worker ended, recorded once after its work returned or failed,
     * or by recovery for a worker that died with its process. */
    executionCompletion: jsonb("execution_completion"),
    /** When a finished job released what it held (its own lease, if any);
     * startup recovery leaves the row alone from then on. On a row without an
     * execution row, when the control prune removed the records named by its
     * key; until then it is NULL. */
    releasedAt: timestamp("released_at", { withTimezone: true }),
    ownershipVersion: integer("ownership_version").notNull().default(0),
  },
  (table) => [
    // Finished rows stay 90 days. The API's prune and the control prune's
    // sweep of restore-closed rows select by finish time.
    index("job_finished_at_idx").on(table.finishedAt),
    // The few rows a backup restore closed whose key-named files the control
    // prune has yet to sweep, in the key order it reads them.
    index("job_operation_key_idx")
      .on(table.operationKey)
      .where(sql`${table.executionAdmission} IS NULL AND ${table.releasedAt} IS NULL`),
    // The admin job listings and the last-sync lookup read one kind, newest first.
    index("job_kind_admitted_at_idx").on(table.kind, table.admittedAt),
    // Startup recovery lists these in admission order, and an exclusive
    // admission looks among them for an unfinished job.
    index("job_admitted_at_idx")
      .on(table.admittedAt)
      .where(
        sql`${table.finishedAt} IS NULL OR (${table.executionAdmission} IS NOT NULL AND ${table.releasedAt} IS NULL)`,
      ),
    // A local transit sync replays its idempotency key within 24 hours.
    index("job_idempotency_key_idx")
      .on(table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    // Deleting an account sets its jobs' actor to NULL through the foreign key.
    index("job_triggered_by_user_id_idx").on(table.triggeredByUserId),
    check("job_status_check", inValues(table.status, DATA_JOB_STATUSES)),
    check("job_trigger_check", inValues(table.trigger, DATA_JOB_TRIGGERS)),
    // Only the API names the administrator it started a job for.
    check(
      "job_triggered_by_user_id_check",
      sql`${table.triggeredByUserId} IS NULL OR ${table.trigger} = 'api'`,
    ),
    // The code bounds the progress's compact JSON at 256 KiB; jsonb's text form
    // adds a space after each separator, so it stays under twice that.
    check(
      "job_execution_bounds_check",
      sql`${table.ownershipVersion} >= 0 AND (${table.executionProgress} IS NULL OR octet_length(${table.executionProgress}::text) <= 524288)`,
    ),
    check(
      "job_execution_row_check",
      sql`(${table.executionAdmission} IS NULL) = (${table.executionProgress} IS NULL) AND (${table.executionAdmission} IS NOT NULL OR ${table.finishedAt} IS NOT NULL) AND (${table.executionCompletion} IS NULL OR ${table.executionAdmission} IS NOT NULL) AND (${table.releasedAt} IS NULL OR ${table.finishedAt} IS NOT NULL)`,
    ),
    check(
      "job_execution_shape_check",
      sql`${table.operationKey} ~ '^opk1_[A-Za-z0-9_-]{16,64}$' AND ${table.operationFingerprint} ~ '^[a-f0-9]{64}$' AND ${table.executionFingerprint} ~ '^[a-f0-9]{64}$' AND ${table.deadlineAt} > ${table.admittedAt}`,
    ),
  ],
);

/**
 * The configuration fence: while a row is `prepared`, a configuration
 * maintenance owns the data plane and no data job is admitted. The agent
 * prepares and settles it; both calls are idempotent on the same body. The
 * row is data-manager's only record of the agent's fence child: a `refused`
 * row records that the preparation was refused before anything changed, so
 * the same request is refused again.
 */
export const configurationFence = dataManager.table(
  "configuration_fence",
  {
    maintenanceId: uuid("maintenance_id").primaryKey(),
    /** The agent's prepare execution id and operation key. */
    fenceId: uuid("fence_id").notNull().unique("configuration_fence_fence_id_key"),
    operationKey: text("operation_key").notNull().unique("configuration_fence_operation_key_key"),
    candidateId: uuid("candidate_id").notNull(),
    planDigest: text("plan_digest").notNull(),
    /** The prepare request body, compared on a repeated prepare. */
    input: jsonb("input").notNull(),
    /** "prepared" | "settled" | "refused" */
    status: text("status").notNull(),
    /** "applied" | "unused" | "contained", set by the settle. */
    outcome: text("outcome"),
    preparedAt: timestamp("prepared_at", { withTimezone: true }).notNull().defaultNow(),
    /** When the row was settled or refused; a later preparation removes it after 72 hours. */
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("configuration_fence_status_prepared_key")
      .on(table.status)
      .where(sql`${table.status} = 'prepared'`),
    check(
      "configuration_fence_status_check",
      sql`(${table.status} = 'prepared' AND ${table.outcome} IS NULL AND ${table.settledAt} IS NULL) OR (${table.status} = 'settled' AND ${table.outcome} IN ('applied','unused','contained') AND ${table.settledAt} IS NOT NULL) OR (${table.status} = 'refused' AND ${table.outcome} IS NULL AND ${table.settledAt} IS NOT NULL)`,
    ),
  ],
);

/** The stages of a transit run that record a row, in pipeline order. */
export const JOB_STAGE_NAMES = [
  "prepare",
  "filter",
  "preflight",
  "compile-gbfs",
  "fetch",
  "fetch-operator",
  "validate",
  "gen-motis-config",
  "assemble-staging",
  "stage-proxy",
  "motis-import",
  "motis-health",
  "gen-full-config",
  "gen-attribution",
  "promote",
  "gc",
  // Mirror mode (TRANSIT_SOURCE=mirror) runs this instead of `fetch`: it
  // downloads the GTFS archives Transitous already cleaned.
  "mirror",
] as const;

/** `column IN (…)` over a closed set of values written as SQL literals. */
function inValues(column: AnyPgColumn, values: readonly string[]): SQL {
  if (values.some((value) => !/^[a-z][a-z_-]*$/.test(value))) throw Error("Unsafe value literal");
  return sql`${column} IN (${sql.raw(values.map((value) => `'${value}'`).join(","))})`;
}

export const jobStage = dataManager.table(
  "job_stage",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    jobId: uuid("job_id").notNull(),
    stage: text("stage").notNull(),
    status: text("status").$type<JobStageStatus>().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    durationMs: integer("duration_ms").notNull(),
    message: text("message"),
    error: jsonb("error"),
    artifacts: jsonb("artifacts"),
  },
  // Deleting a job cascades here once per job row, and the job detail views
  // read stages by job. Without this index each of those is a full table scan.
  (table) => [
    foreignKey({
      name: "job_stage_job_id_fkey",
      columns: [table.jobId],
      foreignColumns: [job.id],
    }).onDelete("cascade"),
    index("job_stage_job_id_idx").on(table.jobId),
    check("job_stage_stage_check", inValues(table.stage, JOB_STAGE_NAMES)),
    check("job_stage_status_check", inValues(table.status, JOB_STAGE_STATUSES)),
  ],
);

/** One row per transit feed source, keyed by its region and source name. */
export const feedState = dataManager.table(
  "feed_state",
  {
    /** e.g. "de" */
    region: text("region").notNull(),
    /** Source name from feeds/<region>.json */
    name: text("name").notNull(),
    lastFetchedAt: timestamp("last_fetched_at", { withTimezone: true }),
    lastImportedAt: timestamp("last_imported_at", { withTimezone: true }),
    /** sha256 of the latest fetched archive */
    hash: text("hash"),
    /** "ok" | "warning" | "error" */
    validationStatus: text("validation_status"),
    validationMessage: text("validation_message"),
    /** "active" | "stale" | "failed" | "unknown" */
    status: text("status").notNull().default("unknown"),
    /**
     * Number of consecutive validation failures since the last successful
     * validation. Reset to 0 on `validation_status = 'ok'`. Drives the
     * staleness alert: at 3 or more consecutive failures it emits a
     * structured warning and, optionally, a GitHub issue.
     */
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  },
  (table) => [
    primaryKey({ name: "feed_state_pkey", columns: [table.region, table.name] }),
    check("feed_state_status_check", sql`${table.status} IN ('active','stale','failed','unknown')`),
    check(
      "feed_state_validation_status_check",
      sql`${table.validationStatus} IN ('ok','warning','error')`,
    ),
  ],
);

/**
 * The Overture places release each region last imported. `links_pending`
 * means the release is live but its link rebuild did not complete.
 */
export const overtureRelease = dataManager.table(
  "overture_release",
  {
    region: text("region").notNull(),
    release: text("release").notNull(),
    importedAt: timestamp("imported_at", { withTimezone: true }).notNull(),
    /** "imported" | "links_pending" */
    status: text("status").notNull(),
  },
  (table) => [
    primaryKey({ name: "overture_release_pkey", columns: [table.region] }),
    check("overture_release_status_check", sql`${table.status} IN ('imported','links_pending')`),
  ],
);

/** Durable physical offline-package work. Opaque principals live only in the owner table. */
export const offlinePackageJob = dataManager.table(
  "offline_package_job",
  {
    id: uuid("id").primaryKey(),
    requestKey: text("request_key").notNull(),
    packageId: text("package_id").notNull(),
    request: jsonb("request").notNull(),
    status: text("status").notNull(),
    manifest: jsonb("manifest"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("offline_package_job_request_key_live_key")
      .on(table.requestKey)
      .where(sql`${table.status} IN ('preparing', 'ready-to-download')`),
    index("offline_package_job_status_created_at_idx").on(table.status, table.createdAt),
    index("offline_package_job_package_id_idx").on(table.packageId),
    check(
      "offline_package_job_status_check",
      sql`${table.status} IN ('preparing','ready-to-download','failed','expired')`,
    ),
  ],
);

/** Many opaque principals may independently own/account for one deduplicated physical job. */
export const offlinePackageJobOwner = dataManager.table(
  "offline_package_job_owner",
  {
    jobId: uuid("job_id").notNull(),
    principal: text("principal").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "offline_package_job_owner_pkey",
      columns: [table.jobId, table.principal],
    }),
    foreignKey({
      name: "offline_package_job_owner_job_id_fkey",
      columns: [table.jobId],
      foreignColumns: [offlinePackageJob.id],
    }).onDelete("cascade"),
    index("offline_package_job_owner_principal_idx").on(table.principal),
  ],
);

/** Logical retention is charged once per principal/reference even when bytes are shared. */
export const offlinePackageArtifactReference = dataManager.table(
  "offline_package_artifact_reference",
  {
    principal: text("principal").notNull(),
    packageId: text("package_id").notNull(),
    byteLength: bigint("byte_length", { mode: "number" }).notNull(),
    retainedAt: timestamp("retained_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "offline_package_artifact_reference_pkey",
      columns: [table.principal, table.packageId],
    }),
    index("offline_package_artifact_reference_package_id_idx").on(table.packageId),
    index("offline_package_artifact_reference_principal_retained_at_idx").on(
      table.principal,
      table.retainedAt,
    ),
  ],
);
