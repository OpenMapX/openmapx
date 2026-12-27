import {
  createLocalQuotaMeter,
  type HostIntegrationContext,
  ProviderDeclinedError,
  type QuotaDecision,
  RouteTooFarError,
} from "@openmapx/integration-framework";
import { runWithProviderHealth } from "@openmapx/integration-framework/provider-execution";
import type { RoutingProvider } from "@openmapx/provider-kit/routing";

const DEFAULT_REQUESTS_PER_MINUTE = 3_000;
const DEFAULT_REQUESTS_PER_DAY = 500_000;

/**
 * A routing engine call the provider budget refused. The engine was not
 * contacted.
 */
export class RoutingAdmissionDeniedError extends Error {
  readonly status = 429;

  constructor(readonly retryAfterSeconds: number) {
    super("Routing is temporarily over its request budget");
    this.name = "RoutingAdmissionDeniedError";
  }
}

/** Whether an engine turned down this request, rather than being unable to answer any. */
function isDeclined(error: unknown): error is ProviderDeclinedError {
  return error instanceof ProviderDeclinedError && error.reason !== "unavailable";
}

/** Whether an engine turned down how the trip was asked for: its options or its length. */
function isUnsupported(error: unknown): error is ProviderDeclinedError {
  return isDeclined(error) && error.reason === "unsupported";
}

/**
 * The error a chain of engine attempts should report. A refusal by the
 * budget or by the engine says nothing about the engines before it, so once
 * any engine has failed upstream that failure wins: a preferred engine's 5xx
 * followed by a fallback engine's refusal answers 502, not 429 or 422. An
 * engine without coverage or data for the place never replaces the reason of
 * one before it.
 */
export function routingChainError(previous: unknown, next: unknown): unknown {
  if (previous === undefined) return next;
  if (isDeclined(previous) && (isUnsupported(next) || !isDeclined(next))) return next;
  return next instanceof RoutingAdmissionDeniedError || isDeclined(next) ? previous : next;
}

/** Answers a denied engine call; returns false for any other error. */
export function sendRoutingAdmissionDenied(
  reply: {
    header: (name: string, value: string) => void;
    status: (code: number) => { send: (data: unknown) => void };
  },
  error: unknown,
): boolean {
  if (!(error instanceof RoutingAdmissionDeniedError)) return false;
  reply.header("Retry-After", String(error.retryAfterSeconds));
  reply.header("Cache-Control", "no-store");
  reply.status(error.status).send({ error: error.message });
  return true;
}

/**
 * Answers a trip no engine plans as asked, which asking again cannot change;
 * returns false for any other error, also for a place without coverage or data.
 */
