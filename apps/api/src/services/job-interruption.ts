/**
 * The errors a job ends with when something outside it cut it short. A job
 * that ended with one of them did not fail on its own: the backup tick runs it
 * again, does not count it as failed and raises no item for it.
 */

/** Startup fails a running job the runner cannot observe again with this error. */
export const INTERRUPTED_BY_RESTART_ERROR = "interrupted by restart";

/** A backup copy or restore test whose stream or test ended while an update was active. */
export const INTERRUPTED_BY_UPDATE = "interrupted by update";

/** A backup copy whose stream was refused or cut while a configuration handoff replaced the agent. */
export const INTERRUPTED_BY_HANDOFF = "interrupted by handoff";

export const INTERRUPTED_JOB_ERRORS = [
  INTERRUPTED_BY_RESTART_ERROR,
  INTERRUPTED_BY_UPDATE,
  INTERRUPTED_BY_HANDOFF,
] as const;

/** Whether a job's stored error says a restart, an update or a handoff cut it short. */
export function interruptedJobError(error: string | null | undefined): boolean {
  return (INTERRUPTED_JOB_ERRORS as readonly (string | null | undefined)[]).includes(error);
}
