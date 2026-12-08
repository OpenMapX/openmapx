/** The agent's one record per configuration maintenance and the only function
 * that changes it. The caller persists the returned record before it runs any
 * returned effect, so every effect follows the write that records its attempt. */
import { z } from "zod";
import { COMPONENT_ID_PATTERN } from "../component-id";
import {
  type DataConfigurationFenceReceipt,
  dataConfigurationFenceReceiptSchema,
} from "../services/data-manager/contracts/configuration-maintenance";
import { strictlyAscending } from "../utils/strictlyAscending";
import {
  type ConfigurationMaintenanceEffect,
  configurationMaintenanceBindingSchema,
} from "./configuration-maintenance";
import { configurationMaintenanceEffectOperationSchema } from "./configuration-operation-records";
import { executionRefSchema } from "./execution-ref";
import { knownFields, looseCopy } from "./known-fields";
import { RELEASE_OUTCOMES, type ReleaseOutcome } from "./release-helper-records";

const key = z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/);
const revision = z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/);
const ids = z.array(z.string().regex(COMPONENT_ID_PATTERN)).max(256).refine(strictlyAscending);
const time = z.iso.datetime();

export const maintenanceStepOutcomeSchema = z.enum([
  "committed",
  "contained",
  "failed_without_effect",
  "unknown",
]);
export type MaintenanceStepOutcome = z.infer<typeof maintenanceStepOutcomeSchema>;
export const maintenanceStepPhaseSchema = z.enum([
  "configuration-commit",
  "maintenance-hardlinks",
  "maintenance-recreate",
  "maintenance-handoff",
  "release-handoff",
]);
/** The data-manager fence outcome a settlement sends. */
export const maintenanceFenceOutcomeSchema = z.enum(["applied", "unused", "contained"]);
export type MaintenanceFenceOutcome = z.infer<typeof maintenanceFenceOutcomeSchema>;

const effectSchema: z.ZodType<ConfigurationMaintenanceEffect> =
  configurationMaintenanceEffectOperationSchema;
export const maintenanceRecordStepSchema = z.strictObject({
  phase: maintenanceStepPhaseSchema,
  ordinal: z.number().int().min(0).max(31),
  operation: effectSchema,
  operationKey: key,
  serviceIds: ids,
  prerequisites: z.array(z.number().int().min(0).max(31)).max(31),
  state: z.enum(["pending", "attempted", "terminal"]),
  outcome: maintenanceStepOutcomeSchema.optional(),
});
export type MaintenanceRecordStep = z.infer<typeof maintenanceRecordStepSchema>;

/** What a release maintenance knows of its update: the attempt the agent
 * launched last, and the outcome its helper reported. Null until the first
 * attempt is launched. */
export const releaseMaintenanceSchema = z.strictObject({
  updateId: z.uuid(),
  attemptId: z.uuid().nullable(),
  attemptNumber: z.number().int().min(1).nullable(),
  containerId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  resolveAttempts: z.number().int().min(0).max(1),
  /** The helper's outcome, and the authority on what the update did: the step's
   * outcome only says whether the step's own work completed, so `partial` leaves
   * the step `contained` while the generation is `committed`. */
  outcome: z.enum(RELEASE_OUTCOMES).nullable(),
  committedRevisionId: revision.nullable(),
  failedService: z.string().regex(COMPONENT_ID_PATTERN).nullable(),
  message: z.string().max(1024).nullable(),
  /** Whether the committed generation's data links were applied after the fence settled. */
  hardlinks: z.enum(["unchanged", "applied", "failed"]).nullable(),
});
export type ReleaseMaintenance = z.infer<typeof releaseMaintenanceSchema>;

