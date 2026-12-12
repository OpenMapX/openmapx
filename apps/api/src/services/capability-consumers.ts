/**
 * Platform services that consume what extensions provide (data-manager reads
 * the road-conditions feed) learn their providers' endpoints from their own
 * rendered configuration. A change that adds, removes, disables or re-keys a
 * provider therefore leaves the consumer on its old endpoints until it is
 * applied again; these functions notice that and queue the apply.
 */
import { canonicalJson } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { processLogger } from "../process-logger";
import { raiseAttention, resolveAttention } from "./attention";
import { listExtensionSettingRows, managedCapabilityTokens } from "./extension-settings";
import type { JobContext } from "./job-runner";
import { createDurableOpsKey } from "./ops-client";
import { getServiceRegistry } from "./service-registry";

const { PLATFORM_CAPABILITY_CONSUMERS, capabilityEndpoints } = coreServices;

/** Each platform consumer's endpoints, as canonical JSON, by consumer id. */
export async function capabilityEndpointSnapshot(): Promise<ReadonlyMap<string, string>> {
  const rows = await listExtensionSettingRows();
  const services = getServiceRegistry().list();
  const snapshot = new Map<string, string>();
  for (const consumer of Object.keys(PLATFORM_CAPABILITY_CONSUMERS)) {
    const keys = Object.keys(managedCapabilityTokens(rows, consumer));
    snapshot.set(
      consumer,
      canonicalJson(capabilityEndpoints(consumer, services, new Map([[consumer, keys]]))),
    );
  }
  return snapshot;
}

function attentionKey(consumer: string): string {
  return `capability-consumer-apply:${consumer}`;
}

async function jobActor(jobId: string): Promise<string | null> {
  const [row] = await db
    .select({ createdByUserId: adminJob.createdByUserId })
    .from(adminJob)
    .where(eq(adminJob.id, jobId))
    .limit(1);
  return row?.createdByUserId ?? null;
}

/**
 * Queues a `service.apply` of every registered, enabled consumer whose
 * endpoints differ from `before`, as the actor who started the job. Never
 * throws: a consumer it cannot queue is raised as an attention item for the
 * administrator to apply by hand. Runs outside any transaction.
 */
export async function applyChangedCapabilityConsumers(
  ctx: JobContext,
  before: ReadonlyMap<string, string>,
  label: string,
): Promise<void> {
  let after: ReadonlyMap<string, string>;
  try {
    after = await capabilityEndpointSnapshot();
  } catch (error) {
    processLogger.warn(
      { component: "capability-consumers", err: error },
      "Capability endpoints could not be read after an extension change",
    );
    return;
  }
  const registry = getServiceRegistry();
  for (const [consumer, value] of after) {
    if (before.get(consumer) === value) continue;
    if (registry.get(consumer)?.enabled !== true) continue;
    try {
      const actorId = await jobActor(ctx.jobId);
      if (!actorId) throw new Error("The job names no actor");
      const { jobRunner } = await import("./job-runner");
      await jobRunner.enqueueMaintenance(
        "service.apply",
        { service: consumer },
        actorId,
        createDurableOpsKey("capability-consumer.apply", `${ctx.jobId}:${consumer}`),
      );
      await resolveAttention(attentionKey(consumer)).catch((error) => {
        processLogger.warn(
          { component: "capability-consumers", err: error },
          "A capability consumer's attention item could not be resolved",
        );
      });
    } catch (error) {
      processLogger.warn(
        { component: "capability-consumers", consumer, err: error },
        "A capability consumer's apply could not be queued",
      );
      await raiseAttention({
        key: attentionKey(consumer),
        severity: "warning",
        source: "extensions",
        code: "capability-consumer-apply",
        params: { label },
        title: `Data Manager has not picked up ${label} yet`,
        detail: "Apply Data Manager under System, Services.",
        action: { label: "Open Services", href: "/admin/system/services" },
      }).catch((attentionError) => {
        processLogger.warn(
          { component: "capability-consumers", err: attentionError },
          "A capability consumer's attention item could not be raised",
        );
      });
    }
  }
}
