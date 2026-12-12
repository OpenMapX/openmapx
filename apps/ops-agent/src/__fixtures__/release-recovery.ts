/** An open update on a stand-in host, left by a release maintenance that
 * settled, with a finish or revert root the agent admitted for it. */
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  type ControlInstallation,
  closeControlInstallation,
  type ExecutionHandle,
  localLeases,
  openControlInstallation,
  replaceControlRegisteredServiceIds,
  retainAdmittedControlExecution,
} from "@openmapx/core/build-artifacts";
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
import { installationState } from "../../../../packages/core/src/build-artifacts/private-records";
import {
  ConfigurationMaintenance,
  readMaintenance,
  readMaintenanceRelease,
  releaseMaintenanceLeaseIds,
} from "../maintenance";
import type { AgentReleaseObserverDeps } from "../release-launcher";
import { controlReleaseRoots, type ReleaseRecoveryDeps } from "../release-recovery-runtime";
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
  /** How the next data-link applications fail, if they do. */
  linkFailure: { error: unknown } | null;
  /** The operation keys of finish and revert operations that still run in the agent. */
  activeOperations: Set<string>;
  recovery: ReleaseRecoveryDeps & AgentReleaseObserverDeps;
  /** Admits a root of this kind on every target, as the agent's admission does. */
  admitRoot(
    kind: RecoveryKind,
  ): Promise<{ leaseId: string; execution: ExecutionRef; authority: ExecutionHandle }>;
  /** Writes an attempt of the newest update as another launcher would. */
  writeAttempt(attempt: Partial<ReleaseAttemptRecord>): ReleaseAttemptRecord;
  /** Stops the agent and starts a new one over the same instance: its
   * installation, lease store, maintenance and observer are opened again. */
  restart(): void;
}

/**
 * A release maintenance that applied the candidate and settled with
 * `outcome` (`partial` leaves the update open), its root released. With
 * `linksFail`, the committed generation's data links differ from the
 * original's and data-manager refuses them during that maintenance.
 */
export async function recoveryHost(
  outcome: Extract<ReleaseOutcome, "partial" | "committed" | "unknown"> = "partial",
  options: { linksFail?: boolean; noBackup?: boolean } = {},
): Promise<RecoveryHost> {
  const host = await releaseHost();
  const signal = () => AbortSignal.timeout(5000);
  if (options.linksFail) {
    host.generation.plans[helperRevision] = [{ source: "osm", target: "planet" }];
    host.links.fail = true;
  }
  if (!options.noBackup) host.backups[`pre-update-${apiJobId}`] = { "openmapx.job": apiJobId };
  await host.maintenance.applySteps(maintenanceId, apiJobId, signal());
  host.helperExits({ outcome, committedRevisionId: helperRevision });
  await host.maintenance.tick(signal());
  host.links.fail = false;
  const settled = readMaintenance(host.installation, maintenanceId).record;
  if (settled.state !== "settled" || host.leases.readSync(host.leaseId))
    throw Error("The release maintenance did not settle");
  replaceControlRegisteredServiceIds(host.installation, host.file.plan.serviceIds);
  const images: Record<string, string[]> = {
    [fromRevision]: ["ghcr.io/openmapx/api@sha256:old", "martin:0.14", "web:old"],
    [helperRevision]: ["ghcr.io/openmapx/api@sha256:new", "martin:0.15", "web:new"],
  };
  const linkCalls: RecoveryHost["linkCalls"] = [];
  const activeOperations = new Set<string>();
  // The test sets `linkFailure` on the host this returns.
  let self: RecoveryHost | undefined;
  /** The observer and operations of the agent that runs over `installation`. */
  const recoveryOf = (installation: ControlInstallation): RecoveryHost["recovery"] => {
    const leases = localLeases(installationState(installation).leases);
    if (!leases) throw Error("The agent's lease store is not local");
    const maintenance = new ConfigurationMaintenance(installation, host.adapters);
    return {
      ...host.deps,
      leases,
      runningHelperAttempts: async () => host.docker.runningAttempts(),
      async generationImages(revisionId) {
        const listed = images[revisionId];
        if (!listed) throw Error("The generation is not retained");
        return listed;
      },
      // The fixture's images are the release's own, pulled with the host's login.
      imageNeed: async (reference) => ({ image: reference, credentials: "host" }),
      async pullImage(reference, platform) {
        await host.docker.run(["image", "pull", "--platform", platform, reference]);
      },
      maintenanceLeaseIds: () => releaseMaintenanceLeaseIds(installation),
      rootOperationActive: (operationKey) => activeOperations.has(operationKey),
      ...controlReleaseRoots(installation),
      maintenanceRelease: (id) => readMaintenanceRelease(installation, id),
      async applyRootLinks({ owner, revisionId }) {
        linkCalls.push({ revisionId, owner });
        if (self?.linkFailure) throw self.linkFailure.error;
      },
      recordFinishLinks: (id, result) => maintenance.recordFinishLinks(id, result),
    };
  };
  let installation = host.installation;
  let closed = false;
  let nonce = 20;
  self = Object.assign(host, {
    images,
    linkCalls,
    linkFailure: null,
    activeOperations,
    recovery: recoveryOf(installation),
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
      const authority = await retainAdmittedControlExecution(installation, {
        execution,
        kind,
        operation,
        admittedAt,
        requestedDeadlineAt: deadlineAt,
        serviceIds: host.file.plan.serviceIds,
      });
      const lease = await (self as RecoveryHost).recovery.leases.acquire({
        owner: execution,
        ownerKind: kind,
        targets: host.file.plan.serviceIds,
      });
      return { leaseId: lease.leaseId, execution, authority };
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
    restart() {
      closeControlInstallation(installation);
      activeOperations.clear();
      installation = openControlInstallation({ infraDir: host.infraDir, role: "ops-agent" });
      replaceControlRegisteredServiceIds(installation, host.file.plan.serviceIds);
      const current = self as RecoveryHost;
      current.installation = installation;
      current.recovery = recoveryOf(installation);
      current.leases = current.recovery.leases;
    },
    close() {
      if (closed) return;
      closed = true;
      closeControlInstallation(installation);
      rmSync(host.root, { recursive: true, force: true });
    },
  }) as RecoveryHost;
  return self;
}
