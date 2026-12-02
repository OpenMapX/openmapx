/**
 * Waiting until an extension's services are healthy after they were started.
 * The wait reads `stack.status`, which lists only containers that run: a
 * container that exited is absent. A service without a health check counts
 * as healthy once it runs. A service that is restarting, absent or stopped on
 * three reads in a row ends the wait at once, since a crash loop from a wrong
 * setting is the common failure and must not wait out the deadline.
 */
import { setTimeout as delay } from "node:timers/promises";
import { dockerComposePs, type PsEntry } from "../utils/stack-status";

/** How long an install waits for its services to become healthy. */
export const HEALTH_WAIT_DEADLINE_MS = 15 * 60_000;
const HEALTH_WAIT_INTERVAL_MS = 5_000;
const FAILED_READS = 3;

export type ServiceReadiness = "ready" | "waiting" | "failed";

/** `entry` is undefined when the read does not list the service. */
export function serviceReadiness(
  entry: { state: PsEntry["state"]; health: PsEntry["health"] } | undefined,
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
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  read?: () => Promise<PsEntry[]>;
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

/** Resolves when every service is ready; throws ExtensionServicesUnhealthyError naming the ones that are not. */
export async function waitForExtensionServicesHealthy(
  services: readonly { id: string; hasHealthcheck: boolean }[],
  options: HealthWaitOptions = {},
): Promise<void> {
  const deadlineMs = options.deadlineMs ?? HEALTH_WAIT_DEADLINE_MS;
  const intervalMs = options.intervalMs ?? HEALTH_WAIT_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => delay(ms, undefined, { signal: options.signal }));
  const read = options.read ?? (() => dockerComposePs({ signal: options.signal }));
  const failedReads = new Map<string, number>();
  const started = now();
  for (;;) {
    options.signal?.throwIfAborted();
    let entries: PsEntry[] | undefined;
    try {
      entries = await read();
    } catch {
      // A read that fails says nothing about the services: every one waits.
      entries = undefined;
    }
    options.signal?.throwIfAborted();
    const pending: Array<{ id: string; observed: string }> = [];
    for (const service of services) {
      const entry = entries?.find((candidate) => candidate.service === service.id);
      const readiness = entries ? serviceReadiness(entry, service.hasHealthcheck) : "waiting";
      failedReads.set(
        service.id,
        readiness === "failed" ? (failedReads.get(service.id) ?? 0) + 1 : 0,
      );
      if (readiness === "ready") continue;
      pending.push({
        id: service.id,
        observed: entry ? `${entry.state}, ${entry.health}` : entries ? "absent" : "not read",
      });
    }
    if (pending.length === 0) return;
    const stopped = pending.filter(({ id }) => (failedReads.get(id) ?? 0) >= FAILED_READS);
    if (stopped.length > 0)
      // `stack.status` lists running containers only, so an exit code is not
      // available here; the service's logs name the cause.
      throw new ExtensionServicesUnhealthyError(
        stopped
          .map(({ id, observed }) => `Service ${id} stopped while starting (${observed})`)
          .join("; "),
        stopped.map(({ id }) => id),
      );
    if (now() - started >= deadlineMs)
      throw new ExtensionServicesUnhealthyError(
        `Services did not become healthy within ${minutes(deadlineMs)}: ${pending
          .map(({ id, observed }) => `${id} (${observed})`)
          .join(", ")}`,
        pending.map(({ id }) => id),
      );
    await sleep(intervalMs);
  }
}
