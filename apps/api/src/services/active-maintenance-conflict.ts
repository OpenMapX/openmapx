import {
  ACTIVE_BACKUP_LONG_JOB_INDEX,
  ACTIVE_BACKUP_MAINTENANCE_INDEX,
  ACTIVE_DIAGNOSTICS_INDEX,
  ACTIVE_SYSTEM_MAINTENANCE_INDEX,
} from "../db/admin-job-schema";

const MAINTENANCE_INDEXES: readonly unknown[] = [
  ACTIVE_SYSTEM_MAINTENANCE_INDEX,
  ACTIVE_BACKUP_MAINTENANCE_INDEX,
  ACTIVE_BACKUP_LONG_JOB_INDEX,
  ACTIVE_DIAGNOSTICS_INDEX,
];

/** The 409 message while a long backup job, a copy or a restore test, is queued or running. */
export const LONG_BACKUP_JOB_RUNNING = "A copy or restore test is already running";

/**
 * A system update, diagnostics or scheduled backup job is already queued or
 * running, or a copy or verification when one of those was asked for.
 */
export class ActiveMaintenanceConflict extends Error {
  constructor() {
    super("A maintenance operation is already active");
  }
}

/** Recognizes the unique violation raised by one of the active-maintenance indexes. */
export function isActiveMaintenanceViolation(error: unknown): boolean {
  const source = error as {
    code?: unknown;
    constraint_name?: unknown;
    cause?: { code?: unknown; constraint_name?: unknown };
  } | null;
  const code = source?.code ?? source?.cause?.code;
  const constraint = source?.constraint_name ?? source?.cause?.constraint_name;
  return code === "23505" && MAINTENANCE_INDEXES.includes(constraint);
}
