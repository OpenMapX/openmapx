import type { AttentionInput } from "@openmapx/core/api-contracts";
import { ACTIVE_JOB_STATUSES, SYSTEM_MAINTENANCE_JOB_TYPES } from "@openmapx/core/jobs";
import { services as coreServices } from "@openmapx/core/server";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob, attentionItem } from "../db/schema";
import { processLogger } from "../process-logger";
import { readProjection } from "./admin-job-projection";
import {
  type InspectRead,
  readCachedServicesInspect,
  readServicesInspect,
} from "./agent-read-cache";
import { raiseAttention, resolveAttention } from "./attention";
import {
  createDatabaseObservationStore,
  type ObservationStore,
  type StoredObservation,
} from "./attention-observations";
import { readMonitoringPause } from "./monitoring-pause";
import { OPERATIONS_ITEM_TEXT } from "./operations-probes/item-text";
import { suppressedServiceIds } from "./operations-probes/service-probes";
import type { ProbeOutput, SweepContext, SweepHooks, SweepState } from "./operations-sweep";

/** Watchdog restarts of one service within the window. */
export const WATCHDOG_BUDGET = 3;
export const WATCHDOG_WINDOW_MS = 3_600_000;
/** Unhealthy readings after the last attempt before the watchdog gives up. */
export const WATCHDOG_EXHAUSTION_READINGS = 3;
/** Good readings of `service-unhealthy:<id>` that clear the exhaustion. */
export const WATCHDOG_EXHAUSTION_CLEAR_READINGS = 10;
/** Never restarted, whatever the agent's policy says: the control plane and what the instance cannot run without. */
export const WATCHDOG_EXCLUDED_SERVICE_IDS = [
  ...coreServices.CONTROL_PLANE_SERVICE_IDS,
  "data-manager",
  "postgis",
  "redis",
] as const;
/** Fresh unhealthy readings needed for every attempt, the first included. */
export const WATCHDOG_RAISE_READINGS = 3;
const RESTARTED = "service-watchdog-restarted:";
const EXHAUSTED = "service-watchdog-exhausted:";
const UNHEALTHY = "service-unhealthy:";
export const WATCHDOG_HOOK_PREFIXES = [RESTARTED, EXHAUSTED] as const;

export type WatchdogRefusal =
  | "setting-off"
  | "paused"
  | "not-enabled"
  | "restart-not-direct"
  | "excluded"
  | "leased"
  | "restart-active"
  | "exhausted"
  | "not-raised"
  | "not-unhealthy"
  | "too-soon"
  | "never-healthy"
  | "budget-spent";

export interface WatchdogCandidate {
  serviceId: string;
  enabled: boolean;
  state: string;
  health?: string;
  containerId?: string;
  leasedUntil?: string;
  /** A service in its transitive `dependsOn` has a lease deadline still ahead. */
  dependencyLeased: boolean;
  restart: { available: boolean; execution: "direct" | "workflow" | "host" };
}

export interface WatchdogContext {
  settingOn: boolean;
  paused: boolean;
  /** The `service-unhealthy:<id>` observation after this sweep's probes. */
  unhealthy: StoredObservation | null;
  unhealthyItemOpen: boolean;
  exhaustedOpen: boolean;
  activeRestart: boolean;
  restartsInWindow: number;
}

export interface WatchdogService {
  id: string;
  enabled: boolean;
  dependsOn: readonly string[];
}

export interface WatchdogDeps {
  store: Pick<ObservationStore, "write">;
  raise(input: AttentionInput): Promise<unknown>;
  resolve(key: string): Promise<void>;
  enqueue(
    type: "service.restart",
    payload: { service: string; initiator: "watchdog"; containerId: string },
    createdBy: null,
  ): Promise<string>;
  settingOn(): Promise<boolean>;
  /** This sweep's inspection, from the shared cache the service probe read. */
  inspect(): Promise<InspectRead>;
  services(): Promise<readonly WatchdogService[]>;
  /** An update is open, a maintenance job is active, or the agent cannot tell. */
  hostBusy(): Promise<boolean>;
  activeRestart(serviceId: string): Promise<boolean>;
  restarts(serviceId: string, now: Date): Promise<{ counted: number; busyJobIds: string[] }>;
  /** Resolves `service-watchdog-restarted:<id>` when it was raised for one of these jobs. */
  resolveBusyRestarted(serviceId: string, busyJobIds: readonly string[]): Promise<void>;
}

