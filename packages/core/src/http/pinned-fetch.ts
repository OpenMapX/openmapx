import { AsyncLocalStorage } from "node:async_hooks";
import { Socket } from "node:net";
import {
  Agent,
  buildConnector,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
  fetch as undiciFetch,
} from "undici";
import { assertPublicOverpassAllowed } from "../utils/osm-query-state";
import type { FetchConnectionAddress, ReleaseResponseOptions } from "./fetchWithRedirects";

interface PinnedDispatcher {
  close(): Promise<void>;
  destroy(error?: Error): Promise<void>;
}

const PINNED_DISPATCHER_CLEANUP_ATTEMPTS = 3;
const PINNED_DISPATCHER_CLEANUP_ATTEMPT_MS = 250;
const PINNED_DISPATCHER_CLEANUP_TOTAL_MS = 1_500;
const pendingDispatcherCleanup = new Map<PinnedDispatcher, ReleaseResponseOptions>();

type PinnedFetchRequestInit = RequestInit & { dispatcher?: PinnedDispatcher };

export interface PinnedFetchTransport {
  fetch(
    input: string | URL,
    addresses: FetchConnectionAddress[],
    init: RequestInit,
  ): Promise<Response>;
  releaseResponse(response: Response, options?: ReleaseResponseOptions): Promise<void>;
  dispose(options?: ReleaseResponseOptions): Promise<void>;
}

export interface PinnedFetchTransportOptions {
  /** Additional synchronous policy for this transport, including each address retry. */
  allowDispatch?: (url: string) => boolean;
  /** Pool sockets for one policy, resolving and classifying afresh on every new connection. */
  resolveConnectionAddresses?: (url: URL, signal: AbortSignal) => Promise<FetchConnectionAddress[]>;
  /** Test seam for the socket-owning dispatcher; production uses a direct Undici Agent. */
  createDispatcher?: (addresses: FetchConnectionAddress[]) => PinnedDispatcher;
  /** Test seam for the paired direct Undici fetch implementation. */
  fetchImplementation?: (input: string | URL, init: PinnedFetchRequestInit) => Promise<Response>;
}

function checkDestination(
  url: string,
  allowDispatch?: PinnedFetchTransportOptions["allowDispatch"],
) {
  assertPublicOverpassAllowed(url);
  if (allowDispatch && !allowDispatch(url))
    throw new Error("Request blocked by destination policy");
}

// Undici's fetch omits the signal from DispatchOptions, and a pooled connector
// gets only the origin. Carry it with the initiating call, never on the pool.
export const connectionSignal = new AsyncLocalStorage<AbortSignal | undefined>();

