/**
 * Waiting until an extension's services are healthy after they were started.
 * The agent and the host report each registered service's
 * container with its health, its start time and its restart count. A service
 * with a health check is ready when Docker calls it healthy. A service without
 * one is ready only after it has been seen running for a settle time with the
 * same start and restart count: Docker restarts a crashing container within
 * fractions of a second at first, so one read that finds it running says
 * nothing. A crash loop from a wrong setting is the common failure and must
 * not wait out the deadline, so the wait ends early when:
 * - a service is restarting, absent or stopped on three reads in a row;
 * - a service without a health check comes back with another start time or
 *   restart count than on an earlier read that found it running. Once is
 *   enough: Docker restarted it, and without a health check nothing else
 *   tells a run that will last from one that will crash again;
 * - a service with a health check has come back with another start three
 *   times. Docker's own health governs it otherwise, and a start that becomes
 *   healthy restarts at most once or twice on the way (a process that exits
 *   while a dependency is not yet up), so this cannot fail a healthy start
 *   however long it takes; a container that keeps crashing before its health
 *   check calls it unhealthy reaches three restarts within a minute or two.
 */
import { setTimeout as delay } from "node:timers/promises";
export interface PsEntry {
  service: string;
  state: "running" | "exited" | "restarting" | "created" | "paused" | "not-running" | "unknown";
  /** Docker's health of the container; `unknown` when the agent reports none. */
  health: "healthy" | "unhealthy" | "starting" | "none" | "unknown";
}

/** A registered service's container, with what tells a restart between two reads. */
export interface ServiceObservation extends PsEntry {
  /** When the container last started; unset when the agent does not say. */
  startedAt?: string;
  restartCount?: number;
}

/** How long an install waits for its services to become healthy. */
export const HEALTH_WAIT_DEADLINE_MS = 15 * 60_000;
/**
 * How long a service without a health check must run unchanged before it
 * counts as healthy. Within this time Docker's restart delay for a container
 * that keeps crashing grows past the polling interval, so a poll sees it.
 */
export const STABLE_RUNNING_MS = 30_000;
const HEALTH_WAIT_INTERVAL_MS = 5_000;
const FAILED_READS = 3;
/** Restarts that fail a service with a health check; one without fails at the first. */
const HEALTHCHECKED_RESTARTS = 3;

export type ServiceReadiness = "ready" | "waiting" | "failed";

/** `entry` is undefined when the read does not list the service. */
export function serviceReadiness(
  entry: { state: ServiceObservation["state"]; health: ServiceObservation["health"] } | undefined,
  hasHealthcheck: boolean,
): ServiceReadiness {
  // `exited` cannot be listed today; it is kept as a defensive case.
  if (!entry || ["restarting", "not-running", "exited"].includes(entry.state)) return "failed";
  if (
    entry.state === "running" &&
    (entry.health === "healthy" || (!hasHealthcheck && entry.health === "none"))
  )
    return "ready";
  // Starting, unhealthy, created or unknown: a container that is unhealthy
  // while it still starts recovers, for example while another service of the
  // extension runs a long first migration.
  return "waiting";
}

export interface HealthWaitOptions {
  deadlineMs?: number;
  intervalMs?: number;
  /** How long a service without a health check must run unchanged; `STABLE_RUNNING_MS` by default. */
  stableRunningMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  read?: () => Promise<ServiceObservation[]>;
}

export class ExtensionServicesUnhealthyError extends Error {
  constructor(
    message: string,
    readonly serviceIds: readonly string[],
  ) {
    super(message);
    this.name = "ExtensionServicesUnhealthyError";
  }
}

function minutes(ms: number): string {
  const value = Math.round(ms / 60_000);
  return value === 1 ? "1 minute" : `${value} minutes`;
}

/** Several entries for one service (a scaled or recreated one) are ready only together. */
function combinedReadiness(
  entries: readonly ServiceObservation[],
  hasHealthcheck: boolean,
): ServiceReadiness {
  if (entries.length === 0) return serviceReadiness(undefined, hasHealthcheck);
  const each = entries.map((entry) => serviceReadiness(entry, hasHealthcheck));
  if (each.includes("failed")) return "failed";
  return each.every((readiness) => readiness === "ready") ? "ready" : "waiting";
}

/** What tells one start of the service's containers from the next. */
function startIdentity(entries: readonly ServiceObservation[]): string {
  return entries
    .map((entry) => `${entry.startedAt ?? "?"}#${entry.restartCount ?? "?"}`)
    .sort()
    .join(",");
}

