import {
  type OpsProjection,
  type ProjectedOperation,
  readProjection,
} from "./admin-job-projection";

export { readProjection } from "./admin-job-projection";

import { createHash, randomUUID } from "node:crypto";
import {
  canonicalJson,
  configurationApplyResultSchema,
  controlTerminalReceiptDigest,
  createControlRootOperationKey,
  isTrustedConfigurationApplyOperation,
  OPS_KIND_POLICIES,
  OpsClientError,
  type OpsJobStatus,
  type OpsOperation,
  type OpsOperationKind,
  type OpsResultFor,
  type OpsSubmitResult,
  opsKindRequiresControlAuthority,
  opsOperationSchema,
  parseControlRootOperationKey,
  parseOpsJobStatus,
  type TrustedConfigurationPayload,
} from "@openmapx/core/ops";
import { cancelAdminDataChildren } from "./admin-data-children";
import { AdminJobFailure, JobObservationPending } from "./admin-job-failure";
import {
  type ApiPreparedRoot,
  issueApiJobChildAssertion,
  prepareApiJobChildAttempt,
  prepareApiJobRoot,
} from "./admin-job-parent";
import {
  ADMIN_JOB_LOG_LIMITS,
  cancelRequestedAt,
  hasOpenCandidate,
  JobOwnershipLost,
  JobStepAllocationConflict,
  readAdminJobProtocol,
} from "./admin-job-state";
import { readArtifactPurposeObservation } from "./artifact-purpose-observation";
import { INTERRUPTED_BY_RESTART_ERROR } from "./job-interruption";
import type { JobContext } from "./job-runner";
import {
  type ApiOpsClient,
  ApiOpsError,
  createApiOpsClient,
  createDurableOpsKey,
  DEFAULT_ADMISSION_RECOVERY_TIMEOUT_MS,
  followOpsEvents,
  lookupOpsOperationWithRecovery,
  OpsObservationPending,
  OpsSettledByOtherRelease,
  submitOpsOperationWithRecovery,
  waitForOpsResult,
} from "./ops-client";

const ADMIN_EVENT_LIMIT = ADMIN_JOB_LOG_LIMITS.events;
const ADMIN_EVENT_BYTE_LIMIT = ADMIN_JOB_LOG_LIMITS.bytes;
const CANCEL_POLL_ATTEMPTS = 8;
/**
 * How long after an operation's requested deadline a lookup that finds no
 * record means it was never admitted. The agent records nothing once that
 * deadline has passed; this covers the write it had begun just before.
 */
export const NEVER_ADMITTED_GRACE_MS = 60_000;
const MAX_SETTLE_LOOKUP_CONCURRENCY = 8;
const ADMISSION_REFUSALS = new Set([
  "authentication",
  "authorization",
  "validation",
  "expired",
  "future",
  "busy",
  "not_wired",
  "host_update_required",
  "unsupported_peer",
  "recovery_required",
]);

export interface ExecuteAdminJobOperationOptions {
  client?: ApiOpsClient;
  operationKey?: string;
  pollIntervalMs?: number;
  durableIdentity?: string;
  preparedRoot?: ApiPreparedRoot;
  /** Only the validated configuration candidate names the services its apply can start. */
  maintenanceServiceIds?: readonly string[];
  /** The reviewed package on its forward service start only. */
  installingExtensionId?: string;
  /** A configuration apply's payload, sent with its first submission only. */
  payload?: TrustedConfigurationPayload;
}

async function persistProjection(
  context: JobContext,
  projection: OpsProjection,
  admissionKey?: string,
  stepAddress?: string,
  parentExecution?: Record<string, unknown>,
): Promise<void> {
  const value = {
    ...(context.checkpointResult ?? {}),
    ...(parentExecution ? { _parentExecution: parentExecution } : {}),
  };
  await context.checkpoint(value, undefined, admissionKey, stepAddress, projection);
  if (!context.execution) {
    context.checkpointResult = value;
    context.protocol = { ...context.protocol, operations: projection };
  }
}

/** Checkpoints the agent's terminal status copy before a caller returns or
 * throws. The copy is independent of the worker's abort signal. */
export async function checkpointTerminalCopy(
  context: JobContext,
  projection: OpsProjection,
  projected: ProjectedOperation,
  status?: OpsJobStatus,
): Promise<void> {
  if (
    projected.phase === "refused" ||
    !projected.attempt ||
    !Object.values(projection.steps).some((s) => s.operationKey === projected.operationKey) ||
    !opsKindRequiresControlAuthority(projected.kind)
  )
    return;
  const canonical = status ?? projected.receiptDelivery?.terminalReceipt;
  if (
    canonical &&
    canonical.state !== "succeeded" &&
    ["artifactTransfer.import", "artifactTransfer.validate"].includes(projected.kind)
  ) {
    if (
      !projected.operationId ||
      !projected.fingerprint ||
      !projected.deadlineAt ||
      !readArtifactPurposeObservation(context.checkpointResult, projected.operation, {
        executionId: projected.operationId,
        operationKey: projected.operationKey,
        fingerprint: projected.fingerprint,
        executionDeadlineAt: new Date(projected.deadlineAt).toISOString(),
      })
    )
      throw new JobObservationPending("recovery_required");
  }
  if (projected.receiptDelivery) return;
  if (!status || !context.execution) throw new JobObservationPending("recovery_required");
  const { diagnostics: _diagnostics, ...safe } = parseOpsJobStatus(status);
  if (
    safe.operationKey !== projected.operationKey ||
    safe.operationId !== projected.operationId ||
    safe.fingerprint !== projected.fingerprint ||
    safe.deadlineAt !== projected.deadlineAt ||
    safe.kind !== projected.kind ||
    Buffer.byteLength(JSON.stringify(safe)) > 128 * 1024
  )
    throw new JobObservationPending("recovery_required");
  projected.receiptDelivery = {
    terminalCopyId: randomUUID(),
    checkpointOwnerVersion: context.execution.version,
    terminalDigest: controlTerminalReceiptDigest(safe),
    terminalReceipt: safe,
  };
  try {
    await persistProjection(context, projection);
  } catch (error) {
    if (error instanceof JobOwnershipLost) throw error;
    throw new JobObservationPending("transport");
  }
  const retained = readProjection(context.protocol, context.checkpointResult).operations[
    projected.operationKey
  ]?.receiptDelivery;
  if (!retained || retained.terminalCopyId !== projected.receiptDelivery.terminalCopyId)
    throw new JobObservationPending("transport");
  projected.receiptDelivery = retained;
}
/**
 * Submit a typed administrative effect and mirror its bounded durable event
 * stream into the existing API job log. The agent journal remains the source
 * of truth: an API-side log failure or disconnect never cancels the effect.
 */
