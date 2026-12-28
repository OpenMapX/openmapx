import type { DataExecutionStatus } from "@openmapx/core/data-manager-contracts";
import { DataManagerHttpError } from "@openmapx/core/data-manager-sdk";
import { dataJobMessage, dataRefusalMessage } from "@openmapx/core/diagnostics";

/** An error answer of Data Manager, in words for the terminal. */
export function refusedRequest(error: DataManagerHttpError): string {
  const reason = dataRefusalMessage(error.detail ?? error.message, error.code);
  const verdict = error.status < 500 ? "refused the request" : "could not serve the request";
  return `Data Manager ${verdict} (HTTP ${error.status}): ${reason}`;
}

/** How an unsuccessful job ended, with the last message it stored. */
export function endedJob(status: DataExecutionStatus): Error {
  const reason = status.diagnostics.tail.at(-1)?.message;
  return Error(
    `Data job ${status.id} ended as ${status.status}${reason ? `: ${dataJobMessage(reason)}` : ""}`,
  );
}

/** Whether a request got no answer: only a failed connection gives the cause of a `TypeError` a code, and the transport's own limit is a `TimeoutError`. */
export function connectionFailed(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof DataManagerHttpError) return false;
    if (
      cause.name === "TimeoutError" ||
      (cause instanceof TypeError && cause.cause instanceof Error && "code" in cause.cause)
    )
      return true;
  }
  return false;
}
