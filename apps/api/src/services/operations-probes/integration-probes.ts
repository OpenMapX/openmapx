import { ATTENTION_KEY_PATTERN } from "@openmapx/core/api-contracts";
import { sql } from "drizzle-orm";
import { db } from "../../db";
import type { KeyRule, Reading } from "../attention-observations";
import type { Probe, ProbeOutput } from "../operations-sweep";
import { OPERATIONS_ITEM_TEXT, operationsItem } from "./item-text";

const UNHEALTHY = "integration-unhealthy:";
const TASK_FAILING = "integration-task-failing:";
const UNHEALTHY_RULE: KeyRule = { raiseAfter: 5, clearAfter: 3 };
const TASK_RULE: KeyRule = { raiseAfter: 1, clearAfter: 1 };
/** A task is failing when this many of its newest runs all failed. */
const FAILED_RUNS = 3;

export interface IntegrationProbeInput {
  integrations: ReadonlyArray<{ id: string; enabled: boolean }>;
  health: (id: string) => { status: string } | undefined;
  /** The statuses of each task's finished runs, newest first, at most three. */
  taskRuns: ReadonlyArray<{ integrationId: string; taskName: string; statuses: string[] }>;
  /** The scheduled tasks each running integration declares; when given, other tasks are gone. */
  declaredTasks?: ReadonlyMap<string, ReadonlySet<string>>;
  storedKeys: ReadonlySet<string>;
}

/** The integration id a stored key names, or null for a key of another prefix. */
function integrationIdOf(key: string): string | null {
  if (key.startsWith(UNHEALTHY)) return key.slice(UNHEALTHY.length);
  if (!key.startsWith(TASK_FAILING)) return null;
  const rest = key.slice(TASK_FAILING.length);
  // A task name has no colon, so the id ends at the last one.
  const colon = rest.lastIndexOf(":");
  return colon < 0 ? rest : rest.slice(0, colon);
}

/**
 * The integration probe's readings: an enabled integration whose cached
 * health is `down` is unhealthy, `up` is good, anything else gives no
 * reading; a task whose three newest runs failed is failing, and one whose
 * newest run succeeded is good. The keys of a disabled or removed
 * integration are gone.
 */
export function integrationReadings(input: IntegrationProbeInput): ProbeOutput {
  const enabled = new Set(input.integrations.filter((i) => i.enabled).map((i) => i.id));
  const readings: Reading[] = [];
  for (const id of enabled) {
    const key = `${UNHEALTHY}${id}`;
    if (!ATTENTION_KEY_PATTERN.test(key)) continue;
    const status = input.health(id)?.status;
    if (status === "down") {
      const text = OPERATIONS_ITEM_TEXT["integration-unhealthy"]({ integrationId: id });
      readings.push({
        key,
        kind: "bad",
        rule: UNHEALTHY_RULE,
        item: operationsItem(key, "info", text),
      });
    } else if (status === "up") {
      readings.push({ key, kind: "good", rule: UNHEALTHY_RULE });
    }
  }
  const declared = (integrationId: string, taskName: string) =>
    !input.declaredTasks || input.declaredTasks.get(integrationId)?.has(taskName) === true;
  const judged = new Set<string>();
  for (const run of input.taskRuns) {
    if (!enabled.has(run.integrationId) || !declared(run.integrationId, run.taskName)) continue;
    const key = `${TASK_FAILING}${run.integrationId}:${run.taskName}`;
    if (!ATTENTION_KEY_PATTERN.test(key)) continue;
    judged.add(key);
    const newest = run.statuses.slice(0, FAILED_RUNS);
    if (newest.length === FAILED_RUNS && newest.every((status) => status === "failed")) {
      const text = OPERATIONS_ITEM_TEXT["integration-task-failing"]({
        integrationId: run.integrationId,
        task: run.taskName,
      });
      readings.push({
        key,
        kind: "bad",
        rule: TASK_RULE,
        item: operationsItem(key, "warning", text),
      });
    } else if (newest[0] === "succeeded") {
      readings.push({ key, kind: "good", rule: TASK_RULE });
    }
  }
  // A task with no finished runs left, or one its integration no longer
  // declares, has no subject to judge any more.
  const gone = [...input.storedKeys].filter((key) => {
    const id = integrationIdOf(key);
    if (id === null) return false;
    return !enabled.has(id) || (key.startsWith(TASK_FAILING) && !judged.has(key));
  });
  return { readings, gone };
}

type TaskRunRecord = { integration_id: string; task_name: string; statuses: string[] };

/** The statuses of the three newest finished runs of every scheduled task, newest first. */
export async function readIntegrationTaskRuns(
  database: typeof db = db,
): Promise<IntegrationProbeInput["taskRuns"]> {
  const rows = await database.execute<TaskRunRecord>(sql`
    SELECT integration_id, task_name, array_agg(status ORDER BY started_at DESC, id DESC) AS statuses
    FROM (
      SELECT integration_id, task_name, status, started_at, id,
        row_number() OVER (PARTITION BY integration_id, task_name
          ORDER BY started_at DESC, id DESC) AS position
      FROM integration_task_run
      WHERE status <> 'running'
    ) AS runs
    WHERE position <= ${FAILED_RUNS}
    GROUP BY integration_id, task_name`);
  return [...rows].map((row) => ({
    integrationId: row.integration_id,
    taskName: row.task_name,
    statuses: [...row.statuses],
  }));
}

/** What the integration probe reads in one sweep run. */
export type IntegrationProbeGather = () => Promise<Omit<IntegrationProbeInput, "storedKeys">>;

/**
 * The loaded integrations, this API process's cached health and the task
 * runs. The sweep runs in whichever API process holds its lock, so it reads
 * that process's health cache.
 */
async function gatherIntegrationInput(): Promise<Omit<IntegrationProbeInput, "storedKeys">> {
  const [{ activeIntegrationTasks, getAllIntegrations }, { getCachedHealthStatus }] =
    await Promise.all([import("../../integration-host"), import("../integration-health")]);
  const integrations = getAllIntegrations().map((integration) => ({
    id: integration.id,
    enabled: integration.enabled,
  }));
  const taskRuns = await readIntegrationTaskRuns();
  // Before the scheduler exists nothing is known about declared tasks, so
  // only a task with no runs left is gone.
  const declaredTasks = activeIntegrationTasks();
  return {
    integrations,
    health: getCachedHealthStatus,
    taskRuns,
    ...(declaredTasks ? { declaredTasks } : {}),
  };
}

/** The probe that raises `integration-unhealthy:<id>` and `integration-task-failing:<id>:<task>`. */
export function createIntegrationProbe(
  gather: IntegrationProbeGather = gatherIntegrationInput,
): Probe {
  return {
    name: "integrations",
    prefixes: [UNHEALTHY, TASK_FAILING],
    async run(context) {
      const storedKeys = new Set([...context.observations.keys(), ...context.itemKeys]);
      return integrationReadings({ ...(await gather()), storedKeys });
    },
  };
}