export async function executeAdminJobOperation<K extends OpsOperationKind>(
  context: JobContext,
  operation: Extract<OpsOperation, { kind: K }>,
  keyNamespace: string,
  options: ExecuteAdminJobOperationOptions = {},
): Promise<OpsResultFor<K>> {
  const client = options.client ?? createApiOpsClient();
  const durableIdentity = options.durableIdentity
    ? `${context.jobId}:${options.durableIdentity}`
    : context.jobId;
  const stepAddress = options.operationKey ?? createDurableOpsKey(keyNamespace, durableIdentity);
  let projection = readProjection(context.protocol, context.checkpointResult);
  const retainedKey = projection.steps[stepAddress]?.operationKey ?? stepAddress;
  let restored = projection.operations[retainedKey];
  if (restored && restored.kind !== operation.kind)
    throw new JobObservationPending("invalid_identity");
  if (restored)
    return observeOperation(context, projection, restored, client, options, false) as Promise<
      OpsResultFor<K>
    >;
  if (context.observationOnly) throw new JobObservationPending("recovery_required");
  if (!context.execution) throw Error("Fresh managed operation requires a durable job owner");
  const exactOperation = opsOperationSchema.parse(operation);
  const root = options.preparedRoot ?? prepareApiJobRoot(context, exactOperation.kind, stepAddress);
  const expectedNonce = createHash("sha256")
    .update("openmapx-api-control-root-nonce-v1\0")
    .update(canonicalJson({ jobId: context.jobId, stepAddress }))
    .digest()
    .subarray(0, 16);
  if (
    root.operationKey !==
    createControlRootOperationKey({ notAfter: root.requestedDeadlineAt, nonce: expectedNonce })
  )
    throw new JobObservationPending("invalid_identity");
  const operationKey = root.operationKey,
    attempt = prepareApiJobChildAttempt(context, exactOperation, operationKey, root);
  if (!attempt) throw Error("Fresh managed operation requires a durable job attempt");
  const projected: ProjectedOperation = {
    kind: exactOperation.kind,
    operationKey,
    operation: exactOperation,
    attempt,
    phase: "admitting",
    cursor: 0,
    events: 0,
    bytes: 0,
    truncated: false,
    terminal: false,
  };
  projection = {
    ...projection,
    version: 1,
    steps: {
      ...projection.steps,
      [stepAddress]: { operationKey, requestedDeadlineAt: attempt.requestedDeadlineAt },
    },
    operations: { ...projection.operations, [operationKey]: projected },
  };
  const parentExecution = {
    operationKey: attempt.parentOperationKey,
    fingerprint: attempt.parentFingerprint,
    deadlineAt: attempt.parentDeadlineAt,
  };
  // Submit only the candidate entry. The locked current row determines both
  // map capacities and any winning mapping, even for a full stale snapshot.
  const reservation = {
    ...projection,
    steps: { [stepAddress]: { operationKey, requestedDeadlineAt: attempt.requestedDeadlineAt } },
    operations: { [operationKey]: projected },
  };
  try {
    await persistProjection(context, reservation, operationKey, stepAddress, parentExecution);
  } catch (error) {
    if (!(error instanceof JobStepAllocationConflict)) throw error;
    projection = readProjection(context.protocol, context.checkpointResult);
    restored = projection.operations[projection.steps[stepAddress]?.operationKey ?? stepAddress];
    if (!restored || restored.kind !== operation.kind)
      throw new JobObservationPending("recovery_required");
    return observeOperation(context, projection, restored, client, options, false) as Promise<
      OpsResultFor<K>
    >;
  }
  projection = readProjection(context.protocol, context.checkpointResult);
  const admitted = projection.operations[operationKey];
  if (!admitted) throw new JobObservationPending("recovery_required");
  return observeOperation(context, projection, admitted, client, options, true) as Promise<
    OpsResultFor<K>
  >;
}

export function prepareAdminJobOperationRoot(
  ctx: JobContext,
  kind: OpsOperationKind,
  stepAddress: string,
  options?: { budgetMs?: number },
): ApiPreparedRoot {
  const p = readProjection(ctx.protocol, ctx.checkpointResult);
  if (p.operations[p.steps[stepAddress]?.operationKey ?? stepAddress])
    throw new JobObservationPending("recovery_required");
  return prepareApiJobRoot(ctx, kind, stepAddress, options);
}
export function retainedAdminJobOperation(ctx: JobContext, key: string): OpsOperation | undefined {
  const p = readProjection(ctx.protocol, ctx.checkpointResult);
  return p.operations[p.steps[key]?.operationKey ?? key]?.operation;
}
export function hasRetainedAdminJobOperation(ctx: JobContext, key: string): boolean {
  const p = readProjection(ctx.protocol, ctx.checkpointResult);
  return p.operations[p.steps[key]?.operationKey ?? key] !== undefined;
}
export async function observeRetainedAdminJobOperation(
  ctx: JobContext,
  key: string,
): Promise<unknown> {
  const projection = readProjection(ctx.protocol, ctx.checkpointResult);
  const retained = projection.operations[projection.steps[key]?.operationKey ?? key];
  if (!retained) throw new JobObservationPending("recovery_required");
  return observeOperation(ctx, projection, retained, createApiOpsClient(), {});
}

