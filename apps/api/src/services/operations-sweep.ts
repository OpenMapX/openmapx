import type { AttentionInput } from "@openmapx/core/api-contracts";
import { MONITORING_PAUSE_JOB_TYPES, pausesMonitoring } from "@openmapx/core/jobs";
import { and, inArray } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { processLogger } from "../process-logger";
import { raiseAttention, resolveAttention } from "./attention";
import {
  createDatabaseObservationStore,
  type ObservationStore,
  type Reading,
  type StoredObservation,
  stepObservation,
} from "./attention-observations";
import { isSelfHostedDeployment } from "./deployment-mode";
import { createCertificateProbe } from "./operations-probes/certificate-probes";
import { createIntegrationProbe } from "./operations-probes/integration-probes";
import { createJobProbe } from "./operations-probes/job-probes";
import { createNotificationProbe } from "./operations-probes/notification-probes";
import { createAgentProbe, createServiceProbe } from "./operations-probes/service-probes";
import { createStorageProbe } from "./operations-probes/storage-probes";
import { createWatchdogHooks } from "./operations-watchdog";
import { registerPeriodicTask } from "./scheduler";

export const OPERATIONS_SWEEP_TASK = "operations-sweep";
const OPERATIONS_SWEEP_INTERVAL_MS = 60_000;

export interface MonitoringPause {
  paused: boolean;
  /** The earliest start of the jobs that pause monitoring. */
  since: Date | null;
}

export interface SweepContext {
  now: Date;
  signal: AbortSignal;
  selfHosted: boolean;
  pause: MonitoringPause;
  observations: ReadonlyMap<string, StoredObservation>;
  itemKeys: ReadonlySet<string>;
}

export interface ProbeOutput {
  readings: Reading[];
  /** Keys whose subject no longer exists: their items are resolved and rows removed at once. */
  gone: string[];
}

export interface Probe {
  name: string;
  /** The key prefixes the probe owns; it reads and reports keys under them only. */
  prefixes: readonly string[];
  run(context: SweepContext): Promise<ProbeOutput>;
}

export interface SweepState {
  observations: ReadonlyMap<string, StoredObservation>;
  itemKeys: ReadonlySet<string>;
}

export interface SweepHooks {
  /** Read into the context and the state after the probes as well, e.g. the watchdog's own item keys. */
  prefixes: readonly string[];
  afterProbes(
    context: SweepContext,
    outputs: ReadonlyMap<string, ProbeOutput>,
    after: SweepState,
  ): Promise<void>;
}

/** Two readings for one key in one run. */
export class DuplicateReadingError extends Error {
  override name = "DuplicateReadingError";
}

/** A reading, gone key or item outside the reporting probe's own prefixes. */
export class UnownedReadingError extends Error {
  override name = "UnownedReadingError";
}

/** The probes of the sweep, run in this order. */
export const OPERATIONS_PROBES: Probe[] = [
  createAgentProbe(),
  createServiceProbe(),
  createStorageProbe(),
  createJobProbe(),
  createIntegrationProbe(),
  createCertificateProbe(),
  createNotificationProbe(),
];

function warn(fields: Record<string, unknown>, message: string): void {
  processLogger.warn({ task: OPERATIONS_SWEEP_TASK, ...fields }, message);
}

interface PauseCandidateRow {
  type: string;
  status: string;
  payload: unknown;
  result: unknown;
  startedAt: Date | null;
  createdAt: Date;
}

/** The pause the given active jobs cause, decided by `pausesMonitoring`. */
export function monitoringPauseOf(jobs: readonly PauseCandidateRow[]): MonitoringPause {
  let since: Date | null = null;
  for (const job of jobs) {
    if (!pausesMonitoring(job)) continue;
    const started = job.startedAt ?? job.createdAt;
    if (!since || started < since) since = started;
  }
  return { paused: since !== null, since };
}

/** Whether a running or cancel-pending job pauses monitoring now. Queued jobs never do. */
export async function readMonitoringPause(database: typeof db = db): Promise<MonitoringPause> {
  const rows = await database
    .select({
      type: adminJob.type,
      status: adminJob.status,
      payload: adminJob.payload,
      result: adminJob.result,
      startedAt: adminJob.startedAt,
      createdAt: adminJob.createdAt,
    })
    .from(adminJob)
    .where(
      and(
        inArray(adminJob.status, ["running", "cancel_pending"]),
        inArray(adminJob.type, [...MONITORING_PAUSE_JOB_TYPES]),
      ),
    );
  return monitoringPauseOf(rows);
}

/** An empty prefix owns nothing: it would cover every other source's keys. */
const ownedPrefixes = (prefixes: readonly string[]) => prefixes.filter((prefix) => prefix !== "");

const underAny = (key: string, prefixes: readonly string[]) =>
  ownedPrefixes(prefixes).some((prefix) => key.startsWith(prefix));

/**
 * Refuses a probe's output that breaks the sweep's rules: in tests it throws,
 * otherwise it logs once per probe and run and the offending entry is dropped.
 */
