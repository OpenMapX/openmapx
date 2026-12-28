import { NATIVE_TO_WEB_TYPES, WEB_TO_NATIVE_TYPES } from "@openmapx/core/navigation";
import { type DiagnosticType, isEffectKind } from "@openmapx/navigation-session";
import type { DiagnosticRow, SessionRepository } from "../storage/SessionRepository";

type Validator = (value: unknown) => boolean;
const oneOf =
  (...choices: string[]): Validator =>
  (value) =>
    typeof value === "string" && choices.includes(value);
const count: Validator = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 10_000;
const connection = oneOf("online", "offline", "unknown");

/**
 * The same closed vocabulary guards recording and export. Text from the OS,
 * including location error codes, can contain arbitrary user data. Keep only
 * a failure flag for those errors. Old fields without a current meaning expire
 * from the allowlist even when their names sound harmless.
 */
export const DIAGNOSTIC_FIELDS = {
  "location.batch": { accepted: count, rejected: count, failed: (value) => value === true },
  "engine.timing": {
    stage: oneOf("tick"),
    durationBucketMs: (value) => typeof value === "number" && durationBucketMs(value) === value,
    iterations: count,
  },
  "audio.result": { result: oneOf("spoken", "skipped", "failed") },
  "network.transition": { from: connection, to: connection, confirmed: (value) => value === true },
  "typed.error": {
    scope: oneOf(
      "command",
      "session-ended",
      "location-batch",
      "pass-time",
      "coasted-fix",
      "connectivity",
      "reroute",
      "references",
      "hazards",
      "route-check",
      "route-offer",
      "location-profile",
      "location-release",
      "effect",
      "reference-request",
      "hazard-request",
      "route-check-request",
      "reroute-request",
      "transit-refresh",
      "share-update",
      "share-end",
      "share-refusal",
      "bridge-send",
    ),
    kind: isEffectKind,
    type: oneOf(...NATIVE_TO_WEB_TYPES, ...WEB_TO_NATIVE_TYPES),
  },
} satisfies Record<DiagnosticType, Record<string, Validator>>;

export interface RecordOutcome {
  written: boolean;
  /** Rejected names go to the caller only. They are never persisted or shared. */
  rejected: string[];
}

export function validateDiagnostic(type: string, fields: Record<string, unknown>) {
  if (
    typeof type !== "string" ||
    !Object.hasOwn(DIAGNOSTIC_FIELDS, type) ||
    !fields ||
    typeof fields !== "object" ||
    Array.isArray(fields)
  )
    return null;
  const validators: Record<string, Validator> = DIAGNOSTIC_FIELDS[type as DiagnosticType];
  const kept: Record<string, unknown> = {};
  const rejected: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (Object.hasOwn(validators, key) && validators[key]?.(value)) kept[key] = value;
    else rejected.push(key);
  }
  return { kept, rejected };
}

export class DiagnosticRepository {
  constructor(
    private readonly repository: SessionRepository,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  /**
   * Records one event, keeping only declared fields with scalar values.
   *
   * Returns which fields were refused rather than throwing: a diagnostic must
   * never be able to break the operation it is describing.
   */
  async record(type: DiagnosticType, fields: Record<string, unknown>): Promise<RecordOutcome> {
    let rejected: string[] = [];
    try {
      const validated = validateDiagnostic(type, fields);
      if (!validated) return { written: false, rejected: Object.keys(fields ?? {}) };
      const { kept } = validated;
      rejected = validated.rejected;
      if (rejected.length > 0) kept.droppedFieldCount = rejected.length;
      await this.repository.recordDiagnostic(type, kept, this.clock());
      return { written: true, rejected };
    } catch {
      return { written: false, rejected };
    }
  }

  /** Fire-and-forget, for call sites that must not await a log write. */
  recordAsync(type: DiagnosticType, fields: Record<string, unknown>): void {
    void this.record(type, fields);
  }

  list(): Promise<DiagnosticRow[]> {
    return this.repository.listDiagnostics();
  }

  clear(): Promise<void> {
    return this.repository.clearDiagnostics();
  }
}

/** Coarse buckets, so a duration cannot become a timing side channel. */
export function durationBucketMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs < 0) return -1;
  for (const bound of [10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000]) {
    if (durationMs <= bound) return bound;
  }
  return 30_000;
}
