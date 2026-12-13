import { canonicalJson, parseControlRootOperationKey } from "@openmapx/core/ops";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { type OpsProjection, readProjection } from "./admin-job-projection";
import {
  ADMIN_JOB_LOG_LIMITS,
  type AdminJobProtocol,
  cancelRequestedAt,
  type JobExecution,
  JobOwnershipLost,
  JobStepAllocationConflict,
  JobStepCapacityExceeded,
  jobCheckpoint,
  jobOwnership,
  splitJobCheckpoint,
} from "./admin-job-state";

import { assertStandaloneSettlementCheckpoint } from "./standalone-integrations/settlement-checkpoint";

const equal = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);
/**
 * Checkpoints a job that records agent operations: the result and the
 * operations in its protocol change in one row update. The database row lock
 * owns uniqueness, capacity and merges.
 */
export async function checkpointOwnedAdminJob(
  id: string,
  execution: JobExecution | undefined,
  candidate: Record<string, unknown>,
  operations: OpsProjection,
  progress?: number,
  admissionKey?: string,
  stepAddress?: string,
  baseline: Record<string, unknown> = {},
): Promise<{ result: Record<string, unknown>; protocol: AdminJobProtocol }> {
  const result = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(adminJob)
      .where(jobOwnership(id, execution, ["running", "cancel_pending"]))
      .for("update");
    if (!row) throw new JobOwnershipLost();
    const current = jobCheckpoint(row.result, row.protocol) ?? {},
      currentProtocol = row.protocol as AdminJobProtocol,
      old = readProjection(currentProtocol, current),
      next = readProjection({ operations }, candidate);
    if (next.version !== 1) throw Error("Invalid managed checkpoint version");
    let mergedProjection = old;
    if (admissionKey || stepAddress) {
      if (!admissionKey || !stepAddress || !execution)
        throw Error("Incomplete stable step reservation");
      const mapping = next.steps[stepAddress],
        operation = next.operations[admissionKey];
      if (
        !mapping ||
        mapping.operationKey !== admissionKey ||
        !operation?.attempt ||
        operation.attempt.apiJobId !== id ||
        operation.attempt.apiOwnerVersion !== execution.version ||
        operation.phase !== "admitting" ||
        operation.terminal
      )
        throw Error("Invalid stable step reservation");
      if (old.steps[stepAddress] || old.operations[stepAddress] || old.operations[admissionKey])
        return { conflict: true as const, result: current, protocol: currentProtocol };
      if (Object.keys(old.steps).length >= 64 || Object.keys(old.operations).length >= 64)
        return { capacity: true as const, result: current, protocol: currentProtocol };
      const settlement =
        ["standalone.install", "standalone.remove"].includes(row.type) &&
        operation.operation?.kind === "integration.settle"
          ? operation.operation
          : undefined;
      const standaloneSettlement = settlement !== undefined;
      if (settlement)
        await assertStandaloneSettlementCheckpoint({ ...row, result: current }, settlement, tx);
      // Cancellation never authorizes a forward phase. Only the settlement of
      // this job's own configuration maintenance may still be sent.
      const body = operation.operation,
        cancelledMaintenanceSettlement =
          body?.kind === "configurationMaintenance.settle" &&
          cancelRequestedAt(currentProtocol) !== undefined &&
          currentProtocol.candidate?.maintenanceId === body.maintenanceId;
      // The cancellation may have read the job before the worker reserved
      // completion. Recheck under the row lock before reserving abandonment.
      if (
        body?.kind === "configurationMaintenance.settle" &&
        body.outcome === "abandon" &&
        Object.values(old.operations).some(
          ({ operation }) =>
            operation?.kind === "configurationMaintenance.settle" &&
            operation.maintenanceId === body.maintenanceId &&
            operation.outcome === "complete",
        )
      )
        throw new JobOwnershipLost();
      if (row.status !== "running" && !standaloneSettlement && !cancelledMaintenanceSettlement)
        throw new JobOwnershipLost();
      if (
        currentProtocol.cancelRequestedAt !== undefined &&
        !standaloneSettlement &&
        !cancelledMaintenanceSettlement
      )
        throw new JobOwnershipLost();
      if (current._parentExecution && !equal(current._parentExecution, candidate._parentExecution))
        return { conflict: true as const, result: current, protocol: currentProtocol };
      const parent = candidate._parentExecution as
        | { operationKey?: string; fingerprint?: string; deadlineAt?: number }
        | undefined;
      if (
        !parent ||
        parent.operationKey !== operation.attempt.parentOperationKey ||
        parent.fingerprint !== operation.attempt.parentFingerprint ||
        parent.deadlineAt !== operation.attempt.parentDeadlineAt
      )
        throw Error("Incomplete atomic parent reservation");
      if (
        parseControlRootOperationKey(admissionKey).notAfter !==
        operation.attempt.requestedDeadlineAt
      )
        throw Error("Original root changed");
      mergedProjection = {
        ...old,
        version: 1,
        steps: { ...old.steps, [stepAddress]: mapping },
        operations: { ...old.operations, [admissionKey]: operation },
      };
    } else {
      const operations = { ...old.operations };
      let eventDelta = 0,
        byteDelta = 0;
      const mapped = new Set(Object.values(next.steps).map((s) => s.operationKey));
      for (const [key, entry] of Object.entries(next.operations)) {
        const previous = old.operations[key];
        if (!previous) throw Error("New operation requires stable address reservation");
        for (const field of ["kind", "operationKey", "operation", "attempt"] as const)
          if (!equal(previous[field], entry[field]))
            throw Error("Immutable managed operation changed");
        if (
          (previous.fingerprint && entry.fingerprint !== previous.fingerprint) ||
          (previous.deadlineAt && entry.deadlineAt !== previous.deadlineAt) ||
          (previous.operationId && entry.operationId !== previous.operationId)
        )
          throw Error("Immutable normalized identity changed");
        const merged = {
          ...previous,
          ...entry,
          cursor: Math.max(previous.cursor, entry.cursor),
          events: Math.max(previous.events, entry.events),
          bytes: Math.max(previous.bytes, entry.bytes),
          truncated: previous.truncated || entry.truncated,
        };
        if (previous.terminal) {
          Object.assign(merged, previous);
          merged.cursor = Math.max(previous.cursor, entry.cursor);
        }
        // The first checkpointed terminal copy wins.
        if (previous.receiptDelivery) merged.receiptDelivery = previous.receiptDelivery;
        if (mapped.has(key)) {
          eventDelta += Math.max(0, entry.events - previous.events);
          byteDelta += Math.max(0, entry.bytes - previous.bytes);
        }
        if (merged.terminal) delete merged.outcome;
        operations[key] = merged;
      }
      for (const [address, mapping] of Object.entries(next.steps))
        if (!equal(old.steps[address], mapping))
          throw Error("Stable step mapping changed outside reservation");
      mergedProjection = {
        ...old,
        version: 1,
        operations,
        eventTotal: Math.min(
          ADMIN_JOB_LOG_LIMITS.events,
          Math.max(old.eventTotal, next.eventTotal, old.eventTotal + eventDelta),
        ),
        byteTotal: Math.min(
          ADMIN_JOB_LOG_LIMITS.bytes,
          Math.max(old.byteTotal, next.byteTotal, old.byteTotal + byteDelta),
        ),
        truncated:
          old.truncated ||
          next.truncated ||
          old.eventTotal + eventDelta >= ADMIN_JOB_LOG_LIMITS.events ||
          old.byteTotal + byteDelta >= ADMIN_JOB_LOG_LIMITS.bytes,
      };
    }
    const { _parentExecution: _parent, ...patch } = candidate;
    const changed = admissionKey
      ? {}
      : Object.fromEntries(
          Object.entries(patch).filter(([key, value]) => !equal(value, baseline[key])),
        );
    const merged = {
      ...current,
      ...changed,
      ...(admissionKey
        ? { _parentExecution: current._parentExecution ?? candidate._parentExecution }
        : {}),
    };
    const split = splitJobCheckpoint(merged);
    const [updated] = await tx
      .update(adminJob)
      .set({
        result: split.result,
        protocol: { ...currentProtocol, operations: mergedProjection, handler: split.handler },
        ...(progress === undefined ? {} : { progress }),
      })
      .where(jobOwnership(id, execution, ["running", "cancel_pending"]))
      .returning({ result: adminJob.result, protocol: adminJob.protocol });
    if (!updated) throw new JobOwnershipLost();
    return {
      result: jobCheckpoint(updated.result, updated.protocol) ?? {},
      protocol: updated.protocol as AdminJobProtocol,
    };
  });
  if ("conflict" in result) throw new JobStepAllocationConflict(result.result, result.protocol);
  if ("capacity" in result) throw new JobStepCapacityExceeded();
  return result;
}
