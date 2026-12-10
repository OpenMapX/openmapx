/**
 * The closed vocabularies of the API's `admin_job` table and data-manager's
 * `data_manager.job` and `data_manager.job_stage` tables. The database CHECKs
 * on those columns are generated from these lists.
 */

/** The lifecycle of a job in either table. */
export const JOB_STATUSES = [
  "queued",
  "running",
  "cancel_pending",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** The statuses of a job its runner still owns. */
export const ACTIVE_JOB_STATUSES = ["queued", "running", "cancel_pending"] as const;
export type ActiveJobStatus = (typeof ACTIVE_JOB_STATUSES)[number];

/** The statuses a job ends in. */
export const TERMINAL_JOB_STATUSES = ["succeeded", "failed", "cancelled"] as const;
export type TerminalJobStatus = (typeof TERMINAL_JOB_STATUSES)[number];

/**
 * A data job's statuses add two to the shared ones. `partially_succeeded`
 * ends a run that published without part of its work: a transit sync with
 * feeds missing, or an Overture import whose link rebuild did not complete.
 * `interrupted` is never terminal: the execution's worker ended without a
 * recorded outcome and its publication is unknown, so the data plane stays
 * fenced until recovery settles it.
 */
export const DATA_JOB_STATUSES = [...JOB_STATUSES, "partially_succeeded", "interrupted"] as const;
export type DataJobStatus = (typeof DATA_JOB_STATUSES)[number];

/** The statuses a data job ends in. */
export const DATA_JOB_TERMINAL_STATUSES = [
  "succeeded",
  "partially_succeeded",
  "failed",
  "cancelled",
] as const;
export type DataJobTerminalStatus = (typeof DATA_JOB_TERMINAL_STATUSES)[number];

/** How a recorded stage of a transit run ended. */
export const JOB_STAGE_STATUSES = [
  "succeeded",
  "partially_succeeded",
  "failed",
  "skipped",
] as const;
export type JobStageStatus = (typeof JOB_STAGE_STATUSES)[number];

/** How one run of an integration's scheduled task ended, or that it is still running. */
export const INTEGRATION_TASK_RUN_STATUSES = ["running", "succeeded", "failed"] as const;
export type IntegrationTaskRunStatus = (typeof INTEGRATION_TASK_RUN_STATUSES)[number];

/**
 * What started a data job: the API (for an administrator or the service
 * token), the operations agent, the host CLI, data-manager's own schedule or
 * its first start. A job the API started for an administrator also names that
 * account.
 */
export const DATA_JOB_TRIGGERS = ["api", "agent", "cli", "cron", "bootstrap"] as const;
export type DataJobTrigger = (typeof DATA_JOB_TRIGGERS)[number];

/**
 * The administrative job types, named `<area>.<object>.<verb>` (or
 * `<area>.<verb>`) with an imperative verb and a singular object.
 */
export const ADMIN_JOB_TYPES = [
  "artifact.export",
  "artifact.import",
  "artifact.validate",
  "backup.copy.run",
  "backup.operation.run",
  "backup.prune",
  "backup.schedule.run",
  "backup.verify.run",
  "compose.render",
  "compose.start",
  "configuration.apply",
  "configuration.migration.apply",
  "configuration.migration.preview",
  "credential.import",
  "data.operation.run",
  "extension.disable",
  "extension.enable",
  "extension.install",
  "extension.purge",
  "extension.remove",
  "integration.binding.apply",
  "integration.reload",
  "platform.apply",
  "release.clear",
  "service.apply",
  "service.batch.run",
  "service.core.restart",
  "service.image.pull",
  "service.restart",
  "service.start",
  "service.stop",
  "standalone.install",
  "standalone.preview",
  "standalone.remove",
  "system.converge",
  "system.diagnostics.collect",
  "system.revert",
  "system.update",
] as const;
export type AdminJobType = (typeof ADMIN_JOB_TYPES)[number];

/**
 * The job types that share the host's maintenance slot: one of them is active
 * at a time, with one exception. A scheduled backup admits the slot's readers,
 * diagnostics and an update check (a `system.update` with operation `check`),
 * beside it, and they admit it; both only read.
 */
export const SYSTEM_MAINTENANCE_JOB_TYPES = [
  "system.update",
  "system.converge",
  "system.revert",
  "system.diagnostics.collect",
  "backup.schedule.run",
] as const satisfies readonly AdminJobType[];

/** The maintenance slot's member that is a backup and admits the slot's readers beside it. */
export const BACKUP_MAINTENANCE_JOB_TYPES = [
  "backup.schedule.run",
] as const satisfies readonly (typeof SYSTEM_MAINTENANCE_JOB_TYPES)[number][];

/** The maintenance slot's member that only reads; an update check reads too. */
export const MAINTENANCE_READER_JOB_TYPES = [
  "system.diagnostics.collect",
] as const satisfies readonly (typeof SYSTEM_MAINTENANCE_JOB_TYPES)[number][];

/**
 * The job types that hold the operations agent's backup-store lock for their
 * whole run, which may be hours: a manual backup operation queued behind one
 * would wait a minute for the lock and fail busy, so it is refused up front.
 */
export const BACKUP_STORE_JOB_TYPES = [
  "backup.schedule.run",
] as const satisfies readonly AdminJobType[];

/**
 * The long backup jobs that only read the store, a copy and a verification,
 * admitted one at a time. Neither holds the store lock, so backups are
 * created beside them.
 */
export const BACKUP_LONG_JOB_TYPES = [
  "backup.copy.run",
  "backup.verify.run",
] as const satisfies readonly AdminJobType[];

/** Administrative job types for backup operations and maintenance. */
export const BACKUP_JOB_TYPES = [
  "backup.operation.run",
  "backup.prune",
  "backup.schedule.run",
  "backup.copy.run",
  "backup.verify.run",
] as const satisfies readonly AdminJobType[];
export type BackupJobType = (typeof BACKUP_JOB_TYPES)[number];

/** Administrative job types that maintain their own attention items. */
export const JOB_TYPES_WITH_OWN_ATTENTION = [
  "system.update",
  "system.converge",
  "system.revert",
  ...BACKUP_JOB_TYPES,
] as const satisfies readonly AdminJobType[];

/** Administrative job types that pause host monitoring while active. */
export const MONITORING_PAUSE_JOB_TYPES = [
  "system.update",
  "system.converge",
  "system.revert",
  "backup.operation.run",
] as const satisfies readonly AdminJobType[];

export interface MonitoringPauseCandidate {
  type: string;
  status: string;
  payload: unknown;
  result: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Whether an administrative job pauses host monitoring while active. */
export function pausesMonitoring(job: MonitoringPauseCandidate): boolean {
  if (job.status !== "running" && job.status !== "cancel_pending") return false;
  if (!(MONITORING_PAUSE_JOB_TYPES as readonly string[]).includes(job.type)) return false;
  const observation = asRecord(asRecord(job.result)?.observation);
  if (observation?.reason === "recovery_required") return false;
  const operation = asRecord(job.payload)?.operation;
  if (job.type === "system.update") return operation !== "check";
  if (job.type === "backup.operation.run") return operation === "restore";
  return true;
}
