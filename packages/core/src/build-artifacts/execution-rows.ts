/** One durable row per execution: what was admitted, and how far it got. */

import { z } from "zod";
import { canonicalJson } from "../ops/canonical-json";
import { type ControlExecutionOrigin, controlOriginSchema } from "../ops/control-root-key";
import { retainedParentExecutionSchema } from "../ops/execution-identity";
import { type ExecutionRef, executionRefSchema } from "../ops/execution-ref";
import { leaseTargetsSchema } from "../ops/lease-records";
import { dataControlDelegationSchema } from "../services/data-manager/contracts/executions";
import { retainedDataDatabaseTimestamp } from "./data-database-time";
import {
  type AnchoredDirectory,
  acquireGuardDirectory,
  identity,
  RegularFileReplaced,
} from "./filesystem";
import {
  type ControlChildPhase,
  type ControlChildReservation,
  type ControlRecipient,
  childPhaseKinds,
  controlChildReservationSchema,
} from "./lease-store";

const recipientSchema = z.enum(["fixed-cli", "data-manager"]);
const phaseSchema = z.enum(
  Object.keys(childPhaseKinds) as [ControlChildPhase, ...ControlChildPhase[]],
);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export interface ControlPlannedChild {
  phase: ControlChildPhase;
  ordinal: number;
  kind: string;
  execution: ExecutionRef;
  serviceIds: readonly string[];
  recipient: Exclude<ControlRecipient, "release-helper">;
}

/*
 * Each row schema comes in two forms. What a writer adds is checked with the
 * strict admit form. A row is read and rewritten with the loose form, which
 * keeps the fields a later release added at every level; a closed value it does
 * not know (a phase, a recipient, a settlement's outcome or publication) still
 * fails the row. The row types name the fields this release knows; the
 * unknown ones travel along on the objects read.
 */
export const plannedChildAdmitSchema = z.strictObject({
  phase: phaseSchema,
  ordinal: z.number().int().min(0).max(63),
  kind: z.string().min(1).max(128),
  execution: executionRefSchema,
  serviceIds: leaseTargetsSchema,
  recipient: recipientSchema,
});
export const plannedChildSchema = plannedChildAdmitSchema.loose();

/** What a role admitted: fixed at admission and never rewritten. */
const executionAdmissionAdmitSchema = z.strictObject({
  execution: executionRefSchema,
  kind: z.string().min(1).max(128),
  operation: z.unknown(),
  admittedAt: z.number().int().nonnegative().safe(),
  requestedDeadlineAt: z.number().int().nonnegative().safe().optional(),
  parent: retainedParentExecutionSchema.optional(),
  /** The child row this execution runs as, under another holder's lease. */
  leaseChild: z.strictObject({ leaseId: z.uuid(), childKey: z.uuid() }).optional(),
  serviceIds: leaseTargetsSchema,
  plan: z.array(plannedChildAdmitSchema).max(64),
  reservations: z.array(controlChildReservationSchema).max(64),
  origin: controlOriginSchema,
});
export const executionAdmissionSchema = executionAdmissionAdmitSchema
  .extend({ plan: z.array(plannedChildSchema).max(64) })
  .loose();
export type ExecutionAdmission = Omit<
  z.infer<typeof executionAdmissionAdmitSchema>,
  "plan" | "reservations" | "origin" | "serviceIds"
> & {
  serviceIds: readonly string[];
  plan: readonly ControlPlannedChild[];
  reservations: readonly ControlChildReservation[];
  origin: ControlExecutionOrigin;
};

const boundChildAdmitSchema = z.strictObject({
  child: plannedChildAdmitSchema,
  boundAt: z.number().int().nonnegative().safe(),
  requestedDeadlineAt: z.number().int().nonnegative().safe(),
});
/** A reserved child: its exact identity once bound, and its grant once attempted. */
const childCellAdmitSchema = z.strictObject({
  ordinal: z.number().int().min(0).max(63),
  /** What the child acts on, recorded before it is bound; its grant carries it to the recipient. */
  evidence: z
    .record(z.string(), z.unknown())
    .refine((value) => JSON.stringify(value).length <= 16384, "Child evidence too large")
    .nullable(),
  binding: boundChildAdmitSchema.nullable(),
  /** Recorded before the child is sent: an attempted child is never sent again. */
  delegation: dataControlDelegationSchema.nullable(),
  /**
   * The owner's own record of a child it took up (data-manager's: when it
   * asked for a cancellation and how it last observed the child), in the
   * owner's terms. The kernel keeps it and never reads it.
   */
  owner: z
    .record(z.string(), z.unknown())
    .refine((value) => JSON.stringify(value).length <= 16384, "Child record too large")
    .nullable(),
});
export const childCellSchema = childCellAdmitSchema
  .extend({
    binding: boundChildAdmitSchema.extend({ child: plannedChildSchema }).loose().nullable(),
  })
  .loose();