async function observeOperation(
  context: JobContext,
  projection: OpsProjection,
  projected: ProjectedOperation,
  client: ApiOpsClient,
  options: ExecuteAdminJobOperationOptions,
  fresh = false,
  preserveCheckpointResult = false,
): Promise<unknown> {
  if (projected.terminal) await checkpointTerminalCopy(context, projection, projected);
  // A cancelled job may still settle its own maintenance, and its cancellation
  // waits for every operation it reserved, which it can only look up at the
  // agent. A reserved settlement is therefore sent even when a cancel aborted
  // the job meanwhile: left unsent, the agent would never know it.
  const sendDespiteAbort = fresh && projected.kind === "configurationMaintenance.settle";
  if (!projected.terminal && !sendDespiteAbort) context.signal.throwIfAborted();
  let terminalStatus: OpsJobStatus | undefined;
  const observer = new AbortController();
  const signal = AbortSignal.any([context.signal, observer.signal]);
  let ownershipLost: JobOwnershipLost | undefined;
  const retireIfLost = (error: unknown) => {
    if (error instanceof JobOwnershipLost) {
      ownershipLost = error;
      observer.abort(error);
      throw error;
    }
  };
  const identity = {
    kind: projected.kind,
    operationKey: projected.operationKey,
    operationId: projected.operationId,
  };
  if (projected.attempt && projected.attempt.apiJobId !== context.jobId)
    throw new OpsObservationPending(identity, "invalid_identity");
  if (projected.terminal && (projected.result !== undefined || projected.errorClass)) {
    if (projected.errorClass)
      throw new ApiOpsError(
        projected.errorClass as ApiOpsError["errorClass"],
        projected.failureResult,
      );
    return projected.result;
  }
  // Settled from another release's row once: the agent may since have pruned it.
  if (projected.terminal && projected.settlement)
    throw new OpsSettledByOtherRelease(identity, projected.settlement);
  const safeCheckpoint = async () => {
    try {
      await persistProjection(context, projection);
    } catch (error) {
      retireIfLost(error);
      /* Ordinary projection failure never cancels effects. */
    }
  };
  // Only an operation that leaves no terminal receipt to copy settles from
  // what another release's row states. Its caller reads the configuration the
  // error carries; the projection keeps the settlement for every rerun.
  const settledByOtherRelease = (error: OpsSettledByOtherRelease): never => {
    if (opsKindRequiresControlAuthority(projected.kind))
      throw new OpsObservationPending(error.identity, "recovery_required");
    if (!preserveCheckpointResult) {
      context.checkpointResult = {
        ...context.checkpointResult,
        configuration: error.configuration,
      };
    }
    projected.settlement = error.settlement;
    projected.terminal = true;
    projected.phase = "terminal";
    delete projected.outcome;
    throw error;
  };
  try {
    let admission: OpsSubmitResult<OpsOperationKind>;
    if (projected.operationId) {
      // A retained ID is not authority to adopt another operation's logs.
      // Authenticate and match its complete identity before opening the stream.
      const status = await client
        .status(projected.kind, projected.operationId, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
        })
        .catch((error: unknown) => {
          if (
            error instanceof OpsClientError &&
            error.errorClass === "other_release" &&
            error.settlement
          )
            settledByOtherRelease(new OpsSettledByOtherRelease(identity, error.settlement));
          throw new OpsObservationPending(
            identity,
            context.signal.aborted ? "observer_deadline" : "unavailable",
          );
        });
      if (
        status.kind !== projected.kind ||
        status.operationId !== projected.operationId ||
        status.operationKey !== projected.operationKey ||
        (projected.fingerprint !== undefined && status.fingerprint !== projected.fingerprint) ||
        (projected.deadlineAt !== undefined && status.deadlineAt !== projected.deadlineAt)
      )
        throw new OpsObservationPending(identity, "invalid_identity");
      admission = {
        version: status.version,
        execution: "async" as const,
        kind: projected.kind,
        operationId: projected.operationId,
        operationKey: projected.operationKey,
        state: "queued" as const,
        admittedAt: status.admittedAt,
        fingerprint: status.fingerprint,
        deadlineAt: status.deadlineAt,
      };
    } else {
      if (!projected.operation) throw new OpsObservationPending(identity, "invalid_identity");
      const watchdogRestart =
        projected.kind === "service.restart" && context.payload.initiator === "watchdog";
      const operation = projected.operation;
      const submit = async (allowed: boolean) => {
        if (fresh && !allowed) throw new ApiOpsError("authorization");
        if (!fresh && (watchdogRestart || !allowed)) {
          // Confirm an earlier admission without starting disabled code or retrying a watchdog restart.
          const deadline = entryRequestedDeadlineAt(projected);
          const expired =
            deadline !== undefined && Date.now() >= deadline + NEVER_ADMITTED_GRACE_MS;
          const lookup = await lookupOpsOperationWithRecovery(
            client,
            operation,
            projected.operationKey,
            {
              signal,
              recoveryTimeoutMs: 2000,
              maxAttempts: expired ? undefined : 1,
              execution: projected.attempt
                ? { requestedDeadlineAt: projected.attempt.requestedDeadlineAt }
                : undefined,
            },
          );
          if (lookup.outcome !== "found") {
            if (expired && lookup.outcome === "not_found") throw new ApiOpsError("expired");
            throw new JobObservationPending("transport");
          }
          return lookup.admission;
        }
        return submitOpsOperationWithRecovery(client, operation, projected.operationKey, {
          signal: sendDespiteAbort ? observer.signal : signal,
          admissionAlreadyAttempted: !fresh,
          settleBusyRefusal: watchdogRestart,
          recoveryTimeoutMs: 2_000,
          ...(projected.attempt
            ? { execution: { requestedDeadlineAt: projected.attempt.requestedDeadlineAt } }
            : {}),
          ...(projected.attempt
            ? { parentAssertion: issueApiJobChildAssertion(projected.attempt) }
            : {}),
          ...(options.payload ? { payload: options.payload } : {}),
        }).catch((error: unknown) => {
          if (error instanceof OpsSettledByOtherRelease) settledByOtherRelease(error);
          throw error;
        });
      };
      const targets =
        operation.kind === "configurationMaintenance.apply"
          ? options.maintenanceServiceIds
          : operation.kind === "service.start" ||
              operation.kind === "service.restart" ||
              operation.kind === "service.recreate" ||
              operation.kind === "service.recreateIsolated"
            ? [operation.serviceId]
            : [];
      if (targets === undefined) {
        // A generic observer can look up an apply but lacks its original targets.
        admission = await submit(false);
      } else if (targets.length) {
        const { getServiceRegistry } = await import("./service-registry");
        const { withServiceActivationCheck } = await import("./extension-service-guard");
        admission = await withServiceActivationCheck(
          getServiceRegistry().list(),
          targets,
          submit,
          context.jobType === "extension.install" && operation.kind === "service.start"
            ? options.installingExtensionId
            : undefined,
        );
      } else admission = await submit(true);
      if (admission.execution === "sync") {
        projected.result = admission.value;
        projected.terminal = true;
        projected.phase = "terminal";
        await persistProjection(context, projection);
        return admission.value;
      }
      projected.operationId = admission.operationId;
      projected.fingerprint = admission.fingerprint;
      projected.deadlineAt = admission.deadlineAt;
      projected.phase = "observing";
      // If this checkpoint fails, the admitting intent still supports lookup-only recovery.
      try {
        await persistProjection(context, projection);
      } catch (error) {
        retireIfLost(error);
        throw new OpsObservationPending(identity, "transport");
      }
    }
    const ownEventBase = { events: projected.events, bytes: projected.bytes };
    const mirrorBase = { events: projection.eventTotal, bytes: projection.byteTotal };
    const isMapped = Object.values(projection.steps).some(
      (step) => step.operationKey === projected.operationKey,
    );
    const updateMirror = (state: {
      cursor: number;
      events: number;
      bytes: number;
      truncated: boolean;
    }) =>
      Object.assign(
        projected,
        state,
        isMapped
          ? {
              events: ownEventBase.events + Math.max(0, state.events - mirrorBase.events),
              bytes: ownEventBase.bytes + Math.max(0, state.bytes - mirrorBase.bytes),
            }
          : {},
      );
    const mirrorController = new AbortController();
    const mirrorSignal = AbortSignal.any([signal, mirrorController.signal]);
    const mirror = projected.mirrorStopped
      ? Promise.resolve()
      : followOpsEvents(client, admission.operationId, {
          signal: mirrorSignal,
          maxEvents: ADMIN_EVENT_LIMIT,
          maxBytes: ADMIN_EVENT_BYTE_LIMIT,
          pollIntervalMs: options.pollIntervalMs,
          cancelOnExit: false,
          initial: {
            cursor: projected.cursor,
            events: projection.eventTotal,
            bytes: projection.byteTotal,
            truncated: projection.truncated,
          },
          onLog: async (stream, message, cursor) => {
            try {
              await context.log(message, stream, `ops:${admission.operationId}:${cursor}`);
            } catch (error) {
              retireIfLost(error);
              projected.truncated = true;
              projection.truncated = true;
            }
          },
          onProgress: async (state) => {
            updateMirror(state);
            projection.eventTotal = state.events;
            projection.byteTotal = state.bytes;
            projection.truncated ||= state.truncated;
            await safeCheckpoint();
          },
        })
          .then(async (state) => {
            if (state) {
              updateMirror(state);
              projected.mirrorStopped = true;
              projection.truncated ||= state.truncated;
              await safeCheckpoint();
            }
          })
          .catch((error) => {
            // Observe this rejection immediately; propagate after joining the
            // result observer so it cannot become an unhandled rejection.
            if (error instanceof JobOwnershipLost) {
              ownershipLost = error;
              observer.abort(error);
            }
          });
    const observed = await waitForOpsResult(client, projected.kind, admission, {
      signal,
      pollIntervalMs: options.pollIntervalMs,
      ...(context.observationOnly ? { timeoutMs: 2_000 } : {}),
      onStatus: (status) => {
        if (["succeeded", "failed", "timed_out"].includes(status.state)) terminalStatus = status;
        if (status.diagnostics) projected.diagnostics = status.diagnostics;
        if (status.failureResult) projected.failureResult = status.failureResult;
      },
    }).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    mirrorController.abort();
    await mirror;
    if (ownershipLost) throw ownershipLost;
    if (!observed.ok && observed.error instanceof OpsSettledByOtherRelease)
      settledByOtherRelease(observed.error);
    if (
      !observed.ok &&
      observed.error instanceof OpsObservationPending &&
      terminalStatus?.errorClass === "recovery_required" &&
      endsWithRecoveryRequired(context, projected)
    )
      throw new ApiOpsError("recovery_required", terminalStatus.failureResult);
    if (!observed.ok) throw observed.error;
    const result = observed.result;
    projected.result = result;
    const configuration = configurationApplyResultSchema.safeParse(result);
    if (configuration.success && !preserveCheckpointResult)
      context.checkpointResult = {
        ...context.checkpointResult,
        configuration: configuration.data,
      };
    projected.terminal = true;
    projected.phase = "terminal";
    delete projected.outcome;
    await checkpointTerminalCopy(context, projection, projected, terminalStatus);
    return result;
  } catch (error) {
    if (error instanceof ApiOpsError) {
      if (
        projected.kind === "configurationMaintenance.settle" &&
        terminalStatus?.errorClass === "recovery_required"
      ) {
        // The original accepted verification intent has NO private canonical
        // completion. Preserve observation-only recovery; never copy/ACK it as
        // a terminal outcome or admit another request/body/budget.
        projected.outcome = "unknown";
        projected.phase = "observing";
        projected.terminal = false;
        delete projected.errorClass;
        delete projected.failureResult;
        throw new JobObservationPending("recovery_required");
      }
      if (!terminalStatus) {
        const deadlineAt = entryRequestedDeadlineAt(projected);
        const expiredResubmitRefusal =
          !fresh &&
          error.errorClass === "expired" &&
          deadlineAt !== undefined &&
          Date.now() >= deadlineAt;
        if (
          !projected.operationId &&
          projected.kind !== "configurationMaintenance.settle" &&
          (fresh || expiredResubmitRefusal) &&
          ADMISSION_REFUSALS.has(error.errorClass)
        ) {
          projected.phase = "refused";
          projected.terminal = true;
          projected.errorClass = error.errorClass;
          delete projected.outcome;
          await persistProjection(context, projection);
          throw error;
        }
        projected.outcome = "unknown";
        throw new JobObservationPending("recovery_required");
      }
      projected.failureResult = error.failureResult;
      projected.errorClass = error.errorClass;
      projected.terminal = true;
      projected.phase = "terminal";
      if (!preserveCheckpointResult) {
        context.checkpointResult = {
          ...context.checkpointResult,
          ...error.failureResult,
          ...(error.errorClass === "host_update_required"
            ? { errorCode: "HOST_UPDATE_REQUIRED" }
            : error.errorClass === "recovery_required"
              ? { errorCode: "RECOVERY_REQUIRED" }
              : {}),
        };
      }
      await checkpointTerminalCopy(context, projection, projected, terminalStatus);
    } else if (
      !(error instanceof JobObservationPending) &&
      !(error instanceof OpsSettledByOtherRelease)
    ) {
      projected.outcome = "unknown";
    }
    throw error;
  } finally {
    if (!preserveCheckpointResult) {
      context.checkpointResult = {
        ...context.checkpointResult,
        ...projected.failureResult,
        ...(projection.truncated ? { logTruncated: true } : {}),
      };
      if (projected.diagnostics)
        context.checkpointResult = {
          ...context.checkpointResult,
          diagnostics: projected.diagnostics,
        };
    }
    if (!ownershipLost) await safeCheckpoint();
  }
}

