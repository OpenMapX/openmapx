import { fetchWithRedirects } from "@openmapx/core";
import type { ScopedRequestPurpose } from "@openmapx/core/http/fetchJson";
import {
  createPinnedFetchTransport,
  resolveFetchConnectionAddresses,
} from "@openmapx/core/http/safe-download";
import { HttpDestinationError } from "@openmapx/core/http/safe-fetch-error";
import type { ResponseOptions } from "@openmapx/integration-framework";

const DEFAULT_MAX_REDIRECTS = 8;

/** Host-created policy; integration request options cannot expand this list. */
export interface RequestFacts {
  method: string;
  headers?: Headers;
  hasBody?: boolean;
  scoped?: boolean;
  /** Set only by the shared reader of that operation, never by a caller's URL. */
  purpose?: ScopedRequestPurpose;
}

export type RemoteFailure = "rejected" | "connection" | "destination" | "response";
export interface AuthenticatedRemote {
  origin: string;
  privateAddresses: readonly string[];
  lifetime: AbortSignal;
  credential: () => Promise<string>;
  report: (failure?: RemoteFailure) => void;
}

export interface IntegrationHttpPolicy {
  authenticated?: () => AuthenticatedRemote | undefined;
  rejectAmbiguousUrls?: boolean;
  completed?: (url: URL) => void;
  revalidate?: () => Promise<void>;
  configurationError?: string;
  admit?: (url: URL, headers: Headers, signal: AbortSignal) => Promise<void>;
  allowDestination?: (url: URL, request: RequestFacts) => boolean;
  engineOrigins?: readonly string[];
  allowPrivateHosts?: readonly string[];
  authorization?: { origin: string; value: string };
}

export function createIntegrationHttpTransport(policy: IntegrationHttpPolicy) {
  const create = (remote?: AuthenticatedRemote) =>
    createPinnedFetchTransport({
      // A socket has only an origin. Recheck its addresses, never apply a
      // request path rule (e.g. /bucket) to the connector's synthetic "/".
      resolveConnectionAddresses: (origin, signal) =>
        resolveIntegrationAddresses(origin.toString(), policy, signal, undefined, remote),
    });
  const base = create();
  let active: { lifetime: AbortSignal; pool: ReturnType<typeof create> } | undefined;
  let disposed = false;
  return {
    select(url: string, request: RequestFacts) {
      if (disposed) {
        // Reload and shutdown revoke the old generation. Preserve its policy
        // refusal without recreating a session or resolving the destination.
        if (policy.allowDestination?.(new URL(url), request) === false)
          throw new HttpDestinationError();
        throw new Error("Integration transport disposed");
      }
      const remote = policy.authenticated?.();
      if (!remote) return { transport: base, remote };
      remote.lifetime.throwIfAborted();
      if (active?.lifetime === remote.lifetime) return { transport: active.pool, remote };
      const pool = create(remote);
      active = { pool, lifetime: remote.lifetime };
      remote.lifetime.addEventListener(
        "abort",
        () => {
          if (active?.pool === pool) active = undefined;
          void pool.dispose({ force: true }).catch(() => {});
        },
        { once: true },
      );
      return { transport: pool, remote };
    },
    async dispose(options?: Parameters<typeof base.dispose>[0]) {
      disposed = true;
      await Promise.all([base.dispose(options), active?.pool.dispose(options)]);
    },
  };
}

export async function assertIntegrationHttpDestination(
  url: string,
  policy: IntegrationHttpPolicy,
  signal?: AbortSignal,
  request: RequestFacts = { method: "GET" },
) {
  return resolveIntegrationAddresses(
    url,
    policy,
    signal,
    (target) => policy.allowDestination?.(target, request) !== false,
    policy.authenticated?.(),
  );
}

async function resolveIntegrationAddresses(
  url: string,
  policy: IntegrationHttpPolicy,
  signal: AbortSignal | undefined,
  allowRequest?: (url: URL) => boolean,
  remote?: AuthenticatedRemote,
) {
  if (policy.configurationError) throw new Error(policy.configurationError);
  const parsed = URL.parse(url);
  if (!parsed || parsed.username || parsed.password || allowRequest?.(parsed) === false)
    throw new HttpDestinationError();
  try {
    return await resolveFetchConnectionAddresses(
      url,
      [...(policy.allowPrivateHosts ?? [])],
      signal,
      policy.engineOrigins,
      remote,
    );
  } catch (error) {
    signal?.throwIfAborted();
    remote?.report("destination");
    if (error instanceof HttpDestinationError) throw error;
    throw new HttpDestinationError();
  }
}

