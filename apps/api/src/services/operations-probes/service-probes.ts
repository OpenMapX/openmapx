import type { AttentionInput } from "@openmapx/core/api-contracts";
import { services as coreServices } from "@openmapx/core/server";
import { sql } from "drizzle-orm";
import { db } from "../../db";
import { type InspectRead, readCachedServicesInspect } from "../agent-read-cache";
import type { KeyRule, Reading, StoredObservation } from "../attention-observations";
import type { MonitoringPause, Probe, ProbeOutput, SweepContext } from "../operations-sweep";
import { getServiceRegistry } from "../service-registry";
import { OPERATIONS_ITEM_TEXT, type OperationsItemText } from "./item-text";

/** Services whose failure takes the instance down: their items are critical. */
export const CRITICAL_SERVICE_IDS = [
  "api",
  "web",
  "postgis",
  "redis",
  "traefik",
  "data-manager",
] as const;
/** The pausing job has run this long … */
export const AGENT_PAUSE_BOUND_MS = 60 * 60_000;
/** … and the agent has not answered for this long: the agent probe reads again. */
export const AGENT_UNREACHABLE_BOUND_MS = 30 * 60_000;

const CRASH_LOOP_SAMPLES = 15;
const CRASH_LOOP_WINDOW_MS = 10 * 60_000;
const CRASH_LOOP_RISE = 3;
const CRASH_LOOP_QUIET_MS = 30 * 60_000;
const OTHER_SERVICE_STOPPED_MS = 30 * 60_000;

const AGENT_KEY = "ops-agent-unreachable";
const UNHEALTHY = "service-unhealthy:";
const STOPPED = "service-stopped:";
const UNVERIFIED = "service-unverified:";
const CRASH_LOOP = "service-crash-loop:";
const SERVICE_PREFIXES = [UNHEALTHY, STOPPED, UNVERIFIED, CRASH_LOOP] as const;

const AGENT_RULE: KeyRule = {
  raiseAfter: 2,
  clearAfter: 2,
  escalate: { afterBad: 5, severity: "critical" },
};
const UNHEALTHY_RULE: KeyRule = { raiseAfter: 3, clearAfter: 3 };
const RESTARTING_RULE: KeyRule = { raiseAfter: 2, clearAfter: 3 };
const CORE_STOPPED_RULE: KeyRule = { raiseAfter: 2, clearAfter: 2 };
const OTHER_STOPPED_RULE: KeyRule = {
  raiseAfter: 1,
  raiseAfterMs: OTHER_SERVICE_STOPPED_MS,
  clearAfter: 2,
};
const UNVERIFIED_RULE: KeyRule = { raiseAfter: 2, clearAfter: 2 };
const CRASH_LOOP_RULE: KeyRule = { raiseAfter: 1, clearAfter: 1 };

/** The finished lifecycle job that last acted on a service. */
export interface LifecycleJob {
  type: string;
  status: string;
  finishedAt: string;
}

export interface ServiceProbeInput {
  now: Date;
  selfHosted: boolean;
  pause: MonitoringPause;
  inspect: InspectRead;
  services: ReadonlyArray<{ id: string; enabled: boolean; dependsOn: readonly string[] }>;
  /**
   * The newest finished `service.start|stop|restart|apply|core.restart` per
   * service, and `service.batch.run` rows that name the service (or all
   * services), reported as `service.stop` for a stop and `service.start` for
   * a start.
   */
  lastLifecycleJob: ReadonlyMap<string, LifecycleJob>;
  observations: ReadonlyMap<string, StoredObservation>;
  storedKeys: ReadonlySet<string>;
}

export interface AgentData {
  unreachableSince: string | null;
}
export interface UnhealthyData {
  containerId: string | null;
  everHealthy: boolean;
}
export interface StoppedData {
  stoppedByAdminAt: string | null;
  /** When the service was last seen running; only a stop finished later counts. */
  runningAt: string | null;
}
export interface CrashLoopData {
  containerId: string | null;
  /** At most 15 samples, oldest first. */
  samples: Array<[at: string, restartCount: number]>;
  lastRiseAt: string | null;
}

type InspectEntry = Extract<InspectRead, { ok: true }>["result"]["services"][number];

const EMPTY: ProbeOutput = { readings: [], gone: [] };
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const stringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const timeOf = (value: string | null): number | null => {
  if (value === null) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
};

function item(key: string, severity: AttentionInput["severity"], text: OperationsItemText) {
  return {
    key,
    severity,
    source: "operations",
    title: text.title,
    ...(text.detail ? { detail: text.detail } : {}),
    action: text.action,
  } satisfies AttentionInput;
}