/**
 * Whether an agent operation that ended `recovery_required` ends its job.
 * The agent keeps the operation's targets held with an unknown outcome until
 * an operator resolves it, so the job fails with that error code instead of
 * waiting. While a configuration candidate is open, its operations are left
 * to its own recovery, which settles the maintenance they belong to.
 */
function endsWithRecoveryRequired(context: JobContext, projected: ProjectedOperation): boolean {
  return (
    !hasOpenCandidate(context.protocol) &&
    !projected.kind.startsWith("configuration") &&
    !isTrustedConfigurationApplyOperation({ kind: projected.kind } as OpsOperation)
  );
}

export interface SettleRemainingAdminJobOperationsOptions {
  recoveryTimeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function entryRequestedDeadlineAt(entry: ProjectedOperation): number | undefined {
  if (entry.attempt?.requestedDeadlineAt !== undefined) return entry.attempt.requestedDeadlineAt;
  try {
    return parseControlRootOperationKey(entry.operationKey).notAfter;
  } catch {
    return undefined;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index] as T);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Observe any remaining non-terminal projection entries before a job settles.
 * Entries with an `operationId` are observed read-only onto the live context.
 * Entries without one are looked up read-only with bounded concurrency (never
 * resubmitted) and closed as `refused`/`expired` only after their original
 * request deadline has passed and lookup confirms `not_found` across the full
 * submit-recovery window; otherwise they remain non-terminal for reconciliation.
 */
export async function settleRemainingAdminJobOperations(
  ctx: JobContext,
  client?: ApiOpsClient,
  options: SettleRemainingAdminJobOperationsOptions = {},
): Promise<void> {
  const initial = readProjection(ctx.protocol, ctx.checkpointResult);
  const unsettled = Object.values(initial.operations).filter((entry) => !entry.terminal);
  if (unsettled.length === 0) return;
  const resolvedClient = client ?? createApiOpsClient();
  const now = options.now ?? Date.now;
  const recoveryTimeoutMs = options.recoveryTimeoutMs ?? DEFAULT_ADMISSION_RECOVERY_TIMEOUT_MS;
  const previousObservationOnly = ctx.observationOnly;
  const savedCheckpointResult = ctx.checkpointResult
    ? structuredClone(ctx.checkpointResult)
    : ctx.checkpointResult;
  ctx.observationOnly = true;
  try {
    const withOperationId = unsettled.filter((entry) => entry.operationId !== undefined);
    const withoutOperationId = unsettled.filter(
      (entry): entry is ProjectedOperation & { operation: OpsOperation } =>
        entry.operationId === undefined && entry.operation !== undefined,
    );

    for (const candidate of withOperationId) {
      const projection = readProjection(ctx.protocol, ctx.checkpointResult);
      const entry = projection.operations[candidate.operationKey];
      if (!entry || entry.terminal || !entry.operationId) continue;
      try {
        await observeOperation(ctx, projection, entry, resolvedClient, {}, false, true);
      } catch (error) {
        if (error instanceof JobOwnershipLost) throw error;
      }
    }

    if (withoutOperationId.length === 0) return;

    type LookupProbe =
      | {
          operationKey: string;
          expired: boolean;
          deadlineAt: number | undefined;
          result: Awaited<ReturnType<typeof lookupOpsOperationWithRecovery>>;
        }
      | {
          operationKey: string;
          expired: boolean;
          deadlineAt: number | undefined;
          error: unknown;
        };

    // Poll entries without an operationId with bounded concurrency so multiple
    // expired never-admitted entries share one window per batch of eight.
    const probes: LookupProbe[] = await mapWithConcurrency(
      withoutOperationId,
      MAX_SETTLE_LOOKUP_CONCURRENCY,
      async (entry): Promise<LookupProbe> => {
        const operation = entry.operation;
        const deadlineAt = entryRequestedDeadlineAt(entry);
        const expired = deadlineAt !== undefined && now() >= deadlineAt;
        const execution = entry.attempt
          ? { requestedDeadlineAt: entry.attempt.requestedDeadlineAt }
          : undefined;
        try {
          const result = await lookupOpsOperationWithRecovery(
            resolvedClient,
            operation,
            entry.operationKey,
            {
              signal: ctx.signal,
              recoveryTimeoutMs: expired ? recoveryTimeoutMs : Math.min(2_000, recoveryTimeoutMs),
              pollIntervalMs: options.pollIntervalMs,
              sleep: options.sleep,
              ...(expired ? {} : { maxAttempts: 1 }),
              ...(execution ? { execution } : {}),
            },
          );
          return { operationKey: entry.operationKey, expired, deadlineAt, result };
        } catch (error) {
          return { operationKey: entry.operationKey, expired, deadlineAt, error };
        }
      },
    );

    for (const probe of probes) {
      const projection = readProjection(ctx.protocol, ctx.checkpointResult);
      const entry = projection.operations[probe.operationKey];
      if (!entry || entry.terminal || entry.operationId) continue;
      if ("error" in probe) {
        if (probe.error instanceof JobOwnershipLost) throw probe.error;
        if (
          (probe.error instanceof OpsClientError ||
            probe.error instanceof OpsSettledByOtherRelease) &&
          probe.error.settlement &&
          !opsKindRequiresControlAuthority(entry.kind)
        ) {
          entry.settlement = probe.error.settlement;
          entry.terminal = true;
          entry.phase = "terminal";
          delete entry.outcome;
          await persistProjection(ctx, projection);
        }
        continue;
      }
      if (probe.result.outcome === "found") {
        entry.operationId = probe.result.admission.operationId;
        entry.fingerprint = probe.result.admission.fingerprint;
        entry.deadlineAt = probe.result.admission.deadlineAt;
        entry.phase = "observing";
        await persistProjection(ctx, projection);
        const refreshed = readProjection(ctx.protocol, ctx.checkpointResult);
        const observing = refreshed.operations[probe.operationKey];
        if (!observing || observing.terminal) continue;
        try {
          await observeOperation(ctx, refreshed, observing, resolvedClient, {}, false, true);
        } catch (error) {
          if (error instanceof JobOwnershipLost) throw error;
        }
        continue;
      }
      if (
        entry.kind !== "configurationMaintenance.settle" &&
        probe.expired &&
        probe.deadlineAt !== undefined &&
        probe.result.outcome === "not_found" &&
        now() >= probe.deadlineAt &&
        !ctx.signal.aborted
      ) {
        entry.phase = "refused";
        entry.terminal = true;
        entry.errorClass = "expired";
        delete entry.outcome;
        await persistProjection(ctx, projection);
      }
    }
  } finally {
    ctx.checkpointResult = savedCheckpointResult;
    ctx.observationOnly = previousObservationOnly;
  }
}

function recoveredServiceBatch(ctx: JobContext, projection: OpsProjection, failure?: ApiOpsError) {
  const { action, serviceIds } = ctx.payload;
  if (ctx.jobType !== "service.batch.run" || (action !== "stop" && action !== "restart")) return;
  if (
    !Array.isArray(serviceIds) ||
    !serviceIds.length ||
    !serviceIds.every((id) => typeof id === "string" && id)
  )
    throw new JobObservationPending("invalid_identity");
  const completedServiceIds: string[] = [],
    failedServiceIds: string[] = [],
    remainingServiceIds: string[] = [];
  for (const id of serviceIds) {
    const address = createDurableOpsKey(`admin-job.service.${action}`, `${ctx.jobId}:${id}`);
    const step = projection.steps[address];
    const entry = step && projection.operations[step.operationKey];
    if (!entry) {
      remainingServiceIds.push(id);
      continue;
    }
    const operation = entry.operation;
    if (
      !operation ||
      (operation.kind !== "service.stop" && operation.kind !== "service.restart") ||
      operation.kind !== `service.${action}` ||
      operation.serviceId !== id ||
      !entry.terminal
    )
      throw new JobObservationPending("invalid_identity");
    if (entry.receiptDelivery?.terminalReceipt.state === "succeeded") completedServiceIds.push(id);
    else failedServiceIds.push(id);
  }
  const settled = ctx.checkpointResult?._settled as
    | { status?: string; error?: string; result?: Record<string, unknown> }
    | undefined;
  const error =
    settled?.status === "failed" ? (settled.error ?? "Operation failed") : failure?.message;
  const result = {
    ...ctx.checkpointResult,
    ...settled?.result,
    ...failure?.failureResult,
    action,
    completedServiceIds,
    failedServiceIds,
    remainingServiceIds,
  };
  if (remainingServiceIds.length)
    throw new AdminJobFailure(
      `Batch interrupted before dispatch to ${remainingServiceIds.join(", ")}${error ? `. ${error}` : ""}`,
      result,
    );
  if (error !== undefined || failedServiceIds.length)
    throw new AdminJobFailure(error ?? "Service operation failed", result);
  return result;
}

/** Reconciliation observes retained attempts only. It never invokes the original handler. */
export async function resumeAdminJobObservation(
  ctx: JobContext,
): Promise<Record<string, unknown> | undefined> {
  const projection = readProjection(ctx.protocol, ctx.checkpointResult);
  const entries = Object.values(projection.operations);
  const firstEntry = entries[0];
  if (!firstEntry) {
    recoveredServiceBatch(ctx, projection);
    throw new JobObservationPending("recovery_required");
  }
  let client: ApiOpsClient;
  try {
    client = createApiOpsClient();
  } catch {
    throw new JobObservationPending("transport");
  }
  const settledBefore = ctx.checkpointResult?._settled as
    | { status?: string; result?: Record<string, unknown>; error?: string }
    | undefined;
  const hasSettledOutcome =
    settledBefore?.status === "succeeded" || settledBefore?.status === "failed";
  let failure: ApiOpsError | undefined;
  for (const operation of entries) {
    if (hasSettledOutcome && operation.terminal) continue;
    try {
      await observeOperation(ctx, projection, operation, client, {}, false, hasSettledOutcome);
    } catch (error) {
      if (!(error instanceof ApiOpsError)) throw error;
      if (!hasSettledOutcome) failure ??= error;
      else
        await ctx
          .log(`${operation.kind} failed after job settlement (${error.errorClass}).`)
          .catch(() => {});
    }
  }
  const evidence = { ...ctx.checkpointResult };
  const batch = recoveredServiceBatch(ctx, projection, failure);
  if (batch) return batch;
  if (
    failure?.errorClass === "expired" &&
    ctx.jobType === "service.restart" &&
    ctx.payload.initiator === "watchdog" &&
    firstEntry.phase === "refused"
  )
    throw new AdminJobFailure(INTERRUPTED_BY_RESTART_ERROR, evidence);
  if (failure)
    throw new AdminJobFailure(failure.message, { ...evidence, ...failure.failureResult });
  const settled = evidence._settled as
    | { status: string; result?: Record<string, unknown>; error?: string }
    | undefined;
  if (settled?.status === "failed")
    throw new AdminJobFailure(settled.error ?? "Operation failed", {
      ...evidence,
      ...settled.result,
    });
  if (settled?.status === "succeeded") return { ...evidence, ...settled.result };
  const completion = evidence._completion as
    | { operationKey?: string; result?: Record<string, unknown> }
    | undefined;
  const completionAddress = completion?.operationKey;
  if (
    completionAddress &&
    entries.some(
      (entry) =>
        entry.operationKey ===
          (projection.steps[completionAddress]?.operationKey ?? completionAddress) &&
        entry.terminal,
    )
  )
    return { ...evidence, ...completion.result };
  // Single-effect jobs have a complete retained receipt. Multi-step workflows
  // require the original completion checkpoint; observing a render is not apply.
  if (
    [
      "service.stop",
      "service.restart",
      "service.core.restart",
      "backup.operation.run",
      "backup.schedule.run",
      "data.operation.run",
      "system.diagnostics.collect",
    ].includes(ctx.jobType ?? "") &&
    entries.length === 1
  )
    return { ...evidence, ...((entries[0]?.result as Record<string, unknown>) ?? {}) };
  throw new OpsObservationPending(
    {
      kind: firstEntry.kind,
      operationKey: firstEntry.operationKey,
      operationId: firstEntry.operationId,
    },
    "recovery_required",
  );
}

export interface CancelAdminJobOperationsOptions {
  context?: JobContext;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  jobId?: string;
  onEvidence?: (evidence: Record<string, unknown>) => Promise<void>;
  now?: () => number;
}

/** Per-operation reconciliation outcome. */
type AdminOperationCancellation = "succeeded" | "contained" | "already_terminal";

/**
 * Aggregate cancellation outcome.
 *
 * - `canceled` — at least one operation was contained by this request.
 * - `completed` — every operation had already succeeded.
 * - `already_terminal` — every operation is terminal, none was contained by
 *   this request, and at least one had already failed or timed out.
 * - `pending` — at least one operation is still not terminal.
 */
export type AdminJobCancellationOutcome = "canceled" | "completed" | "already_terminal" | "pending";

export async function cancelAdminJobOperations(
  result: unknown,
  protocol: unknown,
  client: ApiOpsClient = createApiOpsClient(),
  options: CancelAdminJobOperationsOptions = {},
): Promise<AdminJobCancellationOutcome> {
  // The runner re-reads the job after claiming it. A concurrent cancellation
  // may have reserved cleanup since the context was created.
  const latestProtocol = protocol ?? options.context?.protocol;
  const projection = readProjection(latestProtocol, result);
  const pending = Object.values(projection.operations);
  const backend = await cancelAdminDataChildren(result, pending, options);
  // Reconcile every known root even when a backend sibling remains pending.
  // No agent projection is not proof that no registered backend remains.
  // Known descendants have been explicitly canceled/observed above; missing
  // original parent containment still keeps the application pending.
  if (pending.length === 0) return "pending";
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = options.pollIntervalMs ?? 250;
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 10_000) {
    throw new Error("Invalid cancellation poll interval");
  }

