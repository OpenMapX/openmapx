import {
  dataExecutionIdentitySchema,
  dataExecutionInputSchema,
} from "@openmapx/core/data-manager-contracts";
import {
  createDataManagerTransport,
  requestDataExecutionCancellation,
} from "@openmapx/core/data-manager-sdk";
import {
  ACTIVE_JOB_STATUSES,
  type DataJobStatus,
  type DataJobTrigger,
  type IntegrationTaskRunStatus,
  type JobStatus,
} from "@openmapx/core/jobs";
import { envString } from "@openmapx/core/server-env";
import { readDataManagerToken } from "@openmapx/core/service-secret-files";
import { and, count, desc, eq, inArray, or, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { db } from "../db";
import { adminJobStatusIn } from "../db/admin-job-schema";
import {
  adminJob,
  adminJobLog,
  dataManagerJob,
  dataManagerJobStage,
  integrationTaskRun,
} from "../db/schema";
import { type ActorSummary, resolveActors } from "../utils/resolve-actor";
import { publicAdminJobPayload } from "./admin-job-failure";
import { activityAdminJobResult } from "./diagnostics-report-summary";
import { extensionJobPendingRecovery, isPendingRecoveryRow } from "./extension-rollback-retry";
import { hostOwnedJob, isHostOwnedJobType } from "./host-owned-jobs";

export type ActivityJobSource = "application" | "data-manager" | "integration-task";
export type ActivityJobFilter = "active" | "completed" | "failed";

export interface ActivityJob {
  source: ActivityJobSource;
  id: string;
  type: string;
  status: string;
  payload: unknown;
  error: string | null;
  progress: number | null;
  createdBy: string | null;
  actorLabel: string;
  actor: ActorSummary | null;
  initiator?: "watchdog" | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  cancelable: boolean;
}

interface ActivityJobRow {
  source: ActivityJobSource;
  id: string;
  type: string;
  status: string;
  payload: unknown;
  error: string | null;
  progress: number | null;
  createdBy: string | null;
  initiator: "watchdog" | null;
  trigger: DataJobTrigger | null;
  triggeredByUserId: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  cancelable: boolean;
}

const CANCELABLE_APPLICATION_STATUSES = ["queued", "running"] as const;

const APPLICATION_STATUSES: Record<ActivityJobFilter, JobStatus[]> = {
  active: [...ACTIVE_JOB_STATUSES],
  completed: ["succeeded", "cancelled"],
  failed: ["failed"],
};

const DATA_MANAGER_STATUSES: Record<ActivityJobFilter, DataJobStatus[]> = {
  active: [...ACTIVE_JOB_STATUSES],
  completed: ["succeeded", "partially_succeeded", "cancelled"],
  failed: ["failed"],
};

const INTEGRATION_TASK_STATUSES: Record<ActivityJobFilter, IntegrationTaskRunStatus[]> = {
  active: ["running"],
  completed: ["succeeded"],
  failed: ["failed"],
};

/** Who started a scheduled task's run, as the Activity list names it. */
const INTEGRATION_TASK_ACTOR = { userId: null, label: "Scheduled" } as const;

/** Who started a data job, as the Activity list names it. */
export function dataManagerActor(
  trigger: DataJobTrigger,
  triggeredByUserId: string | null,
): { userId: string | null; label: string } {
  switch (trigger) {
    case "api":
      return triggeredByUserId
        ? { userId: triggeredByUserId, label: "Administrator" }
        : { userId: null, label: "API" };
    case "agent":
      return { userId: null, label: "Operations agent" };
    case "cli":
      return { userId: null, label: "Host CLI" };
    case "cron":
      return { userId: null, label: "Scheduled" };
    case "bootstrap":
      return { userId: null, label: "Bootstrap" };
  }
}

function applicationWhere(filter?: ActivityJobFilter, type?: string) {
  return and(
    filter ? inArray(adminJob.status, APPLICATION_STATUSES[filter]) : undefined,
    type ? sql`${adminJob.type} = ${type}` : undefined,
  );
}

function dataManagerWhere(filter?: ActivityJobFilter, type?: string) {
  const ordinary = filter
    ? inArray(dataManagerJob.status, DATA_MANAGER_STATUSES[filter])
    : undefined;
  return and(
    filter === "active" ? or(ordinary, dataManagerRecoveryPending()) : ordinary,
    type ? eq(dataManagerJob.kind, type) : undefined,
  );
}
function dataManagerRecoveryPending() {
  return sql<boolean>`coalesce(${dataManagerJob.status}='interrupted' AND ${dataManagerJob.finishedAt} IS NULL AND ${dataManagerJob.executionState}->>'publication'='unknown',false)`;
}
function currentDataManagerMutation(job: {
  status: string;
  finishedAt: Date | null;
  executionState: unknown;
}) {
  return (
    ["queued", "running", "cancel_pending"].includes(job.status) ||
    (job.status === "interrupted" &&
      job.finishedAt === null &&
      typeof job.executionState === "object" &&
      job.executionState !== null &&
      "publication" in job.executionState &&
      job.executionState.publication === "unknown")
  );
}

function applicationSelect(filter?: ActivityJobFilter, type?: string) {
  return db
    .select({
      source: sql<ActivityJobSource>`'application'::text`.as("source"),
      id: adminJob.id,
      type: sql<string>`${adminJob.type}`.as("type"),
      status: sql<string>`${adminJob.status}`.as("status"),
      payload: adminJob.payload,
      error: adminJob.error,
      progress: adminJob.progress,
      createdBy: adminJob.createdByUserId,
      initiator: sql<
        "watchdog" | null
      >`CASE WHEN ${adminJob.payload}->>'initiator' = 'watchdog' THEN 'watchdog' ELSE null END`.as(
        "initiator",
      ),
      trigger: sql<DataJobTrigger | null>`null::text`.as("trigger"),
      triggeredByUserId: sql<string | null>`null::text`.as("triggered_by_user_id"),
      createdAt: adminJob.createdAt,
      startedAt: adminJob.startedAt,
      finishedAt: adminJob.finishedAt,
      cancelable:
        sql<boolean>`${adminJobStatusIn(adminJob.status, CANCELABLE_APPLICATION_STATUSES)} AND NOT (${adminJob.type} = 'integration.reload' AND ${adminJob.status} = 'running') AND NOT ${hostOwnedJob()} AND NOT ${extensionJobPendingRecovery()}`.as(
          "cancelable",
        ),
    })
    .from(adminJob)
    .where(applicationWhere(filter, type));
}

function dataManagerSelect(filter?: ActivityJobFilter, type?: string) {
  return db
    .select({
      source: sql<ActivityJobSource>`'data-manager'::text`.as("source"),
      id: dataManagerJob.id,
      type: dataManagerJob.kind,
      status: sql<string>`${dataManagerJob.status}`.as("status"),
      payload: sql<unknown>`${dataManagerJob.executionInput}`.as("payload"),
      error: sql<string | null>`null::text`.as("error"),
      progress: sql<number | null>`null::integer`.as("progress"),
      createdBy: sql<string | null>`null::text`.as("created_by"),
      initiator: sql<"watchdog" | null>`null::text`.as("initiator"),
      trigger: sql<DataJobTrigger | null>`${dataManagerJob.trigger}`.as("trigger"),
      triggeredByUserId: sql<string | null>`${dataManagerJob.triggeredByUserId}`.as(
        "triggered_by_user_id",
      ),
      createdAt: dataManagerJob.admittedAt,
      startedAt: dataManagerJob.admittedAt,
      finishedAt: dataManagerJob.finishedAt,
      cancelable:
        sql<boolean>`(${dataManagerJob.status} IN ('queued','running','cancel_pending') OR ${dataManagerRecoveryPending()})`.as(
          "cancelable",
        ),
    })
    .from(dataManagerJob)
    .where(dataManagerWhere(filter, type));
}

function integrationTaskWhere(filter?: ActivityJobFilter, type?: string) {
  const separator = type?.indexOf(":") ?? -1;
  return and(
    filter ? inArray(integrationTaskRun.status, INTEGRATION_TASK_STATUSES[filter]) : undefined,
    type
      ? separator < 0
        ? sql`false`
        : and(
            eq(integrationTaskRun.integrationId, type.slice(0, separator)),
            eq(integrationTaskRun.taskName, type.slice(separator + 1)),
          )
      : undefined,
  );
}

function integrationTaskSelect(filter?: ActivityJobFilter, type?: string) {
  return db
    .select({
      source: sql<ActivityJobSource>`'integration-task'::text`.as("source"),
      id: integrationTaskRun.id,
      type: sql<string>`${integrationTaskRun.integrationId} || ':' || ${integrationTaskRun.taskName}`.as(
        "type",
      ),
      status: sql<string>`${integrationTaskRun.status}::text`.as("status"),
      payload: sql<unknown>`null::jsonb`.as("payload"),
      error: integrationTaskRun.error,
      progress: sql<number | null>`null::integer`.as("progress"),
      createdBy: sql<string | null>`null::text`.as("created_by"),
      initiator: sql<"watchdog" | null>`null::text`.as("initiator"),
      trigger: sql<DataJobTrigger | null>`null::text`.as("trigger"),
      triggeredByUserId: sql<string | null>`null::text`.as("triggered_by_user_id"),
      createdAt: integrationTaskRun.startedAt,
      startedAt: integrationTaskRun.startedAt,
      finishedAt: integrationTaskRun.finishedAt,
      cancelable: sql<boolean>`false`.as("cancelable"),
    })
    .from(integrationTaskRun)
    .where(integrationTaskWhere(filter, type));
}

function applicationActor(userId: string | null, initiator: "watchdog" | null) {
  if (userId) return { userId, label: "Administrator" };
  return initiator === "watchdog"
    ? { userId: null, label: "Watchdog" }
    : { userId: null, label: "System" };
}

export async function listActivityJobs(options: {
  filter?: ActivityJobFilter;
  type?: string;
  source?: ActivityJobSource;
  limit: number;
  offset: number;
}): Promise<{ jobs: ActivityJob[]; total: number }> {
  const limit = Math.min(Math.max(options.limit, 1), 200);
  const offset = Math.max(options.offset, 0);
  const { filter, type, source } = options;
  const appQuery = applicationSelect(filter, type);
  const dataManagerQuery = dataManagerSelect(filter, type);
  const integrationTaskQuery = integrationTaskSelect(filter, type);
  const query =
    source === "application"
      ? appQuery
      : source === "data-manager"
        ? dataManagerQuery
        : source === "integration-task"
          ? integrationTaskQuery
          : unionAll(appQuery, dataManagerQuery, integrationTaskQuery);
  const [rows, [applicationCount], [dataManagerCount], [integrationTaskCount]] = await Promise.all([
    query
      .orderBy(
        desc(
          source === "data-manager"
            ? dataManagerJob.admittedAt
            : source === "integration-task"
              ? integrationTaskRun.startedAt
              : sql.identifier("created_at"),
        ),
      )
      .limit(limit)
      .offset(offset),
    !source || source === "application"
      ? db.select({ total: count() }).from(adminJob).where(applicationWhere(filter, type))
      : [],
    !source || source === "data-manager"
      ? db.select({ total: count() }).from(dataManagerJob).where(dataManagerWhere(filter, type))
      : [],
    !source || source === "integration-task"
      ? db
          .select({ total: count() })
          .from(integrationTaskRun)
          .where(integrationTaskWhere(filter, type))
      : [],
  ]);

  const typedRows = rows as ActivityJobRow[];
  const actorOf = (row: ActivityJobRow) =>
    row.source === "integration-task"
      ? INTEGRATION_TASK_ACTOR
      : row.source === "data-manager" && row.trigger
        ? dataManagerActor(row.trigger, row.triggeredByUserId)
        : applicationActor(row.createdBy, row.initiator);
  const actors = await resolveActors(typedRows.map((row) => actorOf(row).userId));

  return {
    jobs: typedRows.map((row) => {
      const parsedActor = actorOf(row);
      const createdBy = parsedActor.userId;
      return {
        source: row.source,
        id: row.id,
        type: row.type,
        status: row.status,
        payload:
          row.source === "integration-task" ? null : publicAdminJobPayload(row.type, row.payload),
        error: row.error,
        progress: row.progress,
        createdBy,
        actorLabel: parsedActor.label,
        actor: createdBy ? (actors.get(createdBy) ?? null) : null,
        ...(row.source === "application" ? { initiator: row.initiator } : {}),
        createdAt: row.createdAt,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        cancelable: row.cancelable,
      };
    }),
    total:
      (applicationCount?.total ?? 0) +
      (dataManagerCount?.total ?? 0) +
      (integrationTaskCount?.total ?? 0),
  };
}

async function getIntegrationTaskActivityJob(id: string) {
  const [run] = await db
    .select()
    .from(integrationTaskRun)
    .where(eq(integrationTaskRun.id, id))
    .limit(1);
  if (!run) return null;
  return {
    source: "integration-task" as const,
    id: run.id,
    type: `${run.integrationId}:${run.taskName}`,
    status: run.status,
    payload: null,
    result: null,
    error: run.error,
    progress: null,
    createdBy: INTEGRATION_TASK_ACTOR.userId,
    actorLabel: INTEGRATION_TASK_ACTOR.label,
    createdAt: run.startedAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    cancelable: false,
    logs: [],
    stages: [],
  };
}

export async function getActivityJob(id: string, source: ActivityJobSource) {
  if (source === "integration-task") return getIntegrationTaskActivityJob(id);
  if (source === "application") {
    const [row] = await db.select().from(adminJob).where(eq(adminJob.id, id)).limit(1);
    if (!row) return null;
    // The runner's protocol state and log accounting never leave the API.
    const {
      protocol: _protocol,
      logEvents: _events,
      logBytes: _bytes,
      createdByUserId: createdBy,
      ...job
    } = row;
    const logs = await db
      .select({
        jobId: adminJobLog.jobId,
        seq: adminJobLog.seq,
        stream: adminJobLog.stream,
        line: adminJobLog.line,
        createdAt: adminJobLog.createdAt,
      })
      .from(adminJobLog)
      .where(eq(adminJobLog.jobId, id))
      .orderBy(adminJobLog.seq);
    const initiator =
      job.payload &&
      typeof job.payload === "object" &&
      "initiator" in job.payload &&
      job.payload.initiator === "watchdog"
        ? ("watchdog" as const)
        : null;
    return {
      ...job,
      createdBy,
      initiator,
      result: activityAdminJobResult(job.result),
      payload: publicAdminJobPayload(job.type, job.payload),
      source,
      actorLabel: applicationActor(createdBy, initiator).label,
      // A job finishing its rollback is recovered, never cancelled. Only the
      // host ends an extension lifecycle job.
      cancelable:
        CANCELABLE_APPLICATION_STATUSES.some((status) => status === job.status) &&
        !(job.type === "integration.reload" && job.status === "running") &&
        !isHostOwnedJobType(job.type) &&
        !isPendingRecoveryRow(job),
      logs,
      stages: [],
    };
  }

  const [job] = await db.select().from(dataManagerJob).where(eq(dataManagerJob.id, id)).limit(1);
  if (!job) return null;
  const stages = await db
    .select()
    .from(dataManagerJobStage)
    .where(eq(dataManagerJobStage.jobId, id))
    .orderBy(dataManagerJobStage.startedAt);
  const actor = dataManagerActor(job.trigger, job.triggeredByUserId);
  return {
    source,
    id: String(job.id),
    type: job.kind,
    status: job.status,
    payload: job.executionInput,
    result: null,
    error: null,
    progress: null,
    createdBy: actor.userId,
    actorLabel: actor.label,
    createdAt: job.admittedAt,
    startedAt: job.admittedAt,
    finishedAt: job.finishedAt,
    cancelable:
      currentDataManagerMutation(job) &&
      dataExecutionInputSchema.safeParse(job.executionInput).success,
    logs: [],
    stages,
  };
}

/** Load the receiver-owned immutable tuple; browser parameters select only the
 * visible job. The receiver persists cancellation before signaling its worker. */
export async function cancelDataManagerActivityJob(id: string): Promise<boolean> {
  const [job] = await db.select().from(dataManagerJob).where(eq(dataManagerJob.id, id)).limit(1);
  if (
    !job ||
    !currentDataManagerMutation(job) ||
    !dataExecutionInputSchema.safeParse(job.executionInput).success
  )
    return false;
  const identity = dataExecutionIdentitySchema.parse({
    id: String(job.id),
    operationKey: job.operationKey,
    fingerprint: job.executionFingerprint,
  });
  await requestDataExecutionCancellation(identity, {
    transport: createDataManagerTransport({
      baseUrl: envString("DATA_MANAGER_URL", "http://localhost:4000"),
      authToken: readDataManagerToken(),
      requestTimeoutMs: 15000,
    }),
    signal: AbortSignal.timeout(15000),
  });
  return true;
}