function awaitResponse(
  operation: Promise<Response>,
  signal: AbortSignal,
  release: (response: Response) => Promise<void>,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void operation.then(
      (response) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) {
          void response.body?.cancel(signal.reason).catch(() => {});
          void release(response).catch(() => {});
          reject(signal.reason);
        } else resolve(response);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/** Every hop uses the shared resolver; every newly opened pooled socket is checked again. */
export async function fetchIntegrationResponse(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  redirect: ResponseOptions["redirect"],
  policy: IntegrationHttpPolicy,
  pools: ReturnType<typeof createIntegrationHttpTransport>,
  beforeDispatch?: ResponseOptions["beforeDispatch"],
): Promise<Response> {
  const request = {
    method: (init.method ?? "GET").toUpperCase(),
    headers: new Headers(init.headers),
    hasBody: init.body != null,
  };
  const { transport, remote } = pools.select(url, request);
  if (remote) signal = AbortSignal.any([signal, remote.lifetime]);
  const explicitRedirect = typeof redirect === "object" ? redirect : undefined;
  if (explicitRedirect && !explicitRedirect.allowedHosts.length) {
    throw new Error("integration HTTP redirect allowlist must not be empty");
  }
  // The core helper's refusals name the target URL; provider keys often sit in its
  // query, so both refusals are raised here first with fixed messages.
  const maxRedirects =
    redirect === "error" ? 0 : Math.max(0, explicitRedirect?.maxRedirects ?? DEFAULT_MAX_REDIRECTS);
  let redirects = 0;
  let previousOrigin = new URL(url).origin;
  let credentialsRemoved = false;
  let response: Response;
  try {
    response = await awaitResponse(
      fetchWithRedirects(url, {
        ...init,
        signal,
        maxRedirects,
        allowedRedirectHosts: explicitRedirect ? [...explicitRedirect.allowedHosts] : undefined,
        follow203Redirect: explicitRedirect?.follow203,
        validateRedirectUrl(next, previous) {
          if (remote || redirect === "error" || policy.admit)
            throw new Error("integration HTTP redirect refused");
          if (++redirects > maxRedirects) {
            throw new Error("integration HTTP redirect limit exceeded");
          }
          if (
            (policy.allowPrivateHosts?.includes(next.hostname) ||
              policy.engineOrigins?.includes(next.origin)) &&
            !policy.allowPrivateHosts?.includes(previous.hostname) &&
            !policy.engineOrigins?.includes(previous.origin)
          ) {
            throw new HttpDestinationError();
          }
          if (
            next.username ||
            next.password ||
            (previous.protocol === "https:" && next.protocol !== "https:")
          ) {
            throw new Error("integration HTTP redirect target rejected");
          }
          return true;
        },
        resolveConnectionAddresses: (next) =>
          assertIntegrationHttpDestination(next.toString(), policy, signal, request),
        async pinnedFetchImplementation(input, addresses, nextInit) {
          const destination = new URL(input);
          if (policy.allowDestination?.(destination, request) === false)
            throw new HttpDestinationError();
          const origin = destination.origin;
          credentialsRemoved ||= origin !== previousOrigin;
          previousOrigin = origin;
          const headers = new Headers(nextInit.headers);
          const authorization = policy.authorization;
          if (!credentialsRemoved && authorization?.origin === origin) {
            headers.set("authorization", authorization.value);
          }
          if (credentialsRemoved) {
            headers.delete("authorization");
            headers.delete("cookie");
            headers.delete("proxy-authorization");
            headers.delete("x-api-key");
          }
          await policy.admit?.(destination, headers, signal);
          await beforeDispatch?.(signal);
          signal.throwIfAborted();
          const finalFacts = {
            method: (nextInit.method ?? "GET").toUpperCase(),
            headers,
            hasBody: nextInit.body != null,
          };
          if (policy.allowDestination?.(destination, finalFacts) === false)
            throw new HttpDestinationError();
          if (policy.authenticated?.()?.lifetime !== remote?.lifetime)
            throw new HttpDestinationError();
          if (!remote) return transport.fetch(input, addresses, { ...nextInit, headers });
          // Admission and extension callbacks see only the original request.
          // Recheck after the vault read and never expose proxy error details.
          let upstream: Response;
          try {
            const token = await remote.credential();
            await policy.revalidate?.();
            signal.throwIfAborted();
            if (
              !token ||
              destination.origin !== remote.origin ||
              policy.authenticated?.()?.lifetime !== remote.lifetime ||
              policy.allowDestination?.(destination, finalFacts) !== true
            )
              throw new HttpDestinationError();
            const outgoing = new Headers(headers);
            outgoing.set("authorization", `Bearer ${token}`);
            upstream = await transport.fetch(input, addresses, {
              ...nextInit,
              headers: outgoing,
              signal,
            });
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof HttpDestinationError) throw error;
            remote.report("connection");
            throw Error("Remote connection failed");
          }
          // A missing feature is an ordinary result. Never expose the proxy's
          // body, headers or status text to the installed integration.
          if (upstream.status === 404) {
            await upstream.body?.cancel().catch(() => {});
            await transport.releaseResponse(upstream, { force: true });
            return Response.json(null, { status: 404 });
          }
          if (
            !upstream.ok ||
            upstream.headers.get("content-type")?.toLowerCase().includes("text/html")
          ) {
            remote.report(
              upstream.status === 401 || upstream.status === 403 ? "rejected" : "response",
            );
            await upstream.body?.cancel().catch(() => {});
            await transport.releaseResponse(upstream, { force: true });
            throw Error("Remote service refused the request");
          }
          return upstream;
        },
        releaseResponse: (intermediate, options) =>
          transport.releaseResponse(intermediate, options),
      }),
      signal,
      (late) => transport.releaseResponse(late, { force: true }),
    );
  } catch (error) {
    if (error instanceof Error && error.cause instanceof HttpDestinationError) throw error.cause;
    throw error;
  }

  if (policy.allowDestination?.(new URL(url), request) === false) {
    await transport.releaseResponse(response, { force: true });
    throw new HttpDestinationError();
  }
  // The response owns only its body; pooled sockets belong to the integration's generation.
  const reader = response.body?.getReader();
  let finished = false;
  const finish = async (force = false) => {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", abort);
    if (force) void reader?.cancel(signal.reason).catch(() => {});
    reader?.releaseLock();
    await transport.releaseResponse(response, { force });
  };
  const abort = () => {
    void finish(true).catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  if (!reader) {
    await finish();
    return response;
  }
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          signal.throwIfAborted();
          if (policy.allowDestination?.(new URL(url), request) === false)
            throw new HttpDestinationError();
          if (done) {
            await finish();
            controller.close();
          } else controller.enqueue(value);
        } catch (error) {
          await finish(true).catch(() => {});
          controller.error(error);
        }
      },
      async cancel(reason) {
        void reader.cancel(reason).catch(() => {});
        await finish(true);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
