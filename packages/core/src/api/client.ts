/**
 * Thin fetch wrapper for the OpenMapX API (`apps/api`).
 * All frontend data fetching goes through this client — never directly
 * to Pelias / OSRM / Valhalla.
 */

import { readBoundedResponseText } from "../http/fetchJson";
import { parseRetryAfterMs } from "../http/retry-after";
import { API_ENDPOINTS } from "./endpoints";
import { observeServerClock } from "./serverClock";

export interface ApiClientConfig {
  baseUrl: string;
  credentials?: RequestCredentials;
  headerInterceptor?: () => Record<string, string>;
  /** `"error"` refuses redirects, so headers that authenticate reach only `baseUrl`. */
  redirect?: RequestRedirect;
}

/**
 * Query parameters for a GET. A list value is sent as one repeated parameter
 * per item (`k=a&k=b`), each encoded on its own, so items may hold any
 * character, a comma included.
 */
export type ApiQueryParams = Readonly<Record<string, string | readonly string[]>>;

let _config: ApiClientConfig | null = null;

export function configureApiClient(config: ApiClientConfig): void {
  _config = config;
}

function getConfig(): ApiClientConfig {
  if (!_config) {
    return {
      baseUrl:
        typeof window !== "undefined"
          ? (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001")
          : "http://localhost:3001",
      credentials: "include",
    };
  }
  return _config;
}

/** Never read more than this from a non-2xx body; the rest is cancelled. */
const MAX_ERROR_BODY_BYTES = 64 * 1024;
/** Success bodies share the SDK's ordinary JSON ceiling unless a caller declares more. */
const DEFAULT_SUCCESS_BODY_BYTES = 8 * 1024 * 1024;
/** Upper bound for an advertised `Retry-After`, so a hostile value cannot stall the UI for days. */
const MAX_RETRY_AFTER_SECONDS = 86_400;

/**
 * Structured transport failure. The message deliberately carries only the
 * status: upstream bodies may contain account or edit details, so the parsed
 * body lives in a non-enumerable `payload` that generic logging, spreading and
 * `JSON.stringify` cannot reach. Feature code that knows the endpoint's error
 * schema parses `payload` itself.
 */
export class ApiClientError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  /** Declared for types only; installed as a non-enumerable own property below. */
  readonly payload!: unknown;

  constructor(status: number, payload: unknown, retryAfterSeconds: number | null) {
    super(`API request failed with status ${status}`);
    this.name = "ApiClientError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    Object.defineProperty(this, "payload", {
      value: payload,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }

  toJSON(): {
    name: string;
    message: string;
    status: number;
    retryAfterSeconds: number | null;
  } {
    return {
      name: this.name,
      message: this.message,
      status: this.status,
      retryAfterSeconds: this.retryAfterSeconds,
    };
  }
}

export function isApiClientError(value: unknown): value is ApiClientError {
  return value instanceof ApiClientError;
}

function isJsonMediaType(contentType: string | null): boolean {
  if (!contentType) return false;
  const essence = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return essence === "application/json" || essence.endsWith("+json");
}

/** Whole seconds a `Retry-After` header asks to wait, capped at a day; null when absent or invalid. */
export function parseRetryAfter(header: string | null): number | null {
  const delay = parseRetryAfterMs(header);
  return delay === null ? null : Math.min(Math.ceil(delay / 1000), MAX_RETRY_AFTER_SECONDS);
}

function discardBody(res: Response): void {
  // Free the socket without materializing an unbounded upstream body.
  void res.body?.cancel().catch(() => undefined);
}

