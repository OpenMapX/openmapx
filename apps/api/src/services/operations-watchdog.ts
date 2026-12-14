import type { AttentionInput } from "@openmapx/core/api-contracts";
import { services as coreServices } from "@openmapx/core/server";
import { and, asc, eq, gte, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { processLogger } from "../process-logger";
import { type InspectRead, readCachedServicesInspect } from "./agent-read-cache";
import { raiseAttention, resolveAttention } from "./attention";
import { OPERATIONS_ITEM_TEXT } from "./operations-probes/item-text";
import type { ProbeOutput, SweepContext, SweepHooks, SweepState } from "./operations-sweep";

const RESTARTED = "service-watchdog-restarted:";
const EXHAUSTED = "service-watchdog-exhausted:";
export const WATCHDOG_HOOK_PREFIXES = [RESTARTED, EXHAUSTED] as const;

/** A receipt the host's watchdog wrote for one attempt. */
export interface WatchdogReceipt {
  id: string;
  serviceId: string;
  createdAt: Date;
}

export interface WatchdogDeps {
  raise(input: AttentionInput): Promise<unknown>;
  resolve(key: string): Promise<void>;
  /** The receipts created at or after `since`. */
  receipts(since: Date): Promise<readonly WatchdogReceipt[]>;
  /** The services the registry knows and whether each is enabled. */
  services(): Promise<ReadonlyArray<{ id: string; enabled: boolean }>>;
  /** This sweep's inspection, from the shared cache the service probe read. */
  inspect(): Promise<InspectRead>;
}

/**
 * The `service.restart` receipts `openmapx services recover-due` wrote on the
 * host since `since`, oldest first. The API never queues these restarts.
 */
export async function watchdogReceipts(
  since: Date,
  database: typeof db = db,
): Promise<WatchdogReceipt[]> {
  return database
    .select({
      id: adminJob.id,
      serviceId: sql<string>`${adminJob.payload}->>'service'`,
      createdAt: adminJob.createdAt,
    })
    .from(adminJob)
    .where(
      and(
        eq(adminJob.type, "service.restart"),
        sql`${adminJob.payload}->>'initiator' = 'watchdog'`,
        gte(adminJob.createdAt, since),
      ),
    )
    .orderBy(asc(adminJob.createdAt));
}

function defaultDeps(): WatchdogDeps {
  return {
    raise: (input) => raiseAttention(input),
    resolve: (key) => resolveAttention(key),
    receipts: (since) => watchdogReceipts(since),
    inspect: () => readCachedServicesInspect(),
    services: async () => {
      const { getServiceRegistry } = await import("./service-registry");
      return getServiceRegistry()
        .list()
        .map((service) => ({ id: service.manifest.id, enabled: service.enabled }));
    },
  };
}

const serviceIdOf = (key: string): string | null => {
  for (const prefix of WATCHDOG_HOOK_PREFIXES)
    if (key.startsWith(prefix)) return key.slice(prefix.length);
  return null;
};

/**
 * The watchdog's items after the sweep's probes, from the host's receipts of
 * the last hour: `service-watchdog-restarted:<id>` for the newest attempt and
 * `service-watchdog-exhausted:<id>` while the attempts have reached the hourly
 * limit. A disabled or removed service keeps neither.
 */
export async function runWatchdog(
  context: SweepContext,
  _outputs: ReadonlyMap<string, ProbeOutput>,
  after: SweepState,
  deps: WatchdogDeps,
): Promise<void> {
  if (!context.selfHosted) return;
  const itemKeys = new Set(after.itemKeys);
  const attempts = new Map<string, WatchdogReceipt[]>();
  const since = new Date(context.now.getTime() - coreServices.WATCHDOG_WINDOW_MS);
  for (const receipt of await deps.receipts(since))
    attempts.set(receipt.serviceId, [...(attempts.get(receipt.serviceId) ?? []), receipt]);
  const subjects = new Set(attempts.keys());
  for (const key of itemKeys) {
    const serviceId = serviceIdOf(key);
    if (serviceId !== null) subjects.add(serviceId);
  }
  if (subjects.size === 0) return;

  const [services, inspect] = await Promise.all([deps.services(), deps.inspect()]);
  const byId = new Map(services.map((service) => [service.id, service]));
  const inspected = new Set(
    inspect.ok ? inspect.result.services.map((entry) => entry.serviceId) : [],
  );
  const resolveItem = async (key: string) => {
    if (!itemKeys.has(key)) return;
    await deps.resolve(key);
    itemKeys.delete(key);
  };

  for (const serviceId of [...subjects].sort()) {
    if (context.signal.aborted) return;
    const restartedKey = `${RESTARTED}${serviceId}`;
    const exhaustedKey = `${EXHAUSTED}${serviceId}`;
    try {
      if (!byId.get(serviceId)?.enabled) {
        // A service the agent still inspects but the registry has not loaded
        // yet (community services after the agent was unreachable) is not gone.
        if (!byId.has(serviceId) && inspected.has(serviceId)) continue;
        await resolveItem(exhaustedKey);
        await resolveItem(restartedKey);
        continue;
      }
      const recent = attempts.get(serviceId) ?? [];
      const receipt = recent.at(-1);
      if (receipt) {
        // Raising the same receipt again changes nothing, also once acknowledged.
        await deps.raise({
          key: restartedKey,
          severity: "info",
          source: "operations",
          ...OPERATIONS_ITEM_TEXT["service-watchdog-restarted"]({ serviceId, jobId: receipt.id }),
          clearance: "acknowledge",
          occurrenceRef: receipt.id,
        });
        itemKeys.add(restartedKey);
      }
      if (recent.length >= coreServices.WATCHDOG_BUDGET) {
        await deps.raise({
          key: exhaustedKey,
          severity: "critical",
          source: "operations",
          ...OPERATIONS_ITEM_TEXT["service-watchdog-exhausted"]({ serviceId }),
          clearance: "condition",
        });
        itemKeys.add(exhaustedKey);
      } else await resolveItem(exhaustedKey);
    } catch (err) {
      processLogger.warn(
        { task: "operations-watchdog", serviceId, err },
        "The watchdog's items could not be updated",
      );
    }
  }
}

/** The sweep's follow-up that shows the host watchdog's receipts as items. */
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
