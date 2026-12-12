/** The agent's configuration maintenance against the host: the data-manager
 * fence, each step as a child of the maintenance's lease, the helper container
 * and the release of the lease. The record and its transitions are in
 * `maintenance.ts`; the server calls the operation handlers here. */
import { createHash } from "node:crypto";
import {
  type ArtifactTargetLease,
  adoptArtifactTargetLease,
  beginControlEffect,
  bindBorrowedControlExecution,
  bindControlChildPhase,
  type ControlInstallation,
  closeArtifactTargetLeaseHandle,
  consumeControlChildDispatch,
  controlDigest,
  type ExecutionHandle,
  inspectArtifactDelegation,
  inspectConfigurationPreEffectRefusal,
  issueControlChildPhase,
  localLeases,
  lookupControlChildPhaseAttempt,
  lookupControlChildPhaseBinding,
  readGenerationHardlinkPlan,
  releaseArtifactTargetLease,
  restoreAdmittedControlExecution,
  restoreArtifactTargetLeaseForSettlement,
  restoreConfigurationMaintenancePhaseIssuer,
  retainAdmittedControlExecution,
  retainControlChildEvidence,
  retainControlEffectReceipt,
  settleArtifactTargetLeaseChild,
  settleIssuedLeaseChild,
  verifiedParentForArtifactDelegation,
  verifyControlEffectSettlement,
  verifyLocalControlPeer,
} from "@openmapx/core/build-artifacts";
import {
  DataManagerHttpError,
  prepareDataConfigurationFence,
  settleDataConfigurationFence,
} from "@openmapx/core/data-manager-sdk";
import {
  type ConfigurationApplyResult,
  canonicalJson,
  configurationApplyResultSchema,
  type ExecutionRef,
  executionRefSchema,
  isReleaseMaintenance,
  isTrustedConfigurationApplyOperation,
  type MaintenanceRecord,
  type MaintenanceStepOutcome,
  MaintenanceTransitionRefused,
  type OpsErrorClass,
  type OpsOperation,
  type OpsResultFor,
  type TrustedConfigurationPayload,
  toMaintenanceResult,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import {
  executionSettled,
  inspectConfigurationGenerationNonCommit,
} from "../../../packages/core/src/build-artifacts/execution-record";
import { installationState } from "../../../packages/core/src/build-artifacts/private-records";
import { readBackupLabels } from "./administrative-runtime";
import type { BackupClaims } from "./backup-claims";
import { imageNeedForReference } from "./compose-images";
import { readConfigurationCandidate } from "./configuration-candidate-source";
import {
  CONFIGURATION_HANDOFF_LABEL,
  configurationHandoffRunArgs,
  inspectConfigurationHandoffPrerequisite,
} from "./configuration-handoff";
import {
  applyAgentGenerationLinks,
  assertConfigurationCoordinatorReady,
  configurationDataManagerTransport,
} from "./configuration-hardlinks-runtime";
import { inspectConfigurationReleaseImages } from "./configuration-release-images";
import { imagePullEnvironment, isReportedProcessFailure } from "./docker-runtime";
import type { OpsJobJournal } from "./journal";
import {
  ConfigurationMaintenance,
  type MaintenanceAdapters,
  MaintenanceFenceRefused,
  type MaintenanceFile,
  MaintenanceSettlementRefused,
  type ReleaseMaintenanceAdapters,
  readMaintenance,
  readMaintenanceRelease,
  releaseMaintenanceLeaseIds,
} from "./maintenance";
import {
  maintenanceSource,
  planConfigurationMaintenance,
  runningReleaseHelperAttempts,
} from "./maintenance-source";
import { agentLaunchFacts } from "./release-helper-plan";
import type { DockerCommandRunner } from "./release-images";
import {
  type AgentReleaseObserverDeps,
  createReleaseMaintenanceAdapters,
  hostGenerationState,
  observeAgentReleaseAttempts,
  ReleaseLinksDeferred,
  type ReleaseMaintenanceDeps,
  reservedChildExecution,
} from "./release-launcher";
import {
  controlReleaseRoots,
  hostGenerationImages,
  hostImagePuller,
  type ReleaseRecoveryDeps,
  startReleaseRecovery,
} from "./release-recovery-runtime";
import { type OpsExecutionContext, OpsExecutionFailure, type OpsRuntime } from "./runtime";

/** What the server gives the maintenance: its installation, lease store and a
 * way to run one step operation as it runs any other. */
export interface MaintenanceRuntimeDeps {
  runtime: OpsRuntime;
  installation: ControlInstallation;
  journal: Pick<OpsJobJournal, "records">;
  /** Claims and dispatches one step operation under its own child execution. */
  runStepOperation(
    operation: OpsOperation,
    context: Omit<OpsExecutionContext, "claim">,
    payload?: TrustedConfigurationPayload,
  ): Promise<unknown>;
  /** Operations other than the running apply that replacing the agent would end. */
  otherActiveOperations(): number;
  now?: () => Date;
  /** Aborts when the agent stops. */
  lifetime?: AbortSignal;
  /** Whether the operation with this key is still queued or running in the agent's job table. */
  rootOperationActive?(operationKey: string): boolean;
  /** The agent's read claims on backups, which a prepared update ends. */
  backupClaims?: Pick<BackupClaims, "cancel">;
}

/**
 * Once a release maintenance is prepared, every read claim ends with reason
 * `"update"`, so no backup copy or restore test competes with the update for
 * disk or for the agent. A configuration maintenance leaves them running.
 */
export function endReadClaimsForPreparedUpdate(
  record: Pick<MaintenanceRecord, "state" | "steps">,
  claims: Pick<BackupClaims, "cancel"> | undefined,
): void {
  if (claims && record.state === "prepared" && isReleaseMaintenance(record))
    claims.cancel("all", "update");
}

/** The release helper's launcher, its observer and the finish and revert operations over the host. */
type HostReleaseDeps = ReleaseMaintenanceDeps & ReleaseRecoveryDeps & AgentReleaseObserverDeps;

/** The candidate source the installed maintenance source must carry. */
function candidateSourceOf(runtime: Parameters<typeof maintenanceSource>[0]) {
  const { candidateSource } = maintenanceSource(runtime);
  if (!candidateSource) throw Error("Configuration maintenance source unavailable");
  return candidateSource;
}

/** A lease child key derived from the handoff id, so a restarted agent finds it. */
function derivedKey(handoffId: string, purpose: string): string {
  const d = createHash("sha256")
    .update(`openmapx-configuration-handoff-${purpose}\0${handoffId}`)
    .digest("hex");
  return `${d.slice(0, 8)}-${d.slice(8, 12)}-4${d.slice(13, 16)}-8${d.slice(17, 20)}-${d.slice(20, 32)}`;
}

/** A reserved child's execution, for a child recorded in the store directly. */
const reservedExecution = reservedChildExecution;

/** Repeats one idempotent data-manager call while it answers a server error or
 * nothing, until the deadline; any other answer is final. */
async function retryDataManager<T>(
  signal: AbortSignal,
  deadlineAt: number,
  call: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (
        signal.aborted ||
        Date.now() >= deadlineAt ||
        (error instanceof DataManagerHttpError && error.status < 500 && error.status !== 429)
      )
        throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(5000, 250 * 2 ** attempt)));
  }
}