export function sendRouteDeclined(
  reply: { status: (code: number) => { send: (data: unknown) => void } },
  error: unknown,
): boolean {
  if (!isUnsupported(error)) return false;
  reply
    .status(422)
    .send(
      error instanceof RouteTooFarError
        ? { code: "ROUTE_TOO_FAR", error: "The trip is too far for this mode" }
        : { code: "ROUTE_OPTIONS_UNSUPPORTED", error: "No routing engine supports these options" },
    );
  return true;
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

type Admit = () => Promise<void>;

// Each generation gives the host and the orchestrator the same configuration
// object. The core isochrone route must share even the local fallback meter.
const admissions = new WeakMap<object, ReturnType<typeof createRoutingProviderAdmission>>();

export function routingAdmissionFor(config: object) {
  return admissions.get(config);
}

/**
 * Global admission for routing engines. Every engine call (route, optimize,
 * map match, matrix, isochrone) first takes one unit from a per-engine budget shared by
 * all clients and API replicas, so the per-client limits cannot be multiplied
 * by rotating addresses into unbounded load on a local engine or spend on a
 * metered one.
 *
 * With no shared store configured (a development checkout) calls are not
 * metered. With a store configured but unreachable, the same budget is
 * counted in this process instead, so routing keeps working and the engine
 * stays metered (each replica then admits up to the full budget).
 */
export function createRoutingProviderAdmission(
  ctx: Pick<HostIntegrationContext, "config" | "upstreamRuntime" | "providerHealth">,
) {
  const runtime = ctx.upstreamRuntime;
  const localMeter = createLocalQuotaMeter();
  const perMinute = positiveInteger(
    ctx.config?.providerRequestsPerMinute,
    DEFAULT_REQUESTS_PER_MINUTE,
  );
  const perDay = positiveInteger(ctx.config?.providerRequestsPerDay, DEFAULT_REQUESTS_PER_DAY);

  const admitFor =
    (integrationId: string, provider: RoutingProvider): Admit =>
    async () => {
      if (!runtime) return;
      const ceiling = provider.admissionCeiling?.();
      const request = {
        bucket: `routing-provider:${integrationId}`,
        cost: 1,
        windows: [
          {
            id: "minute",
            limit: Math.min(perMinute, ceiling?.perMinute ?? perMinute),
            durationMs: 60_000,
          },
          { id: "day", limit: Math.min(perDay, ceiling?.perDay ?? perDay), durationMs: 86_400_000 },
        ],
      };
      let decision: QuotaDecision = await runtime.consumeQuota(request);
      if (decision.diagnostic === "store_unavailable") decision = localMeter.consume(request);
      if (decision.allowed) return;
      const retryAfterMs = decision.retryAt === null ? 60_000 : decision.retryAt - Date.now();
      throw new RoutingAdmissionDeniedError(Math.max(1, Math.ceil(retryAfterMs / 1000)));
    };

  /**
   * The same provider with every engine call admitted first. The original
   * object stays the prototype, so capability flags and any other members
   * read through unchanged.
   */
  function admitted(provider: RoutingProvider, integrationId: string): RoutingProvider {
    if (!runtime && !ctx.providerHealth) return provider;
    const admit = admitFor(integrationId, provider);
    const run = <T>(call: () => Promise<T>) =>
      runWithProviderHealth(ctx.providerHealth, integrationId, call, { admit });
    const wrapped = Object.create(provider) as {
      -readonly [K in keyof RoutingProvider]: RoutingProvider[K];
    };
    wrapped.getRoute = (...args) => run(() => provider.getRoute(...args));
    const { optimizeRoute, getMatch, getMatrix, getIsochrone } = provider;
    if (getIsochrone) {
      wrapped.getIsochrone = (...args) => run(() => getIsochrone.apply(provider, args));
    }
    if (optimizeRoute) {
      wrapped.optimizeRoute = (...args) => run(() => optimizeRoute.apply(provider, args));
    }
    if (getMatch) {
      wrapped.getMatch = (...args) => run(() => getMatch.apply(provider, args));
    }
    if (getMatrix) {
      wrapped.getMatrix = (...args) => run(() => getMatrix.apply(provider, args));
    }
    return wrapped;
  }

  const admission = { admitted };
  if (ctx.config) admissions.set(ctx.config, admission);
  return admission;
}

/** Only verified transport failures can authorize a new hosted recipient. */
export function isRoutingOutage(error: unknown): boolean {
  const cause = error as {
    status?: number;
    name?: string;
    code?: string;
    cause?: { code?: string };
  };
  const status = cause?.status;
  if (status !== undefined) return status === 408 || (status >= 500 && status < 600);
  return (
    cause?.name === "TimeoutError" ||
    cause?.name === "ProviderTimeoutError" ||
    /^(ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)$/.test(
      cause?.code ?? cause?.cause?.code ?? "",
    )
  );
}

export function endsRoutingChain(error: unknown): boolean {
  const cause = error as { status?: number; statusCode?: number; name?: string; code?: string };
  const status = cause?.status ?? cause?.statusCode;
  return (
    (status !== undefined && status >= 300 && status < 500 && status !== 408) ||
    ["AbortError", "ProviderCancelledError", "ProviderRetiredError"].includes(cause?.name ?? "") ||
    [
      "source_disallowed",
      "invalid_request",
      "HTTP_DESTINATION_REFUSED",
      "quota_exhausted",
      "unauthorized",
      "forbidden",
    ].includes(cause?.code ?? "")
  );
}
