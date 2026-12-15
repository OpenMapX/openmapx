import {
  type ControlInstallation,
  cancelArtifactTargetLease,
  cancelControlExecution,
  type ExecutionHandle,
  inspectConfigurationPreEffectRefusal,
  inspectFeedProxyValidationFailure,
  releaseArtifactTargetLease,
  reserveFeedProxyValidation,
  retainControlEffectReceipt,
  settleArtifactTargetLeaseChild,
  verifyControlEffectSettlement,
  verifyLocalArtifactTargetRootRelease,
} from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  isTrustedConfigurationApplyOperation,
  type OpsOperation,
  type OpsOperationKind,
} from "@openmapx/core/ops";
import { inspectConfigurationGenerationNonCommit } from "../../../packages/core/src/build-artifacts/execution-record";
import { readCommittedCatalogApproval } from "./catalog-approval-runtime";
import type {
  JobHandles,
  JobRecord,
  TerminalOutcome,
  TerminalSettlement,
  TerminalState,
  TransitionUpdates,
} from "./job-table";
import type { OpsExecutionContext, OpsRuntime } from "./runtime";

/**
 * Operations that change containers claim their targets in the lease store
 * before any effect. Pulls, builds, execs and probes leave running containers
 * alone and claim nothing. A backup's create leases each service itself while
 * it stops it.
 */
export const LEASED_KINDS = new Set<OpsOperationKind>([
  "configurationMaintenance.prepare",
  "stack.stop",
  "coreService.restart",
  "service.start",
  "service.stop",
  "service.restart",
  "service.remove",
  "service.recreate",
  "service.recreateIsolated",
  "serviceRepository.remove",
  // Must not race a start of the owning service; the other extension
  // resource kinds touch no container and claim nothing.
  "extensionVolumes.remove",
  "configuration.hardlinks.apply",
  "valhalla.traffic.maintain",
  "valhalla.traffic.refreshWaysToEdges",
]);

/** How a root ends when its kind records its own terminal evidence. */
type KindVerdict =
  /** The kind's producer recorded the terminal record itself. */
  | { type: "own" }
  /** The kind's receipt replaces the generic one. */
  | { type: "receipt"; record: Parameters<typeof retainControlEffectReceipt>[1] };

interface SettlementDeps {
  runtime: OpsRuntime;
  installation: ControlInstallation;
}

/** What one operation kind adds to running and settling a root. */
interface KindSettlement {
  /** The fixed runtime begins its effect itself, immediately before its first host call. */
  beginsOwnEffect?: (operation: OpsOperation) => boolean;
  /** Recorded under the root's authority before the effect begins. */
  beforeEffect?: (job: JobRecord, authority: ExecutionHandle, claim: Claim) => Promise<void>;
  /** Completes with its validated result after a cancel or timeout: its host call had settled. */
  completesAfterCancel?: (job: JobRecord, result: unknown) => boolean;
  /** Outside the admission lock, before the terminal write. */
  observe?: (
    job: JobRecord,
    state: TerminalState,
    handles: JobHandles,
    deps: SettlementDeps,
  ) => Promise<Observation | undefined>;
  /** Under the admission lock: the kind's own terminal evidence. */
  verdict?: (input: {
    job: JobRecord;
    state: TerminalState;
    updates: TransitionUpdates;
    authority: ExecutionHandle;
    committed: boolean;
    deps: SettlementDeps;
  }) => KindVerdict | undefined | Promise<KindVerdict | undefined>;
  /** The maintenance record, or the observer of the attempt the operation
   * launched, settles and releases the root lease, not the operation. */
  keepsRootLease?: true;
  /** Its success replaces the evidence its failure would keep. */
  dropsFailureResultOnSuccess?: true;
}
type Claim = OpsExecutionContext["claim"];
interface Observation {
  outcome?: TerminalOutcome;
  verdict?: KindVerdict;
}

const onlyFor =
  (role: JobRecord["role"]) =>
  (job: JobRecord): boolean =>
    job.role === role;
