import { ApiClientError, createApiClient, isApiRequestAbortedError } from "@openmapx/core";
import {
  ApiContractError,
  listAdminAttention,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import type { Command } from "commander";
import {
  AdminSessionError,
  type AdminSessionOptions,
  adminSessionRequest,
  withAdminSessionOptions,
} from "../lib/admin-session";
import { log, table } from "../lib/output";

const READ_TIMEOUT_MS = 30_000;

/** `2026-11-25T08:15:42.000Z` as `2026-11-25 08:15 UTC`. */
function minute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function refusal(error: unknown, origin: string | null): string {
  if (error instanceof AdminSessionError) return error.message;
  const status =
    error instanceof ApiClientError || error instanceof ApiContractError ? error.status : null;
  if (status === 401)
    return "The session file is not valid for this API; sign in again and refresh it";
  if (error instanceof ApiContractError)
    return "The API returned an attention list this CLI cannot read";
  if (error instanceof ApiClientError) return `Administrative API returned HTTP ${error.status}`;
  if (isApiRequestAbortedError(error))
    return `The administrative API at ${origin} did not answer within 30 seconds`;
  return origin
    ? `The administrative API at ${origin} could not be reached`
    : "The attention list is unavailable";
}

/** Prints the stored attention items, as the administrator session in `options`. */
export async function printAttention(
  options: AdminSessionOptions & { json?: boolean },
): Promise<void> {
  let origin: string | null = null;
  try {
    const session = adminSessionRequest(options);
    origin = session.origin;
    const client = createApiClient({
      baseUrl: session.origin,
      credentials: "omit",
      // The session cookie is meant for this exact origin only.
      redirect: "error",
      headerInterceptor: () => ({ ...session.headers }),
    });
    const body = unwrapAdminResponse(
      await listAdminAttention({ client, timeoutMs: READ_TIMEOUT_MS }),
    );
    if (options.json) {
      console.log(JSON.stringify(body));
      return;
    }
    if (body.items.length === 0) {
      log.ok("Nothing needs attention.");
      return;
    }
    console.log(
      table(
        [
          { key: "severity", header: "Severity" },
          { key: "key", header: "Key" },
          { key: "title", header: "Title" },
          { key: "raised", header: "Raised" },
          { key: "acknowledged", header: "Acknowledged" },
        ],
        body.items.map((item) => ({
          severity: item.severity,
          key: item.key,
          title: item.title,
          raised: minute(item.raisedAt),
          acknowledged: item.acknowledgedAt ? minute(item.acknowledgedAt) : "—",
        })),
      ),
    );
  } catch (error) {
    log.err(refusal(error, origin));
    process.exitCode = 1;
  }
}

export function registerAttentionCommand(program: Command): void {
  withAdminSessionOptions(
    program
      .command("attention")
      .description(
        "List what needs attention, as the Overview shows it, through the administrative API",
      )
      .option("--json", "Print the API's response body as JSON"),
  ).action((options: AdminSessionOptions & { json?: boolean }) => printAttention(options));
}
