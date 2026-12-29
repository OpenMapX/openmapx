import { request as httpRequest, type IncomingMessage } from "node:http";
import type { z } from "zod";
import { dataWorkerDeadline, dataWorkerSignal } from "./jobs/execution/worker-scope.js";

/**
 * Reading what another service provides to data-manager by capability.
 *
 * The provider is an extension's container, so its answer is untrusted input:
 * the body is counted while it arrives and the request is torn down once it
 * passes the caller's limit, a stalled or trickling body times out, a redirect
 * is an error, and the document must match its schema before anyone uses it.
 *
 * This is not `safeFetch*`: that client refuses private addresses, and a
 * consumed endpoint is always a platform network alias
 * (`http://openmapx-<service>:<port>`) that the platform rendered and
 * `consumedEndpoint` checked. It is plain `node:http`, which never follows a
 * redirect, rather than `fetch`, which does and cannot stop a body mid-way
 * without buffering it into a `Response` first.
 */

/** When a body sends no byte for this long, the read gives up. */
export const CAPABILITY_READ_IDLE_TIMEOUT_MS = 15_000;
const TRANSIENT_CONNECT_ERROR = /ECONNRESET|ECONNREFUSED|EPIPE|socket hang up/i;
const CONNECT_RETRIES = 2;

export interface CapabilityDocumentRequest<T> {
  /** The capability the endpoint was rendered for, named in every error. */
  capability: string;
  /** The base URL as the platform rendered it; the token goes nowhere else. */
  endpoint: string;
  /** Absolute path under the endpoint. */
  path: `/${string}`;
  /** What the document is, for errors ("speed feed"). */
  label: string;
  /** Sent as a bearer token when non-empty. */
  token?: string;
  maxBytes: number;
  /** Total time for the request, headers and body. */
  timeoutMs: number;
  idleTimeoutMs?: number;
  format: "json" | "text";
  /**
   * Runs on the text before it is parsed and returns why it is refused, or
   * null; for a bound that parsing the document would already exceed.
   */
  precheck?: (text: string) => string | null;
  /** Checked against the parsed JSON, or against the text itself. */
  schema: z.ZodType<T>;
}

export class CapabilityReadError extends Error {
  override name = "CapabilityReadError";
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** The provider's service id from its platform alias, else the host as given. */
function providerName(endpoint: URL): string {
  return endpoint.hostname.startsWith("openmapx-")
    ? endpoint.hostname.slice("openmapx-".length)
    : endpoint.hostname;
}

function headerText(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(", ") : value;
}

/** The document as text, bounded in size and time; a 3xx or any non-2xx is an error. */
function boundedGet(
  url: URL,
  headers: Record<string, string>,
  limits: { maxBytes: number; timeoutMs: number; idleTimeoutMs: number },
  fail: (message: string, status?: number) => CapabilityReadError,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let idleTimer: NodeJS.Timeout | undefined;
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      clearTimeout(idleTimer);
      outcome();
    };
    const abort = (error: Error) => {
      finish(() => reject(error));
      request.destroy();
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => abort(fail(`sent nothing for ${limits.idleTimeoutMs} ms`)),
        limits.idleTimeoutMs,
      );
    };
    const request = httpRequest(
      url,
      { method: "GET", headers, signal: dataWorkerSignal() },
      (response: IncomingMessage) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          abort(fail(`responded ${status}, a redirect, which is not followed`));
          return;
        }
        if (status < 200 || status >= 300) {
          abort(fail(`responded ${status}`, status));
          return;
        }
        const declared = Number(headerText(response.headers["content-length"]) ?? Number.NaN);
        if (Number.isFinite(declared) && declared > limits.maxBytes) {
          abort(fail(`declares ${declared} bytes, more than ${limits.maxBytes}`));
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        armIdle();
        response.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > limits.maxBytes) {
            chunks.length = 0;
            abort(fail(`exceeds ${limits.maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
          armIdle();
        });
        response.on("end", () =>
          finish(() => resolve(Buffer.concat(chunks, received).toString("utf8"))),
        );
        response.on("error", (error) => finish(() => reject(error)));
        response.on("aborted", () =>
          finish(() => reject(fail("ended before its body was complete"))),
        );
      },
    );
    const totalTimer = setTimeout(
      () => abort(fail(`took longer than ${limits.timeoutMs} ms`)),
      limits.timeoutMs,
    );
    armIdle();
    request.on("error", (error) => finish(() => reject(error)));
    request.end();
  });
}

/**
 * One document from a consumed capability endpoint, bounded and checked
 * against its schema. Every failure is a `CapabilityReadError` whose message
 * names the capability and the providing service, and never the token.
 */
export async function readCapabilityDocument<T>(
  read: CapabilityDocumentRequest<T>,
): Promise<{ text: string; document: T }> {
  const endpoint = new URL(read.endpoint);
  const prefix = `${read.capability} from ${providerName(endpoint)}: ${read.label}`;
  const fail = (message: string, status?: number) =>
    new CapabilityReadError(`${prefix} ${message}`, status);
  const url = new URL(read.path, endpoint);
  if (
    url.origin !== endpoint.origin ||
    url.username ||
    url.password ||
    (endpoint.protocol !== "http:" && endpoint.protocol !== "https:")
  )
    throw fail(`path ${read.path} is not on the endpoint`);
  const headers: Record<string, string> = {
    accept: read.format === "json" ? "application/json" : "text/csv, text/plain",
  };
  const token = read.token?.trim();
  if (token) headers.authorization = `Bearer ${token}`;

  dataWorkerSignal()?.throwIfAborted();
  const timeoutMs = Math.max(
    1,
    Math.min(read.timeoutMs, (dataWorkerDeadline() ?? Number.POSITIVE_INFINITY) - Date.now()),
  );
  const limits = {
    maxBytes: read.maxBytes,
    timeoutMs,
    idleTimeoutMs: Math.min(read.idleTimeoutMs ?? CAPABILITY_READ_IDLE_TIMEOUT_MS, timeoutMs),
  };

  let text: string | undefined;
  for (let attempt = 0; text === undefined; attempt++) {
    try {
      text = await boundedGet(url, headers, limits, fail);
    } catch (error) {
      if (error instanceof CapabilityReadError) throw error;
      const message = (error as Error)?.message ?? String(error);
      if (attempt >= CONNECT_RETRIES || !TRANSIENT_CONNECT_ERROR.test(message))
        throw fail(`could not be read: ${message}`);
    }
  }

  const refused = read.precheck?.(text);
  if (refused) throw fail(refused);
  let parsed: unknown = text;
  if (read.format === "json") {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw fail("is not JSON");
    }
  }
  const checked = read.schema.safeParse(parsed);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    const where = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw fail(`is malformed: ${issue?.message ?? "unexpected shape"}${where}`);
  }
  return { text, document: checked.data };
}
