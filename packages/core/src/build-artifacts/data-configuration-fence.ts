/** The host prepares a release fence directly in PostgreSQL. Data Manager
 * blocks new work while it is prepared and retains older rows for inspection
 * and operator settlement. */
import { z } from "zod";
import { DATA_ADVISORY_LOCKS } from "../services/data-manager/advisory-locks";
import {
  type DataConfigurationFenceReceipt,
  type DataConfigurationFenceSettleRequest,
  dataConfigurationFenceOutcomeSchema,
  dataConfigurationFencePrepareSchema,
  dataConfigurationFenceSettleRequestSchema,
} from "../services/data-manager/contracts/configuration-maintenance";
import { type ControlInstallation, controlDigest } from "./control-records";
import type { ControlTransportPrincipal } from "./execution-record";
import { installationState } from "./private-records";

export interface DataFenceSql {
  unsafe(
    query: string,
    parameters?: (string | number | null)[],
  ): Promise<readonly Record<string, unknown>[]>;
  transaction<T>(run: (tx: Pick<DataFenceSql, "unsafe">) => Promise<T>): Promise<T>;
}
type Tx = Pick<DataFenceSql, "unsafe">;
const fenceRowSchema = z.object({
  maintenance_id: z.uuid(),
  fence_id: z.uuid(),
  operation_key: z.string(),
  candidate_id: z.uuid(),
  plan_digest: z.string(),
  input: dataConfigurationFencePrepareSchema,
  status: z.enum(["prepared", "settled", "refused"]),
  outcome: dataConfigurationFenceOutcomeSchema.nullable(),
});
type FenceRow = z.infer<typeof fenceRowSchema>;
/** Data jobs whose publication was not observed keep the data plane fenced. */
const UNKNOWN_DATA_JOB =
  "SELECT id FROM data_manager.job WHERE execution_state->>'publication'='unknown' LIMIT 1";
export class DataFenceBusy extends Error {
  readonly statusCode = 409;
  constructor() {
    super("configuration_maintenance_busy");
  }
}
function conflict(message: string): Error {
  return Object.assign(Error(message), { statusCode: 409 });
}
function forbidden(message: string): Error {
  return Object.assign(Error(message), { statusCode: 403 });
}
function receiptOf(row: FenceRow): DataConfigurationFenceReceipt {
  // A refused preparation fenced nothing; it answers as busy.
  if (row.status === "refused") throw new DataFenceBusy();
  const { serviceIds: _serviceIds, coordinatorMode: _coordinatorMode, ...binding } = row.input;
  return {
    ...binding,
    fenceId: row.fence_id,
    sequence: row.status === "prepared" ? 0 : 1,
    state: row.status,
  };
}
/** The host lease covering a hardlink sender, if the store can be read. */
export type SenderLease =
  | "held"
  | "not_held"
  | "unreadable"
  | {
      kind: "release.apply" | "release.finish";
      leaseId: string;
      targets: readonly string[];
      operationFingerprint: string;
    };