function refusal(probe: string) {
  let logged = false;
  return (error: DuplicateReadingError | UnownedReadingError): void => {
    if (process.env.VITEST) throw error;
    if (logged) return;
    logged = true;
    warn({ probe, err: error }, "An operations probe returned readings the sweep refuses");
  };
}

/**
 * One run of the operations sweep: reads the stored observations and items of
 * every probe's prefixes, runs each probe in turn, counts its readings and
 * raises or resolves items. The observation is written before its item is
 * raised or resolved; the two are not one transaction. A key no probe returns
 * keeps its row.
 */
export async function runOperationsSweep(input: {
  probes: readonly Probe[];
  store: ObservationStore;
  attention: {
    raise(input: AttentionInput): Promise<unknown>;
    resolve(key: string): Promise<void>;
  };
  pause: MonitoringPause;
  selfHosted: boolean;
  now: Date;
  signal: AbortSignal;
  hooks?: SweepHooks;
}): Promise<void> {
  const { probes, store, attention, now, signal, hooks } = input;
  const prefixes = ownedPrefixes([
    ...new Set([...probes.flatMap((probe) => probe.prefixes), ...(hooks?.prefixes ?? [])]),
  ]);
  const storedObservations = await store.read(prefixes);
  const storedItemKeys = await store.itemKeys(prefixes);
  const context: SweepContext = {
    now,
    signal,
    selfHosted: input.selfHosted,
    pause: input.pause,
    observations: new Map(storedObservations),
    itemKeys: new Set(storedItemKeys),
  };
  const observations = new Map(storedObservations);
  const itemKeys = new Set(storedItemKeys);
  const claimed = new Set<string>();
  const outputs = new Map<string, ProbeOutput>();

  for (const probe of probes) {
    if (signal.aborted) return;
    let output: ProbeOutput;
    try {
      output = await probe.run(context);
    } catch (err) {
      warn({ probe: probe.name, err }, "An operations probe failed; its keys keep their state");
      continue;
    }
    // The scheduler gave up on this run and may already have started the next.
    if (signal.aborted) return;
    const refuse = refusal(probe.name);
    const accept = (key: string): boolean => {
      if (!underAny(key, probe.prefixes)) {
        refuse(
          new UnownedReadingError(`Probe ${probe.name} reported ${key}, outside its prefixes`),
        );
        return false;
      }
      if (claimed.has(key)) {
        refuse(new DuplicateReadingError(`Key ${key} was read twice in one run`));
        return false;
      }
      claimed.add(key);
      return true;
    };
    const gone = output.gone.filter(accept);
    const readings = output.readings.filter((reading) => {
      if (reading.kind === "bad" && reading.item.key !== reading.key) {
        refuse(
          new UnownedReadingError(
            `Probe ${probe.name} read ${reading.key} with an item for ${reading.item.key}`,
          ),
        );
        return false;
      }
      return accept(reading.key);
    });
    outputs.set(probe.name, { readings, gone });

    for (const key of gone) {
      try {
        await attention.resolve(key);
        itemKeys.delete(key);
        await store.remove(key);
        observations.delete(key);
      } catch (err) {
        warn({ probe: probe.name, key, err }, "An attention item whose subject is gone stays");
      }
    }
    for (const reading of readings) {
      const step = stepObservation(
        observations.get(reading.key) ?? null,
        reading,
        itemKeys.has(reading.key),
        now,
      );
      // A resolve runs before the row goes, so a failed resolve keeps the
      // clear count; a raise runs after the row is written, so a failed raise
      // keeps the bad count.
      try {
        if (step.attention && "resolve" in step.attention) {
          await attention.resolve(step.attention.resolve);
          itemKeys.delete(reading.key);
        }
        if (step.write === "delete") {
          await store.remove(reading.key);
          observations.delete(reading.key);
        } else if (step.write !== "none") {
          await store.write(step.write);
          observations.set(reading.key, step.write);
        }
        if (step.attention && "raise" in step.attention) {
          await attention.raise(step.attention.raise);
          itemKeys.add(reading.key);
        }
      } catch (err) {
        warn({ probe: probe.name, key: reading.key, err }, "An operations reading was lost");
      }
    }
  }

  if (!hooks || signal.aborted) return;
  try {
    await hooks.afterProbes(context, outputs, { observations, itemKeys });
  } catch (err) {
    warn({ err }, "The operations sweep's follow-up step failed");
  }
}

export function registerOperationsSweep(): void {
  const hooks = createWatchdogHooks();
  registerPeriodicTask({
    name: OPERATIONS_SWEEP_TASK,
    intervalMs: OPERATIONS_SWEEP_INTERVAL_MS,
    run: async ({ signal }) =>
      runOperationsSweep({
        probes: OPERATIONS_PROBES,
        store: createDatabaseObservationStore(),
        attention: { raise: raiseAttention, resolve: resolveAttention },
        pause: await readMonitoringPause(),
        selfHosted: isSelfHostedDeployment(),
        now: new Date(),
        signal,
        hooks,
      }),
  });
}