const isCritical = (serviceId: string) =>
  (CRITICAL_SERVICE_IDS as readonly string[]).includes(serviceId);
const isOnDemand = (serviceId: string) =>
  (coreServices.ON_DEMAND_SERVICE_IDS as readonly string[]).includes(serviceId);

/**
 * The services the sweep does not judge now: every service with a lease
 * deadline still ahead, and every service whose transitive `dependsOn`
 * contains one of them.
 */
export function suppressedServiceIds(
  services: ServiceProbeInput["services"],
  entries: ReadonlyArray<{ serviceId: string; leasedUntil?: string }>,
  now: Date,
): Set<string> {
  const suppressed = new Set<string>();
  for (const entry of entries) {
    const until = timeOf(entry.leasedUntil ?? null);
    if (until !== null && until > now.getTime()) suppressed.add(entry.serviceId);
  }
  if (suppressed.size === 0) return suppressed;
  let grew = true;
  while (grew) {
    grew = false;
    for (const service of services) {
      if (suppressed.has(service.id)) continue;
      if (service.dependsOn.some((dependency) => suppressed.has(dependency))) {
        suppressed.add(service.id);
        grew = true;
      }
    }
  }
  return suppressed;
}

function agentData(observation: StoredObservation | undefined): AgentData {
  return { unreachableSince: stringOrNull(record(observation?.data)?.unreachableSince) };
}

/**
 * The agent probe's readings: an answer is good, an unreachable agent is bad,
 * and a busy agent or a pending configuration handoff gives no reading.
 * During a global pause only the agent's data is kept, until the pausing job
 * has run for an hour and the agent has not answered for thirty minutes.
 */
export function agentProbeReadings(input: ServiceProbeInput): ProbeOutput {
  if (!input.selfHosted) return EMPTY;
  const { inspect, now } = input;
  const previous = input.observations.get(AGENT_KEY);
  const stored = agentData(previous);
  const data: AgentData = {
    unreachableSince: inspect.ok
      ? null
      : inspect.failure === "unreachable"
        ? (stored.unreachableSince ?? now.toISOString())
        : stored.unreachableSince,
  };
  if (input.pause.paused) {
    const pausedSince = input.pause.since?.getTime() ?? null;
    const unreachableSince = timeOf(data.unreachableSince);
    const outlasted =
      pausedSince !== null &&
      now.getTime() - pausedSince >= AGENT_PAUSE_BOUND_MS &&
      unreachableSince !== null &&
      now.getTime() - unreachableSince >= AGENT_UNREACHABLE_BOUND_MS;
    // An answer can never raise, so it still clears an item or a bad streak.
    const clearing =
      inspect.ok && (input.storedKeys.has(AGENT_KEY) || (previous?.badCount ?? 0) > 0);
    if (!outlasted && !clearing) {
      if (data.unreachableSince === null && stored.unreachableSince === null) return EMPTY;
      return { readings: [{ key: AGENT_KEY, kind: "data", data }], gone: [] };
    }
  }
  // An answering agent needs no data, so its row goes once the clear count is reached.
  if (inspect.ok)
    return {
      readings: [{ key: AGENT_KEY, kind: "good", rule: AGENT_RULE, data: null }],
      gone: [],
    };
  if (inspect.failure === "refused") return EMPTY;
  const text = OPERATIONS_ITEM_TEXT[AGENT_KEY]({ errorClass: inspect.errorClass });
  return {
    readings: [
      {
        key: AGENT_KEY,
        kind: "bad",
        rule: AGENT_RULE,
        item: item(AGENT_KEY, "warning", text),
        data,
      },
    ],
    gone: [],
  };
}

function unhealthyReading(
  entry: InspectEntry,
  previous: StoredObservation | undefined,
  stoppedByAdmin: boolean,
): Reading | null {
  const key = `${UNHEALTHY}${entry.serviceId}`;
  const restarting = entry.state === "restarting";
  const running = entry.state === "running";
  if (!restarting && !running && !stoppedByAdmin) return null;
  if (running && entry.health === "starting") return null;
  const stored = record(previous?.data);
  const containerId = entry.containerId ?? null;
  const sameContainer = stored !== null && stringOrNull(stored.containerId) === containerId;
  const data: UnhealthyData = {
    containerId,
    everHealthy: (sameContainer && stored?.everHealthy === true) || entry.health === "healthy",
  };
  // Health no longer applies to a service an administrator stopped.
  if (!restarting && !running) return { key, kind: "good", rule: UNHEALTHY_RULE, data };
  if (restarting || entry.health === "unhealthy") {
    const severity = isCritical(entry.serviceId) ? "critical" : "warning";
    const text = OPERATIONS_ITEM_TEXT["service-unhealthy"]({ serviceId: entry.serviceId });
    return {
      key,
      kind: "bad",
      rule: restarting ? RESTARTING_RULE : UNHEALTHY_RULE,
      item: item(key, severity, text),
      data,
    };
  }
  return { key, kind: "good", rule: UNHEALTHY_RULE, data };
}