interface Tracked {
  failedReads: number;
  /** When it was first seen ready; null when it was not ready on the last read. */
  runningSince: number | null;
  /**
   * The start identity of the last read that found every container running.
   * It is kept through reads that find it restarting or that fail, so a start
   * hidden between them is still noticed.
   */
  identity: string | null;
  restarts: number;
}

/** Resolves when every service is ready; throws ExtensionServicesUnhealthyError naming the ones that are not. */
export async function waitForExtensionServicesHealthy(
  services: readonly { id: string; hasHealthcheck: boolean }[],
  options: HealthWaitOptions & {
    read: NonNullable<HealthWaitOptions["read"]>;
    readFailure?: (error: unknown) => string;
  },
): Promise<void> {
  const deadlineMs = options.deadlineMs ?? HEALTH_WAIT_DEADLINE_MS;
  const intervalMs = options.intervalMs ?? HEALTH_WAIT_INTERVAL_MS;
  const stableRunningMs = options.stableRunningMs ?? STABLE_RUNNING_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => delay(ms, undefined, { signal: options.signal }));
  const read = options.read;
  const tracked = new Map<string, Tracked>(
    services.map((service) => [
      service.id,
      { failedReads: 0, runningSince: null, identity: null, restarts: 0 },
    ]),
  );
  let lastReadFailure: string | undefined;
  const started = now();
  for (;;) {
    options.signal?.throwIfAborted();
    let entries: ServiceObservation[] | undefined;
    let failure: string | undefined;
    try {
      entries = await read();
    } catch (error) {
      // A read that fails says nothing about the services: every one waits.
      entries = undefined;
      failure = options.readFailure?.(error) ?? "read failed";
      lastReadFailure = failure;
    }
    options.signal?.throwIfAborted();
    const time = now();
    const pending: Array<{ id: string; observed: string }> = [];
    const restarted: Array<{ id: string; message: string }> = [];
    for (const service of services) {
      const state = tracked.get(service.id) as Tracked;
      if (!entries) {
        // Not seen running on this read, so its settle time starts again.
        state.failedReads = 0;
        state.runningSince = null;
        pending.push({ id: service.id, observed: `not read: ${failure}` });
        continue;
      }
      const own = entries.filter((candidate) => candidate.service === service.id);
      let readiness = combinedReadiness(own, service.hasHealthcheck);
      let observed =
        own.length === 0
          ? "absent"
          : own.map((entry) => `${entry.state}, ${entry.health}`).join("; ");
      if (own.length > 0 && own.every((entry) => entry.state === "running")) {
        const identity = startIdentity(own);
        if (state.identity !== null && state.identity !== identity) {
          state.restarts += 1;
          state.runningSince = null;
          if (!service.hasHealthcheck)
            restarted.push({
              id: service.id,
              message: `Service ${service.id} restarted while starting (${observed})`,
            });
          else if (state.restarts >= HEALTHCHECKED_RESTARTS)
            restarted.push({
              id: service.id,
              message: `Service ${service.id} restarted ${state.restarts} times while starting (${observed})`,
            });
        }
        state.identity = identity;
      }
      if (readiness === "ready" && !service.hasHealthcheck) {
        if (state.runningSince === null) state.runningSince = time;
        if (time - state.runningSince < stableRunningMs) {
          readiness = "waiting";
          observed = `${observed}, running for less than ${Math.round(stableRunningMs / 1000)} s`;
        }
      } else {
        state.runningSince = null;
      }
      state.failedReads = readiness === "failed" ? state.failedReads + 1 : 0;
      if (readiness === "ready") continue;
      pending.push({ id: service.id, observed });
    }
    if (restarted.length > 0)
      // The agent reports no exit code; the service's logs name the cause.
      throw new ExtensionServicesUnhealthyError(
        restarted.map(({ message }) => message).join("; "),
        restarted.map(({ id }) => id),
      );
    if (pending.length === 0) return;
    const stopped = pending.filter(({ id }) => (tracked.get(id)?.failedReads ?? 0) >= FAILED_READS);
    if (stopped.length > 0)
      // The agent reports no exit code; the service's logs name the cause.
      throw new ExtensionServicesUnhealthyError(
        stopped
          .map(({ id, observed }) => `Service ${id} stopped while starting (${observed})`)
          .join("; "),
        stopped.map(({ id }) => id),
      );
    if (time - started >= deadlineMs) {
      const earlierFailure =
        entries && lastReadFailure ? `; the last failed read: ${lastReadFailure}` : "";
      throw new ExtensionServicesUnhealthyError(
        `Services did not become healthy within ${minutes(deadlineMs)}: ${pending
          .map(({ id, observed }) => `${id} (${observed})`)
          .join(", ")}${earlierFailure}`,
        pending.map(({ id }) => id),
      );
    }
    await sleep(intervalMs);
  }
}
