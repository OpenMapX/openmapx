import { Readable } from "node:stream";
import { type Dispatcher, request } from "undici";
import type { ZodType } from "zod";
import { readBoundedJsonResponse } from "../http/fetchJson";
import { Refusal } from "./generated/models/refusal.zod";

/**
 * Server-side calls to the administration API of the installed OpenConditions
 * service. Whoever holds the token controls that instance: this module stays
 * out of browser bundles, and nothing it throws or returns carries the token.
 */
export interface ConditionsAdministrationTarget {
  /** Origin of the service's administration listener. */
  baseUrl: string;
  token: string;
  /** The instance every request is meant for; another one refuses it. */
  instanceId: string;
}

export interface ConditionsAdministrationRequestOptions {
  target?: ConditionsAdministrationTarget;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Values of the request that no error may repeat, such as a credential. */
  secrets?: readonly string[];
  schema?: ZodType;
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
}

export type ConditionsAdministrationFailure =
  /** The service answered and refused; `status` and `kind` say how. */
  | "refused"
  /** No connection was made, so nothing was sent. */
  | "unreachable"
  /** The request was sent and its answer is missing or unreadable: it may have taken effect. */
  | "uncertain"
  /** A read whose answer is missing or is not the contract's. */
  | "invalid";

export class ConditionsAdministrationError extends Error {
  constructor(
    readonly failure: ConditionsAdministrationFailure,
    message: string,
    readonly status: number | null = null,
    readonly kind: string | null = null,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "ConditionsAdministrationError";
  }
}

const PATH = /^\/admin\/v1\/[a-z0-9/?=&%._~+-]+$/i;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Previews name every feed with its terms. */
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
const MAX_REFUSAL_BYTES = 64 * 1024;
const MAX_MESSAGE_LENGTH = 2_000;
/** What fails before a byte of the request is written. */
const NOT_CONNECTED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function connectionCode(error: unknown): string | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    if ("code" in current && typeof current.code === "string") return current.code;
    if (current instanceof AggregateError) return connectionCode(current.errors[0]);
  }
  return undefined;
}

/** A refusal is written for a person and repeats no value. This holds even if it ever did. */
function withoutSecrets(text: string, secrets: readonly string[]): string {
  return secrets
    .filter((secret) => secret.length > 0)
    .reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text)
    .slice(0, MAX_MESSAGE_LENGTH);
}

export async function conditionsAdministrationRequest<T>(
  path: string,
  options: ConditionsAdministrationRequestOptions = {},
): Promise<T> {
  const { target, schema, method = "GET", body, signal, secrets = [] } = options;
  if (!target || !schema || !PATH.test(path))
    throw new Error("A conditions administration request needs a target, a schema and a path");
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const lost = (message: string) =>
    new ConditionsAdministrationError(method === "GET" ? "invalid" : "uncertain", message);
  let response: Response;
  try {
    // Nothing of the caller's own request is passed on: no cookie, origin or address.
    // `fetch` adds `Sec-Fetch-Mode` by itself, by which the service tells a browser
    // and refuses it. This sends the headers named here and follows no redirect.
    const answer = await request(new URL(path, target.baseUrl), {
      method: method as Dispatcher.HttpMethod,
      body: body instanceof ReadableStream ? Readable.fromWeb(body as never) : (body as string),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        ...Object.fromEntries(new Headers(options.headers)),
        accept: "application/json",
        authorization: `Bearer ${target.token}`,
        "openconditions-instance": target.instanceId,
      },
    });
    response = new Response(Readable.toWeb(answer.body) as ReadableStream, {
      status: answer.statusCode,
      headers: Object.entries(answer.headers).flatMap(([name, value]) =>
        [value ?? []].flat().map((one): [string, string] => [name, one]),
      ),
    });
  } catch (error) {
    if (NOT_CONNECTED.has(connectionCode(error) ?? ""))
      throw new ConditionsAdministrationError("unreachable", "The service does not answer");
    throw lost("The service's answer was lost");
  }
  if (response.status < 400 && !response.ok) {
    await response.body?.cancel().catch(() => {});
    throw lost("The service answered with a redirect");
  }
  if (!response.ok) {
    const refusal = Refusal.safeParse(
      await readBoundedJsonResponse(response, {
        maxBytes: MAX_REFUSAL_BYTES,
        sensitive: true,
      }).catch(() => undefined),
    );
    const retryAfter = Number(response.headers.get("retry-after") ?? Number.NaN);
    throw new ConditionsAdministrationError(
      "refused",
      refusal.success
        ? withoutSecrets(refusal.data.message, [target.token, ...secrets])
        : "The service refused the request",
      response.status,
      refusal.success ? refusal.data.error.slice(0, 64) : null,
      Number.isSafeInteger(retryAfter) && retryAfter >= 0 ? retryAfter : null,
    );
  }
  let answer: unknown;
  try {
    answer = await readBoundedJsonResponse(response, {
      maxBytes: MAX_ANSWER_BYTES,
      sensitive: true,
    });
  } catch {
    throw lost("The service's answer could not be read");
  }
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw lost("The service's answer does not follow its contract");
  return parsed.data as T;
}
