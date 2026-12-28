import { randomBytes, randomUUID } from "node:crypto";
import {
  bindControlChildPhase,
  type ControlDelegation,
  cliDataReservation,
  closeControlInstallation,
  consumeControlChildDispatch,
  controlChildOperationKey,
  controlRegisteredServiceIds,
  fixedDataBodyFingerprint,
  type HostDataCommand,
  hostDataCommandFingerprint,
  issueControlChildPhase,
  openControlInstallation,
  readCliDataAttempt,
  retainAdmittedControlExecution,
  retainCliDataAttempt,
  retainControlEffectReceipt,
  verifyCliDataTerminal,
} from "@openmapx/core/build-artifacts";
import {
  type DataChildAttempt,
  type DataExecutionInput,
  type DataExecutionStatus,
  dataExecutionStatusSchema,
  isDataExecutionTerminal,
  normalizeDataExecutionInput,
  ordinaryDataExecutionInputSchema,
} from "@openmapx/core/data-manager-contracts";
import {
  DataExecutionObservationPending,
  DataManagerHttpError,
  type DataManagerTransport,
  lookupDataExecution,
  observeDataExecution,
  startDataExecution,
  unwrapDataManagerResponse,
} from "@openmapx/core/data-manager-sdk";
import { uuidv7 } from "@openmapx/core/ids/uuidv7";
import {
  createControlRootOperationKey,
  normalizeExecutionAdmission,
  opsExecutionBudget,
} from "@openmapx/core/ops";
import {
  cliControlContext,
  pruneHostControlRecords,
  withHostDataControlContext,
} from "./control-context";
import { endedJob } from "./data-manager-failure";
import { cliAcquisitionOptions } from "./execution-deadline";
import { log } from "./output";
import { repoPaths } from "./paths";