const maintenanceRecordObjectSchema = z.strictObject({
  version: z.literal(1),
  maintenanceId: z.uuid(),
  prepare: executionRefSchema,
  apiJobId: z.uuid(),
  leaseId: z.uuid(),
  binding: configurationMaintenanceBindingSchema,
  serviceIds: ids,
  steps: z.array(maintenanceRecordStepSchema).min(1).max(32),
  fence: dataConfigurationFenceReceiptSchema.nullable(),
  handoff: z
    .strictObject({ handoffId: z.uuid(), containerId: z.string().max(128).nullable() })
    .nullable(),
  /** Set in a release maintenance once its helper was launched; null in a configuration one. */
  release: releaseMaintenanceSchema.nullable(),
  /** Why a release maintenance's helper launch was refused before any update
   * record was written; absent otherwise. */
  releaseRefusal: z.string().min(1).max(1024).nullable().optional(),
  state: z.enum(["preparing", "prepared", "applying", "settling", "settled", "recovery_required"]),
  generation: z.enum(["not_started", "committed", "not_committed", "unknown"]),
  appliedRevisionId: revision.nullable(),
  followUp: z.enum(["not_started", "complete", "contained", "unknown"]),
  /** Chosen once when the record enters settling, so a repeated settle sends the same outcome. */
  fenceOutcome: maintenanceFenceOutcomeSchema.nullable(),
  /** When data-manager refused a release maintenance's settlement for good. The
   * record stays settling and the agent stops sending the settlement; the
   * operator's resolution settles the fence. Always null in a configuration one,
   * which needs recovery instead. */
  settlementRefusedAt: time.nullable(),
  cancelRequestedAt: time.nullable(),
  sequence: z.number().int().nonnegative().safe(),
  updatedAt: time,
  settledAt: time.nullable(),
});

/**
 * A plan is either the configuration form, whose first step commits the
 * generation, or the release form of exactly one `release-handoff` step.
 */
function checkMaintenancePlan(
  value: z.infer<typeof maintenanceRecordObjectSchema>,
  context: z.core.$RefinementCtx,
) {
  const release = value.steps[0]?.phase === "release-handoff";
  if (
    value.binding.maintenanceId !== value.maintenanceId ||
    (release
      ? value.steps.length !== 1 ||
        value.steps[0]?.prerequisites.length !== 0 ||
        value.handoff !== null ||
        (value.release?.outcome != null && value.steps[0]?.state !== "terminal")
      : value.steps[0]?.phase !== "configuration-commit" ||
        value.release !== null ||
        (value.releaseRefusal ?? null) !== null ||
        value.settlementRefusedAt !== null ||
        value.steps.some((step) => step.phase === "release-handoff")) ||
    value.steps.filter((step) => step.phase === "configuration-commit").length > 1 ||
    value.steps.filter((step) => step.phase === "maintenance-handoff").length > 1 ||
    value.steps.some(
      (step, index) =>
        step.ordinal !== index ||
        (step.phase === "maintenance-handoff" && index !== value.steps.length - 1) ||
        new Set(step.prerequisites).size !== step.prerequisites.length ||
        step.prerequisites.some((prior) => prior >= index) ||
        (step.state === "terminal") !== (step.outcome !== undefined) ||
        step.serviceIds.some((id) => !value.serviceIds.includes(id)),
    )
  )
    context.addIssue({ code: "custom", message: "Invalid maintenance record" });
}

/** The record as this release writes it and as operation results carry it. */
export const maintenanceRecordSchema =
  maintenanceRecordObjectSchema.superRefine(checkMaintenancePlan);
export type MaintenanceRecord = z.infer<typeof maintenanceRecordSchema>;

/**
 * The record as the agent reads it from its state: every object, at every
 * depth, keeps fields a later release added, so an agent of this release can
 * read a record a later one wrote after a rollback. Act on it only through
 * `toMaintenanceResult`.
 */
export const persistedMaintenanceRecordSchema = (
  looseCopy(maintenanceRecordObjectSchema) as z.ZodType<MaintenanceRecord & Record<string, unknown>>
).superRefine(checkMaintenancePlan);
export type PersistedMaintenanceRecord = z.infer<typeof persistedMaintenanceRecordSchema>;

/** The known fields of a persisted record, checked as this release writes them. */
export function toMaintenanceResult(record: unknown): MaintenanceRecord {
  return maintenanceRecordSchema.parse(knownFields(maintenanceRecordObjectSchema, record));
}

/**
 * `next` with the fields of `previous` this release does not know put back, at
 * every depth: a record a later release wrote keeps what that release added
 * when this one writes it back after a rollback, so the later release reads
 * its own fields again. Known fields always come from `next`.
 */
function keepLaterFields(previous: unknown, next: unknown): unknown {
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (object(previous) && object(next)) {
    const merged: Record<string, unknown> = { ...previous };
    for (const [key, value] of Object.entries(next))
      merged[key] = keepLaterFields(previous[key], value);
    return merged;
  }
  if (Array.isArray(previous) && Array.isArray(next))
    return next.map((value, index) => keepLaterFields(previous[index], value));
  return next;
}

