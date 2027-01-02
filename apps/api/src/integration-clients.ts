import { randomUUID } from "node:crypto";
import {
  configuredJsonMaxBytes,
  DEFAULT_FETCH_TIMEOUT_MS,
  FetchJsonHttpError,
  hasPotentiallyCredentialBearingHeaders,
  readBoundedJsonResponse,
} from "@openmapx/core";
import { HttpDestinationError } from "@openmapx/core/http/safe-fetch-error";
import { parseRetryAfterMs } from "@openmapx/core/retry-after";
import type {
  BinaryHttpResponse,
  CacheClient,
  HttpClientOptions,
  HttpResponse,
  Logger,
  ResponseOptions,
  StreamHttpResponse,
} from "@openmapx/integration-framework";
import type { SendingHttpClient } from "@openmapx/integration-framework/backup-target";
import type { FastifyInstance } from "fastify";
import { redis } from "./redis";
import { cacheInvalidation, withDeadline } from "./services/cache-invalidation";
import { policyChanged, providerNamespace } from "./services/provider-access";
import { BoundedSingleFlight } from "./utils/bounded-single-flight";
import { httpCacheKey } from "./utils/http-cache-key";
import {
  boundedIntegrationResponseStream,
  bufferIntegrationResponse,
} from "./utils/integration-http-response";
import {
  assertIntegrationHttpDestination,
  createIntegrationHttpTransport,
  fetchIntegrationResponse,
  type IntegrationHttpPolicy,
} from "./utils/integration-http-transport";
import { createIntegrationLogger } from "./utils/integration-logger";

const integrationSingleFlight = new BoundedSingleFlight(1_000);

function cacheTtlWithJitter(ttlSeconds: number): number {
  if (ttlSeconds < 60) return ttlSeconds;
  return Math.max(1, Math.round(ttlSeconds * (0.9 + Math.random() * 0.2)));
}

/**
 * Caller headers outside the representation-header allowlist may carry a credential.
 * Such requests refuse every redirect so the header never reaches another origin.
 * A User-Agent identifies the client, as the core JSON helper sends it, and is no credential.
 */
function redirectPolicyFor(headers: Record<string, string> | undefined): "error" | undefined {
  const callerHeaders = headers
    ? Object.fromEntries(
        Object.entries(headers).filter(([name]) => name.toLowerCase() !== "user-agent"),
      )
    : undefined;
  return hasPotentiallyCredentialBearingHeaders(callerHeaders) ? "error" : undefined;
}

/** How long a `send` with no total deadline may go without a byte sent or received. */
export const DEFAULT_SEND_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Aborts `controller` once `idleMs` pass without `touch()`. `stop()` ends the
 * watch; it holds no reference that keeps the process alive.
 */
function idleWatch(controller: AbortController, idleMs: number | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const touch = () => {
    if (idleMs === undefined || stopped) return;
    clearTimeout(timer);
    timer = setTimeout(
      () =>
        controller.abort(new Error(`integration HTTP request was idle for more than ${idleMs} ms`)),
      idleMs,
    );
    timer.unref?.();
  };
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };
  return { touch, stop };
}

