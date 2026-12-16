/** Fixed administrative data-command plans and private write-ahead receipts. */
import { canonicalJson } from "../ops/canonical-json";
import {
  type DataChildAttempt,
  type DataExecutionInput,
  dataChildAttemptSchema,
  normalizeDataExecutionInput,
} from "../services/data-manager/contracts/executions";
import { controlDigest } from "./control-records";
import { assertDataManagerTerminal } from "./data-manager-terminal";
import { type ExecutionHandle, lookupControlChildPhase } from "./execution-record";
import { readPrivateRecord, writePrivateRecord } from "./private-records";

const fixedDataKinds = [
  "data.downloadOsm",
  "data.downloadFonts",
  "data.convertOverpass",
  "data.overtureSync",
  "data.overturePull",
  "data.overtureIngest",
  "data.overtureExtract",
  "data.overtureConflate",
  "data.searchIndexBuild",
  "data.notablePlacesBuild",
];
function isFixedSingleDataCommand(kind: string): boolean {
  return fixedDataKinds.includes(kind);
}
export const fixedDataBodyFingerprint = (input: DataExecutionInput) =>
  controlDigest(normalizeDataExecutionInput(input));
export function readCliDataAttempt(
  authority: ExecutionHandle,
  key: string,
): DataChildAttempt | null {
  const s = authority;
  let raw: unknown;
  try {
    raw = readPrivateRecord(s.installation, "observations", `data-attempt-${key}.json`, 8192);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return dataChildAttemptSchema.parse(raw);
}
export async function retainCliDataAttempt(
  authority: ExecutionHandle,
  value: DataChildAttempt,
): Promise<void> {
  const s = authority,
    attempt = dataChildAttemptSchema.parse(value),
    slot = s.reservations.find((item) => item.execution.operationKey === attempt.operationKey),
    binding = slot ? await lookupControlChildPhase(authority, slot) : null;
  if (
    !slot ||
    !binding ||
    !(isFixedSingleDataCommand(s.kind) || s.kind === "data.update") ||
    !["data-step", "osm", "transit", "fonts"].includes(slot.phase) ||
    slot.kind !== attempt.input.kind ||
    slot.operationFingerprint !== fixedDataBodyFingerprint(attempt.input) ||
    attempt.operationFingerprint !== slot.operationFingerprint ||
    canonicalJson(attempt.parentExecution) !== canonicalJson(s.execution) ||
    attempt.requestedDeadlineAt !== binding.execution.deadlineAt ||
    (attempt.id && attempt.id !== binding.execution.executionId) ||
    (attempt.fingerprint && attempt.fingerprint !== binding.execution.fingerprint)
  )
    throw Error("Exact retained data command binding required");
  const prior = readCliDataAttempt(authority, attempt.operationKey);
  if (prior) {
    const { state: _old, id: _id, fingerprint: _fp, deadlineAt: _deadline, ...before } = prior,
      { state: _next, id: _id2, fingerprint: _fp2, deadlineAt: _deadline2, ...after } = attempt;
    if (
      canonicalJson(before) !== canonicalJson(after) ||
      (prior.state !== "prepared" && attempt.state === "prepared") ||
      (prior.id && prior.id !== attempt.id) ||
      (prior.fingerprint && prior.fingerprint !== attempt.fingerprint) ||
      (prior.state === "terminal" && canonicalJson(prior) !== canonicalJson(attempt))
    )
      throw Error("Retained CLI data attempt is immutable");
  }
  writePrivateRecord(
    s.installation,
    "observations",
    `data-attempt-${attempt.operationKey}.json`,
    attempt,
    !prior,
  );
}
export async function verifyCliDataTerminal(
  authority: ExecutionHandle,
  status: import("../services/data-manager/contracts/executions").DataExecutionStatus,
) {
  const s = authority,
    slot = s.reservations.find((item) => item.execution.operationKey === status.operationKey),
    binding = slot ? await lookupControlChildPhase(authority, slot) : null;
  if (
    !binding ||
    binding.execution.executionId !== status.id ||
    binding.execution.fingerprint !== status.fingerprint
  )
    throw Error("Original bound data command required");
  // The status was read from data-manager over its authenticated route; any
  // later reader asks data-manager again.
  return assertDataManagerTerminal(binding.execution, status);
}

export function cliDataReservation(
  authority: ExecutionHandle,
  phase: "data-step" | "osm" | "transit" | "fonts" = "data-step",
) {
  const s = authority,
    slots = s.reservations.filter(
      (slot) => slot.recipient === "data-manager" && slot.phase === phase,
    );
  const [slot] = slots;
  if (
    !(isFixedSingleDataCommand(s.kind) || (s.kind === "data.update" && phase !== "data-step")) ||
    slots.length !== 1 ||
    !slot
  )
    throw Error("Matching data command reservation required");
  return {
    ...slot,
    serviceIds: [...slot.serviceIds],
    execution: { ...slot.execution },
  };
}
