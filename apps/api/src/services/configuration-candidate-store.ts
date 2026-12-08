import {
  inspectPreparedConfigurationRecord,
  type PreparedConfigurationRecord,
} from "@openmapx/core/ops";
import { JobObservationPending } from "./admin-job-failure";
import { ApiOpsError, createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";

/**
 * Prepared configuration candidates live in the agent's own state; the API
 * hands them over and reads them back through typed agent operations.
 */
export async function retainConfigurationCandidate(record: PreparedConfigurationRecord) {
  await executeAndWait(
    createApiOpsClient(),
    { kind: "configuration.candidate.retain", record },
    createDurableOpsKey("configuration.candidate.retain", record.operationKey),
  );
}

/**
 * An unanswered read proves nothing. A job reads its candidate back first when
 * it resumes, and an update recreates the agent while the API it runs in
 * restarts: the job observes again later instead of failing.
 */
async function read(lookup: { operationKey: string } | { candidateId: string }) {
  let record: PreparedConfigurationRecord | null;
  try {
    ({ record } = await executeAndWait(
      createApiOpsClient(),
      { kind: "configuration.candidate.read", lookup },
      createDurableOpsKey(
        "configuration.candidate.read",
        "operationKey" in lookup ? lookup.operationKey : lookup.candidateId,
      ),
    ));
  } catch (error) {
    if (error instanceof ApiOpsError && error.errorClass === "busy")
      throw new JobObservationPending("busy");
    if (error instanceof ApiOpsError && ["runtime", "timeout"].includes(error.errorClass))
      throw new JobObservationPending("transport");
    throw error;
  }
  return record ? inspectPreparedConfigurationRecord(record) : undefined;
}

export async function readConfigurationCandidate(operationKey: string) {
  const found = await read({ operationKey });
  if (!found) throw Error("Configuration candidate missing");
  return found;
}

export function findConfigurationCandidate(candidateId: string) {
  return read({ candidateId });
}

export async function discardConfigurationCandidate(operationKey: string): Promise<void> {
  await executeAndWait(
    createApiOpsClient(),
    { kind: "configuration.candidate.discard", operationKey },
    createDurableOpsKey("configuration.candidate.discard", operationKey),
  );
}
