import { sanitizeLogString } from "../utils/safe-log-fields";
import { ApiOpsError } from "./ops-client";

/**
 * The agent's refusal of an image, in its own words. The reference in it comes
 * from a rendered, schema-checked manifest, which allows no URL scheme, so it
 * is cleaned as a log line: the extension-output filter would take a
 * repository named `…/git:` for a URL and hide the whole sentence.
 */
export class ServicePullRefusal extends Error {
  override readonly name = "ServicePullRefusal";
}

/**
 * A failed service pull as its job reports it: when the agent refused an image
 * (one a community service names but no anonymous client may pull, say), the
 * last diagnostic line of its `runtime` failure is the job's error. Any other
 * failure, and any other error class, is returned unchanged.
 */
export function servicePullFailure(error: unknown): unknown {
  if (!(error instanceof ApiOpsError) || error.errorClass !== "runtime") return error;
  const last = error.failureResult?.diagnostics?.tail.at(-1)?.message;
  return last?.startsWith("The image ") ? new ServicePullRefusal(sanitizeLogString(last)) : error;
}