const always = () => true;
const motisLeaf: KindSettlement = { completesAfterCancel: onlyFor("data-manager") };

const KIND_SETTLEMENT: Partial<Record<OpsOperationKind, KindSettlement>> = {
  "coreService.restart": { beginsOwnEffect: always },
  "services.buildAll": { dropsFailureResultOnSuccess: true },
  // A cancelled maintenance ends with the step that was in flight.
  "configurationMaintenance.apply": { completesAfterCancel: onlyFor("api") },
  // A preparation that did not prepare is settled by its maintenance record,
  // which released its lease when nothing ran and keeps it otherwise.
  "configurationMaintenance.prepare": {
    keepsRootLease: true,
    verdict: ({ committed }) => (committed ? undefined : { type: "own" }),
  },
  "feedProxy.validateAndReload": {
    completesAfterCancel: onlyFor("data-manager"),
    beforeEffect: async (job, authority, claim) => {
      if (job.operation.kind !== "feedProxy.validateAndReload") return;
      const digest = claim.capability.values.candidateDigest;
      if (typeof digest !== "string") throw Error("Original candidate claim missing");
      await reserveFeedProxyValidation(authority, job.operation.candidateId, digest);
    },
    verdict: ({ state, authority }) => {
      if (state !== "failed") return undefined;
      let validationFailure: string | null = null;
      try {
        validationFailure = inspectFeedProxyValidationFailure(authority);
      } catch {
        /* Missing/corrupt producer evidence stays unknown. */
      }
      return validationFailure
        ? {
            type: "receipt",
            record: {
              outcome: "contained",
              publication: "not_started",
              receipt: {
                kind: "feed-proxy-validation-failure",
                commitmentDigest: validationFailure,
              },
            },
          }
        : undefined;
    },
  },
  "transitousLock.approve": {
    completesAfterCancel: onlyFor("data-manager"),
    // A committed catalog approval is the outcome, whatever the worker reported.
    observe: async (job, _state, { authority, lease }, deps) => {
      if (!authority || !lease || job.operation.kind !== "transitousLock.approve") return undefined;
      const published = await readCommittedCatalogApproval(
        deps.runtime,
        authority,
        lease,
        job.operation,
      );
      return published
        ? {
            outcome: {
              state: "succeeded",
              updatedAt: new Date(published.terminalAt).toISOString(),
              updates: {
                result: published.result,
                terminalAt: published.terminalAt,
                errorClass: undefined,
                failureResult: undefined,
              },
            },
          }
        : undefined;
    },
  },
  "motis.primary.stop": motisLeaf,
  "motis.staging.stop": motisLeaf,
  "motis.staging.restart": motisLeaf,
  "motis.primary.restart": motisLeaf,
  "motis.primary.promote": motisLeaf,
};

/** A trusted apply that did not commit has its writer's own non-commit record. */
const TRUSTED_APPLY: KindSettlement = {
  verdict: async ({ state, updates, authority, deps }) => {
    if (
      state !== "succeeded" ||
      !updates.result ||
      (updates.result as { outcome?: string }).outcome !== "not_committed"
    )
      return undefined;
    const actual = await inspectConfigurationGenerationNonCommit(
      deps.installation,
      authority.execution,
    );
    if (canonicalJson(actual.result) !== canonicalJson(updates.result))
      throw Error("Original writer noncommit result changed");
    return { type: "own" };
  },
};

function kindSettlement(operation: OpsOperation): KindSettlement | undefined {
  return (
    KIND_SETTLEMENT[operation.kind] ??
    (isTrustedConfigurationApplyOperation(operation) ? TRUSTED_APPLY : undefined)
  );
}

/** Whether the server begins the root's effect before dispatching it. */
export function beginsEffectAtDispatch(operation: OpsOperation): boolean {
  return !kindSettlement(operation)?.beginsOwnEffect?.(operation);
}
export async function beforeEffect(
  job: JobRecord,
  authority: ExecutionHandle,
  claim: Claim,
): Promise<void> {
  await kindSettlement(job.operation)?.beforeEffect?.(job, authority, claim);
}
export function completesAfterCancel(job: JobRecord, result: unknown): boolean {
  return kindSettlement(job.operation)?.completesAfterCancel?.(job, result) ?? false;
}