const isStopped = (entry: InspectEntry) => entry.state === "stopped" || entry.state === "created";

/**
 * When an administrator stopped the service, if the stop still stands. The
 * newest lifecycle job decides; once finished jobs are pruned, the stop
 * remembered from an earlier reading stands. A stop counts only when it
 * finished after the service was last seen running, so a start by any path
 * (a batch restart, an update, the host CLI) ends it.
 */
function adminStopOf(
  previous: StoredObservation | undefined,
  lastJob: LifecycleJob | undefined,
): string | null {
  const stored = record(previous?.data);
  const stop = lastJob
    ? lastJob.type === "service.stop" && lastJob.status === "succeeded"
      ? lastJob.finishedAt
      : null
    : stringOrNull(stored?.stoppedByAdminAt);
  const stopTime = timeOf(stop);
  if (stopTime === null) return null;
  const runningAt = timeOf(stringOrNull(stored?.runningAt));
  return runningAt === null || stopTime > runningAt ? stop : null;
}

function stoppedReading(
  entry: InspectEntry,
  previous: StoredObservation | undefined,
  stoppedByAdminAt: string | null,
  seenAt: Date,
): Reading | null {
  const key = `${STOPPED}${entry.serviceId}`;
  const critical = isCritical(entry.serviceId);
  const rule = critical ? CORE_STOPPED_RULE : OTHER_STOPPED_RULE;
  if (entry.state === "running" || entry.state === "restarting") {
    const data: StoppedData = { stoppedByAdminAt: null, runningAt: seenAt.toISOString() };
    return { key, kind: "good", rule, data };
  }
  if (!isStopped(entry)) return null;
  const data: StoppedData = {
    stoppedByAdminAt,
    runningAt: stringOrNull(record(previous?.data)?.runningAt),
  };
  if (stoppedByAdminAt !== null) return { key, kind: "good", rule, data };
  const text = OPERATIONS_ITEM_TEXT["service-stopped"]({ serviceId: entry.serviceId });
  return {
    key,
    kind: "bad",
    rule,
    item: item(key, critical ? "critical" : "info", text),
    data,
  };
}

function unverifiedReading(entry: InspectEntry): Reading {
  const key = `${UNVERIFIED}${entry.serviceId}`;
  if (entry.state !== "unverified") return { key, kind: "good", rule: UNVERIFIED_RULE };
  const text = OPERATIONS_ITEM_TEXT["service-unverified"]({ serviceId: entry.serviceId });
  return { key, kind: "bad", rule: UNVERIFIED_RULE, item: item(key, "warning", text) };
}

function crashLoopData(value: unknown): CrashLoopData | null {
  const data = record(value);
  if (!data || !Array.isArray(data.samples)) return null;
  const samples = data.samples.filter(
    (sample): sample is [string, number] =>
      Array.isArray(sample) &&
      sample.length === 2 &&
      typeof sample[0] === "string" &&
      typeof sample[1] === "number",
  );
  return {
    containerId: stringOrNull(data.containerId),
    samples,
    lastRiseAt: stringOrNull(data.lastRiseAt),
  };
}

function crashLoopReading(
  entry: InspectEntry,
  previous: StoredObservation | undefined,
  now: Date,
): Reading | null {
  const { restartCount } = entry;
  if (restartCount === undefined) return null;
  const key = `${CRASH_LOOP}${entry.serviceId}`;
  const containerId = entry.containerId ?? null;
  const stored = crashLoopData(previous?.data);
  const kept = stored && stored.containerId === containerId ? stored : null;
  const samples = kept ? [...kept.samples] : [];
  let lastRiseAt = kept?.lastRiseAt ?? null;
  const last = samples.at(-1);
  if (last && restartCount > last[1]) lastRiseAt = now.toISOString();
  samples.push([now.toISOString(), restartCount]);
  const data: CrashLoopData = {
    containerId,
    samples: samples.slice(-CRASH_LOOP_SAMPLES),
    lastRiseAt,
  };
  const windowStart = now.getTime() - CRASH_LOOP_WINDOW_MS;
  const rose = data.samples.some(([at, count]) => {
    const time = timeOf(at);
    return time !== null && time >= windowStart && count <= restartCount - CRASH_LOOP_RISE;
  });
  if (rose) {
    const text = OPERATIONS_ITEM_TEXT["service-crash-loop"]({ serviceId: entry.serviceId });
    return { key, kind: "bad", rule: CRASH_LOOP_RULE, item: item(key, "critical", text), data };
  }
  const riseTime = timeOf(lastRiseAt);
  if (riseTime === null || now.getTime() - riseTime >= CRASH_LOOP_QUIET_MS)
    return { key, kind: "good", rule: CRASH_LOOP_RULE, data };
  return { key, kind: "data", data };
}