export type MaintenanceEvent =
  /** The data-manager answered the fence preparation. */
  | { type: "fence_prepared"; fence: DataConfigurationFenceReceipt }
  /** The fence child settled without effect (data-manager refused, nothing written). */
  | { type: "fence_not_prepared" }
  /** Retries are exhausted and the fence child's outcome is unknown. */
  | { type: "fence_unknown" }
  /** The agent restarted; `fenceDelegated` says whether the fence child was delegated. */
  | { type: "startup"; fenceDelegated: boolean }
  | { type: "apply"; apiJobId: string }
  /** `settle{abandon}` or a cancel before any step started. */
  | { type: "abandon" }
  /** The agent's own check: a maintenance with no step attempted ends at its deadline. */
  | { type: "deadline_passed" }
  | { type: "step_start"; ordinal: number }
  | {
      type: "step_terminal";
      ordinal: number;
      outcome: MaintenanceStepOutcome;
      /** The generation step's committed revision. */
      appliedRevisionId?: string;
      /** A release launch's refusal message, when it was refused before any update record. */
      refusal?: string;
    }
  | { type: "handoff_launched"; containerId: string | null }
  | { type: "helper_exited"; outcome: MaintenanceStepOutcome }
  | { type: "cancel" }
  | { type: "settle_complete" }
  | { type: "fence_settled"; fence: DataConfigurationFenceReceipt }
  /** Data-manager refused the settlement for good (it has no such fence, or
   * settled it otherwise): the agent stops sending it; an operator resolves. */
  | { type: "settlement_refused" }
  /** `openmapx control resolve` after the operator checked the host. */
  | { type: "resolve"; as: "committed" | "failed" }
  /** The operator's resolution ends a settlement data-manager refused for good. */
  | { type: "operator_settled" }
  /** The agent launched the release helper's first attempt of the update. */
  | {
      type: "release_launched";
      updateId: string;
      attemptId: string;
      attemptNumber: number;
      containerId: string | null;
    }
  /** The newest attempt of the update ended with this outcome. `currentRevisionId`
   * is the generation current when the agent read the outcome; it decides the
   * fence outcome of `unknown`. */
  | {
      type: "release_exited";
      outcome: ReleaseOutcome;
      committedRevisionId: string | null;
      failedService: string | null;
      message: string | null;
      currentRevisionId: string | null;
    }
  /** The agent launched the one `resolve` attempt after an attempt ended without an outcome. */
  | {
      type: "release_resolve_launched";
      attemptId: string;
      attemptNumber: number;
      containerId: string | null;
    }
  /** The committed generation's data links, applied after the fence settled. */
  | { type: "release_hardlinks"; result: "unchanged" | "applied" | "failed" }
  /** The data links a settled `partial` or `unknown` release owed, applied once a
   * later `finish` attempt of its update ended `committed`. */
  | { type: "release_finish_hardlinks"; result: "unchanged" | "applied" | "failed" }
  /** The data links a settled release still owed (see {@link releaseLinksOwed}),
   * applied by a later configuration maintenance that committed, as a converge's. */
  | { type: "converge_hardlinks"; result: "unchanged" | "applied" | "failed" };

export type MaintenanceEffect =
  | { type: "prepare_fence" }
  | { type: "release_lease" }
  /** The caller records `step_start` for this step next. */
  | { type: "start_step"; ordinal: number }
  | { type: "dispatch_step"; ordinal: number }
  | { type: "apply_succeeded"; handoff: "running" | null }
  | { type: "apply_failed"; outcome: MaintenanceStepOutcome }
  | { type: "settle_fence"; outcome: MaintenanceFenceOutcome }
  | { type: "watch_helper" }
  | { type: "cancel_lease" }
  | { type: "reopen_admissions" }
  /** The agent restarted with the release helper's step attempted: observe the update. */
  | { type: "watch_release_helper" }
  /** The fence settled for a committed release: apply that generation's data links
   * while the maintenance's lease still holds data-manager. */
  | { type: "apply_release_hardlinks"; revisionId: string };