/**
 * Settles a root's terminal outcome: its effect receipt (the kind's own
 * evidence, or committed, reported failure or unknown), its lease child, and
 * the release of a lease whose outcome is known. Unknown never releases.
 */
export function createTerminalSettlement(options: {
  runtime: OpsRuntime;
  installation: ControlInstallation | undefined;
}): TerminalSettlement<Observation> & { reportedFailures: Set<string> } {
  const reportedFailures = new Set<string>();
  const deps = (): SettlementDeps => {
    if (!options.installation) throw Error("Missing control settlement installation");
    return {
      runtime: options.runtime,
      installation: options.installation,
    };
  };
  return {
    reportedFailures,
    async observe(job, state, handles) {
      const entry = kindSettlement(job.operation);
      if (!entry?.observe || !handles.authority) return {};
      return (await entry.observe(job, state, handles, deps())) ?? {};
    },
    async cancel({ authority, lease }) {
      if (authority) await cancelControlExecution(authority);
      if (lease) await cancelArtifactTargetLease(lease);
    },
    dropsFailureResultOnSuccess(job) {
      return kindSettlement(job.operation)?.dropsFailureResultOnSuccess === true;
    },
    async settle({ job, state: requested, updates: requestedUpdates, handles, observation }) {
      const { authority, lease } = handles;
      if (!authority) throw Error("Original execution authority missing");
      const resolved = deps();
      const state = observation?.outcome?.state ?? requested;
      const updates = observation?.outcome
        ? { ...requestedUpdates, ...observation.outcome.updates }
        : requestedUpdates;
      const updatedAt = observation?.outcome?.updatedAt;
      if (state !== "succeeded" && state !== "failed" && state !== "timed_out")
        return { state, updates, updatedAt };
      const entry = kindSettlement(job.operation);
      const committed = state === "succeeded" && updates.result !== undefined;
      const verdict =
        observation?.verdict ??
        (await entry?.verdict?.({ job, state, updates, authority, committed, deps: resolved }));
      let unstarted = false;
      if (state === "failed") {
        try {
          await inspectConfigurationPreEffectRefusal(authority);
          unstarted = true;
        } catch {
          /* Only the actual fixed pre-effect source qualifies. */
        }
      }
      // A command that failed by its own report releases its targets with a
      // failed result; a crash, timeout or lost daemon stays unknown.
      const reportedFailure = state === "failed" && reportedFailures.delete(job.operationId);
      if (!unstarted && verdict?.type !== "own")
        await retainControlEffectReceipt(
          authority,
          verdict?.type === "receipt"
            ? verdict.record
            : {
                outcome: committed ? "committed" : reportedFailure ? "contained" : "unknown",
                publication: committed || reportedFailure ? "committed" : "unknown",
                receipt: committed
                  ? { kind: "ops-result", result: updates.result }
                  : reportedFailure
                    ? { kind: "reported-failure" }
                    : { kind: "unresolved" },
              },
        );
      let releaseUnstartedRoot = false;
      // A kept root that recorded its own refusal before any effect ran has
      // nothing for anyone else to settle.
      const keepsRoot = entry?.keepsRootLease === true && !unstarted;
      if (lease && !keepsRoot) {
        await settleArtifactTargetLeaseChild(
          lease,
          await verifyControlEffectSettlement(resolved.installation, authority.execution),
        );
        if (lease.mode === "owner" && (committed || reportedFailure))
          await releaseArtifactTargetLease(lease);
        if (lease.mode === "owner" && unstarted) releaseUnstartedRoot = true;
      }
      return {
        state,
        updates,
        updatedAt,
        ...(releaseUnstartedRoot && lease?.mode === "owner"
          ? {
              async beforeWrite() {
                await releaseArtifactTargetLease(lease);
                await verifyLocalArtifactTargetRootRelease(authority);
              },
            }
          : {}),
      };
    },
  };
}