const serviceIdOf = (key: string): string | null => {
  const prefix = SERVICE_PREFIXES.find((candidate) => key.startsWith(candidate));
  return prefix ? key.slice(prefix.length) : null;
};

/**
 * The service probe's readings: unhealthy, stopped, unverified and
 * crash-looping services. Nothing while monitoring is paused or the agent
 * gave no inspection; a suppressed service gets no reading.
 */
export function serviceProbeReadings(input: ServiceProbeInput): ProbeOutput {
  if (!input.selfHosted || input.pause.paused || !input.inspect.ok) return EMPTY;
  const { now, observations } = input;
  const entries = input.inspect.result.services;
  const enabled = new Set(input.services.filter((s) => s.enabled).map((s) => s.id));
  const registered = new Set(input.services.map((s) => s.id));
  const inspected = new Set(entries.map((entry) => entry.serviceId));

  const gone: string[] = [];
  for (const key of new Set([...observations.keys(), ...input.storedKeys])) {
    const serviceId = serviceIdOf(key);
    if (serviceId === null || enabled.has(serviceId)) continue;
    // A service the agent still inspects but the registry has not loaded yet
    // (community services after the agent was unreachable) is not gone.
    if (!registered.has(serviceId) && inspected.has(serviceId)) continue;
    gone.push(key);
  }

  // The time of the inspection itself, so a stop that finished after it is
  // not taken for one that a later running reading ended.
  const seenAt = input.inspect.at > 0 ? new Date(input.inspect.at) : now;
  const suppressed = suppressedServiceIds(input.services, entries, now);
  const readings: Reading[] = [];
  for (const entry of entries) {
    if (!enabled.has(entry.serviceId) || suppressed.has(entry.serviceId)) continue;
    const id = entry.serviceId;
    const stoppedPrevious = observations.get(`${STOPPED}${id}`);
    const stoppedByAdminAt =
      isOnDemand(id) || !isStopped(entry)
        ? null
        : adminStopOf(stoppedPrevious, input.lastLifecycleJob.get(id));
    const candidates = [
      unhealthyReading(entry, observations.get(`${UNHEALTHY}${id}`), stoppedByAdminAt !== null),
      isOnDemand(id) ? null : stoppedReading(entry, stoppedPrevious, stoppedByAdminAt, seenAt),
      unverifiedReading(entry),
      crashLoopReading(entry, observations.get(`${CRASH_LOOP}${id}`), now),
    ];
    for (const reading of candidates) if (reading) readings.push(reading);
  }
  return { readings, gone };
}

type AllServicesJobRow = {
  type: string;
  status: string;
  /** Milliseconds since the epoch. */
  finished_ms: number;
};
type LifecycleJobRow = AllServicesJobRow & { service: string };

/**
 * The newest lifecycle job per service: `rows` names one service each, and
 * `allRows` (batch jobs over every service) apply to every service in
 * `serviceIds`. Of two jobs the later finished one wins. Only the services in
 * `serviceIds` come back, although a batch's rows name others too.
 */
export function newestLifecycleJobs(
  rows: readonly LifecycleJobRow[],
  allRows: readonly AllServicesJobRow[],
  serviceIds: readonly string[],
): Map<string, LifecycleJob> {
  const requested = new Set(serviceIds);
  const newest = new Map<string, LifecycleJob>();
  const offer = (service: string, row: AllServicesJobRow) => {
    if (!requested.has(service)) return;
    const finishedMs = Number(row.finished_ms);
    if (!Number.isFinite(finishedMs)) return;
    const current = newest.get(service);
    if (current && Date.parse(current.finishedAt) >= finishedMs) return;
    newest.set(service, {
      type: row.type,
      status: row.status,
      finishedAt: new Date(finishedMs).toISOString(),
    });
  };
  for (const row of rows) offer(row.service, row);
  for (const row of allRows) for (const service of serviceIds) offer(service, row);
  return newest;
}

