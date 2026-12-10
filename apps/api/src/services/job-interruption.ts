/**
 * The errors a job ends with when something outside it cut it short. A job
 * that ended with one of them did not fail on its own: the backup tick runs it
 * again and raises no item for it.
 */

/** Startup fails a running job the runner cannot observe again with this error. */
export const INTERRUPTED_BY_RESTART_ERROR = "interrupted by restart";

/** A backup copy or restore test whose stream or test ended while an update was active. */
export const INTERRUPTED_BY_UPDATE = "interrupted by update";

/** Whether a job's stored error says it was cut short by a restart or an update. */
export function interruptedJobError(error: string | null | undefined): boolean {
  return error === INTERRUPTED_BY_RESTART_ERROR || error === INTERRUPTED_BY_UPDATE;
}
