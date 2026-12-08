/** An open update on a stand-in host, left by a release maintenance that
 * settled, with a finish or revert root the agent admitted for it. */
import { join } from "node:path";
import {
  createControlRootOperationKey,
  type ExecutionRef,
  executionFingerprint,
  opsOperationFingerprint,
  RELEASE_MAINTENANCE_BUDGET_MS,
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { readMaintenance, releaseMaintenanceLeaseIds } from "../maintenance";
import type { AgentReleaseObserverDeps } from "../release-launcher";
import type { ReleaseRecoveryDeps } from "../release-recovery-runtime";
import {
  apiJobId,
  fromRevision,
  helperRevision,
  maintenanceId,
  type ReleaseHost,
  releaseHost,
} from "./release-maintenance";

export type RecoveryKind = "release.finish" | "release.revert";

export interface RecoveryHost extends ReleaseHost {
  /** The image references each generation enables. */
  images: Record<string, string[]>;
  linkCalls: { revisionId: string; owner: ExecutionRef }[];
  /** How the next data-link application fails, if it does. */
  linkFailure: { error: unknown } | null;
  recovery: ReleaseRecoveryDeps & AgentReleaseObserverDeps;
  /** Admits a root of this kind on every target, as the agent's admission does. */
  admitRoot(kind: RecoveryKind): Promise<{ leaseId: string; execution: ExecutionRef }>;
  /** Writes an attempt of the newest update as another launcher would. */
  writeAttempt(attempt: Partial<ReleaseAttemptRecord>): ReleaseAttemptRecord;
}

/**
 * A release maintenance that applied the candidate and settled with
 * `outcome` (`partial` leaves the update open), its root released.
 */
export async function recoveryHost(
  outcome: Extract<ReleaseOutcome, "partial" | "committed" | "unknown"> = "partial",
): Promise<RecoveryHost> {
  const host = await releaseHost();
  const signal = () => AbortSignal.timeout(5000);
  await host.maintenance.applySteps(maintenanceId, apiJobId, signal());
  host.helperExits({ outcome, committedRevisionId: helperRevision });
  await host.maintenance.tick(signal());
  const settled = readMaintenance(host.installation, maintenanceId).record;
  if (settled.state !== "settled" || host.leases.readSync(host.leaseId))
    throw Error("The release maintenance did not settle");
  const images: Record<string, string[]> = {
    [fromRevision]: ["ghcr.io/openmapx/api@sha256:old", "martin:0.14", "web:old"],
    [helperRevision]: ["ghcr.io/openmapx/api@sha256:new", "martin:0.15", "web:new"],
  };
  const linkCalls: RecoveryHost["linkCalls"] = [];
  // The test sets `linkFailure` on the host this returns.
  let self: RecoveryHost | undefined;
  const recovery: RecoveryHost["recovery"] = {
    ...host.deps,
    runningHelperAttempts: async () => host.docker.runningAttempts(),
    async generationImages(revisionId) {
      const listed = images[revisionId];
      if (!listed) throw Error("The generation is not retained");
      return listed;
    },
    maintenanceLeaseIds: () => releaseMaintenanceLeaseIds(host.installation),
    async releaseRoot(lease) {
      if (lease.children.some((child) => child.state !== "settled")) return;
      await host.leases.settle({
        leaseId: lease.leaseId,
        key: null,
        settlement: {
          identity: lease.owner as ExecutionRef,
          outcome: "committed",
          publication: "committed",
          terminalReceiptDigest: "e".repeat(64),
        },
      });
      await host.leases.release({ leaseId: lease.leaseId });
    },
    maintenanceRelease(id) {
      try {
        const { record } = readMaintenance(host.installation, id);
        return { state: record.state, release: record.release };
      } catch {
        return null;
      }
    },
    async applyRootLinks({ owner, revisionId }) {
      linkCalls.push({ revisionId, owner });
      if (self?.linkFailure) throw self.linkFailure.error;
    },
    recordFinishLinks: (id, result) => host.maintenance.recordFinishLinks(id, result),
  };
  let nonce = 20;
  self = Object.assign(host, {
    images,
    linkCalls,
    linkFailure: null,
    recovery,
    async admitRoot(kind: RecoveryKind) {
      const admittedAt = host.clock.now;
      const deadlineAt = admittedAt + RELEASE_MAINTENANCE_BUDGET_MS;
      const operation = { kind, updateId: host.updateId() };
      const operationFingerprint = opsOperationFingerprint(operation);
      const execution: ExecutionRef = {
        executor: "ops-agent",
        principal: "api",
        executionId: `job1_releaseRoot${String(nonce).padStart(12, "0")}`,
        operationKey: createControlRootOperationKey({
          notAfter: deadlineAt,
          nonce: Buffer.alloc(16, nonce++),
        }),
        deadlineAt,
        operationFingerprint,
        fingerprint: executionFingerprint({ kind, operationFingerprint, deadlineAt }),
      };
      const lease = await host.leases.acquire({
        owner: execution,
        ownerKind: kind,
        targets: host.file.plan.serviceIds,
      });
      return { leaseId: lease.leaseId, execution };
    },
    writeAttempt(attempt: Partial<ReleaseAttemptRecord>) {
      const updateId = host.updateId();
      const number = services.nextAttemptNumber(host.infraDir, updateId);
      const written: ReleaseAttemptRecord = {
        version: 1,
        updateId,
        attemptId: crypto.randomUUID(),
        mode: "finish",
        leaseId: crypto.randomUUID(),
        leaseChild: null,
        deadlineAt: new Date(host.clock.now + 3_600_000).toISOString(),
        launchedBy: "host-cli",
        launcherContainerId: null,
        ...attempt,
      };
      services.writeReleaseRecordAtomically(
        join(services.releaseUpdateDirectory(host.infraDir, updateId), `attempt-${number}.json`),
        written,
      );
      return written;
    },
  }) as RecoveryHost;
  return self;
}
