import { setTimeout as settleDelay } from "node:timers/promises";
import {
  type ArtifactTargetLease,
  acquireArtifactTargetLease,
  artifactTargetLeaseHeld,
  assertArtifactTargetLeaseForward,
  assertControlExecutionForward,
  ControlExecutionFencedError,
  type ControlInstallation,
  cancelArtifactTargetLease,
  cancelControlExecution,
  closeArtifactTargetLeaseHandle,
  dataExecutionHoldsLease,
  type ExecutionHandle,
  executionEffectStarted,
  releaseArtifactTargetLease,
  restoreAdmittedControlExecution,
  restoreArtifactTargetLeaseForSettlement,
  retainAdmittedControlExecution,
  settleArtifactTargetLeaseChild,
  TargetBusyError,
  verifyControlEffectSettlement,
} from "@openmapx/core/build-artifacts";
import {
  type DataExecutionIdentity,
  type DataExecutionInput,
  type DataExecutionResult,
  type DataExecutionStatus,
  dataExecutionResultSchema,
  dataExecutionTerminalStatus,
  isDataExecutionTerminal,
  LOCAL_DATA_EXECUTION_KINDS,
} from "@openmapx/core/data-manager-contracts";
import type { ExecutionRef, VerifiedParentExecution } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type postgres from "postgres";
import { jobChildLogger } from "../../logger.js";
import { trafficRequestState } from "../traffic/maintenance.js";
import { settleInterruptedTransit } from "../transitous/interrupted.js";
import { ScheduledJobDeferred } from "./admission.js";
import { dataExecutionDiagnostic } from "./diagnostics.js";
import {
  type DataExecutionAdmissionOptions,
  type DataExecutionPatch,
  type DataExecutionRecord,
  type DataExecutionStore,
  dataControlAdmission,
  dataExecutionTargetIds,
} from "./store.js";
import { type CancellableSql, withDataExecutionScope } from "./worker-scope.js";
export type DataExecutionProgressPatch = Partial<
  Pick<DataExecutionStatus, "progress" | "diagnostics" | "publication">
>;
export class DataExecutionOwnershipLost extends Error {}
export class DataExecutionRuntimeUnavailable extends Error {
  readonly statusCode = 503;
}
export interface DataExecutionContext {
  readonly execution: ExecutionRef;
  readonly executionVersion: number;
  readonly signal: AbortSignal;
  /** The worker's database handle: cancelling the execution cancels its queries. */
  readonly sql: postgres.Sql;
  /** The execution's own lease in the shared store. A hardlink application
   * sent with a lease id runs under its sender's lease, and live traffic
   * under none. */
  readonly targetAuthority?: ArtifactTargetLease;
  readonly authority: ExecutionHandle;
  readonly installation: ControlInstallation;
  readonly store: DataExecutionStore;
  readonly dataRoot: string;
  record(): Promise<DataExecutionRecord>;
  checkpoint(patch: DataExecutionProgressPatch): Promise<void>;
  write<T>(
    run: (record: DataExecutionRecord) => Promise<{ record: DataExecutionRecord; value: T }>,
  ): Promise<T>;
  assertForward(): Promise<void>;
}
export interface DataExecutionRuntime {
  admit(
    input: DataExecutionInput,
    options: {
      operationKey: string;
      requestedDeadlineAt?: number;
      parent?: VerifiedParentExecution;
      id?: string;
      principal?: ExecutionRef["principal"];
      linkSender?: DataExecutionAdmissionOptions["linkSender"];
      trigger: DataExecutionAdmissionOptions["trigger"];
      triggeredByUserId?: string;
      idempotencyKey?: string;
      /** Checks the normalized identity against what the caller named. */
      adopt?: (execution: ExecutionRef) => Promise<undefined>;
      /** The in-process work of a local kind, run instead of the dispatcher. */
      work?: (context: DataExecutionContext) => Promise<DataExecutionResult>;
      /** Told why the execution ended before its work began: its lease was refused. */
      refused?: (error: unknown) => void;
    },
  ): Promise<DataExecutionStatus>;
  /** Resolves once this process has nothing more to do for the execution. */
  settled(id: string): Promise<void>;
  inspect(id: string): Promise<DataExecutionStatus | null>;
  lookup(key: string): Promise<DataExecutionStatus | null>;
  lookupByIdempotencyKey?(key: string): Promise<DataExecutionRecord | null>;
  requestCancel(identity: DataExecutionIdentity): Promise<DataExecutionStatus>;
  /** Claims the jobs of the database, finds the executions an earlier process
   * left and settles them in the background. Must succeed before this process
   * admits any. */
  reconcile(): Promise<void>;
  close(): Promise<void>;
}
/** How long an earlier process has to end after it lost its claim, for example
 * because PostgreSQL restarted, before this one settles its jobs. */