export type MaintenanceRefusal = "busy" | "conflict" | "expired" | "recovery_required";
export class MaintenanceTransitionRefused extends Error {
  constructor(readonly reason: MaintenanceRefusal) {
    super(`Configuration maintenance refused: ${reason}`);
    this.name = "MaintenanceTransitionRefused";
  }
}

export interface MaintenanceTransition {
  record: MaintenanceRecord;
  effects: MaintenanceEffect[];
  /** False when nothing changed: the caller writes nothing. */
  changed: boolean;
}

function refuse(reason: MaintenanceRefusal): never {
  throw new MaintenanceTransitionRefused(reason);
}
const unresolved = (step: MaintenanceRecordStep) => step.state === "attempted";
const handoffStep = (record: MaintenanceRecord) =>
  record.steps.find((step) => step.phase === "maintenance-handoff");
/** Whether the record is a release maintenance: one step, the release helper's. */
export const isReleaseMaintenance = (record: Pick<MaintenanceRecord, "steps">) =>
  record.steps[0]?.phase === "release-handoff";

/** The next step whose prerequisites all committed, if every earlier step committed. */
function nextRunnable(record: MaintenanceRecord): MaintenanceRecordStep | undefined {
  const pending = record.steps.find((step) => step.state === "pending");
  if (
    !pending ||
    record.steps.some(
      (step) =>
        step.ordinal < pending.ordinal &&
        (step.state !== "terminal" || step.outcome !== "committed"),
    )
  )
    return undefined;
  return pending.prerequisites.every(
    (index) =>
      record.steps[index]?.state === "terminal" && record.steps[index].outcome === "committed",
  )
    ? pending
    : undefined;
}

/** The revision whose data links a committed release applies once its fence
 * settled, while they are still due; null otherwise. */
function releaseHardlinksDue(record: MaintenanceRecord): string | null {
  const release = record.release;
  return isReleaseMaintenance(record) &&
    record.fence?.state === "settled" &&
    release?.outcome === "committed" &&
    release.hardlinks === null
    ? release.committedRevisionId
    : null;
}

/**
 * Whether a settled release maintenance still owes its update's data links to
 * a converge: links recorded `failed` (a committed release's own, or those a
 * later finish applied), or none recorded on a `partial` or `unknown` release
 * whose update a host finish then committed (`finishedByHost`), which no agent
 * observes. Links a finish the agent launched owes are that finish's own.
 */
export function releaseLinksOwed(
  record: Pick<MaintenanceRecord, "state" | "release">,
  finishedByHost: boolean,
): boolean {
  const release = record.release;
  if (record.state !== "settled" || !release) return false;
  if (release.hardlinks === "failed") return true;
  return (
    release.hardlinks === null &&
    finishedByHost &&
    (release.outcome === "partial" || release.outcome === "unknown")
  );
}

/**
 * The fence outcome a settlement sends. A release's outcome decides it:
 * `committed` and `partial` leave the new generation applied, `contained` and
 * `rolled_back` the previous one, and `unknown` counts as applied only while
 * the generation the helper committed is current.
 */
function settlementOutcome(
  record: MaintenanceRecord,
  currentRevisionId: string | null = null,
): MaintenanceFenceOutcome {
  const release = record.release;
  if (isReleaseMaintenance(record) && release?.outcome) {
    if (release.outcome === "committed" || release.outcome === "partial") return "applied";
    if (release.outcome === "unknown")
      return release.committedRevisionId !== null &&
        currentRevisionId === release.committedRevisionId
        ? "applied"
        : "contained";
    return "contained";
  }
  return generationOutcome(record);
}

/** The fence outcome the record's generation implies. */
function generationOutcome(record: MaintenanceRecord): MaintenanceFenceOutcome {
  return record.generation === "committed"
    ? "applied"
    : record.generation === "not_started"
      ? "unused"
      : "contained";
}

/** Applies one event. Throws MaintenanceTransitionRefused, without a write, for
 * every pair the table does not list. `now` is an ISO time; `nowMs` the same
 * instant for deadline checks. The input may be a record a later release
 * wrote: the table acts on its known fields, and a changed record keeps the
 * fields it does not know (see {@link keepLaterFields}). */