export type ChildCell = z.infer<typeof childCellAdmitSchema>;

/** The owner's own terminal record of its effect; the receipt is checked by its kind. */
const executionSettlementAdmitSchema = z.strictObject({
  identity: executionRefSchema,
  outcome: z.enum(["contained", "committed", "failed_without_effect", "unknown"]),
  publication: z.enum(["not_started", "committed", "unknown"]),
  terminalReceiptDigest: digest,
  receipt: z
    .record(z.string(), z.unknown())
    .refine((value) => typeof value.kind === "string", "Receipt kind required"),
});
export const executionSettlementSchema = executionSettlementAdmitSchema.loose();
export type ExecutionSettlement = z.infer<typeof executionSettlementAdmitSchema>;

/** How far an execution got. Unknown is a settlement too, and never releases. */
const executionProgressAdmitSchema = z.strictObject({
  phase: z.enum(["held", "cancel_pending", "settled"]),
  /** Recorded before the first effect; absent means nothing ran. */
  effectStartedAt: z.number().int().nonnegative().safe().nullable(),
  settlement: executionSettlementAdmitSchema.nullable(),
  /** When the settlement was last recorded; the prune counts from it. */
  settledAt: z.number().int().nonnegative().safe().nullable(),
  children: z.array(childCellAdmitSchema).max(64),
});
export const executionProgressSchema = executionProgressAdmitSchema
  .extend({
    settlement: executionSettlementSchema.nullable(),
    children: z.array(childCellSchema).max(64),
  })
  .loose();
export type ExecutionProgress = z.infer<typeof executionProgressAdmitSchema>;

export interface ExecutionRow {
  admission: ExecutionAdmission;
  progress: ExecutionProgress;
}
export const executionRowAdmitSchema = z.strictObject({
  admission: executionAdmissionAdmitSchema,
  progress: executionProgressAdmitSchema,
});
export const executionRowSchema = z.looseObject({
  admission: executionAdmissionSchema,
  progress: executionProgressSchema,
});

/**
 * Execution rows in private files or Data Manager job records. */
export interface ExecutionRows {
  read(operationKey: string): Promise<ExecutionRow | undefined>;
  /** Records a new row; the same key with a different admission is a conflict. */
  admit(row: ExecutionRow): Promise<"admitted" | "retained">;
  update<T>(operationKey: string, change: (progress: ExecutionProgress) => T): Promise<T>;
  /** Up to `limit` keys the prune may consider; `complete` when none were left out. */
  keys(limit: number): Promise<{ keys: string[]; complete: boolean }>;
  remove(operationKeys: readonly string[]): Promise<void>;
  /**
   * Settles executions whose row is gone, once they finished before
   * `finishedBefore` and were admitted before `admittedBefore`. `release`
   * first removes what else those keys named and answers whether that is
   * complete; only then does the store drop or mark what it holds for them,
   * so a later pass no longer offers those keys.
   */
  removeRowless?(
    bounds: { finishedBefore: number; admittedBefore: number },
    release: (operationKeys: readonly string[]) => boolean,
  ): Promise<void>;
}
/** Whether two admissions are the same; anything else under one key is a conflict. */
export function sameAdmission(a: ExecutionAdmission, b: ExecutionAdmission): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

const ROW_BYTES = 256 * 1024;
/**
 * Refuses a row, or the progress kept as its own column, whose compact JSON is
 * over 256 KiB. Every writer checks this one bound; data-manager's table allows
 * twice that for jsonb's text form, which only adds a space after separators.
 */
export function assertExecutionRowCapacity(serialized: string): void {
  if (Buffer.byteLength(serialized) > ROW_BYTES) throw Error("Execution row capacity");
}
const ROW_NAME = /^opk1_[A-Za-z0-9_-]{16,64}$/;

/**
 * One file per execution in the role's private directory, written atomically.
 * Two processes can share a directory (the host and its fixed CLI children),
 * so every change holds the row's writer guard while it reads and writes.
 */