/**
 * Reads the newest finished lifecycle job of every service: single service
 * actions by `payload.service`, start, stop, restart and update batches by
 * `payload.serviceIds`, and the newest start or stop batch over all services.
 * A batch that failed part-way counts as succeeded for the services its
 * result lists as completed.
 */
export async function readLastLifecycleJobs(
  serviceIds: readonly string[],
  database: typeof db = db,
): Promise<Map<string, LifecycleJob>> {
  const rows = await database.execute<LifecycleJobRow>(sql`
    SELECT DISTINCT ON (service) service, type, status,
      (extract(epoch FROM finished_at) * 1000)::float8 AS finished_ms
    FROM (
      SELECT payload ->> 'service' AS service, type, status, finished_at
      FROM admin_job
      WHERE type IN ('service.start', 'service.stop', 'service.restart', 'service.apply',
          'service.core.restart')
        AND finished_at IS NOT NULL AND payload ->> 'service' IS NOT NULL
      UNION ALL
      SELECT ids.service,
        CASE payload ->> 'action'
          WHEN 'stop' THEN 'service.stop'
          WHEN 'start' THEN 'service.start'
          WHEN 'restart' THEN 'service.restart'
          ELSE 'service.apply' END,
        CASE WHEN jsonb_typeof(result -> 'completedServiceIds') = 'array'
            AND (result -> 'completedServiceIds') @> jsonb_build_array(ids.service)
          THEN 'succeeded' ELSE status END,
        finished_at
      FROM admin_job
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(payload -> 'serviceIds') = 'array'
          THEN payload -> 'serviceIds' ELSE '[]'::jsonb END) AS ids(service)
      WHERE type = 'service.batch.run' AND finished_at IS NOT NULL
        AND payload ->> 'action' IN ('start', 'stop', 'restart', 'update')
    ) AS jobs
    ORDER BY service, jobs.finished_at DESC`);
  const allRows = await database.execute<AllServicesJobRow>(sql`
    SELECT CASE payload ->> 'action' WHEN 'stop' THEN 'service.stop' ELSE 'service.start' END
        AS type, status, (extract(epoch FROM finished_at) * 1000)::float8 AS finished_ms
    FROM admin_job
    WHERE type = 'service.batch.run' AND finished_at IS NOT NULL
      AND payload ->> 'action' IN ('start', 'stop') AND payload -> 'all' = 'true'::jsonb
    ORDER BY finished_at DESC
    LIMIT 1`);
  return newestLifecycleJobs([...rows], [...allRows], serviceIds);
}

/** Gathers what both probes read in one sweep run. */
export type ServiceProbeGather = (context: SweepContext) => Promise<ServiceProbeInput>;

const baseInput = (context: SweepContext, inspect: InspectRead): ServiceProbeInput => ({
  now: context.now,
  selfHosted: context.selfHosted,
  pause: context.pause,
  inspect,
  services: [],
  lastLifecycleJob: new Map(),
  observations: context.observations,
  storedKeys: context.itemKeys,
});

async function gatherAgentInput(context: SweepContext): Promise<ServiceProbeInput> {
  return baseInput(context, await readCachedServicesInspect());
}

async function gatherServiceInput(context: SweepContext): Promise<ServiceProbeInput> {
  const inspect = await readCachedServicesInspect();
  if (!inspect.ok) return baseInput(context, inspect);
  const services = getServiceRegistry()
    .list()
    .map((service) => ({
      id: service.manifest.id,
      enabled: service.enabled,
      dependsOn: (service.manifest.container.dependsOn ?? []).map(
        (dependency) => dependency.service,
      ),
    }));
  const lastLifecycleJob = await readLastLifecycleJobs(services.map((service) => service.id));
  return { ...baseInput(context, inspect), services, lastLifecycleJob };
}

/** The probe that raises `ops-agent-unreachable`. */
export function createAgentProbe(gather: ServiceProbeGather = gatherAgentInput): Probe {
  return {
    name: "agent",
    prefixes: [AGENT_KEY],
    async run(context) {
      if (!context.selfHosted) return EMPTY;
      return agentProbeReadings(await gather(context));
    },
  };
}

/** The probe that raises the unhealthy, stopped, unverified and crash-loop items of services. */
export function createServiceProbe(gather: ServiceProbeGather = gatherServiceInput): Probe {
  return {
    name: "services",
    prefixes: [...SERVICE_PREFIXES],
    async run(context) {
      if (!context.selfHosted || context.pause.paused) return EMPTY;
      return serviceProbeReadings(await gather(context));
    },
  };
}