async function readBoundedBody(res: Response): Promise<string | null> {
  const body = res.body;
  if (!body || typeof body.getReader !== "function") {
    // Responses without a readable stream still use a length-capped read.
    const text = await res.text().catch(() => null);
    if (text === null) return null;
    return text.length > MAX_ERROR_BODY_BYTES ? null : text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      return null;
    }
    if (chunk.done) break;
    const value = chunk.value;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_ERROR_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Single non-2xx path for every verb. A JSON body is parsed within a byte
 * bound; anything else is discarded so it can never reach a message or log.
 */
async function toApiClientError(res: Response): Promise<ApiClientError> {
  const retryAfterSeconds = parseRetryAfter(res.headers.get("retry-after"));
  if (!isJsonMediaType(res.headers.get("content-type"))) {
    discardBody(res);
    return new ApiClientError(res.status, null, retryAfterSeconds);
  }
  const text = await readBoundedBody(res);
  if (text === null || text.trim() === "") {
    return new ApiClientError(res.status, null, retryAfterSeconds);
  }
  try {
    return new ApiClientError(res.status, JSON.parse(text) as unknown, retryAfterSeconds);
  } catch {
    return new ApiClientError(res.status, null, retryAfterSeconds);
  }
}

async function readSuccessText(
  res: Response,
  signal: AbortSignal,
  maxBytes = DEFAULT_SUCCESS_BODY_BYTES,
): Promise<string> {
  if (!res.body) return "";
  return readBoundedResponseText(res, maxBytes, { label: "API response", signal });
}

async function readSuccessJson<T>(
  res: Response,
  signal: AbortSignal,
  maxBytes?: number,
): Promise<T> {
  return JSON.parse(await readSuccessText(res, signal, maxBytes)) as T;
}

async function assertOk(res: Response): Promise<void> {
  if (res.ok) return;
  throw await toApiClientError(res);
}

/** Per-request controls available to every method. */
export interface ApiRequestOptions {
  signal?: AbortSignal;
  /** Abort after this many milliseconds. Omitted means no client-side deadline. */
  timeoutMs?: number;
  /** Additional per-request headers (for example an idempotency key). */
  headers?: HeadersInit;
  /** Explicit fetch cache policy, including uncached server metadata reads. */
  cache?: RequestCache;
  /** Leaves the account's cookies out of this request, whatever the client sends. */
  credentials?: "omit";
}

/** Controls for the plain JSON methods, which read a success body whole. */
export interface ApiReadOptions extends ApiRequestOptions {
  /** Success body ceiling in bytes; defaults to 8 MiB. A larger body is refused. */
  maxBytes?: number;
}

export interface ApiResponseOptions extends ApiRequestOptions {
  /** SDK-owned status validation; `all` passes every response to the consumer. */
  acceptedStatuses?: readonly number[] | "all";
  /** SDK-owned check after all configured header sources have merged. */
  expectedRequestMediaType?: "application/octet-stream";
}

export type AdminNativeDownloadTarget = { url: string; ownership: "browser" };
export class ApiNativeDownloadUnavailableError extends Error {
  constructor(readonly reason: "runtime" | "origin" | "credentials" | "headers" | "interceptor") {
    super("Native downloads are unavailable for this API client.");
    this.name = "ApiNativeDownloadUnavailableError";
  }
}

/**
 * Raised when a request is cut short rather than answered. Kept separate from
 * `ApiClientError` because a timeout is a local decision, not a server reply,
 * and callers retry the two very differently.
 */
export class ApiRequestAbortedError extends Error {
  readonly code: "timeout" | "aborted";

  constructor(code: "timeout" | "aborted") {
    super(code === "timeout" ? "API request timed out" : "API request was aborted");
    this.name = "ApiRequestAbortedError";
    this.code = code;
  }
}

export function isApiRequestAbortedError(value: unknown): value is ApiRequestAbortedError {
  return value instanceof ApiRequestAbortedError;
}

/**
 * The API client.
 *
 * A client constructed with an explicit config uses *only* that config. This is
 * what lets the mobile background task talk to the compiled API origin with
 * `credentials: "omit"` while the browser singleton keeps sending cookies —
 * without either being able to reconfigure the other. Calls interleave freely
 * because nothing is read from module scope at request time.
 */
export class ApiClient {
  constructor(private readonly instanceConfig?: ApiClientConfig) {}

  private config(): ApiClientConfig {
    return this.instanceConfig ?? getConfig();
  }

  private buildUrl(path: string, params?: ApiQueryParams): string {
    const url = new URL(path, this.config().baseUrl);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (typeof value === "string") url.searchParams.set(key, value);
        else for (const item of value) url.searchParams.append(key, item);
      }
    }
    return url.toString();
  }

  /** A browser navigation owns the subsequent download; it cannot reproduce client headers. */
  downloadTarget(path: string): AdminNativeDownloadTarget {
    if (typeof window === "undefined") throw new ApiNativeDownloadUnavailableError("runtime");
    const cfg = this.config();
    if (cfg.headerInterceptor !== undefined)
      throw new ApiNativeDownloadUnavailableError("interceptor");
    if (cfg.credentials !== "include" && cfg.credentials !== "same-origin")
      throw new ApiNativeDownloadUnavailableError("credentials");
    try {
      const origin = new URL(window.location.origin),
        base = new URL(cfg.baseUrl || "/", origin);
      if (
        !/^https?:$/.test(base.protocol) ||
        base.origin !== origin.origin ||
        base.username ||
        base.password ||
        base.hash ||
        !path.startsWith("/") ||
        path.startsWith("//")
      )
        throw Error();
      const target = new URL(path, base);
      if (target.origin !== origin.origin || target.username || target.password || target.hash)
        throw Error();
      return { url: target.toString(), ownership: "browser" };
    } catch {
      throw new ApiNativeDownloadUnavailableError("origin");
    }
  }

  /** Native EventSource cannot omit same-origin cookies or send custom headers. */
  connectionTarget(path: string): { url: string; withCredentials: boolean } {
    const cfg = this.config();
    if ((cfg.credentials ?? "omit") === "omit")
      throw new Error("EventSource cannot honor omitted credentials");
    if (Array.from(new Headers(cfg.headerInterceptor?.()).keys()).length)
      throw new Error("EventSource cannot honor client headers");
    let target: URL;
    try {
      const base = new URL(cfg.baseUrl);
      if (
        !/^https?:$/.test(base.protocol) ||
        base.username ||
        base.password ||
        !path.startsWith("/") ||
        path.startsWith("//")
      )
        throw new Error();
      target = new URL(path, base);
      if (target.origin !== base.origin || target.username || target.password || target.hash)
        throw new Error();
    } catch {
      throw new Error("Invalid EventSource connection target");
    }
    return { url: target.toString(), withCredentials: cfg.credentials === "include" };
  }

  /**
   * Runs one fetch and consumes its response with a merged abort signal and a
   * guaranteed timer cleanup. Headers alone do not complete the request: the
   * body may still be pending when a caller aborts or the deadline passes.
   * A pending timer would otherwise keep a background task's event loop alive
   * after the session ended.
   */
  private async send<T>(
    url: string,
    init: RequestInit,
    options: ApiResponseOptions,
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const cfg = this.config();
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const abortFromCaller = () => controller.abort();
    const signals = [init.signal, options.signal];
    if (signals.some((signal) => signal?.aborted)) throw new ApiRequestAbortedError("aborted");
    for (const signal of signals)
      signal?.addEventListener("abort", abortFromCaller, { once: true });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, options.timeoutMs);
    }

    let response: Response | undefined;
    try {
      const headers = new Headers({ Accept: "application/json" });
      for (const source of [init.headers, options.headers, cfg.headerInterceptor?.()]) {
        new Headers(source).forEach((value, key) => {
          headers.set(key, value);
        });
      }
      if (
        options.expectedRequestMediaType &&
        headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          options.expectedRequestMediaType
      )
        throw new TypeError("Request media type does not match its declared byte contract");
      const sentAt = Date.now();
      response = await fetch(url, {
        ...init,
        ...(options.cache === undefined ? {} : { cache: options.cache }),
        ...(cfg.redirect === undefined ? {} : { redirect: cfg.redirect }),
        headers,
        credentials: options.credentials ?? cfg.credentials ?? "omit",
        signal: controller.signal,
      });
      observeServerClock(response.headers, sentAt, Date.now());
      const result = await consume(response, controller.signal);
      // Consumption may finish in a continuation after caller cancellation.
      // Never publish that result after the effective lifetime has ended.
      controller.signal.throwIfAborted();
      return result;
    } catch (error) {
      if (response) discardBody(response);
      if (controller.signal.aborted) {
        throw new ApiRequestAbortedError(timedOut ? "timeout" : "aborted");
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      for (const signal of signals) signal?.removeEventListener("abort", abortFromCaller);
    }
  }

  /**
   * Shared SDK boundary. The consumer runs inside the same abort/deadline
   * lifecycle as acquisition; its second argument carries the effective signal
   * for bounded readers. Returning Response early would lose that guard.
   */
  async request<T>(
    path: string,
    init: RequestInit,
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
    options: ApiResponseOptions = {},
  ): Promise<T> {
    return this.send(this.buildUrl(path), init, options, async (response, signal) => {
      if (
        options.acceptedStatuses !== "all" &&
        !options.acceptedStatuses?.includes(response.status)
      )
        await assertOk(response);
      return consume(response, signal);
    });
  }

  async get<T>(path: string, params?: ApiQueryParams, options: ApiReadOptions = {}): Promise<T> {
    return this.send(this.buildUrl(path, params), {}, options, async (res, signal) => {
      await assertOk(res);
      return readSuccessJson<T>(res, signal, options.maxBytes);
    });
  }

  /**
   * Like `get`, but returns `null` when the server responds 204 No Content.
   * Useful for "found / not found" endpoints where absence is a normal answer
   * and shouldn't be modeled as an error (e.g. an enrichment endpoint that has
   * no data for inland places).
   */
  async getOptional<T>(
    path: string,
    params?: ApiQueryParams,
    options: ApiReadOptions = {},
  ): Promise<T | null> {
    return this.send(this.buildUrl(path, params), {}, options, async (res, signal) => {
      if (res.status === 204) return null;
      await assertOk(res);
      return readSuccessJson<T>(res, signal, options.maxBytes);
    });
  }

  async post<T>(path: string, body: unknown, options: ApiReadOptions = {}): Promise<T> {
    return this.mutate<T>("POST", path, body, options);
  }

  async patch<T>(path: string, body: unknown, options: ApiReadOptions = {}): Promise<T> {
    return this.mutate<T>("PATCH", path, body, options);
  }

  async put<T>(path: string, body: unknown, options: ApiReadOptions = {}): Promise<T> {
    return this.mutate<T>("PUT", path, body, options);
  }

  async delete<T = void>(path: string, options: ApiReadOptions = {}): Promise<T> {
    return this.send(this.buildUrl(path), { method: "DELETE" }, options, async (res, signal) => {
      await assertOk(res);
      if (res.status === 204) return undefined as T;
      const text = await readSuccessText(res, signal, options.maxBytes);
      return text ? (JSON.parse(text) as T) : (undefined as T);
    });
  }

  private async mutate<T>(
    method: string,
    path: string,
    body: unknown,
    options: ApiReadOptions,
  ): Promise<T> {
    return this.send(
      this.buildUrl(path),
      {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      options,
      async (res, signal) => {
        await assertOk(res);
        return readSuccessJson<T>(res, signal, options.maxBytes);
      },
    );
  }
}

