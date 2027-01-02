import { type ZodType, z } from "zod";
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
  /** Origin where the same service answers its readers. The token never goes there. */
  readerUrl: string;
  token: string;
  /** The instance every request is meant for; another one refuses it. */
  instanceId: string;
}

export interface ConditionsAdministrationRequestOptions {
  target?: ConditionsAdministrationTarget;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Values of the request that no answer may repeat, such as a credential. */
  secrets?: readonly string[];
  schema?: ZodType;
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
}

export type ConditionsAdministrationFailure =
  /** The service answered and refused, and nothing was decided; `status` and `kind` say how. */
  | "refused"
  /** No connection was made, so nothing was sent. */
  | "unreachable"
  /**
   * The request was sent, and its answer is missing, unreadable or a failure of
   * the service: it may have taken effect.
   */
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

/** What a provider or publisher answered is a refusal of theirs, which the service passes on and decides nothing by. */
const PROVIDER = "provider";

/** The service writes for a person and repeats no value. This holds even if it ever did. */
function withoutSecrets(text: string, secrets: readonly string[]): string {
  return secrets
    .filter((secret) => secret.length > 0)
    .reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text);
}

/** Field names and enumerated values come from the contract. Renaming a
 * record key, however, could silently merge two distinct entries. */
function cleanAnswer(value: unknown, secrets: readonly string[], schema: unknown): unknown {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable)
    return cleanAnswer(value, secrets, schema.unwrap());
  if (schema instanceof z.ZodEnum || schema instanceof z.ZodLiteral) return value;
  if (typeof value === "string") return withoutSecrets(value, secrets);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const item = schema instanceof z.ZodArray ? schema.element : undefined;
    return value.map((entry) => cleanAnswer(entry, secrets, item));
  }
  const shape = schema instanceof z.ZodObject ? schema.shape : undefined;
  const entrySchema = schema instanceof z.ZodRecord ? schema.valueType : undefined;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      const fixed = shape && Object.hasOwn(shape, key);
      if (!fixed && withoutSecrets(key, secrets) !== key)
        throw new Error("Cannot safely represent a record key");
      return [key, cleanAnswer(entry, secrets, fixed ? shape[key] : entrySchema)];
    }),
  );
}

export async function conditionsAdministrationRequest<T>(
  path: string,
  options: ConditionsAdministrationRequestOptions = {},
): Promise<T> {
  const { target, schema, method = "GET", body, signal, secrets = [] } = options;
  if (!target || !schema || !PATH.test(path))
    throw new Error("A conditions administration request needs a target, a schema and a path");
  const known = [target.token, ...secrets];
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const lost = (message: string) =>
    new ConditionsAdministrationError(method === "GET" ? "invalid" : "uncertain", message);
  let response: Response;
  try {
    // Nothing of the caller's own request is passed on: no cookie, origin or address.
    response = await fetch(new URL(path, target.baseUrl), {
      method,
      body,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        ...Object.fromEntries(new Headers(options.headers)),
        accept: "application/json",
        authorization: `Bearer ${target.token}`,
        "openconditions-instance": target.instanceId,
      },
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit);
  } catch (error) {
    if (NOT_CONNECTED.has(connectionCode(error) ?? ""))
      throw new ConditionsAdministrationError("unreachable", "The service does not answer");
    throw lost("The service's answer was lost");
  }
  if (!response.ok) {
    const refusal = Refusal.safeParse(
      await readBoundedJsonResponse(response, {
        maxBytes: MAX_REFUSAL_BYTES,
        sensitive: true,
      }).catch(() => undefined),
    );
    const kind = refusal.success ? withoutSecrets(refusal.data.error, known).slice(0, 64) : null;
    // It can fail after it decided, as at the answer itself.
    if (method !== "GET" && response.status >= 500 && kind !== PROVIDER)
      throw new ConditionsAdministrationError(
        "uncertain",
        "The service failed",
        response.status,
        kind,
      );
    const retryAfter = Number(response.headers.get("retry-after") ?? Number.NaN);
    throw new ConditionsAdministrationError(
      "refused",
      refusal.success
        ? withoutSecrets(refusal.data.message, known).slice(0, MAX_MESSAGE_LENGTH)
        : "The service refused the request",
      response.status,
      kind,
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
  // Parsing leaves out what the contract does not describe.
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw lost("The service's answer does not follow its contract");
  try {
    return schema.parse(cleanAnswer(parsed.data, known, schema)) as T;
  } catch {
    throw lost("The service's answer could not be represented safely");
  }
}