const settlementDigest = (value: unknown) => controlDigest(value);

export function createMaintenanceRuntime(deps: MaintenanceRuntimeDeps) {
  const { installation } = deps;
  /** The installation's own lease store, which the kernel's lease handles use too. */
  const leaseBackend = () => {
    const local = localLeases(installationState(installation).leases);
    if (!local) throw Error("Configuration maintenance runs in the agent");
    return local;
  };
  /** The lease handle of each preparation while its operation runs. */
  const preparing = new Map<string, ArtifactTargetLease>();
  const root = (file: MaintenanceFile): Promise<ExecutionHandle> =>
    restoreAdmittedControlExecution(installation, file.plan.prepare);
  const reservationOf = (file: MaintenanceFile, phase: string, ordinal?: number) => {
    const found = file.plan.reservations.find(
      (value) => value.phase === phase && (ordinal === undefined || value.ordinal === ordinal),
    );
    if (!found) throw Error("Maintenance reservation missing");
    return found;
  };
  const fenceDelegation = async (file: MaintenanceFile) => {
    const attempt = await lookupControlChildPhaseAttempt(
      await root(file),
      reservationOf(file, "configuration-fence"),
    );
    if (!attempt || attempt.channel !== "delegation") throw Error("Fence child was not issued");
    return attempt.delegation;
  };
  const handoffKeys = (file: MaintenanceFile) => {
    const handoffId = file.plan.handoff?.handoffId;
    if (!handoffId) throw Error("Maintenance has no handoff");
    return { step: derivedKey(handoffId, "step"), helper: handoffId };
  };

  /** Settles one agent-run step child from its run, as the server settles an operation. */
  async function settleStep(
    authority: ExecutionHandle,
    lease: Parameters<typeof settleArtifactTargetLeaseChild>[0],
    execution: ExecutionRef,
    operation: OpsOperation,
    run: { result: unknown } | { error: unknown },
  ): Promise<MaintenanceStepOutcome> {
    const succeeded = "result" in run && run.result !== undefined;
    let recorded = false;
    if (
      succeeded &&
      isTrustedConfigurationApplyOperation(operation) &&
      (run.result as { outcome?: string }).outcome === "not_committed"
    ) {
      const actual = await inspectConfigurationGenerationNonCommit(installation, execution);
      if (canonicalJson(actual.result) !== canonicalJson(run.result))
        throw Error("Generation non-commit changed");
      recorded = true;
    } else if (!succeeded) {
      try {
        await inspectConfigurationPreEffectRefusal(authority);
        recorded = true;
      } catch {
        /* Only a recorded refusal before the effect is known. */
      }
    }
    const reported =
      "error" in run &&
      (isReportedProcessFailure(run.error) ||
        isReportedProcessFailure((run.error as { cause?: unknown } | undefined)?.cause));
    if (!recorded)
      await retainControlEffectReceipt(authority, {
        outcome: succeeded ? "committed" : reported ? "contained" : "unknown",
        publication: succeeded || reported ? "committed" : "unknown",
        receipt: succeeded
          ? { kind: "ops-result", result: (run as { result: unknown }).result }
          : reported
            ? { kind: "reported-failure" }
            : { kind: "unresolved" },
      });
    const evidence = await verifyControlEffectSettlement(installation, execution);
    await settleArtifactTargetLeaseChild(lease, evidence);
    return evidence.outcome;
  }

  /** The release helper's launcher over the host, built once the maintenance source is installed. */
  let releaseHostDeps: HostReleaseDeps | undefined;
  let releaseHost: ReleaseMaintenanceAdapters | undefined;
  const release = (): ReleaseMaintenanceAdapters => {
    releaseHost ??= createReleaseMaintenanceAdapters(releaseDeps());
    return releaseHost;
  };
  const releaseDeps = (): HostReleaseDeps => {
    if (releaseHostDeps) return releaseHostDeps;
    const source = maintenanceSource(deps.runtime);
    const rootDir = source.rootDir;
    if (!rootDir) throw Error("The release helper needs the instance directory");
    const runDocker: DockerCommandRunner = async (args, context) =>
      (
        await source.execFile("docker", args, {
          signal: context.signal,
          timeout: 120_000,
          maxBuffer: 1024 * 1024,
        })
      ).stdout;
    const runCompose = async (args: readonly string[], signal: AbortSignal) =>
      (
        await source.execFile("docker", args, {
          signal,
          timeout: 120_000,
          maxBuffer: 1024 * 1024,
          env: services.composeEnvironment(),
        })
      ).stdout;
    /** Restores a finish or revert root's own authority, kept while its lease is held. */
    const rootAuthority = (owner: unknown) =>
      restoreAdmittedControlExecution(installation, executionRefSchema.parse(owner));
    releaseHostDeps = {
      ...hostGenerationState(source.infraDir),
      infraDir: source.infraDir,
      rootDir,
      runDocker,
      leases: leaseBackend(),
      launchFacts: (signal) =>
        agentLaunchFacts(runDocker, source.ownedServices, rootDir, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
          emitLog: () => {},
        }),
      otherActiveOperations: deps.otherActiveOperations,
      now: () => (deps.now ?? (() => new Date()))().getTime(),
      async helperImageId(snapshot, signal) {
        const [observed] = await inspectConfigurationReleaseImages({
          downloads: snapshot.downloads,
          image: "ops-agent",
          execFile: source.execFile,
          signal,
        });
        if (!observed) throw Error("The candidate's operations-agent image is not on the host");
        return observed.imageId;
      },
      readBackupLabels: (backupId) => readBackupLabels(rootDir, backupId),
      async applyLinks({ file, revisionId, signal }) {
        // The fence settled; data-manager admits the plan under the lease the
        // maintenance still holds on it.
        const lease = restoreArtifactTargetLeaseForSettlement(await root(file));
        try {
          if (readGenerationHardlinkPlan(source.infraDir, revisionId).plan.length)
            await assertConfigurationCoordinatorReady(signal);
          await applyAgentGenerationLinks({
            infraDir: source.infraDir,
            revisionId,
            execution: file.plan.prepare,
            lease,
            signal,
          });
        } finally {
          closeArtifactTargetLeaseHandle(lease);
        }
      },
      runningHelperAttempts: (signal) => runningReleaseHelperAttempts(source.execFile, signal),
      generationImages: (revisionId, signal) =>
        hostGenerationImages(runCompose, source.infraDir, revisionId, signal),
      maintenanceLeaseIds: () => releaseMaintenanceLeaseIds(installation),
      imageNeed: async (reference) =>
        imageNeedForReference(reference, (await source.loadAuthority()).services),
      pullImage: hostImagePuller(source.execFile, source.infraDir),
      // Without the job table, every root's operation counts as still running.
      rootOperationActive: deps.rootOperationActive ?? (() => true),
      ...controlReleaseRoots(installation),
      maintenanceRelease: (maintenanceId) => readMaintenanceRelease(installation, maintenanceId),
      async applyRootLinks({ owner, revisionId, signal }) {
        const lease = restoreArtifactTargetLeaseForSettlement(await rootAuthority(owner));
        try {
          if (readGenerationHardlinkPlan(source.infraDir, revisionId).plan.length)
            try {
              await assertConfigurationCoordinatorReady(signal);
            } catch (error) {
              // Data-manager a finish recreated may still be starting.
              signal.throwIfAborted();
              throw new ReleaseLinksDeferred(error);
            }
          await applyAgentGenerationLinks({
            infraDir: source.infraDir,
            revisionId,
            execution: owner,
            lease,
            signal,
          });
        } finally {
          closeArtifactTargetLeaseHandle(lease);
        }
      },
      recordFinishLinks: (maintenanceId, result) =>
        maintenance.recordFinishLinks(maintenanceId, result),
    };
    return releaseHostDeps;
  };
  const releaseAdapters: ReleaseMaintenanceAdapters = {
    launch: (file, input) => release().launch(file, input),
    findUpdate: (file) => release().findUpdate(file),
    attempts: (updateId) => release().attempts(updateId),
    observe: (file, updateId, attempt) => release().observe(file, updateId, attempt),
    stop: (attemptId) => release().stop(attemptId),
    remove: (attemptId) => release().remove(attemptId),
    settleChildren: (file, attempt, outcome, options) =>
      release().settleChildren(file, attempt, outcome, options),
    writeLauncherOutcome: (input) => release().writeLauncherOutcome(input),
    readProgress: (updateId) => release().readProgress(updateId),
    currentRevisionId: () => release().currentRevisionId(),
    applyHardlinks: (file, revisionId, signal) =>
      release().applyHardlinks(file, revisionId, signal),
    async observeAgentAttempts(signal) {
      let host: HostReleaseDeps;
      try {
        host = releaseDeps();
      } catch {
        // An agent without the instance's sources launches no release helper.
        return;
      }
      await observeAgentReleaseAttempts(host, signal);
    },
  };

  const adapters: MaintenanceAdapters = {
    release: releaseAdapters,
    now: deps.now ?? (() => new Date()),
    async fenceDelegated(file) {
      return !!(await lookupControlChildPhaseBinding(
        await root(file),
        reservationOf(file, "configuration-fence"),
      ));
    },
    async prepareFence(file, signal) {
      const authority = await root(file);
      // The plan is made again under the lease: a host that changed since
      // admission is refused before anything is recorded for the data-manager.
      let current: Awaited<ReturnType<typeof planConfigurationMaintenance>>;
      try {
        current = await planConfigurationMaintenance(deps.runtime, {
          installation,
          execution: file.plan.prepare,
          operation: file.plan.operation,
          apiParent: file.plan.apiParent,
          journal: deps.journal,
          signal,
        });
      } catch {
        throw new MaintenanceFenceRefused();
      }
      if (canonicalJson(current.plan) !== canonicalJson(file.plan))
        throw new MaintenanceFenceRefused();
      const reserved = reservationOf(file, "configuration-fence");
      // The preparation's own lease handle issues the fence child.
      const lease = preparing.get(file.record.maintenanceId);
      if (!lease) throw Error("Preparation lease unavailable");
      // What an operator's `openmapx control resolve` needs to settle the fence.
      await retainControlChildEvidence(authority, reserved, {
        maintenanceId: file.plan.dmPrepare.maintenanceId,
        candidateId: file.plan.dmPrepare.candidateId,
        planDigest: file.plan.dmPrepare.planDigest,
      });
      const child = await bindControlChildPhase(authority, reserved);
      const issued = await issueControlChildPhase(authority, {
        phase: reserved.phase,
        ordinal: reserved.ordinal,
        lease,
      });
      await consumeControlChildDispatch(issued.dispatchTicket);
      let receipt: Awaited<ReturnType<typeof prepareDataConfigurationFence>>;
      try {
        receipt = await retryDataManager(
          signal,
          Math.min(file.plan.prepare.deadlineAt, Date.now() + 15_000),
          () =>
            prepareDataConfigurationFence(file.plan.dmPrepare, {
              transport: configurationDataManagerTransport(),
              delegation: issued.delegation,
              signal,
            }),
        );
      } catch (error) {
        // A busy refusal wrote nothing: the fence child failed without effect.
        if (
          error instanceof DataManagerHttpError &&
          error.status === 409 &&
          error.code === "CONFIGURATION_MAINTENANCE_BUSY"
        ) {
          await settleIssuedLeaseChild(lease, child.execution, {
            outcome: "failed_without_effect",
            publication: "not_started",
            terminalReceiptDigest: settlementDigest({
              kind: "data-configuration-fence-refused",
              maintenanceId: file.plan.operation.maintenanceId,
              reason: "busy",
            }),
          });
          throw new MaintenanceFenceRefused();
        }
        throw error;
      }
      if (
        receipt.state !== "prepared" ||
        receipt.fenceId !== child.execution.executionId ||
        canonicalJson(receipt.ownerPrepare) !== canonicalJson(file.plan.prepare) ||
        receipt.planDigest !== file.plan.planDigest ||
        receipt.revisionId !== file.plan.operation.revisionId ||
        receipt.hardlinkPlanDigest !== file.plan.dmPrepare.hardlinkPlanDigest
      )
        throw Error("Data-manager prepared another fence");
      await settleIssuedLeaseChild(lease, child.execution, {
        outcome: "committed",
        publication: "committed",
        terminalReceiptDigest: settlementDigest({
          kind: "data-configuration-fence",
          receipt: { ...receipt, sequence: 0, state: "prepared" },
        }),
      });
      return receipt;
    },
    async settleFence(file, outcome, signal) {
      const delegation = await fenceDelegation(file);
      // A settlement data-manager does not answer now is sent again by the agent's own check.
      const receipt = await retryDataManager(signal, Date.now() + 10_000, () =>
        settleDataConfigurationFence(
          {
            maintenanceId: file.plan.operation.maintenanceId,
            candidateId: file.plan.operation.candidateId,
            planDigest: file.plan.planDigest,
            outcome,
          },
          {
            transport: configurationDataManagerTransport(),
            delegation,
            signal,
          },
        ),
      ).catch((error: unknown) => {
        if (error instanceof DataManagerHttpError && (error.status === 404 || error.status === 409))
          throw new MaintenanceSettlementRefused(error);
        throw error;
      });
      if (receipt.state !== "settled") throw Error("Data-manager did not settle the fence");
      return receipt;
    },
    async runStep(file, ordinal, _signal, emitLog) {
      const step = file.record.steps[ordinal];
      const planned = file.plan.steps[ordinal];
      if (!step || !planned)
        throw Error(`Configuration maintenance step ${ordinal} is not planned`);
      const operation = planned.operation as OpsOperation;
      const reservation = reservationOf(file, step.phase, ordinal);
      const authority = await root(file);
      // A binding left by an earlier run is an attempt this run cannot repeat.
      if (await lookupControlChildPhaseBinding(authority, reservation))
        return { outcome: "unknown" };
      const issuer = await restoreConfigurationMaintenancePhaseIssuer(
        authority,
        step.phase as Parameters<typeof restoreConfigurationMaintenancePhaseIssuer>[1],
      );
      let child: Awaited<ReturnType<typeof bindControlChildPhase>>;
      let leaseChild: { leaseId: string; childKey: string };
      try {
        child = await bindControlChildPhase(authority, reservation);
        const issued = await issueControlChildPhase(authority, {
          phase: reservation.phase,
          ordinal,
          lease: issuer,
        });
        await consumeControlChildDispatch(issued.dispatchTicket);
        leaseChild = { leaseId: issuer.leaseId, childKey: issued.delegation.childKey };
      } finally {
        closeArtifactTargetLeaseHandle(issuer);
      }
      // The child is attempted from here: anything that fails is unknown.
      const execution = child.execution;
      const binding = await lookupControlChildPhaseBinding(authority, reservation);
      if (!binding) throw Error("Configuration maintenance child binding is missing");
      const inspected = inspectArtifactDelegation({ installation, leaseChild });
      const lease = await adoptArtifactTargetLease({
        peer: verifyLocalControlPeer(installation, {
          leaseChild,
          execution,
          kind: operation.kind,
        }),
        execution,
        serviceIds: inspected.serviceIds,
      });
      try {
        const childAuthority = await retainAdmittedControlExecution(installation, {
          execution,
          kind: operation.kind,
          operation,
          admittedAt: binding.boundAt,
          requestedDeadlineAt: binding.requestedDeadlineAt,
          parent: verifiedParentForArtifactDelegation(installation, leaseChild, execution),
          leaseChild,
          serviceIds: lease.serviceIds,
          reservations: [],
        });
        bindBorrowedControlExecution(lease, childAuthority);
        const payload =
          step.phase === "configuration-commit"
            ? (
                await readConfigurationCandidate(
                  candidateSourceOf(deps.runtime),
                  file.plan.operation.candidateId,
                )
              ).payload
            : undefined;
        let run: { result: unknown } | { error: unknown };
        try {
          run = {
            result: await deps.runStepOperation(
              operation,
              {
                execution,
                artifactLease: lease,
                controlAuthority: childAuthority,
                signal: AbortSignal.timeout(Math.max(1, execution.deadlineAt - Date.now())),
                emitLog,
                otherActiveOperations: deps.otherActiveOperations,
              },
              payload,
            ),
          };
        } catch (error) {
          run = { error };
        }
        const outcome = await settleStep(childAuthority, lease, execution, operation, run);
        if (step.phase !== "configuration-commit" || !("result" in run)) return { outcome };
        const generation = configurationApplyResultSchema.parse(run.result);
        return {
          outcome,
          result: generation,
          ...(generation.outcome === "committed"
            ? { appliedRevisionId: generation.revisionId }
            : {}),
        };
      } finally {
        closeArtifactTargetLeaseHandle(lease);
      }
    },
    async launchHelper(file, signal) {
      const source = maintenanceSource(deps.runtime);
      const handoff = file.plan.handoff;
      const nested = file.plan.nestedHandoff;
      const agent = file.originalContainers.find((value) => value.serviceId === "ops-agent");
      if (!handoff || !nested || !agent || agent.state !== "running" || !source.rootDir)
        throw Error("Original running agent required for the handoff");
      const facts = await inspectConfigurationHandoffPrerequisite({
        runDocker: async (args, command) =>
          (
            await source.execFile("docker", args, {
              signal: command.signal,
              timeout: 15000,
              maxBuffer: 65536,
            })
          ).stdout,
        containerId: agent.containerId,
        imageId: agent.provenance.imageId,
        rootDir: source.rootDir,
        signal,
      });
      const reservation = reservationOf(file, "maintenance-handoff");
      const keys = handoffKeys(file);
      const stepExecution = reservedExecution(reservation, file.plan.prepare.deadlineAt);
      // Both children are recorded before the container exists.
      await leaseBackend().delegate({
        leaseId: file.record.leaseId,
        child: {
          key: keys.step,
          parentKey: null,
          parent: file.plan.prepare,
          execution: stepExecution,
          kind: reservation.kind,
          phase: reservation.phase,
          recipient: "ops-agent",
          targets: [...reservation.serviceIds],
        },
      });
      await leaseBackend().delegate({
        leaseId: file.record.leaseId,
        child: {
          key: keys.helper,
          parentKey: keys.step,
          parent: stepExecution,
          execution: reservedExecution(nested, file.plan.prepare.deadlineAt),
          kind: nested.kind,
          phase: nested.phase,
          recipient: "configuration-helper",
          targets: [...nested.serviceIds],
        },
      });
      // Admissions are closed while the handoff runs; what still runs finishes
      // before the helper may replace the agent.
      while (deps.otherActiveOperations() > 0) {
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // A cancel while draining starts no helper: the launch fails without effect.
      const helperChild = leaseBackend()
        .readSync(file.record.leaseId)
        ?.children.find((child) => child.key === keys.helper);
      if (
        helperChild?.state !== "held" ||
        readMaintenance(installation, file.record.maintenanceId).record.cancelRequestedAt
      )
        throw Error("Configuration handoff cancelled before launch");
      await services.ensureImages([{ image: facts.imageId, credentials: "host" }], {
        infraDir: source.infraDir,
        env: imagePullEnvironment(),
        signal,
        run: async (args) => {
          try {
            await source.execFile("docker", args, { signal, timeout: 15000, maxBuffer: 65536 });
            return { exitCode: 0, stderr: "" };
          } catch {
            signal.throwIfAborted();
            return { exitCode: 1, stderr: "" };
          }
        },
      });
      const started = await source.execFile(
        "docker",
        configurationHandoffRunArgs(facts, source.rootDir, {
          handoffId: handoff.handoffId,
          maintenanceId: file.record.maintenanceId,
          leaseId: file.record.leaseId,
          leaseChild: keys.helper,
        }),
        { signal, timeout: 30000, maxBuffer: 65536 },
      );
      const id = started.stdout.trim();
      return { containerId: /^[a-f0-9]{64}$/.test(id) ? id : null };
    },
    async findHelper(handoffId) {
      const source = maintenanceSource(deps.runtime);
      const listed = await source.execFile(
        "docker",
        [
          "ps",
          "-a",
          "--no-trunc",
          "--filter",
          `label=${CONFIGURATION_HANDOFF_LABEL}=${handoffId}`,
          "--format",
          "{{.ID}}",
        ],
        { signal: AbortSignal.timeout(15000), timeout: 15000, maxBuffer: 65536 },
      );
      const ids = listed.stdout
        .split("\n")
        .map((value) => value.trim())
        .filter(Boolean);
      if (ids.length > 1) throw Error("More than one configuration helper container");
      if (!ids[0]) return null;
      const inspected = await source.execFile(
        "docker",
        ["container", "inspect", "--format", "{{json .State}}", ids[0]],
        { signal: AbortSignal.timeout(15000), timeout: 15000, maxBuffer: 65536 },
      );
      const state = JSON.parse(inspected.stdout) as {
        Running?: boolean;
        Status?: string;
        ExitCode?: number;
      };
      return {
        id: ids[0],
        running: state.Running === true,
        created: state.Status === "created",
        exitCode: typeof state.ExitCode === "number" ? state.ExitCode : null,
      };
    },
    helperAdopted(record) {
      const handoffId = record.handoff?.handoffId;
      return (
        leaseBackend()
          .readSync(record.leaseId)
          ?.children.find((child) => child.key === handoffId)?.adopted === true
      );
    },
    leaseHeld(file) {
      return leaseBackend().readSync(file.record.leaseId) !== undefined;
    },
    async removeHelper(containerId) {
      await maintenanceSource(deps.runtime).execFile("docker", ["rm", containerId], {
        signal: AbortSignal.timeout(15000),
        timeout: 15000,
        maxBuffer: 65536,
      });
    },
    async settleHandoff(file, outcome) {
      if (outcome === "unknown") return;
      const keys = handoffKeys(file);
      const lease = leaseBackend().readSync(file.record.leaseId);
      const helper = lease?.children.find((child) => child.key === keys.helper);
      const step = lease?.children.find((child) => child.key === keys.step);
      // A helper settles its own child; one that never started, or exited
      // before it settled, is settled here from the outcome its progress shows.
      if (helper && helper.state !== "settled") {
        if (helper.adopted && outcome === "failed_without_effect")
          throw Error("A started configuration helper cannot be without effect");
        await leaseBackend().settle({
          leaseId: file.record.leaseId,
          key: helper.key,
          settlement: {
            identity: executionRefSchema.parse(helper.execution),
            outcome,
            publication: outcome === "failed_without_effect" ? "not_started" : "committed",
            terminalReceiptDigest: settlementDigest({
              kind: "configuration-helper-outcome",
              handoffId: keys.helper,
              outcome,
            }),
          },
        });
      }
      if (step && step.state !== "settled")
        await leaseBackend().settle({
          leaseId: file.record.leaseId,
          key: step.key,
          settlement: {
            identity: executionRefSchema.parse(step.execution),
            outcome,
            publication: outcome === "failed_without_effect" ? "not_started" : "committed",
            terminalReceiptDigest: settlementDigest({
              kind: "configuration-handoff-step",
              handoffId: keys.helper,
              outcome,
            }),
          },
        });
    },
    async cancelLease(file) {
      const lease = leaseBackend().readSync(file.record.leaseId);
      if (!lease) return;
      await leaseBackend().cancel({ leaseId: lease.leaseId, key: null });
      for (const child of lease.children)
        if (child.state === "held")
          await leaseBackend().cancel({ leaseId: lease.leaseId, key: child.key });
    },
    async releaseLease(file) {
      const authority = await root(file);
      const { record } = file;
      // The root's own effect is the preparation's, receipted when its operation
      // ends. A preparation that ended without one is receipted from the record:
      // a fence data-manager prepared, or one settled through recovery, is its
      // effect; otherwise nothing ran under it. The receipt lets the records go.
      if (!(await executionSettled(authority)))
        await retainControlEffectReceipt(
          authority,
          record.fence || record.fenceOutcome
            ? {
                outcome: "committed",
                publication: "committed",
                receipt: { kind: "ops-result", result: record },
              }
            : {
                outcome: "failed_without_effect",
                publication: "not_started",
                receipt: {
                  kind: "configuration-fence-not-prepared",
                  maintenanceId: record.maintenanceId,
                },
              },
        );
      if (!leaseBackend().readSync(file.record.leaseId)) return;
      const lease = restoreArtifactTargetLeaseForSettlement(authority);
      try {
        await settleArtifactTargetLeaseChild(
          lease,
          await verifyControlEffectSettlement(installation, file.plan.prepare),
        );
        await releaseArtifactTargetLease(lease);
      } finally {
        closeArtifactTargetLeaseHandle(lease);
      }
    },
  };
  const maintenance = new ConfigurationMaintenance(installation, adapters, deps.lifetime);

  /** Turns a record a handler cannot return into the operation's failure. */
  const failIf = (record: MaintenanceRecord) => {
    if (record.state === "recovery_required")
      throw new OpsExecutionFailure("recovery_required", {});
    return toMaintenanceResult(record);
  };
  /** Runs a handler; a transition the record refuses fails with its own class. */
  const refusals = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw maintenanceFailure(error);
    }
  };

  return {
    maintenance,
    async prepare(
      operation: Extract<OpsOperation, { kind: "configurationMaintenance.prepare" }>,
      context: OpsExecutionContext,
    ): Promise<OpsResultFor<"configurationMaintenance.prepare">> {
      if (!context.ownedTargetLease) throw Error("Preparation lease unavailable");
      preparing.set(operation.maintenanceId, context.ownedTargetLease);
      let record: MaintenanceRecord;
      try {
        record = await refusals(() => maintenance.prepare(operation.maintenanceId, context.signal));
      } finally {
        preparing.delete(operation.maintenanceId);
      }
      endReadClaimsForPreparedUpdate(record, deps.backupClaims);
      // Results carry the fields this release knows, whichever release wrote the record.
      if (record.state === "prepared") return toMaintenanceResult(record);
      // Nothing was prepared and the lease is released: the targets were busy.
      if (record.state === "settled") throw new OpsExecutionFailure("busy", {});
      throw new OpsExecutionFailure("recovery_required", {});
    },
    async apply(
      operation: Extract<OpsOperation, { kind: "configurationMaintenance.apply" }>,
      context: OpsExecutionContext,
      apiJobId: string,
    ): Promise<OpsResultFor<"configurationMaintenance.apply">> {
      // A termination request cancels the maintenance: the step in flight ends
      // and no further step starts.
      const cancel = () =>
        void maintenance
          .cancel(operation.maintenanceId, AbortSignal.timeout(30_000))
          .catch(() => undefined);
      context.signal.addEventListener("abort", cancel, { once: true });
      try {
        const out = await maintenance
          .applySteps(
            operation.maintenanceId,
            apiJobId,
            AbortSignal.timeout(Math.max(1, context.execution.deadlineAt - Date.now())),
            (stream, message) => context.emitLog(stream, message),
          )
          .catch((error: unknown) => {
            throw applyFailure(
              error,
              readMaintenance(installation, operation.maintenanceId).record,
            );
          });
        if (out.outcome === "unknown") throw new OpsExecutionFailure("recovery_required", {});
        return {
          outcome: out.outcome,
          record: toMaintenanceResult(out.record),
          generation: (out.generation as ConfigurationApplyResult | null) ?? null,
        };
      } finally {
        context.signal.removeEventListener("abort", cancel);
      }
    },
    async settle(
      operation: Extract<OpsOperation, { kind: "configurationMaintenance.settle" }>,
      context: OpsExecutionContext,
    ): Promise<OpsResultFor<"configurationMaintenance.settle">> {
      return failIf(
        await refusals(() =>
          maintenance.settle(operation.maintenanceId, operation.outcome, context.signal),
        ),
      );
    },
    async inspect(
      operation: Extract<OpsOperation, { kind: "configurationMaintenance.inspect" }>,
    ): Promise<OpsResultFor<"configurationMaintenance.inspect">> {
      return toMaintenanceResult(await maintenance.inspect(operation.maintenanceId));
    },
    /** `release.finish` or `release.revert` under the operation's own root lease. */
    async releaseRecovery(
      operation: Extract<OpsOperation, { kind: "release.finish" | "release.revert" }>,
      context: OpsExecutionContext,
    ): Promise<OpsResultFor<"release.finish" | "release.revert">> {
      const lease = context.ownedTargetLease;
      const authority = context.controlAuthority;
      if (!lease || !authority) throw Error("Release root lease unavailable");
      return startReleaseRecovery(releaseDeps(), operation, {
        execution: context.execution,
        lease,
        signal: context.signal,
        emitLog: (stream, message) => context.emitLog(stream, message),
        beginEffect: () => beginControlEffect(authority),
      });
    },
  };
}
export type MaintenanceRuntime = ReturnType<typeof createMaintenanceRuntime>;

const REFUSAL_CLASSES = {
  busy: "busy",
  conflict: "conflict",
  expired: "stale",
  recovery_required: "recovery_required",
} as const satisfies Record<MaintenanceTransitionRefused["reason"], OpsErrorClass>;

/** A refused transition as the operation's failure, so the API tells a refusal
 * (an apply after the deadline is `stale`) from a crash; anything else as is. */
export function maintenanceFailure(error: unknown): unknown {
  return error instanceof MaintenanceTransitionRefused
    ? new OpsExecutionFailure(REFUSAL_CLASSES[error.reason], {})
    : error;
}

/** An apply's failure. Only a refusal before any step started tells the API
 * that nothing ran; after that the maintenance follows the recovery path. */
export function applyFailure(error: unknown, record: MaintenanceRecord): unknown {
  return error instanceof MaintenanceTransitionRefused &&
    record.steps.some((step) => step.state !== "pending")
    ? new OpsExecutionFailure("recovery_required", {})
    : maintenanceFailure(error);
}
