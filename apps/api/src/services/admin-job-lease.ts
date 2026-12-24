import { processLogger } from "../process-logger";
import {
  ADMIN_JOB_LEASE_MS,
  type JobExecution,
  JobOwnershipLost,
  renewAdminJobClaim,
} from "./admin-job-state";

const RENEW_INTERVAL_MS = 10_000;
const RETRY_INTERVAL_MS = 2_000;
/** A running job stops this long before its lease ends, so that it never overlaps a new owner. */
const GIVE_UP_BEFORE_EXPIRY_MS = 10_000;

/**
 * Keeps a claimed job's lease alive until the returned function is called.
 *
 * `onLost` is called once when the job must stop: at once when another owner
 * has it, and otherwise only when the lease is about to end without a renewal.
 * A restart of the database takes seconds, and the lease covers that.
 */
export function holdAdminJobClaim(
  jobId: string,
  execution: JobExecution | undefined,
  onLost: (error: unknown) => void,
): () => void {
  let released = false;
  let lastFailure: unknown = new Error("The job's lease could not be renewed in time");
  let nextRenewal: NodeJS.Timeout | undefined;
  let leaseEnd: NodeJS.Timeout | undefined;

  const release = () => {
    released = true;
    clearTimeout(nextRenewal);
    clearTimeout(leaseEnd);
  };
  const lose = (error: unknown) => {
    release();
    onLost(error);
  };
  const leasedSince = (instantMs: number) => {
    clearTimeout(leaseEnd);
    leaseEnd = setTimeout(
      () => lose(lastFailure),
      instantMs + ADMIN_JOB_LEASE_MS - GIVE_UP_BEFORE_EXPIRY_MS - Date.now(),
    );
    leaseEnd.unref?.();
  };
  const renewIn = (delayMs: number) => {
    nextRenewal = setTimeout(() => void renew(), delayMs);
    nextRenewal.unref?.();
  };
  const renew = async () => {
    const sentAt = Date.now();
    try {
      await renewAdminJobClaim(jobId, execution);
      if (released) return;
      leasedSince(sentAt);
      renewIn(RENEW_INTERVAL_MS);
    } catch (error) {
      if (released) return;
      if (error instanceof JobOwnershipLost) return lose(error);
      lastFailure = error;
      processLogger.warn(
        { component: "job-runner", err: error, jobId },
        "Could not renew a job's lease; trying again",
      );
      renewIn(RETRY_INTERVAL_MS);
    }
  };

  leasedSince(Date.now());
  renewIn(RENEW_INTERVAL_MS);
  return release;
}
