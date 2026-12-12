import type { Command } from "commander";
import z from "zod/v4";
import {
  AdminSessionError,
  type AdminSessionOptions,
  adminSessionRequest,
  withAdminSessionOptions,
} from "../lib/admin-session";
import { log, table } from "../lib/output";

const READ_TIMEOUT_MS = 30_000;
const RESPONSE_MAX_BYTES = 1024 * 1024;

/**
 * The fields this CLI reads; others are ignored and an unknown severity is
 * shown as it is, so the API of another release (during an update, after a
 * rollback) still gets its list through.
 */
const attentionListReadSchema = z.looseObject({
  items: z.array(
    z.looseObject({
      key: z.string(),
      severity: z.string(),
      title: z.string(),
      raisedAt: z.string(),
      acknowledgedAt: z.string().nullable(),
    }),
  ),
});

class HttpFailure extends Error {
  constructor(readonly status: number) {
    super(`Administrative API returned HTTP ${status}`);
  }
}
class Unreachable extends Error {}
class Unreadable extends Error {}

/** `2026-11-25T08:15:42.000Z` as `2026-11-25 08:15 UTC`. */
function minute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** Stored text comes from extensions too: no control character reaches the terminal. */
function printable(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is replaced
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

const timedOut = (error: unknown) =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Unreadable("Administrative API response unavailable");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (signal.aborted || timedOut(error)) throw signal.reason ?? error;
        throw new Unreachable("Administrative API response interrupted");
      }
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > RESPONSE_MAX_BYTES) throw new Unreadable("Response limit exceeded");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new Unreadable("Response is not JSON");
  }
}

function refusal(error: unknown, origin: string | null): string {
  if (error instanceof AdminSessionError) return error.message;
  if (error instanceof HttpFailure && error.status === 401)
    return "The session file is not valid for this API; sign in again and refresh it";
  if (error instanceof HttpFailure) return error.message;
  if (error instanceof Unreadable) return "The API returned an attention list this CLI cannot read";
  if (timedOut(error))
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
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    const response = await fetch(`${session.origin}/api/admin/attention`, {
      method: "GET",
      // The session cookie is meant for this exact origin only.
      redirect: "error",
      signal,
      headers: { ...session.headers, accept: "application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpFailure(response.status);
    }
    const value = await readJson(response, signal);
    const parsed = attentionListReadSchema.safeParse(value);
    if (!parsed.success) throw new Unreadable("Unexpected attention list");
    if (options.json) {
      // As received: fields a later release added stay in the output.
      console.log(JSON.stringify(value));
      return;
    }
    const items = parsed.data.items;
    if (items.length === 0) {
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
        items.map((item) => ({
          severity: printable(item.severity),
          key: printable(item.key),
          title: printable(item.title),
          raised: printable(minute(item.raisedAt)),
          acknowledged: item.acknowledgedAt ? printable(minute(item.acknowledgedAt)) : "—",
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
