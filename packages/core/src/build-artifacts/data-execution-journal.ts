/** Fixed data-manager database/worker journal. No public row or callback boolean
 * can mint a completion or repair an absent original terminal commitment. */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "../ops/canonical-json";
import { type ExecutionRef, executionRefSchema } from "../ops/execution-ref";
import {
  type DataExecutionResult,
  type DataExecutionStatus,
  dataExecutionInputSchema,
  dataExecutionResultSchema,
  dataExecutionStatusSchema,
  dataExecutionTerminalStatus,
  isDataExecutionTerminal,
} from "../services/data-manager/contracts/executions";
import {
  transitousRunnerRequestSchema,
  transitousRunnerResultSchema,
} from "../transitous-runner/contract";
import { type ControlInstallation, controlDigest } from "./control-records";
import { retainedDataDatabaseTimestamp } from "./data-database-time";
import { DataExecutionPartialResult } from "./data-execution-outcome";
import {
  beginControlEffect,
  type ControlAdmissionInput,
  type ExecutionHandle,
  executionReceipt,
  executionSettled,
  newControlExecutionRow,
  restoreAdmittedControlExecution,
  settleExecution,
} from "./execution-record";
import {
  type DataJobRowsDatabase,
  dataJobExecutionRows,
  dataJobRowColumns,
  executionProgressSchema,
} from "./execution-rows";
import { installationState, readPrivateRecord, writePrivateRecord } from "./private-records";
import { restoreArtifactTargetLeaseForSettlement, type TargetLeaseAuthority } from "./target-lease";

const completionBrand = Symbol("contained-data-worker");
export type ContainedDataExecution = Readonly<{ [completionBrand]: true }>;
const completions = new WeakMap<
  ContainedDataExecution,
  {
    authority: ExecutionHandle;
    workerId: string;
    publication: "not_started" | "committed" | "unknown";
    result?: DataExecutionResult;
    error?: unknown;
    partial?: boolean;
    lease?: TargetLeaseAuthority;
  }
>();
/** How a worker ended, on its job row's `execution_completion`. */
const workerSchema = z
  .strictObject({
    version: z.literal(1),
    workerId: z.uuid(),
    containedAt: z.number().int().positive().safe(),
    outcome: z.enum(["returned", "partial", "failed"]),
    publication: z.enum(["not_started", "committed", "unknown"]),
    result: dataExecutionResultSchema.optional(),
  })
  .refine((value) => (value.outcome !== "failed") === (value.result !== undefined));
const runnerJournalSchema = z.strictObject({
  version: z.literal(1),
  execution: executionRefSchema,
  completed: z.number().int().nonnegative().safe(),
  completedDigest: z.string().regex(/^[a-f0-9]{64}$/),
  attempts: z.array(transitousRunnerRequestSchema).max(32),
});
const rowSchema = z.object({
  id: z.uuid(),
  operation_key: z.string(),
  execution_fingerprint: z.string(),
  admitted_at: z.unknown().transform((value) => retainedDataDatabaseTimestamp(value).getTime()),
  deadline_at: z.unknown().transform((value) => retainedDataDatabaseTimestamp(value).getTime()),
  kind: z.string(),
  status: z.string(),
  execution_state: z.unknown(),
  execution_input: z.unknown(),
  execution_progress: executionProgressSchema.nullable(),
  finished_at: z
    .unknown()
    .transform((value) => (value === null ? null : retainedDataDatabaseTimestamp(value))),
  ownership_version: z.number().int(),
  execution_ref: z.object({ execution: executionRefSchema }),
  execution_completion: workerSchema.nullable(),
});
const mutableSchema = z.strictObject({
  cancellationRequestedAt: z.string().nullable(),
  progress: z.number().nullable(),
  diagnostics: z.unknown(),
  publication: z.enum(["not_started", "committed", "unknown"]),
  result: z.unknown().optional(),
});
export const dataTerminalReceiptDigest = (status: DataExecutionStatus) =>
  controlDigest({ version: 1, status: dataExecutionStatusSchema.parse(status) });