const EXCLUDED = new Set<string>(WATCHDOG_EXCLUDED_SERVICE_IDS);

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * Why the watchdog does not restart this service now, or null when it does.
 * The checks run in a fixed order and the first that holds is returned; the
 * context comes from the sweep's state after its probes.
 */
export function watchdogRefusal(
  candidate: WatchdogCandidate,
  context: WatchdogContext,
): WatchdogRefusal | null {
  if (!context.settingOn) return "setting-off";
  if (context.paused) return "paused";
  if (!candidate.enabled) return "not-enabled";
  if (EXCLUDED.has(candidate.serviceId)) return "excluded";
  if (!candidate.restart.available || candidate.restart.execution !== "direct")
    return "restart-not-direct";
  // A lease past its deadline has an unknown outcome: the service is never touched.
  if (candidate.leasedUntil !== undefined || candidate.dependencyLeased) return "leased";
  if (context.activeRestart) return "restart-active";
  if (context.exhaustedOpen) return "exhausted";
  if (!context.unhealthyItemOpen) return "not-raised";
  if (candidate.state !== "running" || candidate.health !== "unhealthy") return "not-unhealthy";
  if (!context.unhealthy || context.unhealthy.badCount < WATCHDOG_RAISE_READINGS) return "too-soon";
  const data = record(context.unhealthy.data);
  if (
    data?.everHealthy !== true ||
    candidate.containerId === undefined ||
    data.containerId !== candidate.containerId
  )
    return "never-healthy";
  if (context.restartsInWindow >= WATCHDOG_BUDGET) return "budget-spent";
  return null;
}

/** Whether some agent operation of a job's protocol was refused at admission as busy. */
export function refusedAsBusy(protocol: unknown): boolean {
  try {
    return Object.values(readProjection(protocol).operations).some(
      (operation) => operation.phase === "refused" && operation.errorClass === "busy",
    );
  } catch {
    return false;
  }
}

/** Of started watchdog restarts, the ones that count: every one the agent did not refuse as busy. */
export function countWatchdogRestarts(rows: ReadonlyArray<{ id: string; protocol: unknown }>): {
  counted: number;
  busyJobIds: string[];
} {
  const busyJobIds = rows.filter((row) => refusedAsBusy(row.protocol)).map((row) => row.id);
  return { counted: rows.length - busyJobIds.length, busyJobIds };
}

/**
 * The watchdog's restarts of a service created in the last 60 minutes that a
 * runner slot has started, whatever their outcome. One still queued does not
 * count; it holds `restart-active` instead. One the agent refused as busy does
 * not count and is returned in `busyJobIds`. A queued job that starts but skips
 * the restart because it cannot confirm eligibility still counts toward the
 * hourly budget. The job logs why it skipped.
 */
export async function watchdogRestarts(
  serviceId: string,
  now: Date,
  database: typeof db = db,
): Promise<{ counted: number; busyJobIds: string[] }> {
  const since = new Date(now.getTime() - WATCHDOG_WINDOW_MS).toISOString();
  const rows = await database
    .select({ id: adminJob.id, protocol: adminJob.protocol })
    .from(adminJob)
    .where(
      and(
        eq(adminJob.type, "service.restart"),
        sql`${adminJob.payload} ->> 'initiator' = 'watchdog'`,
        sql`${adminJob.payload} ->> 'service' = ${serviceId}`,
        sql`${adminJob.createdAt} >= ${since}::timestamptz`,
        isNotNull(adminJob.startedAt),
      ),
    )
    .orderBy(adminJob.createdAt);
  return countWatchdogRestarts(rows);
}