export async function inspectSenderLease(
  installation: ControlInstallation,
  leaseId: string,
  sender: "host-cli",
): Promise<SenderLease> {
  const leases = installationState(installation).leases;
  let lease: Awaited<ReturnType<typeof leases.read>>;
  try {
    lease = await leases.read(leaseId);
  } catch {
    return "unreadable";
  }
  if (
    lease?.state !== "held" ||
    lease.owner.executor !== sender ||
    !lease.targets.includes("data-manager") ||
    lease.leaseId !== leaseId
  )
    return "not_held";
  if (
    sender === "host-cli" &&
    (lease.ownerKind === "release.apply" || lease.ownerKind === "release.finish")
  ) {
    if (lease.owner.deadlineAt <= Date.now()) return "not_held";
    return {
      kind: lease.ownerKind,
      leaseId,
      targets: lease.targets,
      operationFingerprint: lease.owner.operationFingerprint,
    };
  }
  return "held";
}
export function createDataConfigurationFenceStore(
  installation: ControlInstallation,
  sql: DataFenceSql,
) {
  const local = installationState(installation);
  if (installation.role !== "data-manager" || local.fixedChildId)
    throw Error("Fixed DM fence receiver required");
  let open = false;
  async function lock(tx: Tx) {
    const rows = await tx.unsafe("SELECT pg_try_advisory_xact_lock($1::int,$2::int) AS held", [
      ...DATA_ADVISORY_LOCKS.dataAdmission,
    ]);
    if (rows[0]?.held !== true) throw new DataFenceBusy();
  }
  async function row(tx: Tx, where: "maintenance_id" | "status", value: string) {
    // The primary key and the one-prepared index allow at most one row.
    const rows = await tx.unsafe(
      `SELECT * FROM data_manager.configuration_fence WHERE ${where}=$1`,
      [value],
    );
    return rows[0] ? fenceRowSchema.parse(rows[0]) : null;
  }
  async function assertAdmission(tx: Tx) {
    if (!open) throw new DataFenceBusy();
    if (await row(tx, "status", "prepared")) throw new DataFenceBusy();
    if ((await tx.unsafe(UNKNOWN_DATA_JOB)).length) throw new DataFenceBusy();
  }
  /** A prepared release fence admits only the matching host apply or finish lease. */
  async function assertLinkAdmission(
    tx: Tx,
    input: { revisionId: string; planDigest: string; leaseId: string },
    sender: { caller: ControlTransportPrincipal; lease: SenderLease },
  ) {
    const { caller } = sender;
    if (caller !== "host-cli") throw forbidden("Only the host CLI links under its own lease");
    if (!open) throw new DataFenceBusy();
    const fence = await row(tx, "status", "prepared");
    if (fence) {
      const receipt = receiptOf(fence);
      if (receipt.ownerPrepare.executor === "host-cli") {
        // Apply and finish may hold different leases. Both must name this
        // update in their operation fingerprint. A stale sender from a
        // previous update cannot borrow this one's admission.
        const { lease } = sender;
        if (
          typeof lease === "string" ||
          lease.leaseId !== input.leaseId ||
          receipt.candidateId !== receipt.maintenanceId ||
          receipt.ownerPrepare.principal !== "host-cli" ||
          lease.operationFingerprint !==
            controlDigest({
              kind: lease.kind,
              targets: lease.targets,
              releaseUpdateId: receipt.maintenanceId,
            })
        )
          throw new DataFenceBusy();
      } else throw new DataFenceBusy();
    } else if (sender.lease === "unreadable")
      throw Object.assign(Error("The sender's lease could not be read"), {
        statusCode: 503,
      });
    else if (sender.lease !== "held")
      throw forbidden("The sender holds no live lease on data-manager under this id");
    if ((await tx.unsafe(UNKNOWN_DATA_JOB)).length) throw new DataFenceBusy();
  }
  return {
    /** Admission opens once the fence table is readable. */
    async startup() {
      open = false;
      await sql.unsafe("SELECT 1 FROM data_manager.configuration_fence LIMIT 1");
      open = true;
    },
    assertAdmission,
    assertLinkAdmission,
    async withAdmission<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
      return sql.transaction(async (tx) => {
        await lock(tx);
        await assertAdmission(tx);
        return run(tx);
      });
    },
    async inspect(
      maintenanceId: string,
      expected: { candidateId: string },
      transportPrincipal: ControlTransportPrincipal,
    ) {
      if (transportPrincipal !== "host-cli") throw forbidden("Host CLI transport required");
      const saved = await row(sql, "maintenance_id", maintenanceId);
      if (!saved || saved.status === "refused") return null;
      if (saved.candidate_id !== expected.candidateId)
        throw Error("Configuration fence owner changed");
      return receiptOf(saved);
    },
    async settle(
      value: DataConfigurationFenceSettleRequest,
      transportPrincipal: ControlTransportPrincipal,
    ) {
      if (transportPrincipal !== "host-cli") throw forbidden("Host CLI transport required");
      const input = dataConfigurationFenceSettleRequestSchema.parse(value);
      // The conditional UPDATE and its read-back are the guard: a racing data
      // admission sees the row either prepared (busy) or settled (open).
      return sql.transaction(async (tx) => {
        const saved = await row(tx, "maintenance_id", input.maintenanceId);
        // A refused preparation fenced nothing, so there is nothing to settle.
        if (!saved || saved.status === "refused")
          throw Object.assign(Error("Configuration maintenance identity is unknown"), {
            statusCode: 404,
          });
        if (saved.input.ownerPrepare.executor === "host-cli")
          throw forbidden("Only the host update can release its data admission fence");
        if (saved.candidate_id !== input.candidateId || saved.plan_digest !== input.planDigest)
          throw conflict("Configuration fence settlement conflict");
        await tx.unsafe(
          "UPDATE data_manager.configuration_fence SET status='settled',outcome=$2,settled_at=now() WHERE maintenance_id=$1::uuid AND status='prepared'",
          [input.maintenanceId, input.outcome],
        );
        const settled = await row(tx, "maintenance_id", input.maintenanceId);
        if (settled?.status !== "settled" || settled.outcome !== input.outcome)
          throw conflict("Configuration fence was settled with another outcome");
        return receiptOf(settled);
      });
    },
  };
}