function statusOf(raw: unknown) {
  const row = rowSchema.parse(raw),
    state = mutableSchema.parse(row.execution_state);
  const status = dataExecutionStatusSchema.parse({
    id: row.id,
    operationKey: row.operation_key,
    fingerprint: row.execution_fingerprint,
    admittedAt: row.admitted_at,
    deadlineAt: row.deadline_at,
    kind: row.kind,
    status: row.status,
    ...state,
  });
  const { execution } = row.execution_ref;
  if (
    execution.executionId !== status.id ||
    execution.operationKey !== status.operationKey ||
    execution.fingerprint !== status.fingerprint ||
    execution.deadlineAt !== status.deadlineAt ||
    execution.executor !== "data-manager"
  )
    throw Error("Data journal identity conflict");
  return { row, status, execution };
}
/** Whether an execution holds a lease of its own in the shared store. A
 * hardlink application sent with a lease id runs under its sender's lease, and
 * only live traffic runs without one. */
export function dataExecutionHoldsLease(input: { kind: string; leaseId?: unknown }): boolean {
  return (
    input.kind !== "traffic-live" &&
    !(input.kind === "generation-link" && typeof input.leaseId === "string")
  );
}
export function createDataExecutionControlJournal(
  installation: ControlInstallation,
  database: DataJobRowsDatabase,
) {
  const local = installationState(installation);
  if (installation.role !== "data-manager" || local.fixedChildId)
    throw Error("Fixed data-manager journal required");
  // Each execution's row lives on its job row.
  local.rows = dataJobExecutionRows(database);
  async function load(execution: ExecutionRef) {
    const rows = await database.unsafe("SELECT * FROM data_manager.job WHERE operation_key=$1", [
      execution.operationKey,
    ]);
    if (rows.length !== 1) throw Error("Original data journal row required");
    const value = statusOf(rows[0]);
    if (controlDigest(value.execution) !== controlDigest(execution))
      throw Error("Original data journal execution changed");
    return value;
  }
  /** Records how the worker ended, once. */
  async function recordCompletion(execution: ExecutionRef, completion: unknown) {
    const written = await database.unsafe(
      "UPDATE data_manager.job SET execution_completion=$2::text::jsonb WHERE operation_key=$1 AND execution_completion IS NULL RETURNING id",
      [execution.operationKey, canonicalJson(workerSchema.parse(completion))],
    );
    if (written.length !== 1) throw Error("Original worker completion exists");
  }
  /** The terminal the execution committed, as its settlement records it. */
  async function settledTerminal(s: ExecutionHandle) {
    const receipt = (await executionSettled(s)) ? await executionReceipt(s) : undefined;
    return receipt?.kind === "data-execution" ? receipt : undefined;
  }
  /** The scripts an execution started on the transit runner whose end is not recorded yet. */
  function pendingRunnerAttempts(state: ExecutionHandle) {
    if (state.installation !== local) throw Error("Foreign data worker");
    try {
      const saved = runnerJournalSchema.parse(
        readPrivateRecord(
          local,
          "observations",
          `runners-${state.execution.operationKey}.json`,
          65536,
        ),
      );
      if (controlDigest(saved.execution) !== controlDigest(state.execution))
        throw Error("Original runner owner changed");
      return saved.attempts;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
  }
  return {
    installation,
    dataRoot: local.dataRoot,
    hostHoldsTarget: local.leases.hostHoldsTarget,
    /** The execution row columns a new job row is inserted with. */
    newExecutionRow(input: ControlAdmissionInput) {
      return dataJobRowColumns(newControlExecutionRow(installation, input));
    },
    pendingRunnerAttempts,
    retainRunnerAttempt(state: ExecutionHandle, request: unknown): void {
      const body = transitousRunnerRequestSchema.parse(request);
      if (
        state.installation !== local ||
        !["transit-sync", "catalog.validate"].includes(state.kind)
      )
        throw Error("Original transit worker required");
      const name = `runners-${state.execution.operationKey}.json`;
      let saved: z.infer<typeof runnerJournalSchema> = {
        version: 1,
        execution: state.execution,
        completed: 0,
        completedDigest: controlDigest([]),
        attempts: [],
      };
      try {
        saved = runnerJournalSchema.parse(readPrivateRecord(local, "observations", name, 65536));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (
        controlDigest(saved.execution) !== controlDigest(state.execution) ||
        saved.attempts.some((attempt) => attempt.capability === body.capability) ||
        saved.attempts.length >= 32
      )
        throw Error("Runner attempt replay/capacity conflict");
      const next = { ...saved, attempts: [...saved.attempts, body] };
      writePrivateRecord(local, "observations", name, next, false);
    },
    completeRunnerAttempt(state: ExecutionHandle, request: unknown, result: unknown): void {
      const body = transitousRunnerRequestSchema.parse(request),
        terminal = transitousRunnerResultSchema.parse(result);
      const name = `runners-${state.execution.operationKey}.json`,
        saved = runnerJournalSchema.parse(readPrivateRecord(local, "observations", name, 65536)),
        attempt = saved.attempts.find((attempt) => attempt.capability === body.capability);
      if (
        controlDigest(saved.execution) !== controlDigest(state.execution) ||
        !attempt ||
        canonicalJson(attempt) !== canonicalJson(body)
      )
        throw Error("Original runner attempt required");
      writePrivateRecord(
        local,
        "observations",
        name,
        {
          ...saved,
          completed: saved.completed + 1,
          completedDigest: controlDigest({
            previous: saved.completedDigest,
            attempt: controlDigest(body),
            result: terminal,
          }),
          attempts: saved.attempts.filter((entry) => entry.capability !== body.capability),
        },
        false,
      );
    },
    async begin(authority: ExecutionHandle) {
      const value = await load(authority.execution);
      if (value.status.status !== "queued" || value.status.cancellationRequestedAt)
        throw Error("Only a newly admitted data worker may begin");
      await beginControlEffect(authority);
    },
    /** The actual dispatcher promise must contain and await all of its process,
     * transfer, transaction and remote-child continuations before settling. */
    async contain(
      authority: ExecutionHandle,
      worker: Promise<DataExecutionResult>,
      lease?: TargetLeaseAuthority,
    ) {
      const state = authority;
      if (state.installation !== local) throw Error("Foreign data worker");
      let result: DataExecutionResult | undefined,
        error: unknown,
        partial = false;
      try {
        result = await worker;
      } catch (value) {
        if (value instanceof DataExecutionPartialResult) {
          result = value.result;
          partial = true;
        } else error = value;
      }
      if (result !== undefined) {
        try {
          result = dataExecutionResultSchema.parse(result);
          if (result.kind !== state.kind) throw Error("Worker result kind changed");
        } catch (value) {
          result = undefined;
          error = value;
        }
      }
      let remotePending = false;
      try {
        const remote = runnerJournalSchema.parse(
          readPrivateRecord(
            local,
            "observations",
            `runners-${state.execution.operationKey}.json`,
            65536,
          ),
        );
        remotePending = remote.attempts.length > 0;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const value = await load(authority.execution),
        workerId = randomUUID();
      const publication = remotePending
        ? "unknown"
        : result
          ? "committed"
          : value.status.publication;
      if (remotePending) {
        result = undefined;
        error = Error("Remote runner containment remains unknown");
      }
      const proof = workerSchema.parse({
        version: 1,
        workerId,
        containedAt: Date.now(),
        outcome: result ? (partial ? "partial" : "returned") : "failed",
        publication,
        ...(result ? { result } : {}),
      });
      // Only the live producer, after awaiting the actual dispatcher promise,
      // creates this immutable completion. Recovery only reads it back.
      await recordCompletion(state.execution, proof);
      const completion = Object.freeze({ [completionBrand]: true as const });
      completions.set(completion, {
        authority,
        workerId: proof.workerId,
        publication,
        partial,
        result,
        error,
        ...(lease ? { lease } : {}),
      });
      return { completion, result, error, partial, publication };
    },
    /** The terminal a settlement recorded, whether or not the job row committed it. */
    async preparedTerminal(execution: ExecutionRef) {
      const authority = await restoreAdmittedControlExecution(installation, execution);
      return (await settledTerminal(authority))?.status ?? null;
    },
    /** The completion a worker recorded, or null when it recorded none. */
    async restoreCompletion(execution: ExecutionRef) {
      const value = await load(execution),
        authority = await restoreAdmittedControlExecution(installation, execution),
        proof = value.row.execution_completion;
      if (!proof) return null;
      const publication =
        (await settledTerminal(authority))?.status.publication ?? proof.publication;
      if (
        proof.containedAt < value.status.admittedAt ||
        (proof.result && proof.result.kind !== value.status.kind)
      )
        throw Error("Original contained worker identity changed");
      const lease = dataExecutionHoldsLease(
          dataExecutionInputSchema.parse(value.row.execution_input),
        )
          ? restoreArtifactTargetLeaseForSettlement(authority)
          : undefined,
        error = proof.outcome === "failed" ? Error("Original contained worker failed") : undefined;
      const completion = Object.freeze({ [completionBrand]: true as const });
      completions.set(completion, {
        authority,
        workerId: proof.workerId,
        partial: proof.outcome === "partial",
        publication,
        result: proof.result,
        error,
        lease,
      });
      return {
        completion,
        authority,
        lease,
        result: proof.result,
        error,
        publication,
        partial: proof.outcome === "partial",
      };
    },
    /** Records the end of a worker whose process is gone, or resolves the
     * publication its own completion left unknown. The caller has settled all
     * work that can outlive the worker; `publication` says whether the worker
     * may have changed data. */
    async containAbandoned(execution: ExecutionRef, publication: "not_started" | "committed") {
      const value = await load(execution),
        authority = await restoreAdmittedControlExecution(installation, execution),
        recorded = value.row.execution_completion;
      if (pendingRunnerAttempts(authority).length > 0)
        throw Error("A transit script of this worker has not ended");
      if (recorded && recorded.publication !== "unknown")
        throw Error("Original worker completion exists");
      const proof =
        recorded ??
        workerSchema.parse({
          version: 1,
          workerId: randomUUID(),
          containedAt: Date.now(),
          outcome: "failed",
          publication,
        });
      if (!recorded) await recordCompletion(execution, proof);
      const lease = dataExecutionHoldsLease(
          dataExecutionInputSchema.parse(value.row.execution_input),
        )
          ? restoreArtifactTargetLeaseForSettlement(authority)
          : undefined,
        completion = Object.freeze({ [completionBrand]: true as const });
      completions.set(completion, {
        authority,
        workerId: proof.workerId,
        publication,
        error: Error("Data worker ended with its process"),
        lease,
      });
      return { completion, lease };
    },
    async prepareTerminal(
      completion: ContainedDataExecution,
      status: DataExecutionStatus,
      terminalAt: number,
    ) {
      const owned = completions.get(completion);
      if (!owned) throw Error("Actual contained data worker required");
      const { authority } = owned,
        s = authority,
        value = await load(authority.execution),
        terminal = dataExecutionStatusSchema.parse(status);
      if (
        owned.publication === "unknown" ||
        terminal.publication !== owned.publication ||
        !isDataExecutionTerminal(terminal) ||
        terminal.id !== value.status.id ||
        terminal.operationKey !== value.status.operationKey ||
        terminal.fingerprint !== value.status.fingerprint ||
        terminal.admittedAt !== value.status.admittedAt ||
        terminal.deadlineAt !== value.status.deadlineAt ||
        terminal.kind !== value.status.kind ||
        !Number.isSafeInteger(terminalAt) ||
        terminalAt < terminal.admittedAt
      )
        throw Error("Invalid original data terminal tuple");
      if (
        terminal.result !== undefined &&
        canonicalJson(terminal.result) !== canonicalJson(owned.result)
      )
        throw Error("Terminal result differs from actual dispatcher result");
      if (
        owned.result &&
        terminal.status !==
          dataExecutionTerminalStatus(owned.result, {
            partial: owned.partial === true,
            cancelled: false,
          })
      )
        throw Error("Terminal status differs from actual dispatcher outcome");
      if (terminal.status === "succeeded" && owned.error !== undefined)
        throw Error("Failed dispatcher cannot succeed");
      const digest = dataTerminalReceiptDigest(terminal);
      // The settlement records the terminal before the job row commits it; a
      // repeat after a crash in between commits the same terminal at its first time.
      const prior = await settledTerminal(s);
      if (
        prior &&
        (dataTerminalReceiptDigest(prior.status) !== digest || prior.workerId !== owned.workerId)
      )
        throw Error("Original data terminal tuple is immutable");
      const original = prior?.terminalAt ?? terminalAt;
      await settleExecution(s, {
        outcome: terminal.publication === "committed" ? "committed" : "contained",
        publication: terminal.publication,
        receipt: {
          kind: "data-execution",
          status: terminal,
          workerId: owned.workerId,
          terminalAt: original,
        },
      });
      return original;
    },
    /** Checks that the job row committed the terminal its settlement records,
     * at its time, before the execution's own lease is released. */
    async verifyContainedTerminal(execution: ExecutionRef) {
      const value = await load(execution),
        terminal = await settledTerminal(
          await restoreAdmittedControlExecution(installation, execution),
        );
      if (
        !terminal ||
        !isDataExecutionTerminal(value.status) ||
        value.row.finished_at?.getTime() !== terminal.terminalAt ||
        dataTerminalReceiptDigest(value.status) !== dataTerminalReceiptDigest(terminal.status)
      )
        throw Error("Data journal terminal containment is not proved");
    },
  };
}
export type DataExecutionControlJournal = ReturnType<typeof createDataExecutionControlJournal>;