/** `source`, touching `touch` at every chunk read; `finish` runs once it ends, fails or is cancelled. */
function watchedStream(
  source: ReadableStream<Uint8Array>,
  touch: () => void,
  finish: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          touch();
          if (done) {
            finish();
            controller.close();
          } else controller.enqueue(value);
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      async cancel(reason) {
        finish();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** The largest piece of a request body `send` hands the connection at once under an idle limit. */
const SEND_SLICE_BYTES = 64 * 1024;

/**
 * The body as a pull stream of slices of at most `SEND_SLICE_BYTES`, with its
 * byte length when it is known up front (text and bytes).
 */
function slicedBody(body: ReadableStream<Uint8Array> | Uint8Array | string): {
  stream: ReadableStream<Uint8Array>;
  length: number | null;
} {
  const reader = body instanceof ReadableStream ? body.getReader() : null;
  let pending: Uint8Array =
    typeof body === "string"
      ? new TextEncoder().encode(body)
      : body instanceof Uint8Array
        ? body
        : new Uint8Array(0);
  const length = reader ? null : pending.byteLength;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        while (pending.byteLength === 0) {
          if (!reader) {
            controller.close();
            return;
          }
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          pending = value;
        }
        controller.enqueue(pending.subarray(0, SEND_SLICE_BYTES));
        pending = pending.subarray(SEND_SLICE_BYTES);
      },
      cancel: (reason) => reader?.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return { stream, length };
}

export function createHttpClient(
  _log: Logger,
  policy: IntegrationHttpPolicy = {},
): SendingHttpClient & { dispose(): Promise<void> } {
  const transport = createIntegrationHttpTransport(policy);
  const signalFor = (options?: HttpClientOptions, operationSignal = options?.signal) => {
    const timeout = AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
    return operationSignal ? AbortSignal.any([operationSignal, timeout]) : timeout;
  };
  const sensitive = !!policy.authorization || !!policy.authenticated;
  const readJson = async <T>(response: Response, maxBytes: number, signal?: AbortSignal) => {
    const remote = policy.authenticated?.();
    try {
      return await readBoundedJsonResponse<T>(response, {
        maxBytes,
        label: "integration HTTP response",
        sensitive,
        signal,
      });
    } catch (error) {
      if (!signal?.aborted) remote?.report("response");
      throw error;
    }
  };
  const urlFor = (url: string, options?: HttpClientOptions) => {
    // URL canonicalization erases dot segments before the destination guard sees them.
    if (
      policy.rejectAmbiguousUrls &&
      ([...url].some((c) => c.charCodeAt(0) <= 32) ||
        /(?:\\|\/(?:\.|%2e){1,2}(?:\/|$))/i.test(url.split(/[?#]/, 1)[0] ?? ""))
    )
      throw new HttpDestinationError();
    const parsed = new URL(url);
    if (options?.params) {
      for (const [key, value] of Object.entries(options.params)) {
        if (value !== undefined) parsed.searchParams.set(key, String(value));
      }
    }
    return parsed;
  };
  const selectedHeaders = (
    response: Response,
    allowlist: readonly string[] | undefined,
  ): Readonly<Record<string, string>> => {
    const selected: Record<string, string> = {};
    for (const requested of allowlist ?? []) {
      const key = requested.toLowerCase();
      const value = response.headers.get(requested);
      if (value !== null) selected[key] = value;
    }
    return selected;
  };
  const jsonRequest = async <T>(
    url: string,
    init: RequestInit,
    options: HttpClientOptions | undefined,
    signal: AbortSignal,
  ): Promise<T> => {
    const response = await fetchIntegrationResponse(
      url,
      init,
      signal,
      redirectPolicyFor(options?.headers),
      policy,
      transport,
      options?.beforeDispatch,
    );
    if (!response.ok) {
      // Only getResponse opts into handling a missing record.
      if (response.status === 404) policy.authenticated?.()?.report("response");
      await response.body?.cancel().catch(() => {});
      // Provider keys often sit in the query string, so the message never names the URL.
      throw new FetchJsonHttpError(
        `HTTP ${response.status}${!sensitive && response.statusText ? ` ${response.statusText}` : ""}`,
        response.status,
        parseRetryAfterMs(response.headers.get("retry-after")) ?? undefined,
      );
    }
    const data = await readJson<T>(
      response,
      options?.maxResponseBytes ?? configuredJsonMaxBytes(),
      signal,
    );
    await policy.revalidate?.();
    if (
      policy.allowDestination?.(new URL(url), {
        method: init.method ?? "GET",
        headers: new Headers(init.headers),
        hasBody: init.body != null,
      }) === false
    )
      throw new HttpDestinationError();
    policy.completed?.(new URL(url));
    return data;
  };
  const request = async (
    url: string,
    options: ResponseOptions,
    init: RequestInit = {},
  ): Promise<{ response: Response; signal: AbortSignal }> => {
    const signal = signalFor(options);
    const initialUrl = urlFor(url, options).toString();
    const redirect = options.redirect ?? redirectPolicyFor(options.headers);
    const response = await fetchIntegrationResponse(
      initialUrl,
      { ...init, headers: init.headers ?? options.headers },
      signal,
      redirect,
      policy,
      transport,
      options?.beforeDispatch,
    );
    return { response, signal };
  };
  const boundedResponse = async <T>(
    response: Response,
    options: ResponseOptions,
    signal: AbortSignal,
  ): Promise<HttpResponse<T>> => {
    const stream = boundedIntegrationResponseStream(response, options, signal);
    const headers = new Headers(response.headers);
    if (!headers.has("content-type") && options.fallbackContentType) {
      headers.set("content-type", options.fallbackContentType);
    }
    const body = await readJson<T>(new Response(stream, { headers }), options.maxBytes, signal);
    return {
      status: response.status,
      headers: selectedHeaders(response, options.responseHeaders),
      body,
    };
  };
  const textResponse = async (
    url: string,
    options: ResponseOptions,
    init?: RequestInit,
  ): Promise<HttpResponse<string>> => {
    const { response, signal } = await request(url, options, init);
    const stream = boundedIntegrationResponseStream(response, options, signal, true);
    return {
      status: response.status,
      headers: selectedHeaders(response, options.responseHeaders),
      body: new TextDecoder().decode(await bufferIntegrationResponse(stream)),
    };
  };
  return {
    dispose: () => transport.dispose({ force: true }),
    async get<T>(url: string, options?: HttpClientOptions): Promise<T> {
      const u = urlFor(url, options);

      if (
        options?.cache?.ttl &&
        !policy.completed &&
        !options.beforeDispatch &&
        policy.authorization?.origin !== u.origin
      ) {
        const request = { method: "GET", headers: new Headers(options.headers) };
        const revision = providerNamespace();
        const check = async () => {
          await policy.revalidate?.();
          if (
            revision !== providerNamespace() ||
            policyChanged() ||
            policy.allowDestination?.(u, request) === false
          )
            throw new HttpDestinationError();
        };
        await assertIntegrationHttpDestination(u.toString(), policy, signalFor(options), request);
        const cacheKey = httpCacheKey(u.toString(), options?.headers) + providerNamespace();
        const cacheTtl = options.cache.ttl;
        const epoch = await cacheInvalidation.captureEpoch();
        if (redis) {
          try {
            const cached = await withDeadline(redis.get(cacheKey));
            if (cached) {
              const maxBytes = options.maxResponseBytes ?? configuredJsonMaxBytes();
              if (Buffer.byteLength(cached, "utf8") <= maxBytes) {
                const parsed = JSON.parse(cached) as T;
                await check();
                return parsed;
              }
            }
          } catch (error) {
            if (error instanceof HttpDestinationError) throw error;
            // cache miss
          }
        }

        const flightKey = [
          "http",
          epoch ?? randomUUID(),
          cacheKey,
          cacheTtl,
          options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
          options.maxResponseBytes ?? configuredJsonMaxBytes(),
        ].join(":");
        const result = await integrationSingleFlight.run(
          flightKey,
          async (flightSignal) => {
            const data = await jsonRequest<T>(
              u.toString(),
              { headers: options.headers },
              options,
              signalFor(options, flightSignal),
            );
            if (redis && !policyChanged() && !flightSignal.aborted) {
              await cacheInvalidation
                .writeIfCurrent(cacheKey, JSON.stringify(data), cacheTtlWithJitter(cacheTtl), epoch)
                .catch(() => {});
            }
            return data;
          },
          options.signal,
        );
        await check();
        return result;
      }

      return jsonRequest<T>(
        u.toString(),
        { headers: options?.headers },
        options,
        signalFor(options),
      );
    },

    async post<T>(url: string, body?: unknown, options?: HttpClientOptions): Promise<T> {
      return jsonRequest<T>(
        urlFor(url, options).toString(),
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...options?.headers },
          body: body ? JSON.stringify(body) : undefined,
        },
        options,
        signalFor(options),
      );
    },

    async getResponse<T>(url: string, options: ResponseOptions): Promise<HttpResponse<T>> {
      const { response, signal } = await request(url, options);
      return boundedResponse<T>(response, options, signal);
    },

    async postResponse<T>(
      url: string,
      body: unknown,
      options: ResponseOptions,
    ): Promise<HttpResponse<T>> {
      const { response, signal } = await request(url, options, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...options.headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return boundedResponse<T>(response, options, signal);
    },

    async getBytes(url: string, options: ResponseOptions): Promise<BinaryHttpResponse> {
      const { response, signal } = await request(url, options);
      const stream = boundedIntegrationResponseStream(response, options, signal);
      return {
        status: response.status,
        headers: selectedHeaders(response, options.responseHeaders),
        bytes: await bufferIntegrationResponse(stream),
      };
    },

    getText: (url, options) => textResponse(url, options),

    postText: (url, body, options) => textResponse(url, options, { method: "POST", body }),

    async getStream(url: string, options: ResponseOptions): Promise<StreamHttpResponse> {
      const { response, signal } = await request(url, options);
      return {
        status: response.status,
        headers: selectedHeaders(response, options.responseHeaders),
        stream: boundedIntegrationResponseStream(response, options, signal, true),
      };
    },

    async send(method, url, options): Promise<StreamHttpResponse> {
      const { body, contentLength, timeoutMs, idleTimeoutMs, ...responseOptions } = options;
      if (timeoutMs !== "none" && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0))
        throw new Error(
          'integration HTTP send timeoutMs must be a positive safe integer or "none"',
        );
      const idleMs =
        idleTimeoutMs ?? (timeoutMs === "none" ? DEFAULT_SEND_IDLE_TIMEOUT_MS : undefined);
      if (idleMs !== undefined && (!Number.isSafeInteger(idleMs) || idleMs <= 0))
        throw new Error("integration HTTP send idleTimeoutMs must be a positive safe integer");
      if (
        contentLength !== undefined &&
        (!Number.isSafeInteger(contentLength) || contentLength < 0)
      )
        throw new Error("integration HTTP send contentLength must be a non-negative safe integer");
      const idle = new AbortController();
      const watch = idleWatch(idle, idleMs);
      const signal = AbortSignal.any([
        idle.signal,
        ...(options.signal ? [options.signal] : []),
        ...(timeoutMs === "none" ? [] : [AbortSignal.timeout(timeoutMs)]),
      ]);
      const headers = new Headers(options.headers);
      if (contentLength !== undefined) headers.set("content-length", String(contentLength));
      let sent: BodyInit | undefined = body as BodyInit | undefined;
      // With an idle limit, the body is sent in small slices pulled one at a
      // time, so each slice the connection takes counts as progress.
      if (body !== undefined && idleMs !== undefined) {
        const sliced = slicedBody(body);
        if (contentLength === undefined && sliced.length !== null)
          headers.set("content-length", String(sliced.length));
        sent = watchedStream(sliced.stream, watch.touch, () => {});
      }
      const streaming = sent instanceof ReadableStream;
      const init: RequestInit & { duplex?: "half" } = {
        method,
        headers,
        ...(sent === undefined ? {} : { body: sent, duplex: "half" }),
      };
      // A streaming body cannot be sent twice, so it never follows a redirect.
      const redirect = streaming
        ? "error"
        : (options.redirect ?? redirectPolicyFor(options.headers));
      watch.touch();
      try {
        const response = await fetchIntegrationResponse(
          urlFor(url, responseOptions).toString(),
          init,
          signal,
          redirect,
          policy,
          transport,
        );
        watch.touch();
        const responseHeaders = selectedHeaders(response, options.responseHeaders);
        if (method === "HEAD") {
          // The declared length is the object's, not a body's.
          await response.body?.cancel().catch(() => {});
          watch.stop();
          return {
            status: response.status,
            headers: responseHeaders,
            stream: new ReadableStream({ start: (controller) => controller.close() }),
          };
        }
        return {
          status: response.status,
          headers: responseHeaders,
          stream: watchedStream(
            boundedIntegrationResponseStream(response, responseOptions, signal, true),
            watch.touch,
            watch.stop,
          ),
        };
      } catch (error) {
        watch.stop();
        throw error;
      }
    },
  };
}

// What these answer with is revocable, though others read it: the data sources
// of other integrations, and a routing graph that is replaced in place.
const ANSWERS_FOR_OTHERS = new Set(["data-source", "routing"]);

/**
 * `readsRevocable` says whether the integration has read data that can be taken
 * back while the host's configuration stays as it is. Its answers carry no
 * permission that a later hit could check, so none is kept or shared.
 */
export function createCacheClient(
  prefix: string,
  readsRevocable: () => boolean = () => false,
): CacheClient {
  const revocable = () => ANSWERS_FOR_OTHERS.has(prefix) || readsRevocable();
  const write = async (
    epoch: string | null,
    key: string,
    value: unknown,
    ttlSeconds = 0,
  ): Promise<void> => {
    if (!redis || policyChanged()) return;
    await cacheInvalidation.writeIfCurrent(
      `int:${prefix}:${providerNamespace()}${key}`,
      JSON.stringify(value),
      ttlSeconds,
      epoch,
    );
  };
  return {
    async captureWriter() {
      const epoch = await cacheInvalidation.captureEpoch();
      const revision = providerNamespace();
      return {
        set: (key, value, ttl) =>
          revision === providerNamespace() ? write(epoch, key, value, ttl) : Promise.resolve(),
      };
    },
    onInvalidate: (listener) => cacheInvalidation.subscribe(`int:${prefix}:`, listener),
    async get<T>(key: string): Promise<T | null> {
      if (!redis) return null;
      const val = await withDeadline(redis.get(`int:${prefix}:${providerNamespace()}${key}`));
      return val ? (JSON.parse(val) as T) : null;
    },
    async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
      if (!redis) return;
      // This fences the write invocation. Use withCache to capture the fence
      // before a provider request.
      const epoch = await cacheInvalidation.captureEpoch();
      await write(epoch, key, value, ttlSeconds);
    },
    async del(key: string): Promise<void> {
      if (!redis) return;
      await withDeadline(redis.del(`int:${prefix}:${providerNamespace()}${key}`));
    },
    async withCache<T>(
      key: string,
      ttlSeconds: number,
      fn: (operationSignal: AbortSignal) => Promise<T>,
      callerSignal?: AbortSignal,
      shouldCache?: (value: T) => boolean,
    ): Promise<T> {
      const revision = providerNamespace();
      const k = `int:${prefix}:${revision}${key}`;
      const epoch = await cacheInvalidation.captureEpoch();
      // A clear crossing a fresh request also invalidates its answer.
      const assertCurrent = async () => {
        if (
          policyChanged() ||
          revision !== providerNamespace() ||
          (revocable() && ((await cacheInvalidation.captureEpoch()) !== epoch || epoch === null))
        )
          throw new Error("Provider policy changed");
      };
      if (revocable()) {
        // Do not join an earlier request or read or populate its shared entry.
        // Leave explicit operational keys (such as a routing provider's pause) alone.
        callerSignal?.throwIfAborted();
        const value = await fn(callerSignal ?? new AbortController().signal);
        await assertCurrent();
        callerSignal?.throwIfAborted();
        return value;
      }
      if (redis) {
        try {
          const cached = await withDeadline(redis.get(k));
          if (cached) {
            const parsed = JSON.parse(cached) as T;
            if (shouldCache?.(parsed) ?? true) return parsed;
            await withDeadline(redis.del(k)).catch(() => {});
          }
        } catch {
          // cache miss
        }
      }
      return integrationSingleFlight.run(
        `cache:${epoch ?? randomUUID()}:${k}:${ttlSeconds}`,
        async (operationSignal) => {
          const result = await fn(operationSignal);
          await assertCurrent();
          // This very request can be the integration's first read of such data.
          if (
            redis &&
            !revocable() &&
            !operationSignal.aborted &&
            (shouldCache?.(result) ?? true)
          ) {
            await cacheInvalidation
              .writeIfCurrent(k, JSON.stringify(result), cacheTtlWithJitter(ttlSeconds), epoch)
              .catch(() => {});
          }
          return result;
        },
        callerSignal,
      );
    },
  };
}

export function createLogger(integrationId: string, fastify: FastifyInstance): Logger {
  return createIntegrationLogger(integrationId, fastify);
}