/** A queued, running or cancelling `service.restart` of the service, whoever asked for it. */
export async function hasActiveRestart(
  serviceId: string,
  database: typeof db = db,
): Promise<boolean> {
  const rows = await database
    .select({ id: adminJob.id })
    .from(adminJob)
    .where(
      and(
        eq(adminJob.type, "service.restart"),
        inArray(adminJob.status, [...ACTIVE_JOB_STATUSES]),
        sql`${adminJob.payload} ->> 'service' = ${serviceId}`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** An active job of the maintenance slot: an update other than a check, a converge, a revert or a scheduled backup. */
export async function hasActiveMaintenance(database: typeof db = db): Promise<boolean> {
  const rows = await database
    .select({ id: adminJob.id })
    .from(adminJob)
    .where(
      and(
        inArray(adminJob.type, [...SYSTEM_MAINTENANCE_JOB_TYPES]),
        inArray(adminJob.status, [...ACTIVE_JOB_STATUSES]),
        sql`NOT (${adminJob.type} = 'system.update'
          AND (${adminJob.payload} ->> 'operation') IS NOT DISTINCT FROM 'check')`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** The database parts of the watchdog's dependencies. */
export function databaseWatchdogDeps(
  database: typeof db = db,
): Pick<
  WatchdogDeps,
  "store" | "raise" | "resolve" | "activeRestart" | "restarts" | "resolveBusyRestarted"
> {
  return {
    store: createDatabaseObservationStore(database),
    raise: (input) => raiseAttention(input, database),
    resolve: (key) => resolveAttention(key, database),
    activeRestart: (serviceId) => hasActiveRestart(serviceId, database),
    restarts: (serviceId, now) => watchdogRestarts(serviceId, now, database),
    async resolveBusyRestarted(serviceId, busyJobIds) {
      if (busyJobIds.length === 0) return;
      await database
        .delete(attentionItem)
        .where(
          and(
            eq(attentionItem.key, `${RESTARTED}${serviceId}`),
            inArray(attentionItem.occurrenceRef, [...busyJobIds]),
          ),
        );
    },
  };
}

/**
 * Whether the host is busy for the watchdog: a job of the maintenance slot is
 * active, an update is open, or the agent cannot tell. The open-update guard
 * lets jobs without an actor through, so this is the watchdog's own check;
 * the release status is asked afresh every time, since an earlier "not open"
 * answer goes stale once an update's helper settles.
 */
export async function defaultHostBusy(
  sources: {
    maintenance?: () => Promise<boolean>;
    releaseStatus?: () => Promise<{ open: boolean } | { unavailable: true }>;
  } = {},
): Promise<boolean> {
  if (await (sources.maintenance ?? (() => hasActiveMaintenance()))()) return true;
  try {
    const status = await (
      sources.releaseStatus ?? (async () => (await import("./release-status")).readReleaseStatus())
    )();
    return "unavailable" in status || status.open;
  } catch {
    return true;
  }
}

/** Recheck only before admission. Recorded operations must still be observed. */
export async function watchdogRestartStillWanted(
  serviceId: string,
  job: {
    observationOnly?: boolean;
    protocol?: { operations?: unknown };
    payload?: Record<string, unknown>;
  },
  inspect: () => Promise<InspectRead> = readServicesInspect,
  deps: Pick<WatchdogDeps, "settingOn" | "hostBusy" | "services"> & {
    paused(): Promise<boolean>;
  } = {
    ...defaultDeps(),
    paused: async () => (await readMonitoringPause()).paused,
  },
): Promise<boolean> {
  if (job.observationOnly) return true;
  try {
    if (Object.keys(readProjection(job.protocol).operations).length > 0) return true;
    const id = job.payload?.containerId;
    if (typeof id !== "string" || !id || EXCLUDED.has(serviceId)) return false;
    if (!(await deps.settingOn()) || (await deps.paused()) || (await deps.hostBusy())) return false;
    const services = await deps.services();
    if (!services.some((service) => service.id === serviceId && service.enabled)) return false;
    const read = await inspect();
    if (!read.ok) return false;
    const entries = read.result.services;
    const entry = entries.find((item) => item.serviceId === serviceId);
    return (
      entry?.containerId === id &&
      entry.state === "running" &&
      entry.health === "unhealthy" &&
      entry.actions.restart.available &&
      entry.actions.restart.execution === "direct" &&
      entry.leasedUntil === undefined &&
      !suppressedServiceIds(services, entries, new Date()).has(serviceId)
    );
  } catch {
    return false;
  }
}

function defaultDeps(): WatchdogDeps {
  return {
    ...databaseWatchdogDeps(),
    enqueue: async (type, payload, createdBy) => {
      const { jobRunner } = await import("./job-runner");
      return jobRunner.enqueue(type, payload, createdBy);
    },
    settingOn: async () => {
      const { resolveSetting } = await import("./settings");
      return (await resolveSetting("operations.watchdog")) === true;
    },
    inspect: () => readCachedServicesInspect(),
    services: async () => {
      const { getServiceRegistry } = await import("./service-registry");
      return getServiceRegistry()
        .list()
        .map((service) => ({
          id: service.manifest.id,
          enabled: service.enabled,
          dependsOn: (service.manifest.container.dependsOn ?? []).map(
            (dependency) => dependency.service,
          ),
        }));
    },
    hostBusy: () => defaultHostBusy(),
  };
}

function warn(fields: Record<string, unknown>, message: string): void {
  processLogger.warn({ task: "operations-watchdog", ...fields }, message);
}

const serviceIdOf = (key: string): string | null => {
  for (const prefix of [UNHEALTHY, RESTARTED, EXHAUSTED])
    if (key.startsWith(prefix)) return key.slice(prefix.length);
  return null;
};

type InspectEntry = Extract<InspectRead, { ok: true }>["result"]["services"][number];

/**
 * The watchdog's run after the sweep's probes: restarts services that stay
 * unhealthy after they were healthy in their current container, at most
 * three times an hour each, never under a lease, while monitoring is paused,
 * an update is open or a maintenance job is active. Its items are its own:
 * `service-watchdog-restarted:<id>` per attempt and
 * `service-watchdog-exhausted:<id>` once the budget is spent.
 */
export async function runWatchdog(
  context: SweepContext,
  _outputs: ReadonlyMap<string, ProbeOutput>,
  after: SweepState,
  deps: WatchdogDeps,
): Promise<void> {
  if (!context.selfHosted) return;
  const itemKeys = new Set(after.itemKeys);
  const observations = new Map(after.observations);
  const subjects = new Set<string>();
  for (const key of itemKeys) {
    const serviceId = serviceIdOf(key);
    if (serviceId !== null) subjects.add(serviceId);
  }
  if (subjects.size === 0) return;

  const [services, inspect, settingOn] = await Promise.all([
    deps.services(),
    deps.inspect(),
    deps.settingOn(),
  ]);
  const entries: readonly InspectEntry[] = inspect.ok ? inspect.result.services : [];
  const byId = new Map(services.map((service) => [service.id, service]));
  const inspected = new Set(entries.map((entry) => entry.serviceId));

  const resolveItem = async (key: string) => {
    if (!itemKeys.has(key)) return;
    await deps.resolve(key);
    itemKeys.delete(key);
  };

  let hostBusy: boolean | undefined;
  const isHostBusy = async () => {
    hostBusy ??= await deps.hostBusy();
    return hostBusy;
  };

  for (const serviceId of [...subjects].sort()) {
    if (context.signal.aborted) return;
    const restartedKey = `${RESTARTED}${serviceId}`;
    const exhaustedKey = `${EXHAUSTED}${serviceId}`;
    const unhealthyKey = `${UNHEALTHY}${serviceId}`;
    try {
      const service = byId.get(serviceId);
      if (!service?.enabled) {
        // A service the agent still inspects but the registry has not loaded
        // yet (community services after the agent was unreachable) is not gone.
        if (!service && inspected.has(serviceId)) continue;
        await resolveItem(exhaustedKey);
        await resolveItem(restartedKey);
        continue;
      }

      const restarts = await deps.restarts(serviceId, context.now);
      if (restarts.busyJobIds.length > 0 && itemKeys.has(restartedKey)) {
        await deps.resolveBusyRestarted(serviceId, restarts.busyJobIds);
      }

      const unhealthy = observations.get(unhealthyKey) ?? null;
      const entry = entries.find((candidate) => candidate.serviceId === serviceId);
      if (entry) {
        const ownLeaseRemoved = entries.map((other) =>
          other.serviceId === serviceId ? { serviceId } : other,
        );
        const candidate: WatchdogCandidate = {
          serviceId,
          enabled: service.enabled,
          state: entry.state,
          ...(entry.health === undefined ? {} : { health: entry.health }),
          ...(entry.containerId === undefined ? {} : { containerId: entry.containerId }),
          ...(entry.leasedUntil === undefined ? {} : { leasedUntil: entry.leasedUntil }),
          dependencyLeased: suppressedServiceIds(services, ownLeaseRemoved, context.now).has(
            serviceId,
          ),
          restart: {
            available: entry.actions.restart.available,
            execution: entry.actions.restart.execution,
          },
        };
        let refusal = watchdogRefusal(candidate, {
          settingOn,
          paused: context.pause.paused,
          unhealthy,
          unhealthyItemOpen: itemKeys.has(unhealthyKey),
          exhaustedOpen: itemKeys.has(exhaustedKey),
          activeRestart: await deps.activeRestart(serviceId),
          restartsInWindow: restarts.counted,
        });
        // An open update or the maintenance slot pauses the watchdog as the
        // global pause does; asked only when the watchdog would act.
        if ((refusal === null || refusal === "budget-spent") && (await isHostBusy()))
          refusal = "paused";
        if (refusal === null && unhealthy && entry.containerId) {
          // The reset comes first: a crash or a failed enqueue after it only
          // delays the next attempt by three readings, never brings it early.
          const reset: StoredObservation = { ...unhealthy, badCount: 0, goodCount: 0 };
          await deps.store.write(reset);
          observations.set(unhealthyKey, reset);
          const jobId = await deps.enqueue(
            "service.restart",
            { service: serviceId, initiator: "watchdog", containerId: entry.containerId },
            null,
          );
          const text = OPERATIONS_ITEM_TEXT["service-watchdog-restarted"]({ serviceId, jobId });
          await deps.raise({
            key: restartedKey,
            severity: "info",
            source: "operations",
            ...text,
            clearance: "acknowledge",
            occurrenceRef: jobId,
          });
          itemKeys.add(restartedKey);
        } else if (
          refusal === "budget-spent" &&
          unhealthy &&
          unhealthy.badCount >= WATCHDOG_EXHAUSTION_READINGS
        ) {
          const text = OPERATIONS_ITEM_TEXT["service-watchdog-exhausted"]({ serviceId });
          await deps.raise({
            key: exhaustedKey,
            severity: "critical",
            source: "operations",
            ...text,
            clearance: "condition",
          });
          itemKeys.add(exhaustedKey);
        }
      }

      if (
        itemKeys.has(exhaustedKey) &&
        (!settingOn ||
          (observations.get(unhealthyKey)?.goodCount ?? 0) >= WATCHDOG_EXHAUSTION_CLEAR_READINGS)
      )
        await resolveItem(exhaustedKey);
    } catch (err) {
      warn({ serviceId, err }, "The watchdog could not judge a service");
    }
  }
}

/** The sweep's follow-up that runs the watchdog over its own and the service probe's keys. */
export function createWatchdogHooks(deps: Partial<WatchdogDeps> = {}): SweepHooks {
  let resolved: WatchdogDeps | null = null;
  const full = () => {
    resolved ??= { ...defaultDeps(), ...deps };
    return resolved;
  };
  return {
    prefixes: [...WATCHDOG_HOOK_PREFIXES],
    afterProbes: (context, outputs, after) => runWatchdog(context, outputs, after, full()),
  };
}