/**
 * An isolated client. Native callers use this with the compiled API origin and
 * `credentials: "omit"`, so no WebView cookie can ever ride along.
 */
export function createApiClient(config: ApiClientConfig): ApiClient {
  return new ApiClient(Object.freeze({ ...config }));
}

/** The browser singleton, still driven by `configureApiClient`. */
export const apiClient = new ApiClient();

/**
 * Build the absolute URL for an API path + query params without fetching it.
 * Useful for links the browser navigates to directly (e.g. `window.open` of a
 * redirect endpoint), where a `fetch` would defeat the purpose.
 */
export function apiUrl(path: string, params?: Record<string, string>): string {
  const cfg = getConfig();
  const url = new URL(path, cfg.baseUrl);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

// A host no real URL can name: resolving against it tells a URL that carries its
// own host from a relative path, which keeps this host.
const RELATIVE_URL_HOST = "relative.invalid";

/**
 * Rewrite an image URL to go through the backend image proxy.
 * This prevents leaking the user's IP address to external image hosts.
 * Absolute http(s) URLs in any letter case and scheme-relative `//host` URLs
 * are proxied; relative paths and other schemes (`data:`, `blob:`) are returned
 * as they came.
 */
export function proxyImageUrl(url: string): string {
  let target: URL;
  try {
    target = new URL(url, `https://${RELATIVE_URL_HOST}`);
  } catch {
    return url;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return url;
  if (target.hostname === RELATIVE_URL_HOST) return url;
  const cfg = getConfig();
  return `${cfg.baseUrl}${API_ENDPOINTS.imageProxy}?url=${encodeURIComponent(target.href)}`;
}