export function fileExecutionRows(privateRoot: AnchoredDirectory): ExecutionRows {
  const name = (key: string) => {
    if (!ROW_NAME.test(key)) throw Error("Invalid execution key");
    return `${key}.json`;
  };
  const guarded = <T>(key: string, run: () => T): T => {
    const dir = privateRoot.directory("executions", true, true),
      guard = `${name(key)}.writer`;
    try {
      acquireGuardDirectory(dir.name(guard));
      const held = dir.directory(guard);
      const heldIdentity = identity(held.stat);
      held.close();
      try {
        return run();
      } finally {
        dir.removeDirectory(guard, heldIdentity);
      }
    } finally {
      dir.close();
    }
  };
  /** The rows directory, or undefined while no row was ever written. */
  const existing = () => {
    try {
      return privateRoot.directory("executions");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const read = (key: string): ExecutionRow | undefined => {
    const dir = existing();
    if (!dir) return undefined;
    try {
      return executionRowSchema.parse(
        JSON.parse(dir.read(name(key), ROW_BYTES).toString("utf8")),
      ) as ExecutionRow;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    } finally {
      dir.close();
    }
  };
  const write = (row: ExecutionRow, exclusive: boolean) => {
    const bytes = canonicalJson(executionRowSchema.parse(row));
    assertExecutionRowCapacity(bytes);
    const dir = privateRoot.directory("executions", true, true);
    try {
      dir.write(name(row.admission.execution.operationKey), bytes, exclusive);
    } finally {
      dir.close();
    }
  };
  return {
    async read(key) {
      try {
        return read(key);
      } catch (error) {
        // A peer can publish between open and either stat. Reopen once with
        // all checks intact. Never replay a guarded update or its callback.
        if (!(error instanceof RegularFileReplaced)) throw error;
        return read(key);
      }
    },
    async admit(input) {
      const row = executionRowAdmitSchema.parse(input) as ExecutionRow;
      return guarded(row.admission.execution.operationKey, () => {
        const existing = read(row.admission.execution.operationKey);
        if (existing) {
          if (!sameAdmission(existing.admission, row.admission))
            throw Error("Conflicting retained execution identity");
          return "retained" as const;
        }
        write(row, true);
        return "admitted" as const;
      });
    },
    async update(key, change) {
      return guarded(key, () => {
        const row = read(key);
        if (!row) throw Error("Missing execution row");
        const result = change(row.progress);
        write(row, false);
        return result;
      });
    },
    async keys(limit) {
      const dir = existing();
      if (!dir) return { keys: [], complete: true };
      try {
        let names: string[];
        let complete = true;
        try {
          names = dir.listBounded(limit);
        } catch (error) {
          if ((error as Error).message !== "Authority directory capacity exceeded") throw error;
          names = dir.list().slice(0, limit);
          complete = false;
        }
        return {
          keys: names
            .filter((entry) => entry.endsWith(".json"))
            .map((entry) => entry.slice(0, -".json".length))
            .filter((key) => ROW_NAME.test(key)),
          complete,
        };
      } finally {
        dir.close();
      }
    },
    async remove(keys) {
      const dir = existing();
      if (!dir) return;
      try {
        for (const key of keys)
          try {
            dir.removeFile(name(key));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
      } finally {
        dir.close();
      }
    },
  };
}

/** The parts of an admission that a role's own record of the operation does not already carry. */
const admissionExtrasAdmitSchema = z.strictObject({
  serviceIds: leaseTargetsSchema,
  plan: z.array(plannedChildAdmitSchema).max(64),
  reservations: z.array(controlChildReservationSchema).max(64),
  origin: controlOriginSchema,
});
const admissionExtrasSchema = admissionExtrasAdmitSchema
  .extend({ plan: z.array(plannedChildSchema).max(64) })
  .loose();
function admissionExtras(admission: ExecutionAdmission) {
  return admissionExtrasAdmitSchema.parse({
    serviceIds: admission.serviceIds,
    plan: admission.plan,
    reservations: admission.reservations,
    origin: admission.origin,
  });
}
/** Data-manager's database, as its job table rows are read and written. */
export interface DataJobRowsDatabase {
  unsafe(
    query: string,
    parameters?: (string | number | null)[],
  ): Promise<readonly Record<string, unknown>[]>;
}
const DATA_JOB_ROW =
  "SELECT execution_ref,kind,execution_input,admitted_at,requested_deadline_at,execution_parent,execution_admission,execution_progress FROM data_manager.job WHERE operation_key=$1";
/** A job row's `timestamptz` as the epoch milliseconds the control records carry. */
const epoch = z.unknown().transform((value) => retainedDataDatabaseTimestamp(value).getTime());
const dataJobRowSchema = z.object({
  execution_ref: z.object({ execution: executionRefSchema }),
  kind: z.string(),
  execution_input: z.unknown(),
  admitted_at: epoch,
  requested_deadline_at: epoch.nullable(),
  execution_parent: retainedParentExecutionSchema.nullable(),
  execution_admission: admissionExtrasSchema.nullable(),
  execution_progress: executionProgressSchema.nullable(),
});
/** Clears a job row's execution row and its worker completion. */
const DROP_EXECUTION_ROW =
  "execution_admission=NULL,execution_progress=NULL,execution_completion=NULL";
/** The two columns a new job row carries for its execution row. */
export function dataJobRowColumns(row: ExecutionRow): { admission: string; progress: string } {
  return {
    admission: canonicalJson(admissionExtras(row.admission)),
    progress: canonicalJson(executionProgressAdmitSchema.parse(row.progress)),
  };
}
/** The admission a job row records, with the parts only the execution row adds. */
function dataJobAdmission(
  row: z.infer<typeof dataJobRowSchema>,
  extras: z.infer<typeof admissionExtrasSchema>,
): ExecutionAdmission {
  return {
    execution: row.execution_ref.execution,
    kind: row.kind,
    operation: row.execution_input,
    admittedAt: row.admitted_at,
    ...(row.requested_deadline_at === null
      ? {}
      : { requestedDeadlineAt: row.requested_deadline_at }),
    ...(row.execution_parent ? { parent: row.execution_parent } : {}),
    ...extras,
  };
}
/**
 * Data-manager's execution rows, on the `data_manager.job` row of each
 * execution: the job row already records the execution, its operation, its
 * admission time, its deadline and its parent; `execution_admission` adds the
 * rest of the admission and is inserted with the job row, and
 * `execution_progress` holds the progress. A change is a compare-and-set on the
 * progress, repeated when another writer changed it first, and never touches
 * the job's own version.
 */
export function dataJobExecutionRows(database: DataJobRowsDatabase): ExecutionRows {
  const load = async (key: string) => {
    const rows = await database.unsafe(DATA_JOB_ROW, [key]);
    return rows[0] ? dataJobRowSchema.parse(rows[0]) : undefined;
  };
  const retained = (row: z.infer<typeof dataJobRowSchema>, admission: ExecutionAdmission) => {
    if (
      !row.execution_admission ||
      !sameAdmission(dataJobAdmission(row, row.execution_admission), admission)
    )
      throw Error("Conflicting retained execution identity");
    return "retained" as const;
  };
  return {
    async read(key) {
      const row = await load(key);
      if (!row?.execution_admission || !row.execution_progress) return undefined;
      return executionRowSchema.parse({
        admission: dataJobAdmission(row, row.execution_admission),
        progress: row.execution_progress,
      }) as ExecutionRow;
    },
    // The row is inserted with its job row (`dataJobRowColumns`), so it is only ever retained here.
    async admit({ admission }) {
      const row = await load(admission.execution.operationKey);
      if (!row?.execution_admission) throw Error("Original data journal row required");
      return retained(row, admission);
    },
    async update(key, change) {
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const row = await load(key);
        if (!row?.execution_progress) throw Error("Missing execution row");
        const before = canonicalJson(row.execution_progress),
          progress = structuredClone(row.execution_progress),
          result = change(progress),
          after = canonicalJson(executionProgressSchema.parse(progress));
        if (after === before) return result;
        assertExecutionRowCapacity(after);
        const written = await database.unsafe(
          "UPDATE data_manager.job SET execution_progress=$3::text::jsonb WHERE operation_key=$1 AND execution_progress=$2::text::jsonb RETURNING id",
          [key, before, after],
        );
        if (written.length) return result;
      }
      throw Error("Execution row is changing faster than it can be updated");
    },
    async keys(limit) {
      const rows = await database.unsafe(
        "SELECT operation_key FROM data_manager.job WHERE execution_admission IS NOT NULL ORDER BY operation_key LIMIT $1",
        [limit + 1],
      );
      return {
        keys: rows.slice(0, limit).map((row) => z.string().parse(row.operation_key)),
        complete: rows.length <= limit,
      };
    },
    // The execution row goes; the finished job row stays, marked as swept, for
    // the API's job retention. An unfinished job keeps its execution.
    async remove(keys) {
      for (const key of keys)
        await database.unsafe(
          `UPDATE data_manager.job SET ${DROP_EXECUTION_ROW},released_at=coalesce(released_at,now())
            WHERE finished_at IS NOT NULL AND operation_key=$1`,
          [key],
        );
    },
    // A backup restore closes the jobs it found open and drops their execution
    // rows, leaving `released_at` unset. Their files named by key go by the
    // same retention as the others; the row is then marked as swept.
    async removeRowless({ finishedBefore, admittedBefore }, release) {
      const closed =
        "execution_admission IS NULL AND released_at IS NULL AND finished_at < $1::text::timestamptz AND admitted_at < $2::text::timestamptz";
      const bounds = [
        new Date(finishedBefore).toISOString(),
        new Date(admittedBefore).toISOString(),
      ];
      const keys = (
        await database.unsafe(
          `SELECT operation_key FROM data_manager.job WHERE ${closed} ORDER BY operation_key LIMIT 256`,
          bounds,
        )
      ).map((row) => z.string().parse(row.operation_key));
      if (!keys.length || !release(keys)) return;
      await database.unsafe(
        `UPDATE data_manager.job SET released_at=now() WHERE ${closed} AND operation_key IN (SELECT jsonb_array_elements_text($3::text::jsonb))`,
        [...bounds, JSON.stringify(keys)],
      );
    },
  };
}
