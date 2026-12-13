/** Sole nominal issuer for the existing queued DM Apply producer.
 * It derives provenance from the retained owned job; no target, callback,
 * participant, result, authority flag or prepared attempt can be supplied. */
import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  coordinatorLifecycleMetadataSchema,
  type PreparedConfigurationRecord,
} from "@openmapx/core/ops";
import { db } from "../db";
import { adminJob } from "../db/schema";
import { jobOwnership } from "./admin-job-state";
import {
  type AdministrativeConfigurationWriter,
  administrativeConfigurationState,
} from "./administrative-configuration-writer-owner";
import type { JobContext } from "./job-runner";
import { createDurableOpsKey } from "./ops-client";

declare const coordinatorIntent: unique symbol;
export interface CoordinatorLifecycleIntent {
  readonly [coordinatorIntent]: true;
}
type State = {
  writer: AdministrativeConfigurationWriter;
  job: JobContext;
  provenance: string;
  candidateId: string;
};
const intents = new WeakMap<CoordinatorLifecycleIntent, State>();
const refuse = () => Error("Original coordinator lifecycle job required");
/** The step address of a data-manager Apply. A job retained across releases
 * resumes under the same address. */
export function coordinatorLifecycleOperationKey(jobId: string) {
  return createDurableOpsKey("configuration.coordinator-lifecycle", `${jobId}:apply`);
}
// Bind the entire original row, including retained admission bookkeeping.
// The business-field allowlist below excludes only that reserved envelope;
// it never selects an operation, target, decision or recovery capability.
function provenance(row: typeof adminJob.$inferSelect) {
  return canonicalJson({
    id: row.id,
    type: row.type,
    payload: row.payload,
    createdBy: row.createdByUserId,
  });
}
/** Only the original queued Apply of data-manager, with nothing but its service. */
function isCoordinatorApply(row: typeof adminJob.$inferSelect) {
  const payload = row.payload as Record<string, unknown>;
  return (
    row.type === "service.apply" &&
    payload.service === "data-manager" &&
    Object.keys(payload).every((k) => k === "service" || k === "_maintenanceRequest")
  );
}
export async function prepareCoordinatorLifecycleIntent(
  writer: AdministrativeConfigurationWriter,
): Promise<CoordinatorLifecycleIntent> {
  const { job, participant, transactionActive } = administrativeConfigurationState(writer);
  if (
    !job.execution ||
    participant ||
    transactionActive ||
    job.observationOnly ||
    writer.actorId !== job.jobId ||
    writer.operationKey !== coordinatorLifecycleOperationKey(job.jobId) ||
    writer.integrationIds.length
  )
    throw refuse();
  const [row] = await db.select().from(adminJob).where(jobOwnership(job.jobId, job.execution));
  if (
    !row ||
    row.type !== job.jobType ||
    canonicalJson(row.payload) !== canonicalJson(job.payload) ||
    !isCoordinatorApply(row)
  )
    throw refuse();
  const intent = Object.freeze({}) as CoordinatorLifecycleIntent;
  intents.set(intent, { writer, job, provenance: provenance(row), candidateId: randomUUID() });
  return intent;
}
export async function assertCoordinatorLifecycleIntent(
  intent: CoordinatorLifecycleIntent,
  writer: AdministrativeConfigurationWriter,
) {
  const state = intents.get(intent),
    owner = administrativeConfigurationState(writer);
  if (
    !state ||
    state.writer !== writer ||
    state.job !== owner.job ||
    owner.participant ||
    (owner.transactionActive && owner.transactionMode !== "read")
  )
    throw refuse();
  const [row] = await db
    .select()
    .from(adminJob)
    .where(jobOwnership(state.job.jobId, state.job.execution));
  if (!row || state.provenance !== provenance(row)) throw refuse();
  return state;
}

/** Rechecks a retained coordinator candidate against the job row that owns
 * it. This does not mint a fresh intent, candidate or attempt. Only an Apply
 * continues: a candidate an earlier release kept for an Update is refused. */
export function assertRetainedCoordinatorLifecycleProvenance(
  row: typeof adminJob.$inferSelect,
  record: PreparedConfigurationRecord,
) {
  const fixed = coordinatorLifecycleMetadataSchema.parse(record.privateCoordinatorLifecycle);
  if (
    row.id !== record.apiJobId ||
    record.actorId !== row.id ||
    record.apiFollowUp !== "coordinator-apply" ||
    !record.maintenanceId ||
    !record.prepareOperationKey ||
    canonicalJson(record.affectedServiceIds) !== '["data-manager"]' ||
    canonicalJson(record.privateOverlay) !==
      canonicalJson({ purpose: "render", coordinatorMode: "ensure-running", changes: [] }) ||
    !isCoordinatorApply(row)
  )
    throw refuse();
  return fixed;
}