/** The answer says that the job was not admitted, so there is nothing to look up. */
function definiteRefusal(error: unknown): boolean {
  return (
    error instanceof DataManagerHttpError &&
    (error.status < 500 || error.code === "DATA_RECEIVER_UNAVAILABLE") &&
    error.code !== "DATA_ADMISSION_IN_PROGRESS"
  );
}
export async function executeDurableDataStep(
  input: DataExecutionInput,
  options: {
    operationKey: string;
    phase?: "data-step" | "osm" | "transit" | "fonts";
    transport: DataManagerTransport;
    signal?: AbortSignal;
    requestedDeadlineAt: number;
    /** The child as this command issued it; absent when an earlier run already did. */
    delegation?: ControlDelegation;
    observerDeadlineAt: number;
    checkpointAttempt: (attempt: DataChildAttempt) => Promise<void>;
    checkpoint: (status: DataExecutionStatus) => Promise<void>;
  },
): Promise<DataExecutionStatus> {
  const context = cliControlContext();
  if (!context) throw Error("Retained data command owner required");
  const normalized = ordinaryDataExecutionInputSchema.parse(normalizeDataExecutionInput(input)),
    slot = cliDataReservation(context.authority, options.phase),
    bound = await bindControlChildPhase(context.authority, slot);
  if (
    options.operationKey !== slot.execution.operationKey ||
    options.requestedDeadlineAt !== bound.execution.deadlineAt ||
    fixedDataBodyFingerprint(normalized) !== slot.operationFingerprint
  )
    throw Error("Data step differs from retained command plan");
  const identity = {
    id: bound.execution.executionId,
    operationKey: bound.execution.operationKey,
    fingerprint: bound.execution.fingerprint,
  };
  const match = (value: unknown) => {
    const status = dataExecutionStatusSchema.parse(value);
    if (
      status.id !== identity.id ||
      status.operationKey !== identity.operationKey ||
      status.fingerprint !== identity.fingerprint ||
      status.deadlineAt !== bound.execution.deadlineAt ||
      status.kind !== normalized.kind
    )
      throw new DataExecutionObservationPending(identity, "transport");
    return status;
  };
  let attempt = readCliDataAttempt(context.authority, slot.execution.operationKey),
    status: DataExecutionStatus | undefined,
    unanswered: unknown;
  if (!attempt) {
    attempt = {
      phase: options.phase ?? "data-step",
      operationKey: slot.execution.operationKey,
      input: normalized,
      operationFingerprint: slot.operationFingerprint,
      requestedDeadlineAt: options.requestedDeadlineAt,
      parentExecution: context.authority.execution,
      state: "prepared",
    };
    await options.checkpointAttempt(attempt);
    if (!options.delegation) throw Error("Original data child delegation required");
    attempt = { ...attempt, state: "attempted" };
    await options.checkpointAttempt(attempt);
    try {
      status = match(
        unwrapDataManagerResponse(
          await startDataExecution(
            {
              operationKey: options.operationKey,
              input: normalized,
              requestedDeadlineAt: options.requestedDeadlineAt,
              delegation: options.delegation,
            },
            { transport: options.transport, signal: options.signal },
          ),
        ),
      );
    } catch (error) {
      if (definiteRefusal(error)) throw error;
      // Any other POST is ambiguous and lookup-only.
      unanswered = error;
    }
  }
  if (!status)
    try {
      status = match(
        unwrapDataManagerResponse(
          await lookupDataExecution(options.operationKey, {
            transport: options.transport,
            signal: options.signal,
          }),
        ),
      );
    } catch (error) {
      // A refused lookup must not hide why the job had to be looked up.
      const cause =
        error instanceof DataManagerHttpError
          ? Object.assign(error, { cause: unanswered })
          : (unanswered ?? error);
      throw new DataExecutionObservationPending(
        identity,
        options.signal?.aborted ? "interrupted" : "transport",
        { cause },
      );
    }
  attempt = {
    ...attempt,
    state: "observing",
    id: status.id,
    fingerprint: status.fingerprint,
    deadlineAt: status.deadlineAt,
  };
  await options.checkpointAttempt(attempt);
  await options.checkpoint(status);
  let checkpoints: Promise<void> = Promise.resolve();
  let checkpointError: unknown;
  const terminal = await observeDataExecution(identity, {
    transport: options.transport,
    signal: options.signal,
    observerDeadlineAt: options.observerDeadlineAt,
    onProgress: (status) => {
      checkpoints = checkpoints
        .then(() => options.checkpoint(status))
        .catch((error) => {
          checkpointError ??= error;
        });
    },
  });
  await checkpoints;
  if (checkpointError) throw checkpointError;
  // Data-manager releases its own lease just after its terminal; a next step
  // that claims the same targets waits for that in its own acquisition.
  await verifyCliDataTerminal(context.authority, terminal);
  await options.checkpointAttempt({ ...attempt, state: "terminal" });
  return terminal;
}
function operationFor(input: DataExecutionInput): HostDataCommand {
  switch (input.kind) {
    case "download-osm":
      return { kind: "data.downloadOsm", regionId: input.region };
    case "download-fonts":
      return { kind: "data.downloadFonts" };
    case "convert-overpass":
      return { kind: "data.convertOverpass", regionId: input.region };
    case "overture-pull":
      return { kind: "data.overturePull", regionId: input.region };
    case "overture-ingest":
      return { kind: "data.overtureIngest", regionId: input.region };
    case "overture-extract":
      return { kind: "data.overtureExtract", regionId: input.region };
    case "overture-sync":
      return { kind: "data.overtureSync", regionId: input.region };
    case "overture-conflate":
      return { kind: "data.overtureConflate", regionId: input.region, restart: input.restart };
    case "search-index-build":
      return { kind: "data.searchIndexBuild", regionId: input.region };
    case "notable-places-build":
      return { kind: "data.notablePlacesBuild" };
    default:
      throw Error("No existing single-command edge for this data input");
  }
}
export async function runOwnedDataStep(
  input: DataExecutionInput,
  transport: DataManagerTransport,
  phase: "data-step" | "osm" | "transit" | "fonts" = "data-step",
  onProgress: (status: DataExecutionStatus) => Promise<void> = async () => {},
) {
  const context = cliControlContext();
  if (!context) throw Error("Data command owner required");
  const slot = cliDataReservation(context.authority, phase),
    bound = await bindControlChildPhase(context.authority, slot);
  const prior = readCliDataAttempt(context.authority, slot.execution.operationKey);
  let delegation: ControlDelegation | undefined;
  if (!prior) {
    const issued = await issueControlChildPhase(context.authority, {
      phase,
      ordinal: slot.ordinal,
    });
    delegation = issued.delegation;
    await consumeControlChildDispatch(issued.dispatchTicket);
  }
  const result = await executeDurableDataStep(input, {
    phase,
    signal: cliAcquisitionOptions().signal,
    operationKey: slot.execution.operationKey,
    requestedDeadlineAt: bound.execution.deadlineAt,
    delegation,
    transport,
    observerDeadlineAt: context.authority.execution.deadlineAt,
    checkpointAttempt: async (attempt) => retainCliDataAttempt(context.authority, attempt),
    checkpoint: onProgress,
  });
  if (phase === "data-step" && result.status !== "succeeded") throw endedJob(result);
  return result;
}
/** Host commands retain their own execution and delegate one bounded step to Data Manager. */
export async function runCliDataStep(
  value: DataExecutionInput,
  transport: DataManagerTransport,
): Promise<DataExecutionStatus> {
  const input = normalizeDataExecutionInput(value);
  if (cliControlContext()) throw Error("Host data command required");
  const operation = operationFor(input),
    admittedAt = Date.now(),
    requestedDeadlineAt = admittedAt + opsExecutionBudget(operation.kind).processMs,
    operationKey = createControlRootOperationKey({
      notAfter: requestedDeadlineAt,
      nonce: randomBytes(16),
    }),
    installation = openControlInstallation({
      infraDir: repoPaths().infraDir,
      role: "host-cli",
      serviceIds: ["data-manager"],
    });
  await pruneHostControlRecords(installation);
  const normalized = normalizeExecutionAdmission({
      kind: operation.kind,
      operationKey,
      operationFingerprint: hostDataCommandFingerprint(operation),
      admittedAt,
      requestedDeadlineAt,
    }),
    execution = {
      executor: "host-cli" as const,
      principal: "host-cli" as const,
      executionId: randomUUID(),
      operationKey,
      operationFingerprint: hostDataCommandFingerprint(operation),
      fingerprint: normalized.fingerprint,
      deadlineAt: normalized.deadlineAt,
    };
  try {
    const authority = await retainAdmittedControlExecution(installation, {
      execution,
      operation,
      kind: operation.kind,
      admittedAt,
      requestedDeadlineAt,
      serviceIds: controlRegisteredServiceIds(installation),
      reservations: [
        {
          version: 1,
          phase: "data-step",
          ordinal: 0,
          kind: input.kind,
          recipient: "data-manager",
          serviceIds: ["data-manager"],
          operationFingerprint: fixedDataBodyFingerprint(input),
          execution: {
            executor: "data-manager",
            principal: "host-cli",
            // Becomes data-manager's job id.
            executionId: uuidv7(),
            operationKey: controlChildOperationKey(operationKey, "data-step", 0),
          },
        },
      ],
    });
    let announced = false;
    const result = await withHostDataControlContext(installation, authority, () =>
      runOwnedDataStep(input, transport, "data-step", async (status) => {
        if (announced || isDataExecutionTerminal(status)) return;
        announced = true;
        log.info(
          `Data Manager runs this as job ${status.id}. It goes on there if you stop this command. Follow it in Admin under Activity.`,
        );
      }),
    );
    await retainControlEffectReceipt(authority, {
      outcome: "committed",
      publication: "committed",
      receipt: { kind: "data-command", status: result },
    });
    return result;
  } finally {
    closeControlInstallation(installation);
  }
}
