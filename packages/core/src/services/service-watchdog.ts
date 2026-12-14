/**
 * The service watchdog's rules. The host runs them once a minute: it restarts
 * a service whose container stays unhealthy after it was healthy, at most
 * three times an hour, never under a lease and never a core service. Admin
 * shows its attempts and when it gave up from the receipts the host writes.
 */
import { CONTROL_PLANE_SERVICE_IDS } from "./core-service-ids";

/** Watchdog restarts of one service within the window. */
export const WATCHDOG_BUDGET = 3;
export const WATCHDOG_WINDOW_MS = 3_600_000;
/** Consecutive unhealthy readings of one container needed for every attempt, the first included. */
export const WATCHDOG_RAISE_READINGS = 3;
/** Unhealthy readings after the last attempt of a spent budget before the watchdog gives up. */
export const WATCHDOG_EXHAUSTION_READINGS = 3;
/** Consecutive good readings that end the exhaustion. */
export const WATCHDOG_EXHAUSTION_CLEAR_READINGS = 10;
/** Never restarted: the control plane and what the instance cannot run without. */
export const WATCHDOG_EXCLUDED_SERVICE_IDS = [
  ...CONTROL_PLANE_SERVICE_IDS,
  "data-manager",
  "postgis",
  "redis",
] as const;

const EXCLUDED = new Set<string>(WATCHDOG_EXCLUDED_SERVICE_IDS);

/** One service's container as Docker reports it. */
export interface WatchdogReading {
  containerId: string;
  /** Docker's `State.Status`: running, restarting, exited, … */
  state: string;
  /** Docker's `State.Health.Status`, absent without a health check. */
  health?: string;
}

/** What the host remembers about one service between runs. */
export interface WatchdogServiceState {
  containerId: string;
  /** This container reported healthy at least once. */
  everHealthy: boolean;
  /** Consecutive running and unhealthy readings since the last attempt. */
  unhealthy: number;
  /** Consecutive good readings: healthy, without a health check, or stopped. */
  good: number;
  /** Start times of the attempts within the window, ISO 8601. */
  attempts: string[];
  exhausted: boolean;
}

export interface WatchdogCandidate {
  serviceId: string;
  /** The service belongs to this instance's service selection. */
  selected: boolean;
  /** A lease holds the service or one of its transitive dependencies. */
  leased: boolean;
  reading: WatchdogReading;
}

export type WatchdogRefusal =
  | "policy-off"
  | "not-selected"
  | "excluded"
  | "leased"
  | "exhausted"
  | "not-unhealthy"
  | "too-soon"
  | "never-healthy"
  | "budget-spent";

const unhealthy = (reading: WatchdogReading) =>
  reading.state === "running" && reading.health === "unhealthy";

const good = (reading: WatchdogReading) =>
  reading.state === "running"
    ? reading.health === undefined || reading.health === "healthy"
    : reading.state !== "restarting" && reading.state !== "paused";

function inWindow(attempts: readonly string[], now: Date): string[] {
  return attempts.filter((time) => now.getTime() - Date.parse(time) < WATCHDOG_WINDOW_MS);
}

/**
 * The state after one more reading. A replaced container starts over, but
 * the service keeps its attempts and exhaustion. The budget is spent and the
 * watchdog gives up once a service stays unhealthy for three readings after
 * its third attempt within the hour; only ten good readings end that.
 */
export function observeWatchdogReading(
  previous: WatchdogServiceState | undefined,
  reading: WatchdogReading,
  now: Date,
): WatchdogServiceState {
  const same = previous?.containerId === reading.containerId;
  const state: WatchdogServiceState = {
    containerId: reading.containerId,
    everHealthy: (same && previous.everHealthy) || reading.health === "healthy",
    unhealthy: unhealthy(reading) ? (same ? previous.unhealthy : 0) + 1 : 0,
    good: good(reading) ? (previous?.good ?? 0) + 1 : 0,
    attempts: inWindow(previous?.attempts ?? [], now),
    exhausted: previous?.exhausted ?? false,
  };
  if (state.exhausted && state.good >= WATCHDOG_EXHAUSTION_CLEAR_READINGS) state.exhausted = false;
  else if (
    !state.exhausted &&
    state.attempts.length >= WATCHDOG_BUDGET &&
    state.unhealthy >= WATCHDOG_EXHAUSTION_READINGS
  )
    state.exhausted = true;
  return state;
}

/** The state once an attempt starts: it counts, and the next needs fresh readings. */
export function recordWatchdogAttempt(
  state: WatchdogServiceState,
  now: Date,
): WatchdogServiceState {
  return { ...state, unhealthy: 0, attempts: [...state.attempts, now.toISOString()] };
}

/**
 * Why the watchdog does not restart this service now, or null when it does.
 * The checks run in a fixed order and the first that holds is returned.
 */
export function watchdogRefusal(
  candidate: WatchdogCandidate,
  state: WatchdogServiceState,
  policyOn: boolean,
  now: Date,
): WatchdogRefusal | null {
  if (!policyOn) return "policy-off";
  if (!candidate.selected) return "not-selected";
  if (EXCLUDED.has(candidate.serviceId)) return "excluded";
  if (candidate.leased) return "leased";
  if (state.exhausted) return "exhausted";
  if (!unhealthy(candidate.reading)) return "not-unhealthy";
  if (state.unhealthy < WATCHDOG_RAISE_READINGS) return "too-soon";
  if (!state.everHealthy || state.containerId !== candidate.reading.containerId)
    return "never-healthy";
  if (inWindow(state.attempts, now).length >= WATCHDOG_BUDGET) return "budget-spent";
  return null;
}

/** `leased` and every service whose transitive `dependsOn` contains one of them. */
export function watchdogDependentsOf(
  services: ReadonlyArray<{ id: string; dependsOn: readonly string[] }>,
  leased: ReadonlySet<string>,
): Set<string> {
  const held = new Set(leased);
  let grew = held.size > 0;
  while (grew) {
    grew = false;
    for (const service of services) {
      if (held.has(service.id) || !service.dependsOn.some((id) => held.has(id))) continue;
      held.add(service.id);
      grew = true;
    }
  }
  return held;
}
