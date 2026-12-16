import {
  type ConfigurationHardlinksPreview,
  type MaintenanceRecord,
  type OpsOperation,
  opsOperationSchema,
  type PreparedConfigurationRecord,
  type TrustedConfigurationPayload,
} from "@openmapx/core/ops";
import type { CandidatePhase } from "./admin-job-state";
import {
  type AdministrativeConfigurationWriter,
  administrativeConfigurationState,
  currentAdministrativeConfigurationWriter,
} from "./administrative-configuration-writer";
import type { Overlay } from "./configuration-overlay";

/**
 * A prepared configuration candidate. The job's `protocol.candidate` is its
 * durable state; the agent holds the full record (payload, overlay, apply
 * operation, private intents) under `sealedOperationKey`.
 */
export interface ValidatedConfigurationCandidate {
  readonly candidateId: string;
  readonly operationKey: string;
  readonly expectedCurrentRevisionId: string | null;
  readonly revisionId: string;
  readonly sourceFingerprint: string;
  readonly payloadBytes: number;
  readonly affectedServiceIds: readonly string[];
  readonly state: CandidateState;
}
export interface CandidateState {
  writer: AdministrativeConfigurationWriter;
  overlay: Overlay;
  payload: TrustedConfigurationPayload;
  /** The apply operation sealed with the payload. */
  operation: OpsOperation;
  record: PreparedConfigurationRecord;
  preview?: ConfigurationHardlinksPreview;
  phase: CandidatePhase;
  /** A rerun found the sources changed since the candidate was prepared. */
  stale?: boolean;
  /** The maintenance record the agent prepared for this candidate. */
  prepared?: MaintenanceRecord;
}
export function validatedConfigurationCandidateState(
  candidate: ValidatedConfigurationCandidate,
): CandidateState {
  const state = candidate.state;
  if (currentAdministrativeConfigurationWriter() !== state.writer)
    throw Error("Configuration candidate unavailable");
  administrativeConfigurationState(state.writer);
  return state;
}
/**
 * A value the candidate's own preparation guarantees, such as a maintenance
 * record's step keys or an overlay change's row. A missing one means the
 * retained record does not match its candidate, so the write stops.
 */
export function guaranteed<T>(value: T | null | undefined, what: string): T {
  if (value === undefined || value === null) throw Error(`Configuration ${what} unavailable`);
  return value;
}
export function createCandidate(input: {
  writer: AdministrativeConfigurationWriter;
  operationKey: string;
  record: PreparedConfigurationRecord;
  payload: TrustedConfigurationPayload;
  revisionId: string;
  overlay: Overlay;
  phase: CandidatePhase;
  preview?: ConfigurationHardlinksPreview;
}): ValidatedConfigurationCandidate {
  const operation = opsOperationSchema.parse(input.record.operation);
  freeze(input.record);
  freeze(input.overlay);
  freeze(input.payload);
  freeze(operation);
  return Object.freeze({
    candidateId: input.record.candidateId,
    operationKey: input.operationKey,
    expectedCurrentRevisionId:
      "expectedCurrentRevisionId" in operation ? operation.expectedCurrentRevisionId : null,
    revisionId: input.revisionId,
    sourceFingerprint: input.record.sourceFingerprint,
    payloadBytes: Buffer.byteLength(JSON.stringify(input.payload)),
    affectedServiceIds: Object.freeze([...input.record.affectedServiceIds]),
    state: {
      writer: input.writer,
      overlay: input.overlay,
      payload: input.payload,
      operation,
      record: input.record,
      preview: input.preview,
      phase: input.phase,
    },
  });
}
export function freeze(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}
