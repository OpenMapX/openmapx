import type { OpsErrorClass, ReceivedOpsResultFor } from "@openmapx/core/ops";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";

/**
 * Shared reads of the operations agent. Every page, probe and report that
 * shows the services reads one cached `services.inspect` and one cached
 * `services.stats` instead of asking the agent per request.
 */
export const SERVICES_INSPECT_CACHE_MS = 10_000;
export const SERVICES_STATS_CACHE_MS = 30_000;
const SERVICES_INSPECT_TIMEOUT_MS = 15_000;
// The agent's own deadline for the sample, plus the request around it.
const SERVICES_STATS_TIMEOUT_MS = 25_000;

export type AgentReadErrorClass = OpsErrorClass | "network" | "timeout";

/**
 * A `services.inspect` reading. `refused` is no reading: the agent answered
 * but would not read now (busy, or recovery required). `unreachable` is a bad
 * reading: the agent could not be asked or failed to answer.
 */
export type InspectRead =
  | { ok: true; result: ReceivedOpsResultFor<"services.inspect">; at: number }
  | {
      ok: false;
      failure: "unreachable" | "refused";
      errorClass: AgentReadErrorClass;
      at: number;
    };

/** A `services.stats` sample and when it was taken. */
export type StatsRead = ReceivedOpsResultFor<"services.stats"> & { at: number };

const REFUSING_CLASSES = new Set<string>(["busy", "recovery_required"]);

function isNamedError(error: unknown, ...names: string[]): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    names.includes(String((error as { name?: unknown }).name))
  );
}

export function classifyAgentReadFailure(error: unknown): {
  failure: "unreachable" | "refused";
  errorClass: AgentReadErrorClass;
} {
  // Read by shape: the agent's client and the API's wrapper both carry
  // `errorClass`, and only the agent's client carries the HTTP status.
  if (isNamedError(error, "OpsClientError", "OpsProtocolUpgradeRequiredError", "ApiOpsError")) {
    const { errorClass: raw, status } = error as { errorClass?: unknown; status?: unknown };
    if (typeof raw === "string") {
      const errorClass = (raw === "expired" ? "timeout" : raw) as AgentReadErrorClass;
      // A busy class on a server error is a failure, not a refusal; recovery
      // required is a refusal at any status (the agent sends it at 500).
      const refused =
        REFUSING_CLASSES.has(errorClass) &&
        !(errorClass === "busy" && typeof status === "number" && status >= 500);
      return { failure: refused ? "refused" : "unreachable", errorClass };
    }
  }
  if (isNamedError(error, "OpsObservationPending")) {
    const reason = (error as { reason?: unknown }).reason;
    switch (reason) {
      case "busy":
      case "recovery_required":
        return { failure: "refused", errorClass: reason };
      case "observer_deadline":
        return { failure: "unreachable", errorClass: "timeout" };
      case "invalid_identity":
        return { failure: "unreachable", errorClass: "runtime" };
      default:
        return { failure: "unreachable", errorClass: "network" };
    }
  }
  if (isNamedError(error, "AbortError", "TimeoutError"))
    return { failure: "unreachable", errorClass: "timeout" };
  return { failure: "unreachable", errorClass: "network" };
}

interface Entry<T> {
  value: T;
  at: number;
}

/**
 * One cached read: concurrent callers share one request, a value is kept for
 * `ttlMs` after it was taken, and a reset drops whatever a request begun
 * before it brings back.
 */
function cachedRead<T>(ttlMs: number, keep: (value: T) => boolean) {
  let cached: Entry<T> | null = null;
  let inFlight: Promise<T> | null = null;
  let generation = 0;
  return {
    read(fetch: (at: () => number) => Promise<T>, now: () => number): Promise<T> {
      // A clock stepped back gives a negative age: that reading is not trusted as fresh.
      const age = cached ? now() - cached.at : -1;
      if (cached && age >= 0 && age < ttlMs) return Promise.resolve(cached.value);
      if (inFlight) return inFlight;
      const started = generation;
      const request = fetch(now).then((value) => {
        if (started === generation && keep(value)) cached = { value, at: now() };
        return value;
      });
      const shared = request.finally(() => {
        if (inFlight === shared) inFlight = null;
      });
      inFlight = shared;
      return shared;
    },
    reset() {
      cached = null;
      inFlight = null;
      generation += 1;
    },
  };
}

const inspectCache = cachedRead<InspectRead>(SERVICES_INSPECT_CACHE_MS, () => true);
const statsCache = cachedRead<StatsRead | null>(SERVICES_STATS_CACHE_MS, (value) => !!value);

async function fetchServicesInspect(at: () => number): Promise<InspectRead> {
  try {
    const result = await executeAndWait(
      createApiOpsClient(),
      { kind: "services.inspect" },
      createDurableOpsKey("admin.services.inspect", "current"),
      { signal: AbortSignal.timeout(SERVICES_INSPECT_TIMEOUT_MS) },
    );
    return { ok: true, result, at: at() };
  } catch (error) {
    return { ok: false, ...classifyAgentReadFailure(error), at: at() };
  }
}

/** The services' inspection, at most 10 seconds old; a failure is kept as long. */
export function readCachedServicesInspect(now: () => number = Date.now): Promise<InspectRead> {
  return inspectCache.read(fetchServicesInspect, now);
}

/** The services' inspection asked of the agent now, for a decision that must not act on an older one. */
export function readServicesInspect(): Promise<InspectRead> {
  return fetchServicesInspect(Date.now);
}

/**
 * The services' statistics, at most 30 seconds old, or null when the agent
 * cannot sample them. A failure is not kept, so the next request asks again.
 */
export function readCachedServicesStats(now: () => number = Date.now): Promise<StatsRead | null> {
  return statsCache.read(async (at) => {
    try {
      const result = await executeAndWait(
        createApiOpsClient(),
        { kind: "services.stats" },
        createDurableOpsKey("admin.services.stats", "current"),
        { signal: AbortSignal.timeout(SERVICES_STATS_TIMEOUT_MS) },
      );
      return { ...result, at: at() };
    } catch {
      return null;
    }
  }, now);
}

export function resetAgentReadCacheForTests(): void {
  inspectCache.reset();
  statsCache.reset();
}