const HANDOVER_MS = 10_000;
/** Why a job failed whose worker is gone, as its last message. */
const WORKER_GONE = "Data Manager stopped or restarted before this job finished.";
const WAITING_FOR_VALHALLA = "Waiting for valhalla to finish the traffic maintenance of this job";
/** The request a job left for Valhalla has not ended. */
class ValhallaPending extends Error {
  constructor() {
    super(WAITING_FOR_VALHALLA);
  }
}
/** Settles the execution's own lease after its terminal record, checks the
 * terminal while the lease still shows how its children settled, then releases
 * the lease. An execution without a lease of its own only checks its terminal:
 * its sender settles the lease it ran under from the answer it got. */
/**
 * Releases a finished job's own lease, if it still holds one, and records on
 * its row that it holds nothing any more. A lease already gone from the store
 * was released before a crash that kept the record from being written.
 */
async function releaseOwnLease(
  journal: {
    installation: ControlInstallation;
    verifyContainedTerminal(e: ExecutionRef): Promise<void>;
  },
  store: DataExecutionStore,
  execution: ExecutionRef,
  lease: ArtifactTargetLease | undefined,
) {
  const held = lease && (await artifactTargetLeaseHeld(lease)) ? lease : undefined;
  if (held)
    await settleArtifactTargetLeaseChild(
      held,
      await verifyControlEffectSettlement(journal.installation, execution),
    );
  await journal.verifyContainedTerminal(execution);
  if (held) await releaseArtifactTargetLease(held);
  await store.recordReleased(execution.executionId);
}
export function createDataExecutionRuntime(deps: {
  store: DataExecutionStore;
  dispatch(input: DataExecutionInput, context: DataExecutionContext): Promise<DataExecutionResult>;
  now?: () => number;
  /** Opens a worker's database handle; its queries are cancelled when the signal aborts. */
  openSql?: (signal: AbortSignal, executionId: string) => CancellableSql;
  /** Ends the database sessions that outlived an execution's worker. */
  endSessions?: (executionId: string) => Promise<void>;
  /** Throws while another process may run the jobs of this database. */
  claim?: () => Promise<void>;
}): DataExecutionRuntime {
  const { store } = deps,
    journal = store.controlJournal,
    now = deps.now ?? Date.now;
  type LiveEntry = {
    record: DataExecutionRecord;
    context: DataExecutionContext;
    controller: AbortController;
    task: Promise<void>;
    tail: Promise<unknown>;
  };
  const active = new Map<string, LiveEntry>();
  const recovering = new Map<string, Promise<void>>();
  const starting = new Set<string>();
  let closed = false,
    claimed = deps.claim === undefined;
  const closing = new AbortController();
  function requireJournal() {
    if (!journal)
      throw Object.assign(
        new DataExecutionRuntimeUnavailable("Durable control prerequisites are unavailable"),
        { code: "DATA_RECEIVER_UNAVAILABLE" },
      );
    return journal;
  }
  async function observationContext(record: DataExecutionRecord): Promise<DataExecutionContext> {
    const owner = requireJournal(),
      authority = await restoreAdmittedControlExecution(owner.installation, record.execution),
      lease = dataExecutionHoldsLease(record.input)
        ? restoreArtifactTargetLeaseForSettlement(authority)
        : undefined;
    let tail: Promise<unknown> = Promise.resolve(),
      version = record.version;
    const context: DataExecutionContext = {
      execution: record.execution,
      get executionVersion() {
        return version;
      },
      signal: AbortSignal.abort(
        new DOMException("Recovery permits cancellation/observation only", "AbortError"),
      ),
      get sql(): never {
        throw new DataExecutionOwnershipLost("Recovery permits observation/settlement only");
      },
      targetAuthority: lease,
      authority,
      installation: owner.installation,
      store,
      dataRoot: owner.dataRoot,
      async record() {
        const value = await store.inspect(record.status.id);
        if (!value) throw new DataExecutionOwnershipLost("Original execution disappeared");
        return value;
      },
      async write(run) {
        const work = tail.then(async () => {
          const current = await context.record(),
            saved = await run(current);
          version = saved.record.version;
          return saved.value;
        });
        tail = work.catch(() => {});
        return work;
      },
      async checkpoint(patch) {
        await context.write(async (current) => {
          const saved = await store.checkpoint(current.status.id, current.version, patch);
          if (!saved) throw new DataExecutionOwnershipLost("Recovery CAS lost");
          return { record: saved, value: undefined };
        });
      },
      async assertForward() {
        throw new DataExecutionOwnershipLost("Recovery permits observation/settlement only");
      },
    };
    return context;
  }
  /** Refuses to settle a job on services a host command holds, which it can
   * only take after `openmapx control clear` dropped the lease of the job. */
  async function assertTargetsFree(context: DataExecutionContext, input: DataExecutionInput) {
    const { targetAuthority: lease } = context,
      targets = dataExecutionTargetIds(input);
    if (
      lease &&
      !(await artifactTargetLeaseHeld(lease)) &&
      requireJournal().hostHoldsTarget?.(targets)
    )
      throw Error(
        `Waiting for a host command that holds one of ${targets.join(", ")}, because the lease of this job was cleared. Run \`openmapx control status\` on the host to see the command`,
      );
  }
  /**
   * Ends an execution that has no worker: its process died, or this process
   * could not record how it ended. Whatever can outlive a worker is settled
   * first: the statements of its database sessions, the request a traffic job
   * left for Valhalla and what a transit job left on MOTIS and the runner.
   * Throws while the end of that work is not confirmed.
   */
  async function settleWithoutWorker(record: DataExecutionRecord, reason: string): Promise<void> {
    const owner = requireJournal(),
      context = await observationContext(record);
    let lease: ArtifactTargetLease | undefined;
    try {
      if (isDataExecutionTerminal((await context.record()).status)) {
        await releaseOwnLease(owner, store, record.execution, context.targetAuthority);
        return;
      }
      await deps.endSessions?.(record.status.id);
      const ended = await owner.restoreCompletion(record.execution);
      lease = ended?.lease;
      let completion = ended?.completion,
        publication = ended?.publication ?? "unknown";
      // A worker that recorded its publication had waited for all of its work.
      if (!completion || publication === "unknown") {
        // A job whose start was never recorded did nothing. One that had begun
        // may have changed data, whatever it recorded before it died.
        const begun = await executionEffectStarted(context.authority);
        if (begun) {
          await assertTargetsFree(context, record.input);
          await settleInterruptedTransit(context, record.input);
          if (
            (record.input.kind === "traffic-maintenance" ||
              record.input.kind === "traffic-predicted") &&
            (await trafficRequestState(context)) === "pending"
          )
            throw new ValhallaPending();
        }
        const { diagnostics } = (await context.record()).status;
        if (!ended)
          await context.checkpoint({
            diagnostics: {
              ...diagnostics,
              tail: [
                ...diagnostics.tail.filter((entry) => entry.message !== reason).slice(-1),
                { stream: "stderr", message: reason },
              ],
            },
          });
        publication = begun ? "committed" : "not_started";
        ({ completion, lease } = await owner.containAbandoned(record.execution, publication));
      }
      const current = await context.record();
      const saved = await store.finalize(
        current.status.id,
        current.version,
        {
          status: dataExecutionTerminalStatus(ended?.result, {
            partial: ended?.partial === true,
            cancelled: current.status.cancellationRequestedAt !== null,
          }),
          publication,
          ...(ended?.result ? { result: ended.result, progress: 1 } : {}),
        },
        completion,
      );
      if (!saved) throw new DataExecutionOwnershipLost("Recovery terminal CAS lost");
      await releaseOwnLease(owner, store, record.execution, lease);
    } finally {
      if (lease) closeArtifactTargetLeaseHandle(lease);
      if (context.targetAuthority) closeArtifactTargetLeaseHandle(context.targetAuthority);
    }
  }
  /** Settles an execution without a worker, trying again until it succeeds.
   * Resolves after the first attempt. While one fails, the row is interrupted, so
   * that operators see that it blocks new jobs. An unknown outcome also refuses
   * live traffic. That has to go on while Valhalla works on the job's request, and
   * a job with such a request is one that may have changed data. */
  async function recover(
    record: DataExecutionRecord,
    reason = WORKER_GONE,
    pause = 0,
  ): Promise<void> {
    const { id } = record.status;
    if (closed || active.has(id) || starting.has(id) || recovering.has(id)) return;
    let reported: string | undefined;
    const attempt = async () => {
      try {
        await settleWithoutWorker(record, reason);
        return true;
      } catch (error) {
        const { message } = dataExecutionDiagnostic(
          error instanceof Error ? error.message : "Recovery evidence unavailable",
        );
        if (message !== reported)
          jobChildLogger({ job: "data-execution-recovery", jobId: id }).warn(
            { reason: message },
            "Data job cannot be settled yet; trying again about every 10 seconds",
          );
        reported = message;
        try {
          const latest = await store.inspect(id);
          if (latest && !isDataExecutionTerminal(latest.status))
            await store.checkpoint(id, latest.version, {
              status: latest.status.cancellationRequestedAt ? "cancel_pending" : "interrupted",
              publication: error instanceof ValhallaPending ? "committed" : "unknown",
            });
        } catch {}
        return false;
      }
    };
    const first = pause
      ? settleDelay(pause, undefined, { signal: closing.signal }).then(attempt)
      : attempt();
    recovering.set(
      id,
      (async () => {
        let settled = await first;
        while (!settled) {
          await settleDelay(10_000, undefined, { signal: closing.signal });
          settled = await attempt();
        }
      })()
        .catch(() => {})
        .finally(() => recovering.delete(id)),
    );
    // Rejects only if this process closes during the pause.
    await first.catch(() => {});
  }
  async function start(
    record: DataExecutionRecord,
    adopt?: (execution: ExecutionRef) => Promise<undefined>,
    parent?: VerifiedParentExecution,
    work?: (context: DataExecutionContext) => Promise<DataExecutionResult>,
    refused?: (error: unknown) => void,
  ) {
    const owner = requireJournal(),
      leased = dataExecutionHoldsLease(record.input),
      targets = dataExecutionTargetIds(record.input);
    if (LOCAL_DATA_EXECUTION_KINDS.includes(record.input.kind as never) !== (work !== undefined))
      throw Error("In-process work runs only as a local data execution");
    await adopt?.(record.execution);
    const authority = await retainAdmittedControlExecution(
      owner.installation,
      dataControlAdmission({
        execution: record.execution,
        input: record.input,
        admittedAt: record.status.admittedAt,
        requestedDeadlineAt: record.requestedDeadlineAt,
        parent,
      }),
    );
    // A hardlink application sent with a lease id runs under its sender's
    // lease, and live traffic under none. Other executions claim their
    // targets first: a held target, or a lease store whose lock stays busy,
    // ends the execution as failed before any effect, with its publication
    // unchanged and no start recorded.
    let lease: ArtifactTargetLease | undefined;
    let refusal: unknown;
    if (leased)
      try {
        lease = await acquireArtifactTargetLease({ serviceIds: targets, owner: authority });
      } catch (error) {
        if (!(error instanceof TargetBusyError || error instanceof services.LockBusyError))
          throw error;
        refusal = error;
      }
    if (!refusal) await owner.begin(authority);
    const controller = new AbortController();
    let entry: LiveEntry, database: CancellableSql | undefined;
    const context: DataExecutionContext = {
      execution: record.execution,
      get executionVersion() {
        return entry.record.version;
      },
      signal: controller.signal,
      get sql() {
        if (!deps.openSql) throw Error("Worker database handle unavailable");
        database ??= deps.openSql(controller.signal, record.status.id);
        return database.sql;
      },
      targetAuthority: lease,
      authority,
      installation: owner.installation,
      store,
      dataRoot: owner.dataRoot,
      async record() {
        const latest = await store.inspect(record.status.id);
        if (!latest) throw new DataExecutionOwnershipLost("Original execution disappeared");
        return latest;
      },
      async write(run) {
        const work = entry.tail.then(async () => {
          const result = await run(entry.record);
          entry.record = result.record;
          return result.value;
        });
        entry.tail = work.catch(() => {});
        return work;
      },
      async checkpoint(patch) {
        await context.write(async (current) => {
          const saved = await store.checkpoint(current.status.id, current.version, patch);
          if (!saved) throw new DataExecutionOwnershipLost("Data execution CAS lost");
          return { record: saved, value: undefined };
        });
      },
      async assertForward() {
        controller.signal.throwIfAborted();
        await assertControlExecutionForward(authority);
        if (lease) await assertArtifactTargetLeaseForward(lease);
      },
    };
    entry = { record, controller, context, task: Promise.resolve(), tail: Promise.resolve() };
    active.set(record.status.id, entry);
    const timer = setTimeout(
      () => {
        void cancel({
          id: record.status.id,
          operationKey: record.status.operationKey,
          fingerprint: record.status.fingerprint,
        }).catch(() => {});
      },
      Math.max(0, record.status.deadlineAt - now()),
    );
    timer.unref();
    let checking = false;
    const ancestry = setInterval(() => {
      if (controller.signal.aborted || checking) return;
      checking = true;
      assertControlExecutionForward(authority)
        .catch((error: unknown) => {
          if (error instanceof ControlExecutionFencedError || now() >= record.status.deadlineAt)
            void cancel({
              id: record.status.id,
              operationKey: record.status.operationKey,
              fingerprint: record.status.fingerprint,
            }).catch(() => {});
        })
        .finally(() => {
          checking = false;
        });
    }, 250);
    ancestry.unref();
    entry.task = (async () => {
      let unsettled: string | undefined = "The outcome of this job is unknown.";
      try {
        await context.checkpoint({});
        await context.write(async (current) => {
          const saved = await store.checkpoint(current.status.id, current.version, {
            status: "running",
          });
          if (!saved) throw new DataExecutionOwnershipLost("Data start CAS lost");
          return { record: saved, value: undefined };
        });
        const contained = await owner.contain(
          authority,
          Promise.resolve()
            .then(async () => {
              if (refusal) {
                refused?.(refusal);
                throw refusal;
              }
              await context.assertForward();
              return withDataExecutionScope(context, () =>
                work ? work(context) : deps.dispatch(record.input, context),
              );
            })
            .then(
              async (result) => {
                await settleChildren();
                return result;
              },
              async (error) => {
                const diagnostic = dataExecutionDiagnostic(
                  error instanceof Error ? error.message : "Data worker failed",
                );
                try {
                  await context.checkpoint({
                    diagnostics: {
                      tail: [{ stream: "stderr", message: diagnostic.message }],
                      truncated: diagnostic.truncated,
                    },
                  });
                } finally {
                  // Also when the message cannot be stored: the end recorded
                  // next must not precede the end of the job's request.
                  await settleChildren();
                }
                throw error;
              },
            ),
          lease,
        );
        async function settleChildren() {
          if (
            record.input.kind === "traffic-maintenance" ||
            record.input.kind === "traffic-predicted"
          ) {
            for (let reported = false; ; ) {
              const state = await trafficRequestState(context).catch(() => "pending");
              if (state === "absent") return;
              if (state !== "pending") {
                // Publication records the submitted request even if cancellation
                // interrupted the local waiter. Recovery uses the same rule.
                await context.checkpoint({ publication: "committed" });
                return;
              }
              if (!reported)
                jobChildLogger({ job: "data-execution", jobId: record.status.id }).warn(
                  WAITING_FOR_VALHALLA,
                );
              reported = true;
              await settleDelay(1000);
            }
          }
        }
        // No statement of the worker outlives it: its connections close
        // before the terminal is written and the lease is released.
        await database?.close();
        await context.write(async (current) => {
          const result =
            contained.result === undefined
              ? undefined
              : dataExecutionResultSchema.parse(contained.result);
          if (result && result.kind !== record.input.kind)
            throw Error("Dispatcher result kind mismatch");
          const status = dataExecutionTerminalStatus(result, {
            partial: contained.partial === true,
            cancelled: current.status.cancellationRequestedAt !== null,
          });
          const patch: DataExecutionPatch = {
            status,
            publication: contained.publication,
            ...(result ? { result } : {}),
            progress: result ? 1 : current.status.progress,
          };
          if (patch.publication === "unknown") return { record: current, value: undefined };
          const saved = await store.finalize(
            current.status.id,
            current.version,
            patch,
            contained.completion,
          );
          if (!saved) throw new DataExecutionOwnershipLost("Data terminal CAS lost");
          return { record: saved, value: undefined };
        });
        if (isDataExecutionTerminal(entry.record.status)) {
          if (!refusal) await releaseOwnLease(owner, store, record.execution, lease);
          unsettled = undefined;
        }
      } catch (error) {
        // An I/O/CAS/containment gap is not a terminal receipt or permission to
        // release. Keep original identities and reconcile by observation only.
        unsettled = dataExecutionDiagnostic(
          error instanceof Error ? error.message : "Unknown containment failure",
        ).message;
        jobChildLogger({ job: "data-execution", jobId: record.status.id }).error(
          {
            reason: unsettled,
            trace: dataExecutionDiagnostic(
              error instanceof Error
                ? (error.stack ?? error.message)
                : "Unknown containment failure",
            ).message,
          },
          "Data execution requires original receipt reconciliation",
        );
      } finally {
        clearTimeout(timer);
        clearInterval(ancestry);
        if (lease) closeArtifactTargetLeaseHandle(lease);
        await database?.close().catch(() => {});
        active.delete(record.status.id);
        if (unsettled !== undefined) await recover(record, unsettled);
      }
    })();
  }
  async function cancel(identity: DataExecutionIdentity) {
    // The job may run in the process that has the claim, which learns nothing of this request.
    if (!claimed)
      throw Object.assign(
        new DataExecutionRuntimeUnavailable("This Data Manager does not run the data jobs"),
        { code: "DATA_RECEIVER_UNAVAILABLE" },
      );
    const entry = active.get(identity.id);
    const apply = async () => {
      const saved = await store.requestCancel(identity);
      if (!saved) {
        const e = new Error("Unknown data execution");
        Object.assign(e, { statusCode: 404 });
        throw e;
      }
      if (!entry) {
        if (!isDataExecutionTerminal(saved.status)) void recover(saved);
        return saved;
      }
      if (!isDataExecutionTerminal(saved.status)) {
        await cancelControlExecution(entry.context.authority);
        const own = entry.context.targetAuthority;
        if (own) {
          const until = now() + 15000;
          for (;;) {
            try {
              await cancelArtifactTargetLease(own);
              break;
            } catch (error) {
              if (now() >= until) throw error;
              await settleDelay(50);
            }
          }
        }
      }
      // Also when another process settled the execution: this worker lost it.
      entry.controller.abort(new DOMException("Execution cancellation requested", "AbortError"));
      return saved;
    };
    if (entry)
      return entry.context.write(async () => {
        const saved = await apply();
        return { record: saved, value: saved.status };
      });
    return (await apply()).status;
  }
  return {
    async admit(input, options) {
      if (closed)
        throw Object.assign(
          new DataExecutionRuntimeUnavailable("Data execution runtime is closed"),
          { code: "DATA_RECEIVER_UNAVAILABLE" },
        );
      const owner = requireJournal();
      // Avoid recording an unfinished job behind the host change that needs
      // the configuration fence. The worker still acquires its lease normally.
      if (
        options.trigger === "cron" &&
        dataExecutionHoldsLease(input) &&
        owner.hostHoldsTarget?.(dataExecutionTargetIds(input))
      )
        throw new ScheduledJobDeferred(input.kind);
      const { created, record } = await store.admit(input, options);
      if (created)
        try {
          starting.add(record.status.id);
          await start(record, options.adopt, options.parent, options.work, options.refused);
          starting.delete(record.status.id);
        } catch (cause) {
          starting.delete(record.status.id);
          await recover(
            record,
            dataExecutionDiagnostic(
              cause instanceof Error ? cause.message : "Data worker could not start",
            ).message,
          );
          throw new DataExecutionRuntimeUnavailable("Data admission requires ownership recovery", {
            cause,
          });
        }
      return record.status;
    },
    settled: async (id) => {
      await (active.get(id)?.task ?? recovering.get(id));
    },
    inspect: async (id) => (await store.inspect(id))?.status ?? null,
    lookup: async (key) => (await store.lookup(key))?.status ?? null,
    lookupByIdempotencyKey: async (key) => (await store.lookupByIdempotencyKey?.(key)) ?? null,
    requestCancel: cancel,
    async reconcile() {
      requireJournal();
      await deps.claim?.();
      claimed = true;
      // An unfinished row refuses other jobs by itself, and a held lease its
      // targets, so nobody has to wait for the settlement.
      for (const record of await store.listUnsettled())
        void recover(record, WORKER_GONE, deps.claim && HANDOVER_MS);
    },
    async close() {
      closed = true;
      closing.abort();
      await Promise.allSettled(
        [...active.values()].map((entry) =>
          cancel({
            id: entry.record.status.id,
            operationKey: entry.record.status.operationKey,
            fingerprint: entry.record.status.fingerprint,
          }),
        ),
      );
      await Promise.race([
        Promise.allSettled(
          [...active.values()].map((entry) => entry.task).concat([...recovering.values()]),
        ),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 30000);
          t.unref();
        }),
      ]);
    },
  };
}
