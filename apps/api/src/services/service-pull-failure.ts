import { sanitizeExtensionOutputString } from "../utils/safe-log-fields";
import { ApiOpsError } from "./ops-client";

/**
 * A failed service pull as its job reports it: the agent's refusal of an image
 * (one a community service names but no anonymous client may pull, say) is
 * the last diagnostic line of the operation's failure, and becomes the job's
 * error in its own words. Any other failure is returned unchanged.
 */
export function servicePullFailure(error: unknown): unknown {
  if (!(error instanceof ApiOpsError)) return error;
  const last = error.failureResult?.diagnostics?.tail.at(-1)?.message;
  return last?.startsWith("The image ") ? new Error(sanitizeExtensionOutputString(last)) : error;
}
