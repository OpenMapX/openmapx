/**
 * Platform services that consume what extensions provide (data-manager reads
 * the road-conditions feed) learn their providers' endpoints from their own
 * rendered configuration. A change that adds, removes, disables or re-keys a
 * provider therefore leaves the consumer on its old endpoints until it is
 * applied again; these functions notice that and queue the apply.
 */
import { canonicalJson } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { processLogger } from "../process-logger";
import { JobOwnershipLost } from "./admin-job-state";
import { raiseAttention, resolveAttention } from "./attention";
import { listExtensionSettingRows, managedCapabilityTokens } from "./extension-settings";
import type { JobContext } from "./job-runner";
import { refuseWhileUpdateOpen } from "./open-update-guard";
import { retainExtensionConsumerApply } from "./retained-maintenance-job";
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

/**
 * Queues a `service.apply` of every registered, enabled consumer whose
 * endpoints differ from `before`, once per extension change. Never
 * throws: a consumer it cannot queue is raised as an attention item for the
 * operator to apply on the host. Runs outside any transaction.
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
      await refuseWhileUpdateOpen("service.apply", ctx.jobId);
      const { jobRunner } = await import("./job-runner");
      await retainExtensionConsumerApply(ctx, consumer);
      jobRunner.wake();
      await resolveAttention(attentionKey(consumer)).catch((error) => {
        processLogger.warn(
          { component: "capability-consumers", err: error },
          "A capability consumer's attention item could not be resolved",
        );
      });
    } catch (error) {
      // Only the current worker can say whether the follow-up still needs attention.
      if (error instanceof JobOwnershipLost) return;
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
        detail:
          "Choose Generate configuration under System, Deployment, then run openmapx services start data-manager on the host.",
        action: { label: "Open Deployment", href: "/admin/system/deployment" },
      }).catch((attentionError) => {
        processLogger.warn(
          { component: "capability-consumers", err: attentionError },
          "A capability consumer's attention item could not be raised",
        );
      });
    }
  }
}
