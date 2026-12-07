/** The configuration helper's protocol: it adopts its lease child, writes its
 * progress before each effect, stops before the next target once its child is
 * cancel_pending and settles its own child. Docker effects come from the host. */
import { createHash } from "node:crypto";
import {
  type ControlInstallation,
  type LeaseStore,
  leaseRules,
  localLeaseBackend,
  type StoredLeaseChild,
  type StoredLeaseRecord,
} from "@openmapx/core/build-artifacts";
import { executionRefSchema, type HandoffProgress } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { type MaintenanceFile, readMaintenance, writeHandoffProgress } from "./maintenance";

export interface HandoffHelperHost {
  /** Checks that `serviceId` still runs its original container, then runs `beforeEffect`
   * and replaces and verifies it. Returns the new container id. */
  replace(
    file: MaintenanceFile,
    serviceId: string,
    beforeEffect: () => void,
    signal: AbortSignal,
  ): Promise<string>;
  /** Release mode: the pinned images are on the host and the generation pins the release. */
  verifyRelease?(file: MaintenanceFile, signal: AbortSignal): Promise<void>;
  /** The whole runtime after the last target. */
  verifyAll(file: MaintenanceFile, signal: AbortSignal): Promise<void>;
}

class HandoffCancelled extends Error {
  constructor() {
    super("Configuration handoff cancelled");
    this.name = "HandoffCancelled";
  }
}

const digest = (value: unknown) =>
  createHash("sha256")
    .update(`openmapx-configuration-helper-v1\0${JSON.stringify(value)}`)
    .digest("hex");

function childOf(lease: StoredLeaseRecord | undefined, key: string): StoredLeaseChild {
  const child = lease?.children.find((value) => value.key === key);
  if (!lease || !child || child.recipient !== "configuration-helper")
    throw Error("Configuration helper lease child required");
  return child;
}

export async function runConfigurationHandoff(input: {
  installation: ControlInstallation;
  store: LeaseStore;
  host: HandoffHelperHost;
  maintenanceId: string;
  handoffId: string;
  leaseId: string;
  leaseChild: string;
  signal: AbortSignal;
  now?: () => Date;
}): Promise<"applied" | "cancelled"> {
  const now = input.now ?? (() => new Date());
  const file = readMaintenance(input.installation, input.maintenanceId);
  const { record } = file;
  const step = record.steps.find((value) => value.phase === "maintenance-handoff");
  const handoff = file.plan.handoff;
  if (
    !handoff ||
    !step ||
    step.state !== "attempted" ||
    record.state !== "applying" ||
    record.generation !== "committed" ||
    record.handoff?.handoffId !== input.handoffId ||
    handoff.handoffId !== input.handoffId ||
    record.leaseId !== input.leaseId
  )
    throw Error("Original active configuration handoff required");
  const leases = localLeaseBackend(input.store);
  // Adoption is checked and recorded in one locked store update: a child adopted
  // before is a helper that ran already, whose outcome is read, never repeated.
  const initial = await input.store.update((records) => {
    const child = childOf(
      records.find((lease) => lease.leaseId === input.leaseId),
      input.leaseChild,
    );
    // A child the agent settled records a launch it counted as never made.
    if (child.adopted || child.state === "settled")
      throw Error("Configuration helper already started");
    leaseRules.adopt(
      records,
      {
        leaseId: input.leaseId,
        key: input.leaseChild,
        execution: executionRefSchema.parse(child.execution),
      },
      Date.now(),
    );
    return structuredClone(child);
  });
  let progress: HandoffProgress = {
    version: 1,
    maintenanceId: input.maintenanceId,
    handoffId: input.handoffId,
    phase: "applying",
    targets: handoff.serviceIds.map((serviceId) => {
      const old = file.originalContainers.find((value) => value.serviceId === serviceId);
      if (!old || old.provenance.imageId !== handoff.expectedImageIdentities[serviceId])
        throw Error("Original handoff container/image required");
      return {
        serviceId,
        phase: "pending" as const,
        oldContainerId: old.containerId,
        newContainerId: null,
        expectedImageId: old.provenance.imageId,
      };
    }),
    updatedAt: now().toISOString(),
  };
  const save = (next: Partial<HandoffProgress>) => {
    progress = { ...progress, ...next, updatedAt: now().toISOString() };
    writeHandoffProgress(input.installation, progress);
  };
  const target = (serviceId: string, change: Partial<HandoffProgress["targets"][number]>) =>
    progress.targets.map((value) =>
      value.serviceId === serviceId ? { ...value, ...change } : value,
    );
  const settle = (outcome: "committed" | "contained") =>
    leases.settle({
      leaseId: input.leaseId,
      key: input.leaseChild,
      settlement: {
        identity: executionRefSchema.parse(initial.execution),
        outcome,
        publication: "committed",
        terminalReceiptDigest: digest({ handoffId: input.handoffId, progress }),
      },
    });
  /** A cancel stops before the next target; the targets done so far stay done. */
  const forward = () => {
    const current = childOf(leases.readSync(input.leaseId), input.leaseChild);
    if (current.state === "cancel_pending") throw new HandoffCancelled();
    if (current.state !== "held" || Date.now() >= current.execution.deadlineAt)
      throw Error("Configuration helper lease no longer permits effects");
  };
  try {
    save({});
    if (input.host.verifyRelease) {
      forward();
      await input.host.verifyRelease(file, input.signal);
    }
    for (const serviceId of services.selfUpdateServiceOrder(handoff.serviceIds)) {
      input.signal.throwIfAborted();
      forward();
      const replaced = await input.host.replace(
        file,
        serviceId,
        () => {
          forward();
          save({ targets: target(serviceId, { phase: "recreate_attempted" }) });
        },
        input.signal,
      );
      save({
        phase: "verifying",
        targets: target(serviceId, { phase: "verified", newContainerId: replaced }),
      });
    }
    await input.host.verifyAll(file, input.signal);
    save({ phase: "applied" });
  } catch (error) {
    if (error instanceof HandoffCancelled) {
      save({ phase: "cancelled" });
      await settle("contained");
      return "cancelled";
    }
    // The child stays unsettled: an unknown outcome never releases the lease.
    try {
      save({ phase: "failed" });
    } catch {
      /* The exit code alone then reports the failure. */
    }
    throw error;
  }
  // Every target is verified and recorded: the handoff applied. A child this
  // settle leaves held is settled by the agent from that progress.
  try {
    await settle("committed");
  } catch {
    /* The agent settles it once the helper exited. */
  }
  return "applied";
}