  const cancellationSent = new Set<string>();
  // A maintenance settlement releases the fence after the decision. Cancelling
  // it would count the cleanup as a contained effect and lose the decision.
  // Observe those roots below, even when a sibling needs cancellation.
  const canCancel = (operation: ProjectedOperation) =>
    operation.kind !== "configurationMaintenance.settle";
  // Send cancellation before a held sibling can make observation return pending.
  if (pending.length > 1 || backend !== "none")
    for (const operation of pending) {
      if (!canCancel(operation)) continue;
      if (operation.phase === "refused" || operation.terminal || options.signal?.aborted) continue;
      try {
        const status = operation.operationId
          ? await client.status(operation.kind, operation.operationId, {
              signal: options.signal
                ? AbortSignal.any([options.signal, AbortSignal.timeout(2000)])
                : AbortSignal.timeout(2000),
            })
          : operation.operation
            ? await client.lookup(operation.operation, operation.operationKey, {
                signal: AbortSignal.timeout(2000),
                ...(operation.attempt
                  ? { execution: { requestedDeadlineAt: operation.attempt.requestedDeadlineAt } }
                  : {}),
              })
            : undefined;
        if (
          !status ||
          status.kind !== operation.kind ||
          status.operationKey !== operation.operationKey ||
          (operation.operationId && status.operationId !== operation.operationId) ||
          (operation.fingerprint && status.fingerprint !== operation.fingerprint) ||
          (operation.deadlineAt && status.deadlineAt !== operation.deadlineAt)
        )
          continue;
        operation.operationId = status.operationId;
        operation.fingerprint = status.fingerprint;
        operation.deadlineAt = status.deadlineAt;
        if (options.context) await persistProjection(options.context, projection);
        if (!["succeeded", "failed", "timed_out"].includes(status.state)) {
          cancellationSent.add(operation.operationKey);
          await client.cancel(status.operationId, {
            signal: AbortSignal.timeout(2000),
            ...(status.fingerprint ? { fingerprint: status.fingerprint } : {}),
          });
        }
      } catch {
        /* Every sibling is still attempted; response loss is observed below. */
      }
    }
  // Each operation is reconciled on its own. A sibling that finished
  // successfully must not mask another that this request actually contained,
  // and a failure that predates this request must not be reported as a
  // cancellation it did not cause.
  const outcomes: AdminOperationCancellation[] = [];
  const readSignal = () =>
    options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(2_000)])
      : AbortSignal.timeout(2_000);
  for (const operation of pending) {
    if (operation.phase === "refused") {
      outcomes.push(
        canCancel(operation) && operation.canceledBeforeAdmission
          ? "contained"
          : "already_terminal",
      );
      continue;
    }
    if (operation.terminal && operation.receiptDelivery) {
      if (!options.context) return "pending";
      try {
        await checkpointTerminalCopy(options.context, projection, operation);
      } catch (error) {
        if (error instanceof JobObservationPending) throw error;
        return "pending";
      }
      const receipt = operation.receiptDelivery.terminalReceipt;
      outcomes.push(
        receipt.state === "succeeded"
          ? "succeeded"
          : canCancel(operation) && receipt.terminationRequestedAt !== undefined
            ? "contained"
            : "already_terminal",
      );
      continue;
    }
    if (options.signal?.aborted) return "pending";
    if (options.jobId && operation.attempt && operation.attempt.apiJobId !== options.jobId)
      return "pending";
    // A synchronous operation ended with the answer the job recorded: the
    // agent keeps no record of it to look up, cancel or observe.
    if (operation.terminal && OPS_KIND_POLICIES[operation.kind]?.execution === "sync") {
      outcomes.push(operation.errorClass === undefined ? "succeeded" : "already_terminal");
      continue;
    }
    if (!operation.operationId) {
      if (!operation.operation) return "pending";
      try {
        const found = await client.lookup(operation.operation, operation.operationKey, {
          signal: readSignal(),
          ...(operation.attempt
            ? { execution: { requestedDeadlineAt: operation.attempt.requestedDeadlineAt } }
            : {}),
        });
        if (found.kind !== operation.kind || found.operationKey !== operation.operationKey)
          return "pending";
        operation.operationId = found.operationId;
        operation.fingerprint = found.fingerprint;
        operation.deadlineAt = found.deadlineAt;
      } catch (error) {
        const deadlineAt = entryRequestedDeadlineAt(operation);
        if (
          !(error instanceof OpsClientError) ||
          error.errorClass !== "not_found" ||
          deadlineAt === undefined
        )
          return "pending";
        const now = (options.now ?? Date.now)();
        if (operation.operation.kind !== "configurationMaintenance.settle") {
          // A forward step that never reached the agent can no longer start.
          if (now < deadlineAt + NEVER_ADMITTED_GRACE_MS) return "pending";
          operation.phase = "refused";
          operation.terminal = true;
          operation.errorClass = "expired";
          operation.canceledBeforeAdmission = true;
          delete operation.outcome;
          if (!options.context) return "pending";
          try {
            await persistProjection(options.context, projection);
          } catch {
            return "pending";
          }
          outcomes.push("contained");
          continue;
        }
        // A crash between reservation and delivery leaves the fence held.
        // Lookup already proved the agent did not know this key. Deliver only
        // the original settlement, then use the bounded status checks below.
        if (now >= deadlineAt + NEVER_ADMITTED_GRACE_MS)
          throw new JobObservationPending("recovery_required");
        if (now >= deadlineAt) return "pending";
        const ctx = options.context;
        const current = readAdminJobProtocol(latestProtocol);
        if (
          !ctx ||
          operation.attempt?.apiJobId !== ctx.jobId ||
          cancelRequestedAt(current) === undefined ||
          current.candidate?.maintenanceId !== operation.operation.maintenanceId
        )
          throw new JobObservationPending("recovery_required");
        try {
          const admitted = await client.execute(operation.operation, {
            operationKey: operation.operationKey,
            execution: { requestedDeadlineAt: deadlineAt },
            parentAssertion: issueApiJobChildAssertion(operation.attempt),
            signal: AbortSignal.any([ctx.signal, readSignal()]),
          });
          if (
            admitted.execution !== "async" ||
            admitted.kind !== operation.kind ||
            admitted.operationKey !== operation.operationKey
          )
            throw new JobObservationPending("invalid_identity");
          operation.operationId = admitted.operationId;
          operation.fingerprint = admitted.fingerprint;
          operation.deadlineAt = admitted.deadlineAt;
          operation.phase = "observing";
          await persistProjection(ctx, projection);
        } catch (error) {
          if (error instanceof JobOwnershipLost || error instanceof JobObservationPending)
            throw error;
          // Even an expiry in transit leaves the decision to be recovered.
          return "pending";
        }
      }
    }
    // The agent enters `termination_pending` only from a cancellation request,
    // so observing it here is equivalent evidence to the durable marker.
    let sawTerminationPending = false;
    let status: Awaited<ReturnType<ApiOpsClient["cancel"]>> | undefined;
    const matches = (value: Awaited<ReturnType<ApiOpsClient["cancel"]>>) =>
      value &&
      value.operationId === operation.operationId &&
      value.operationKey === operation.operationKey &&
      value.kind === operation.kind &&
      (operation.fingerprint === undefined || value.fingerprint === operation.fingerprint) &&
      (operation.deadlineAt === undefined || value.deadlineAt === operation.deadlineAt);
    try {
      status = await client.status(operation.kind, operation.operationId, { signal: readSignal() });
      if (!matches(status)) return "pending";
      sawTerminationPending = status.state === "termination_pending";
      if (
        canCancel(operation) &&
        !["succeeded", "failed", "timed_out"].includes(status.state) &&
        !cancellationSent.has(operation.operationKey)
      )
        status = await client.cancel(operation.operationId, {
          signal: readSignal(),
          ...(operation.fingerprint ? { fingerprint: operation.fingerprint } : {}),
        });
    } catch {
      // The cancel request may have reached the agent. Reconcile through its
      // authenticated journal status rather than treating response loss as success.
    }
    // An operation that needs recovery holds its targets until an operator resolves it.
    if (status?.errorClass === "recovery_required") return "pending";
    for (let attempt = 0; attempt < CANCEL_POLL_ATTEMPTS; attempt += 1) {
      if (options.signal?.aborted) return "pending";
      if (!status || !["succeeded", "failed", "timed_out"].includes(status.state)) {
        try {
          status = await client.status(operation.kind, operation.operationId, {
            signal: readSignal(),
          });
        } catch {
          status = undefined;
        }
      }
      if (status) {
        if (
          status.operationId !== operation.operationId ||
          status.operationKey !== operation.operationKey ||
          (operation.fingerprint !== undefined && status.fingerprint !== operation.fingerprint) ||
          (operation.deadlineAt !== undefined && status.deadlineAt !== operation.deadlineAt) ||
          status.kind !== operation.kind
        ) {
          throw new Error("Invalid operations cancellation status");
        }
        await options.onEvidence?.({
          ...status.failureResult,
          ...(status.diagnostics ? { diagnostics: status.diagnostics } : {}),
        });
        if (status.errorClass === "recovery_required") return "pending";
        if (status.state === "termination_pending") sawTerminationPending = true;
        if (status.state === "succeeded") break;
        if (status.state === "failed" || status.state === "timed_out") break;
      }
      if (attempt + 1 < CANCEL_POLL_ATTEMPTS) await sleep(pollIntervalMs);
    }
    if (!status || !["succeeded", "failed", "timed_out"].includes(status.state)) return "pending";
    operation.terminal = true;
    operation.phase = "terminal";
    operation.fingerprint = status.fingerprint;
    operation.deadlineAt = status.deadlineAt;
    if (status.state === "succeeded") operation.result = status.result;
    else {
      operation.errorClass = status.errorClass;
      operation.failureResult = status.failureResult;
    }
    if (opsKindRequiresControlAuthority(operation.kind)) {
      if (!options.context) return "pending";
      try {
        await checkpointTerminalCopy(options.context, projection, operation, status);
      } catch (error) {
        if (error instanceof JobObservationPending) throw error;
        return "pending";
      }
    } else {
      // Read streams and diagnostics deliver no receipt. Checkpoint the
      // observed terminal here, because the job settles only once its stored
      // projection shows every operation terminal.
      if (!options.context) return "pending";
      try {
        await persistProjection(options.context, projection);
      } catch {
        return "pending";
      }
    }
    outcomes.push(
      status.state === "succeeded"
        ? "succeeded"
        : canCancel(operation) &&
            (status.terminationRequestedAt !== undefined || sawTerminationPending)
          ? "contained"
          : "already_terminal",
    );
  }
  const latestBackend = await cancelAdminDataChildren(
    options.context?.checkpointResult ?? result,
    pending,
    options,
  );
  if (backend === "pending" || latestBackend === "pending") return "pending";
  if (backend === "contained" || latestBackend === "contained") outcomes.push("contained");
  else if (backend === "already_terminal" || latestBackend === "already_terminal")
    outcomes.push("already_terminal");
  if (outcomes.includes("contained")) return "canceled";
  return outcomes.every((outcome) => outcome === "succeeded") ? "completed" : "already_terminal";
}