export function transitionMaintenance(
  input: MaintenanceRecord | PersistedMaintenanceRecord,
  event: MaintenanceEvent,
  now: Date,
): MaintenanceTransition {
  const persisted = persistedMaintenanceRecordSchema.parse(input);
  const record = structuredClone(toMaintenanceResult(persisted));
  const iso = now.toISOString();
  const effects: MaintenanceEffect[] = [];
  const unchanged = (): MaintenanceTransition => ({ record: input, effects: [], changed: false });
  const enterSettling = (outcome: MaintenanceFenceOutcome) => {
    record.state = "settling";
    record.fenceOutcome = outcome;
    effects.push({ type: "settle_fence", outcome });
  };
  const settleRelease = () => {
    record.state = "settled";
    record.settledAt = iso;
    effects.push({ type: "release_lease" });
  };
  const step = (ordinal: number) => record.steps[ordinal] ?? refuse("conflict");

  switch (event.type) {
    case "fence_prepared":
      if (record.state !== "preparing") refuse("conflict");
      if (
        event.fence.maintenanceId !== record.maintenanceId ||
        event.fence.candidateId !== record.binding.candidateId ||
        event.fence.state !== "prepared"
      )
        refuse("conflict");
      record.fence = dataConfigurationFenceReceiptSchema.parse(event.fence);
      record.state = "prepared";
      break;
    case "fence_not_prepared":
      if (record.state !== "preparing") refuse("conflict");
      settleRelease();
      break;
    case "fence_unknown":
      if (record.state !== "preparing") refuse("conflict");
      record.state = "recovery_required";
      break;
    case "startup":
      if (record.state === "preparing") {
        if (event.fenceDelegated) record.state = "recovery_required";
        else settleRelease();
        break;
      }
      if (record.state === "applying") {
        if (isReleaseMaintenance(record) && record.steps[0]?.state === "attempted") {
          // The helper outlives the agent: the agent of either release observes the update.
          effects.push({ type: "watch_release_helper" });
          return { record: input, effects, changed: false };
        }
        const handoff = handoffStep(record);
        if (handoff?.state === "attempted") {
          effects.push({ type: "watch_helper" });
          return { record: input, effects, changed: false };
        }
        if (record.steps.some(unresolved)) {
          record.state = "recovery_required";
          break;
        }
      }
      if (record.state === "settling" && isReleaseMaintenance(record)) {
        // `settle_complete` repeats nothing for a release maintenance, so this
        // re-issues its outstanding settlement step: the fence settlement while
        // data-manager has not settled it (unless it refused for good), then the
        // committed generation's data links. Both are idempotent, and once the
        // links are recorded the record is settled and nothing is re-issued.
        const revisionId = releaseHardlinksDue(record);
        if (revisionId !== null) effects.push({ type: "apply_release_hardlinks", revisionId });
        else if (
          record.fence?.state !== "settled" &&
          record.fenceOutcome !== null &&
          record.settlementRefusedAt === null
        )
          effects.push({ type: "settle_fence", outcome: record.fenceOutcome });
        return { record: input, effects, changed: false };
      }
      return unchanged();
    case "apply": {
      if (record.state === "applying" && event.apiJobId === record.apiJobId) return unchanged();
      if (record.state !== "prepared") refuse(record.state === "preparing" ? "busy" : "conflict");
      if (event.apiJobId !== record.apiJobId) refuse("conflict");
      if (record.cancelRequestedAt) refuse("conflict");
      if (now.getTime() >= record.prepare.deadlineAt) refuse("expired");
      record.state = "applying";
      const first = nextRunnable(record);
      if (first) effects.push({ type: "start_step", ordinal: first.ordinal });
      break;
    }
    case "abandon":
      if (record.state === "settling" || record.state === "settled") return unchanged();
      if (record.state !== "prepared" && record.state !== "applying") refuse("busy");
      if (record.steps.some((value) => value.state !== "pending")) refuse("conflict");
      enterSettling("unused");
      break;
    case "deadline_passed":
      if (
        (record.state !== "prepared" && record.state !== "applying") ||
        record.steps.some((value) => value.state !== "pending") ||
        now.getTime() < record.prepare.deadlineAt
      )
        return unchanged();
      enterSettling("unused");
      break;
    case "step_start": {
      const target = step(event.ordinal);
      if (record.state !== "applying" || record.cancelRequestedAt) refuse("conflict");
      if (nextRunnable(record)?.ordinal !== target.ordinal) refuse("conflict");
      target.state = "attempted";
      if (target.phase === "maintenance-handoff") {
        const { handoffId } = target.operation as { handoffId?: string };
        if (!handoffId) refuse("conflict");
        record.handoff = { handoffId, containerId: null };
      }
      effects.push({ type: "dispatch_step", ordinal: target.ordinal });
      break;
    }
    case "step_terminal": {
      const target = step(event.ordinal);
      if (target.state === "terminal" && target.outcome === event.outcome) return unchanged();
      if (record.state !== "applying" || target.state !== "attempted") refuse("conflict");
      if (target.phase === "maintenance-handoff") refuse("conflict");
      if (target.phase === "release-handoff") {
        // Only a launch refused before any update record was written ends here;
        // every launched attempt ends with the helper's outcome.
        if (record.release !== null || event.outcome !== "failed_without_effect")
          refuse("conflict");
        target.state = "terminal";
        target.outcome = event.outcome;
        if (event.refusal) record.releaseRefusal = event.refusal.slice(0, 1024);
        record.generation = "not_committed";
        record.followUp = "contained";
        effects.push({ type: "apply_failed", outcome: event.outcome });
        break;
      }
      if (event.outcome === "unknown") {
        target.state = "terminal";
        target.outcome = "unknown";
        if (target.phase === "configuration-commit") record.generation = "unknown";
        record.followUp = "unknown";
        record.state = "recovery_required";
        break;
      }
      target.state = "terminal";
      target.outcome = event.outcome;
      if (target.phase === "configuration-commit") {
        if (event.outcome === "committed") {
          if (event.appliedRevisionId !== record.binding.revisionId) refuse("conflict");
          record.generation = "committed";
          record.appliedRevisionId = record.binding.revisionId;
        } else record.generation = "not_committed";
      }
      if (event.outcome !== "committed") {
        record.followUp = "contained";
        effects.push({ type: "apply_failed", outcome: event.outcome });
        break;
      }
      const next = record.cancelRequestedAt ? undefined : nextRunnable(record);
      if (next) effects.push({ type: "start_step", ordinal: next.ordinal });
      else if (record.steps.every((value) => value.outcome === "committed")) {
        record.followUp = "complete";
        effects.push({ type: "apply_succeeded", handoff: null });
      } else {
        record.followUp = "contained";
        effects.push({ type: "apply_failed", outcome: "contained" });
      }
      break;
    }
    case "handoff_launched": {
      const handoff = handoffStep(record);
      const launched = record.handoff;
      if (record.state !== "applying" || handoff?.state !== "attempted" || !launched)
        refuse("conflict");
      if (launched.containerId === event.containerId) return unchanged();
      record.handoff = { ...launched, containerId: event.containerId };
      effects.push({ type: "apply_succeeded", handoff: "running" });
      break;
    }
    case "helper_exited": {
      const handoff = handoffStep(record);
      if (handoff?.state === "terminal" && handoff.outcome === event.outcome) return unchanged();
      if (!handoff || record.state !== "applying" || handoff.state !== "attempted")
        refuse("conflict");
      handoff.state = "terminal";
      handoff.outcome = event.outcome;
      record.followUp =
        event.outcome === "committed"
          ? "complete"
          : event.outcome === "unknown"
            ? "unknown"
            : "contained";
      if (event.outcome === "unknown") record.state = "recovery_required";
      effects.push({ type: "reopen_admissions" });
      break;
    }
    case "cancel":
      if (record.state === "prepared") {
        enterSettling("unused");
        break;
      }
      if (record.state !== "applying") return unchanged();
      if (record.cancelRequestedAt) return unchanged();
      record.cancelRequestedAt = iso;
      effects.push({ type: "cancel_lease" });
      break;
    case "settle_complete":
      if (record.state === "settled") return unchanged();
      // A release maintenance settles itself once the helper's outcome is known,
      // so the caller's settle repeats nothing and the fence settles once.
      if (record.state === "settling" && isReleaseMaintenance(record)) return unchanged();
      if (record.state === "settling") {
        // Entering settling chooses the outcome; a settling record without one is inconsistent.
        const outcome = record.fenceOutcome;
        if (outcome === null) refuse("conflict");
        effects.push({ type: "settle_fence", outcome });
        return { record: input, effects, changed: false };
      }
      if (record.state === "recovery_required") refuse("recovery_required");
      if (record.state !== "applying") refuse("busy");
      if (record.steps.some(unresolved)) refuse("busy");
      if (record.followUp === "not_started")
        record.followUp = record.generation === "not_started" ? "not_started" : "contained";
      enterSettling(settlementOutcome(record));
      break;
    case "fence_settled": {
      if (record.state === "settled") return unchanged();
      if (record.state !== "settling") refuse("conflict");
      // A release maintenance waits for its data links after the fence settled;
      // a repeated settlement must not apply them twice.
      if (isReleaseMaintenance(record) && record.fence?.state === "settled") return unchanged();
      if (
        event.fence.maintenanceId !== record.maintenanceId ||
        event.fence.candidateId !== record.binding.candidateId ||
        event.fence.state !== "settled"
      )
        refuse("conflict");
      if (record.steps.some(unresolved)) refuse("busy");
      record.fence = dataConfigurationFenceReceiptSchema.parse(event.fence);
      const revisionId = releaseHardlinksDue(record);
      if (revisionId !== null) effects.push({ type: "apply_release_hardlinks", revisionId });
      else settleRelease();
      break;
    }
    case "release_launched": {
      const target = record.steps[0];
      if (!isReleaseMaintenance(record) || record.state !== "applying" || !target)
        refuse("conflict");
      if (target.state !== "attempted") refuse("conflict");
      const launched = record.release;
      if (launched) {
        if (launched.updateId !== event.updateId || launched.attemptId !== event.attemptId)
          refuse("conflict");
        if (launched.containerId === event.containerId) return unchanged();
        launched.containerId = event.containerId;
        break;
      }
      if (event.attemptNumber < 1) refuse("conflict");
      record.release = {
        updateId: event.updateId,
        attemptId: event.attemptId,
        attemptNumber: event.attemptNumber,
        containerId: event.containerId,
        resolveAttempts: 0,
        outcome: null,
        committedRevisionId: null,
        failedService: null,
        message: null,
        hardlinks: null,
      };
      effects.push({ type: "apply_succeeded", handoff: "running" });
      break;
    }
    case "release_resolve_launched": {
      const launched = record.release;
      if (
        !isReleaseMaintenance(record) ||
        record.state !== "applying" ||
        record.steps[0]?.state !== "attempted" ||
        !launched ||
        launched.outcome !== null
      )
        refuse("conflict");
      if (launched.attemptId === event.attemptId) {
        if (launched.resolveAttempts !== 1) refuse("conflict");
        if (launched.containerId === event.containerId) return unchanged();
        launched.containerId = event.containerId;
        break;
      }
      // An update gets one `resolve` attempt; after it the outcome is unknown.
      if (launched.resolveAttempts !== 0 || event.attemptNumber <= (launched.attemptNumber ?? 0))
        refuse("conflict");
      launched.attemptId = event.attemptId;
      launched.attemptNumber = event.attemptNumber;
      launched.containerId = event.containerId;
      launched.resolveAttempts = 1;
      break;
    }
    case "release_exited": {
      const target = record.steps[0];
      const launched = record.release;
      if (!isReleaseMaintenance(record) || !target || !launched) refuse("conflict");
      if (launched.outcome !== null) {
        if (
          launched.outcome === event.outcome &&
          launched.committedRevisionId === event.committedRevisionId
        )
          return unchanged();
        refuse("conflict");
      }
      if (record.state !== "applying" || target.state !== "attempted") refuse("conflict");
      const applied = event.outcome === "committed" || event.outcome === "partial";
      if (
        event.outcome === "reverted" ||
        (applied && event.committedRevisionId === null) ||
        (event.committedRevisionId !== null &&
          !revision.safeParse(event.committedRevisionId).success)
      )
        refuse("conflict");
      launched.outcome = event.outcome;
      launched.committedRevisionId = event.committedRevisionId;
      launched.failedService = event.failedService;
      launched.message = event.message;
      target.state = "terminal";
      // `partial` leaves the step `contained` (its work did not complete) while
      // the generation is `committed`; `release.outcome` is the authority.
      target.outcome =
        event.outcome === "committed"
          ? "committed"
          : event.outcome === "unknown"
            ? "unknown"
            : "contained";
      record.generation = applied
        ? "committed"
        : event.outcome === "unknown"
          ? "unknown"
          : "not_committed";
      record.appliedRevisionId = applied ? event.committedRevisionId : null;
      record.followUp =
        event.outcome === "committed"
          ? "complete"
          : event.outcome === "unknown"
            ? "unknown"
            : "contained";
      // The open update record, not this maintenance, holds an unfinished
      // release: the maintenance settles whatever the outcome.
      enterSettling(settlementOutcome(record, event.currentRevisionId));
      break;
    }
    case "release_hardlinks": {
      if (record.state === "settled") return unchanged();
      const launched = record.release;
      if (
        record.state !== "settling" ||
        !launched ||
        launched.outcome !== "committed" ||
        launched.hardlinks !== null ||
        record.fence?.state !== "settled"
      )
        refuse("conflict");
      launched.hardlinks = event.result;
      settleRelease();
      break;
    }
    case "release_finish_hardlinks": {
      const launched = record.release;
      if (
        record.state !== "settled" ||
        !launched ||
        (launched.outcome !== "partial" && launched.outcome !== "unknown")
      )
        refuse("conflict");
      // Recorded once: whatever a repeat reports, the first result stands.
      if (launched.hardlinks !== null) return unchanged();
      launched.hardlinks = event.result;
      break;
    }
    case "converge_hardlinks": {
      const launched = record.release;
      if (record.state !== "settled" || !launched) refuse("conflict");
      // Applied once: a later converge changes nothing.
      if (launched.hardlinks === "applied" || launched.hardlinks === "unchanged")
        return unchanged();
      if (
        launched.hardlinks === null &&
        launched.outcome !== "partial" &&
        launched.outcome !== "unknown"
      )
        refuse("conflict");
      if (launched.hardlinks === event.result) return unchanged();
      launched.hardlinks = event.result;
      break;
    }
    case "settlement_refused":
      if (record.state === "recovery_required") return unchanged();
      if (record.state !== "settling") refuse("conflict");
      if (isReleaseMaintenance(record)) {
        // A release maintenance never needs recovery: its outcome is the
        // helper's. It stays settling, the agent stops sending the settlement,
        // and the operator's resolution settles the fence; the agent then
        // finishes what follows it.
        if (record.settlementRefusedAt !== null) return unchanged();
        record.settlementRefusedAt = iso;
        break;
      }
      record.state = "recovery_required";
      break;
    case "operator_settled": {
      if (record.state === "settled") return unchanged();
      if (record.state !== "settling") refuse("conflict");
      // The data links a committed release still owed are not applied once the
      // operator settled it: they are recorded failed, for the converge to apply.
      const launched = record.release;
      if (launched?.outcome === "committed" && launched.hardlinks === null)
        launched.hardlinks = "failed";
      settleRelease();
      break;
    }
    case "resolve": {
      if (record.state !== "recovery_required") refuse("conflict");
      const release = isReleaseMaintenance(record);
      for (const value of record.steps)
        if (value.state === "attempted" || value.outcome === "unknown") {
          value.state = "terminal";
          value.outcome = event.as === "committed" ? "committed" : "contained";
        }
      if (record.generation === "unknown")
        record.generation = event.as === "committed" ? "committed" : "not_committed";
      if (record.generation === "committed" && !record.appliedRevisionId) {
        // A release commits the generation its helper rendered, never the
        // candidate's; without that revision it cannot be resolved as committed.
        const applied = release ? record.release?.committedRevisionId : record.binding.revisionId;
        if (!applied) refuse("conflict");
        record.appliedRevisionId = applied;
      }
      if (record.generation !== "not_started")
        record.followUp = event.as === "committed" ? "complete" : "contained";
      // The resolved generation decides the fence, a release's too: the operator
      // checked which generation is current, which the helper's `unknown` cannot say.
      enterSettling(generationOutcome(record));
      break;
    }
  }
  record.sequence += 1;
  record.updatedAt = iso;
  return {
    record: keepLaterFields(persisted, maintenanceRecordSchema.parse(record)) as MaintenanceRecord,
    effects,
    changed: true,
  };
}

/** Whether the fence and the lease may be released: no step is attempted and unfinished. */
export function maintenanceStepsResolved(record: MaintenanceRecord): boolean {
  return !record.steps.some(unresolved);
}