function connectChecked(
  connector: buildConnector.connector,
  options: buildConnector.Options,
  callback: buildConnector.Callback,
  checked: FetchConnectionAddress[],
  signal: AbortSignal,
  check: () => void,
) {
  const remaining = [...checked];
  let pending = 0;
  let settled = false;
  let fallback: NodeJS.Timeout | undefined;
  const sockets = new Set<Socket>();
  const finish = (...result: Parameters<buildConnector.Callback>) => {
    if (settled) {
      result[1]?.destroy();
      return;
    }
    settled = true;
    clearTimeout(fallback);
    signal.removeEventListener("abort", abort);
    for (const socket of sockets) if (socket !== result[1]) socket.destroy();
    callback(...result);
  };
  const abort = () =>
    finish(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"), null);
  const attempt = (index = 0) => {
    if (settled) return;
    const [address] = remaining.splice(index, 1);
    if (!address) {
      finish(new Error("No validated addresses available for connection"), null);
      return;
    }
    try {
      check();
      signal.throwIfAborted();
      pending++;
      // Undici returns the connecting socket, though its callback type only
      // promises void. Also close late successes if a connector returns none.
      const connecting: unknown = connector(
        {
          ...options,
          hostname: address.address,
          servername: options.servername ?? options.hostname,
        },
        (error, socket) => {
          pending--;
          if (!error) return finish(null, socket);
          if (settled) return;
          if (remaining.length) attempt();
          else if (!pending) finish(error, null);
        },
      );
      if (connecting instanceof Socket && !settled) sockets.add(connecting);
    } catch (error) {
      finish(error instanceof Error ? error : new Error("Connection failed"), null);
    }
  };
  signal.addEventListener("abort", abort, { once: true });
  // Give the other address family a chance before a stalled handshake times out.
  // At most two attempts can be in flight, both individually policy checked.
  const firstFamily = remaining[0]?.family;
  if (remaining.some(({ family }) => family !== firstFamily)) {
    fallback = setTimeout(() => {
      const index = remaining.findIndex(({ family }) => family !== firstFamily);
      if (index >= 0) attempt(index);
    }, 250);
  }
  attempt();
}

export function createPinnedDispatcher(
  addresses: FetchConnectionAddress[],
  resolveAddresses?: PinnedFetchTransportOptions["resolveConnectionAddresses"],
  lifetimeSignal?: AbortSignal,
  allowDispatch?: PinnedFetchTransportOptions["allowDispatch"],
): Dispatcher {
  if (!resolveAddresses && !addresses.length)
    throw new Error("No validated addresses available for connection");
  const connector = buildConnector({});
  return new Agent({
    connect(options, callback) {
      const hostname =
        options.hostname.includes(":") && !options.hostname.startsWith("[")
          ? `[${options.hostname}]`
          : options.hostname;
      const origin = new URL(`${options.protocol}//${hostname}:${options.port}`);
      const requestSignal = connectionSignal.getStore();
      const signal = AbortSignal.any([
        ...(lifetimeSignal ? [lifetimeSignal] : []),
        ...(requestSignal ? [requestSignal] : []),
      ]);
      const connect = (checked: FetchConnectionAddress[]) =>
        connectChecked(connector, options, callback, checked, signal, () =>
          checkDestination(origin.href, allowDispatch),
        );
      if (!resolveAddresses) {
        connect(addresses);
        return;
      }
      const deadline = new AbortController();
      const deadlineTimer = setTimeout(
        () => deadline.abort(new DOMException("Connection resolution timed out", "TimeoutError")),
        10_000,
      );
      const resolutionSignal = AbortSignal.any([signal, deadline.signal]);
      void resolveAddresses(origin, resolutionSignal)
        .finally(() => clearTimeout(deadlineTimer))
        .then(
          (checked) => {
            if (resolutionSignal.aborted) callback(resolutionSignal.reason, null);
            else connect(checked);
          },
          (error) =>
            callback(
              error instanceof Error ? error : new Error("Connection resolution failed"),
              null,
            ),
        );
    },
  });
}

async function boundedDispatcherAttempt(
  operation: () => Promise<void>,
  deadlineAt: number,
): Promise<void> {
  const operationPromise = Promise.resolve().then(operation);
  const remainingMs = Math.min(
    PINNED_DISPATCHER_CLEANUP_ATTEMPT_MS,
    Math.max(0, deadlineAt - Date.now()),
  );
  if (remainingMs === 0) {
    void operationPromise.catch(() => {});
    throw new Error("Pinned fetch dispatcher cleanup deadline exceeded");
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("Pinned fetch dispatcher cleanup attempt timed out")),
      remainingMs,
    );
    timer.unref();
  });
  try {
    await Promise.race([operationPromise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function closeDispatcher(dispatcher: PinnedDispatcher, deadlineAt: number): Promise<void> {
  try {
    await boundedDispatcherAttempt(() => dispatcher.close(), deadlineAt);
  } catch {
    await boundedDispatcherAttempt(() => dispatcher.destroy(), deadlineAt);
  }
}

async function settleDispatcher(
  dispatcher: PinnedDispatcher,
  options: ReleaseResponseOptions = {},
): Promise<void> {
  const pendingOptions = pendingDispatcherCleanup.get(dispatcher);
  const mustForce = options.force === true || pendingOptions?.force === true;
  const cleanupDeadlineAt = Math.min(
    options.cleanupDeadlineAt ?? Number.POSITIVE_INFINITY,
    Date.now() + PINNED_DISPATCHER_CLEANUP_TOTAL_MS,
  );
  let lastError: unknown;
  for (let attempt = 0; attempt < PINNED_DISPATCHER_CLEANUP_ATTEMPTS; attempt += 1) {
    try {
      if (mustForce) {
        await boundedDispatcherAttempt(() => dispatcher.destroy(), cleanupDeadlineAt);
      } else {
        await closeDispatcher(dispatcher, cleanupDeadlineAt);
      }
      pendingDispatcherCleanup.delete(dispatcher);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  pendingDispatcherCleanup.set(dispatcher, mustForce ? { force: true } : {});
  throw new Error("Pinned fetch dispatcher cleanup failed", { cause: lastError });
}

async function scavengePendingDispatchers(): Promise<void> {
  const failures: unknown[] = [];
  const cleanupDeadlineAt = Date.now() + PINNED_DISPATCHER_CLEANUP_TOTAL_MS;
  for (const [dispatcher, options] of [...pendingDispatcherCleanup]) {
    try {
      await settleDispatcher(dispatcher, { ...options, cleanupDeadlineAt });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new Error("Pinned fetch dispatcher scavenging failed", { cause: failures[0] });
  }
}

/**
 * Server-only transport that pairs direct Undici fetch with the same-version
 * Agent controlling DNS-pinned socket connection. Every created Agent is
 * released after the associated response body is consumed/canceled, or
 * immediately if fetching fails before a response exists. With a policy
 * resolver, one Agent retains checked sockets until explicit disposal.
 */
export function createPinnedFetchTransport(
  options: PinnedFetchTransportOptions = {},
): PinnedFetchTransport {
  const fetchImplementation =
    options.fetchImplementation ??
    ((input: string | URL, init: PinnedFetchRequestInit) =>
      undiciFetch(input, init as unknown as UndiciRequestInit) as unknown as Promise<Response>);
  const lifetime = new AbortController();
  const createDispatcher =
    options.createDispatcher ??
    ((addresses) =>
      createPinnedDispatcher(
        addresses,
        options.resolveConnectionAddresses,
        lifetime.signal,
        options.allowDispatch,
      ));
  let pooledDispatcher: PinnedDispatcher | undefined;
  let disposed = false;
  const dispatchers = new Set<PinnedDispatcher>();
  const responseDispatchers = new WeakMap<Response, PinnedDispatcher>();

  const releaseDispatcher = async (
    dispatcher: PinnedDispatcher,
    options: ReleaseResponseOptions = {},
  ): Promise<void> => {
    if (!dispatchers.has(dispatcher)) return;
    await settleDispatcher(dispatcher, options);
    dispatchers.delete(dispatcher);
  };

  return {
    async fetch(input, addresses, init) {
      if (disposed) throw new Error("Pinned fetch transport disposed");
      await scavengePendingDispatchers();
      if (disposed) throw new Error("Pinned fetch transport disposed");
      const dispatcher = pooledDispatcher ?? createDispatcher(addresses);
      if (options.resolveConnectionAddresses) pooledDispatcher = dispatcher;
      dispatchers.add(dispatcher);
      try {
        checkDestination(input.toString(), options.allowDispatch);
        const response = await connectionSignal.run(init.signal ?? undefined, () =>
          fetchImplementation(input, { ...init, dispatcher }),
        );
        responseDispatchers.set(response, dispatcher);
        return response;
      } catch (error) {
        if (!options.resolveConnectionAddresses) {
          try {
            await releaseDispatcher(dispatcher);
          } catch {
            // The original connection/setup failure is authoritative. The
            // dispatcher remains owned by both the transport and process
            // scavenger until a later bounded cleanup succeeds.
          }
        }
        throw error;
      }
    },
    async releaseResponse(response, options) {
      const dispatcher = responseDispatchers.get(response);
      if (!dispatcher) return;
      if (!pooledDispatcher) await releaseDispatcher(dispatcher, options);
      responseDispatchers.delete(response);
    },
    async dispose(options) {
      disposed = true;
      lifetime.abort(new Error("Pinned fetch transport disposed"));
      const results = await Promise.allSettled(
        [...dispatchers].map((dispatcher) => releaseDispatcher(dispatcher, options)),
      );
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") {
        throw new Error("Pinned fetch transport cleanup failed", { cause: failure.reason });
      }
    },
  };
}
