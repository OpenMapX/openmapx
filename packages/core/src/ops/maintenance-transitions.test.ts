import { describe, expect, it } from "vitest";
import {
  type MaintenanceEvent,
  type MaintenanceRecord,
  MaintenanceTransitionRefused,
  maintenanceRecordSchema,
  maintenanceStepsResolved,
  releaseLinksOwed,
  transitionMaintenance,
} from "./configuration-maintenance-record";

const maintenanceId = "11111111-1111-4111-8111-111111111111";
const candidateId = "22222222-2222-4222-8222-222222222222";
const apiJobId = "44444444-4444-4444-8444-444444444444";
const handoffId = "55555555-5555-4555-8555-555555555555";
const revisionId = `cfg1_${"e".repeat(43)}`;
const deadlineAt = 1_000_000;
const now = new Date(500_000);
const later = new Date(deadlineAt + 1);

function fence(state: "prepared" | "settled") {
  return {
    maintenanceId,
    candidateId,
    ownerPrepare: prepare,
    planDigest: "1".repeat(64),
    revisionId,
    hardlinkPlanDigest: null,
    fenceId: "66666666-6666-4666-8666-666666666666",
    sequence: state === "prepared" ? 0 : 1,
    state,
  };
}
const prepare = {
  executor: "ops-agent" as const,
  principal: "api" as const,
  executionId: "job1_originalPrepare0001",
  operationKey: "opk1_originalPrepare0001",
  operationFingerprint: "a".repeat(64),
  fingerprint: "b".repeat(64),
  deadlineAt,
};
const generation = {
  kind: "vault.apply" as const,
  serviceId: "data-manager",
  revisionId,
  payloadDigest: "d".repeat(64),
  maintenanceId,
  candidateId,
  expectedCurrentRevisionId: `cfg1_${"d".repeat(43)}`,
  expectedSourceRevision: "33333333-3333-4333-8333-333333333333",
  coordinatorMode: "ensure-running" as const,
};

function record(options: { handoff?: boolean } = {}): MaintenanceRecord {
  const serviceIds = ["data-manager", "motis"];
  const steps: MaintenanceRecord["steps"] = [
    {
      phase: "configuration-commit",
      ordinal: 0,
      operation: generation,
      operationKey: "opk1_originalStep00000001",
      serviceIds,
      prerequisites: [],
      state: "pending",
    },
    {
      phase: "maintenance-recreate",
      ordinal: 1,
      operation: {
        kind: "service.recreate",
        serviceId: "motis",
        expectedConfigurationRevisionId: revisionId,
        maintenanceId,
        planDigest: "1".repeat(64),
      },
      operationKey: "opk1_originalStep00000002",
      serviceIds,
      prerequisites: [0],
      state: "pending",
    },
  ];
  if (options.handoff)
    steps.push({
      phase: "maintenance-handoff",
      ordinal: 2,
      operation: {
        kind: "configurationHandoff.prepare",
        maintenanceId,
        candidateId,
        handoffId,
        previewFingerprint: "7".repeat(64),
        serviceIds: ["api"],
        expectedImageIdentities: { api: `sha256:${"8".repeat(64)}` },
        mode: { kind: "configuration" },
        expectedCurrentRevisionId: revisionId,
        planDigest: "1".repeat(64),
      },
      operationKey: "opk1_originalStep00000003",
      serviceIds: ["api"],
      prerequisites: [1],
      state: "pending",
    });
  return {
    version: 1,
    maintenanceId,
    prepare,
    apiJobId,
    leaseId: "77777777-7777-4777-8777-777777777777",
    binding: {
      maintenanceId,
      candidateId,
      applyOperationKey: "opk1_originalStep00000001",
      applyOperationFingerprint: "c".repeat(64),
      expectedCurrentRevisionId: generation.expectedCurrentRevisionId,
      revisionId,
      expectedSourceRevision: generation.expectedSourceRevision,
      coordinatorMode: "ensure-running",
      followUp: options.handoff ? "platform-apply" : "service-apply",
    },
    serviceIds: options.handoff ? ["api", "data-manager", "motis"] : serviceIds,
    steps,
    fence: null,
    handoff: null,
    release: null,
    state: "preparing",
    generation: "not_started",
    appliedRevisionId: null,
    followUp: "not_started",
    fenceOutcome: null,
    settlementRefusedAt: null,
    cancelRequestedAt: null,
    sequence: 0,
    updatedAt: now.toISOString(),
    settledAt: null,
  };
}

/** Runs events in order and returns the last transition. */
function run(start: MaintenanceRecord, ...events: MaintenanceEvent[]) {
  let current = { record: start, effects: [] as unknown[], changed: false };
  for (const event of events) current = transitionMaintenance(current.record, event, now);
  return current;
}
const prepared = (options?: { handoff?: boolean }) =>
  run(record(options), { type: "fence_prepared", fence: fence("prepared") }).record;
const refusal = (start: MaintenanceRecord, event: MaintenanceEvent, at = now) => {
  try {
    transitionMaintenance(start, event, at);
  } catch (error) {
    expect(error).toBeInstanceOf(MaintenanceTransitionRefused);
    return (error as MaintenanceTransitionRefused).reason;
  }
  throw Error("Transition was not refused");
};

describe("configuration maintenance transitions", () => {
  it("prepares, applies every step, settles and then releases", () => {
    let t = run(record(), { type: "fence_prepared", fence: fence("prepared") });
    expect(t.record.state).toBe("prepared");
    expect(t.effects).toEqual([]);
    t = run(t.record, { type: "apply", apiJobId });
    expect(t.record.state).toBe("applying");
    expect(t.effects).toEqual([{ type: "start_step", ordinal: 0 }]);
    t = run(t.record, { type: "step_start", ordinal: 0 });
    expect(t.record.steps[0]?.state).toBe("attempted");
    expect(t.effects).toEqual([{ type: "dispatch_step", ordinal: 0 }]);
    t = run(t.record, {
      type: "step_terminal",
      ordinal: 0,
      outcome: "committed",
      appliedRevisionId: revisionId,
    });
    expect(t.record).toMatchObject({ generation: "committed", appliedRevisionId: revisionId });
    expect(t.effects).toEqual([{ type: "start_step", ordinal: 1 }]);
    t = run(
      t.record,
      { type: "step_start", ordinal: 1 },
      { type: "step_terminal", ordinal: 1, outcome: "committed" },
    );
    expect(t.record.followUp).toBe("complete");
    expect(t.effects).toEqual([{ type: "apply_succeeded", handoff: null }]);
    t = run(t.record, { type: "settle_complete" });
    expect(t.record).toMatchObject({ state: "settling", fenceOutcome: "applied" });
    expect(t.effects).toEqual([{ type: "settle_fence", outcome: "applied" }]);
    t = run(t.record, { type: "fence_settled", fence: fence("settled") });
    expect(t.record.state).toBe("settled");
    expect(t.record.settledAt).toBe(now.toISOString());
    expect(t.effects).toEqual([{ type: "release_lease" }]);
  });

  it("settles a failed fence preparation and releases, or holds an unknown one", () => {
    const failed = run(record(), { type: "fence_not_prepared" });
    expect(failed.record.state).toBe("settled");
    expect(failed.effects).toEqual([{ type: "release_lease" }]);
    const unknown = run(record(), { type: "fence_unknown" });
    expect(unknown.record.state).toBe("recovery_required");
    expect(unknown.effects).toEqual([]);
  });

  it("decides a restarted preparation by whether the fence child was delegated", () => {
    expect(run(record(), { type: "startup", fenceDelegated: false }).record.state).toBe("settled");
    const delegated = run(record(), { type: "startup", fenceDelegated: true });
    expect(delegated.record.state).toBe("recovery_required");
    expect(delegated.effects).toEqual([]);
  });

  it("gives recovery_required on startup with a non-handoff step attempted", () => {
    const attempted = run(
      prepared(),
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
    );
    const restarted = run(attempted.record, { type: "startup", fenceDelegated: true });
    expect(restarted.record.state).toBe("recovery_required");
    expect(refusal(restarted.record, { type: "settle_complete" })).toBe("recovery_required");
  });

  it("watches the helper on startup with the handoff attempted and changes nothing", () => {
    const launched = run(
      prepared({ handoff: true }),
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
      { type: "step_terminal", ordinal: 0, outcome: "committed", appliedRevisionId: revisionId },
      { type: "step_start", ordinal: 1 },
      { type: "step_terminal", ordinal: 1, outcome: "committed" },
      { type: "step_start", ordinal: 2 },
    );
    expect(launched.record.handoff).toEqual({ handoffId, containerId: null });
    const restarted = run(launched.record, { type: "startup", fenceDelegated: true });
    expect(restarted.changed).toBe(false);
    expect(restarted.record.state).toBe("applying");
    expect(restarted.effects).toEqual([{ type: "watch_helper" }]);
  });

  it("succeeds apply with the handoff running and settles only once the helper exited", () => {
    let t = run(
      prepared({ handoff: true }),
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
      { type: "step_terminal", ordinal: 0, outcome: "committed", appliedRevisionId: revisionId },
      { type: "step_start", ordinal: 1 },
      { type: "step_terminal", ordinal: 1, outcome: "committed" },
    );
    expect(t.effects).toEqual([{ type: "start_step", ordinal: 2 }]);
    t = run(
      t.record,
      { type: "step_start", ordinal: 2 },
      { type: "handoff_launched", containerId: "c1" },
    );
    expect(t.effects).toEqual([{ type: "apply_succeeded", handoff: "running" }]);
    expect(refusal(t.record, { type: "settle_complete" })).toBe("busy");
    expect(refusal(t.record, { type: "step_terminal", ordinal: 2, outcome: "committed" })).toBe(
      "conflict",
    );
    const done = run(t.record, { type: "helper_exited", outcome: "committed" });
    expect(done.record.followUp).toBe("complete");
    expect(done.effects).toEqual([{ type: "reopen_admissions" }]);
    expect(run(done.record, { type: "settle_complete" }).effects).toEqual([
      { type: "settle_fence", outcome: "applied" },
    ]);
    const contained = run(t.record, { type: "helper_exited", outcome: "contained" });
    expect(contained.record).toMatchObject({ state: "applying", followUp: "contained" });
    const unknown = run(t.record, { type: "helper_exited", outcome: "unknown" });
    expect(unknown.record.state).toBe("recovery_required");
    expect(unknown.effects).toEqual([{ type: "reopen_admissions" }]);
  });

  it("fails apply on a contained generation and leaves later steps pending", () => {
    const t = run(
      prepared(),
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
      { type: "step_terminal", ordinal: 0, outcome: "failed_without_effect" },
    );
    expect(t.record).toMatchObject({ generation: "not_committed", followUp: "contained" });
    expect(t.record.steps[1]?.state).toBe("pending");
    expect(t.effects).toEqual([{ type: "apply_failed", outcome: "failed_without_effect" }]);
    expect(refusal(t.record, { type: "step_start", ordinal: 1 })).toBe("conflict");
    expect(run(t.record, { type: "settle_complete" }).effects).toEqual([
      { type: "settle_fence", outcome: "contained" },
    ]);
  });

  it("holds an unknown step for recovery and resolves it as the operator says", () => {
    const t = run(
      prepared(),
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
      { type: "step_terminal", ordinal: 0, outcome: "unknown" },
    );
    expect(t.record).toMatchObject({ state: "recovery_required", generation: "unknown" });
    expect(t.effects).toEqual([]);
    const committed = run(t.record, { type: "resolve", as: "committed" });
    expect(committed.record).toMatchObject({
      state: "settling",
      generation: "committed",
      appliedRevisionId: revisionId,
    });
    expect(committed.effects).toEqual([{ type: "settle_fence", outcome: "applied" }]);
    const failed = run(t.record, { type: "resolve", as: "failed" });
    expect(failed.effects).toEqual([{ type: "settle_fence", outcome: "contained" }]);
  });

  it("abandons a prepared maintenance with no step attempted, by settle, cancel or deadline", () => {
    for (const event of [{ type: "abandon" }, { type: "cancel" }] as const) {
      const t = run(prepared(), event);
      expect(t.record).toMatchObject({ state: "settling", fenceOutcome: "unused" });
      expect(t.effects).toEqual([{ type: "settle_fence", outcome: "unused" }]);
    }
    const passed = transitionMaintenance(prepared(), { type: "deadline_passed" }, later);
    expect(passed.record).toMatchObject({ state: "settling", fenceOutcome: "unused" });
    expect(passed.effects).toEqual([{ type: "settle_fence", outcome: "unused" }]);
    // Before the deadline the check changes nothing.
    expect(run(prepared(), { type: "deadline_passed" }).changed).toBe(false);
    // An apply that stopped before its first step ends at the deadline too.
    const unstarted = transitionMaintenance(prepared(), { type: "apply", apiJobId }, now).record;
    expect(transitionMaintenance(unstarted, { type: "deadline_passed" }, later).record.state).toBe(
      "settling",
    );
    const attempted = run(
      prepared(),
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
    );
    expect(refusal(attempted.record, { type: "abandon" })).toBe("conflict");
    // A step attempted is never abandoned by the deadline: its outcome decides.
    expect(
      transitionMaintenance(attempted.record, { type: "deadline_passed" }, later).changed,
    ).toBe(false);
  });

  it("refuses apply after the deadline, for another job or after a cancel", () => {
    expect(refusal(prepared(), { type: "apply", apiJobId }, later)).toBe("expired");
    expect(
      refusal(prepared(), { type: "apply", apiJobId: "99999999-9999-4999-8999-999999999999" }),
    ).toBe("conflict");
    expect(refusal(record(), { type: "apply", apiJobId })).toBe("busy");
    const again = run(prepared(), { type: "apply", apiJobId }, { type: "apply", apiJobId });
    expect(again.changed).toBe(false);
  });

  it("starts no new step after a cancel and fails apply once the in-flight step ends", () => {
    let t = run(
      prepared(),
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
      { type: "cancel" },
    );
    expect(t.record.cancelRequestedAt).toBe(now.toISOString());
    expect(t.effects).toEqual([{ type: "cancel_lease" }]);
    t = run(t.record, {
      type: "step_terminal",
      ordinal: 0,
      outcome: "committed",
      appliedRevisionId: revisionId,
    });
    expect(t.effects).toEqual([{ type: "apply_failed", outcome: "contained" }]);
    expect(refusal(t.record, { type: "step_start", ordinal: 1 })).toBe("conflict");
    expect(run(t.record, { type: "settle_complete" }).effects).toEqual([
      { type: "settle_fence", outcome: "applied" },
    ]);
  });

  it("refuses settle while a step is attempted and repeats the fence settle while settling", () => {
    const attempted = run(
      prepared(),
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
    );
    expect(refusal(attempted.record, { type: "settle_complete" })).toBe("busy");
    expect(maintenanceStepsResolved(attempted.record)).toBe(false);
    const settling = run(prepared(), { type: "abandon" });
    const repeated = run(settling.record, { type: "settle_complete" });
    expect(repeated.changed).toBe(false);
    expect(repeated.effects).toEqual([{ type: "settle_fence", outcome: "unused" }]);
    const settled = run(settling.record, { type: "fence_settled", fence: fence("settled") });
    expect(run(settled.record, { type: "settle_complete" }).changed).toBe(false);
  });

  it("refuses every unlisted pair without changing the record", () => {
    const events: MaintenanceEvent[] = [
      { type: "fence_prepared", fence: fence("prepared") },
      { type: "fence_not_prepared" },
      { type: "fence_unknown" },
      { type: "apply", apiJobId },
      { type: "abandon" },
      { type: "step_start", ordinal: 0 },
      { type: "step_terminal", ordinal: 0, outcome: "committed", appliedRevisionId: revisionId },
      { type: "handoff_launched", containerId: "c1" },
      { type: "helper_exited", outcome: "committed" },
      { type: "cancel" },
      { type: "settle_complete" },
      { type: "fence_settled", fence: fence("settled") },
      { type: "resolve", as: "committed" },
    ];
    const settled = run(
      prepared(),
      { type: "abandon" },
      { type: "fence_settled", fence: fence("settled") },
    ).record;
    const states: Record<string, MaintenanceRecord> = {
      preparing: record(),
      prepared: prepared(),
      settled,
    };
    const listed: Record<string, string[]> = {
      preparing: ["fence_prepared", "fence_not_prepared", "fence_unknown"],
      prepared: ["fence_prepared", "apply", "abandon", "cancel"],
      settled: ["abandon", "cancel", "settle_complete", "fence_settled"],
    };
    for (const [name, start] of Object.entries(states)) {
      const before = JSON.stringify(start);
      for (const event of events) {
        let result: ReturnType<typeof transitionMaintenance> | undefined;
        try {
          result = transitionMaintenance(start, event, now);
        } catch (error) {
          expect(error).toBeInstanceOf(MaintenanceTransitionRefused);
        }
        if (result?.changed) expect(listed[name]).toContain(event.type);
        expect(JSON.stringify(start)).toBe(before);
      }
    }
    // A repeated preparation answer in prepared is a conflict, not a change.
    expect(refusal(prepared(), { type: "fence_prepared", fence: fence("prepared") })).toBe(
      "conflict",
    );
  });

  it("never releases while a step or the helper is unfinished", () => {
    const launched = run(
      prepared({ handoff: true }),
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
      { type: "step_terminal", ordinal: 0, outcome: "committed", appliedRevisionId: revisionId },
      { type: "step_start", ordinal: 1 },
      { type: "step_terminal", ordinal: 1, outcome: "committed" },
      { type: "step_start", ordinal: 2 },
      { type: "handoff_launched", containerId: "c1" },
    ).record;
    for (const event of [
      { type: "settle_complete" },
      { type: "abandon" },
      { type: "fence_settled", fence: fence("settled") },
    ] as MaintenanceEvent[])
      expect(() => transitionMaintenance(launched, event, now)).toThrow(
        MaintenanceTransitionRefused,
      );
  });
});

const updateId = "88888888-8888-4888-8888-888888888888";
const attemptId = "99999999-9999-4999-8999-999999999999";
const resolveAttemptId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const helperContainer = "f".repeat(64);
const committedRevisionId = `cfg1_${"n".repeat(43)}`;
const releaseStep: MaintenanceRecord["steps"][number] = {
  phase: "release-handoff",
  ordinal: 0,
  operation: {
    kind: "release-helper",
    maintenanceId,
    candidateId,
    releaseId: "1.1.0",
    manifestDigest: "9".repeat(64),
    planDigest: "1".repeat(64),
  },
  operationKey: "opk1_originalStep00000009",
  serviceIds: ["api", "data-manager", "motis"],
  prerequisites: [],
  state: "pending",
};

function releaseRecord(steps: MaintenanceRecord["steps"] = [releaseStep]): MaintenanceRecord {
  const base = record({ handoff: true });
  return {
    ...base,
    binding: { ...base.binding, followUp: "platform-apply" },
    steps: structuredClone(steps),
  };
}
const launched: MaintenanceEvent = {
  type: "release_launched",
  updateId,
  attemptId,
  attemptNumber: 1,
  containerId: helperContainer,
};
const exited = (
  outcome: "committed" | "contained" | "rolled_back" | "partial" | "unknown" | "reverted",
  applied: string | null,
  currentRevisionId: string | null = null,
): MaintenanceEvent => ({
  type: "release_exited",
  outcome,
  committedRevisionId: applied,
  failedService: outcome === "partial" ? "api" : null,
  message: null,
  currentRevisionId,
});
const fenceSettled: MaintenanceEvent = { type: "fence_settled", fence: fence("settled") };
const hardlinks = (result: "unchanged" | "applied" | "failed"): MaintenanceEvent => ({
  type: "release_hardlinks",
  result,
});
/** A release maintenance with its helper launched. */
const releaseRunning = () =>
  run(
    releaseRecord(),
    { type: "fence_prepared", fence: fence("prepared") },
    { type: "apply", apiJobId },
    { type: "step_start", ordinal: 0 },
    launched,
  ).record;
const drive = (start: MaintenanceRecord, events: MaintenanceEvent[]) => run(start, ...events);

describe("release maintenance transitions", () => {
  it("accepts a release plan of exactly one release-handoff step and refuses mixed plans", () => {
    const commitStep = record().steps[0];
    if (!commitStep) throw Error("missing commit step");
    expect(maintenanceRecordSchema.safeParse(releaseRecord()).success).toBe(true);
    expect(
      maintenanceRecordSchema.safeParse(
        releaseRecord([commitStep, { ...releaseStep, ordinal: 1, prerequisites: [0] }]),
      ).success,
    ).toBe(false);
    expect(
      maintenanceRecordSchema.safeParse(releaseRecord([releaseStep, { ...commitStep, ordinal: 1 }]))
        .success,
    ).toBe(false);
    expect(
      maintenanceRecordSchema.safeParse({
        ...releaseRecord(),
        handoff: { handoffId, containerId: null },
      }).success,
    ).toBe(false);
    const running = releaseRunning();
    expect(
      maintenanceRecordSchema.safeParse({ ...record(), release: running.release }).success,
    ).toBe(false);
  });

  it.each([
    ["committed", "committed", committedRevisionId, "applied"],
    ["partial", "committed", committedRevisionId, "applied"],
    ["rolled_back", "not_committed", null, "contained"],
    ["contained", "not_committed", null, "contained"],
    ["unknown", "unknown", null, "contained"],
  ] as const)(
    "settles %s with generation %s and fence %s",
    (outcome, generation, applied, fenceOutcome) => {
      const settled = drive(releaseRunning(), [
        exited(outcome, applied),
        fenceSettled,
        hardlinks("unchanged"),
      ]).record;
      expect(settled).toMatchObject({
        state: "settled",
        generation,
        appliedRevisionId: applied,
        fenceOutcome,
        release: { outcome, updateId, attemptId },
      });
      expect(settled.release?.hardlinks).toBe(outcome === "committed" ? "unchanged" : null);
    },
  );

  it("settles an unknown outcome as applied while the helper's generation is current", () => {
    const t = run(releaseRunning(), exited("unknown", committedRevisionId, committedRevisionId));
    expect(t.record).toMatchObject({
      state: "settling",
      generation: "unknown",
      appliedRevisionId: null,
      fenceOutcome: "applied",
    });
    expect(t.effects).toEqual([{ type: "settle_fence", outcome: "applied" }]);
  });

  it("succeeds apply once the helper is launched and records it once", () => {
    const start = run(
      releaseRecord(),
      { type: "fence_prepared", fence: fence("prepared") },
      { type: "apply", apiJobId },
    );
    expect(start.effects).toEqual([{ type: "start_step", ordinal: 0 }]);
    const attempted = run(start.record, { type: "step_start", ordinal: 0 });
    expect(attempted.effects).toEqual([{ type: "dispatch_step", ordinal: 0 }]);
    expect(attempted.record.handoff).toBeNull();
    const t = run(attempted.record, launched);
    expect(t.effects).toEqual([{ type: "apply_succeeded", handoff: "running" }]);
    expect(t.record.release).toMatchObject({
      updateId,
      attemptId,
      attemptNumber: 1,
      containerId: helperContainer,
      resolveAttempts: 0,
      outcome: null,
      hardlinks: null,
    });
    expect(run(t.record, launched).changed).toBe(false);
    expect(refusal(t.record, { ...launched, updateId: resolveAttemptId } as MaintenanceEvent)).toBe(
      "conflict",
    );
  });

  it("emits apply_release_hardlinks after the fence settled and release_lease only after it", () => {
    const settling = run(releaseRunning(), exited("committed", committedRevisionId)).record;
    const t = transitionMaintenance(settling, fenceSettled, now);
    expect(t.record.state).toBe("settling");
    expect(t.effects).toEqual([
      { type: "apply_release_hardlinks", revisionId: committedRevisionId },
    ]);
    const done = transitionMaintenance(t.record, hardlinks("failed"), now);
    expect(done.effects).toEqual([{ type: "release_lease" }]);
    expect(done.record).toMatchObject({
      state: "settled",
      release: { outcome: "committed", hardlinks: "failed" },
    });
  });

  it("returns a settling release record unchanged on settle_complete, without settling the fence again", () => {
    const settling = run(releaseRunning(), exited("rolled_back", null)).record;
    const t = transitionMaintenance(settling, { type: "settle_complete" }, now);
    expect(t).toEqual({ record: settling, effects: [], changed: false });
  });

  it("returns a release record whose fence already settled unchanged on a repeated fence_settled", () => {
    const settling = run(
      releaseRunning(),
      exited("committed", committedRevisionId),
      fenceSettled,
    ).record;
    expect(settling.fence?.state).toBe("settled");
    const t = transitionMaintenance(settling, fenceSettled, now);
    expect(t).toEqual({ record: settling, effects: [], changed: false });
  });

  it("launches one resolve attempt and refuses a second", () => {
    const resolving = run(releaseRunning(), {
      type: "release_resolve_launched",
      attemptId: resolveAttemptId,
      attemptNumber: 2,
      containerId: null,
    });
    expect(resolving.effects).toEqual([]);
    expect(resolving.record.release).toMatchObject({
      attemptId: resolveAttemptId,
      attemptNumber: 2,
      resolveAttempts: 1,
      containerId: null,
    });
    expect(
      refusal(resolving.record, {
        type: "release_resolve_launched",
        attemptId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        attemptNumber: 3,
        containerId: null,
      }),
    ).toBe("conflict");
  });

  it("watches the release helper on startup and changes nothing", () => {
    const running = releaseRunning();
    const t = transitionMaintenance(running, { type: "startup", fenceDelegated: true }, now);
    expect(t).toEqual({
      record: running,
      effects: [{ type: "watch_release_helper" }],
      changed: false,
    });
  });

  it("refuses outcomes before a launch, a commit without its revision and a revert outcome", () => {
    const attempted = run(
      releaseRecord(),
      { type: "fence_prepared", fence: fence("prepared") },
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
    ).record;
    expect(refusal(attempted, exited("committed", committedRevisionId))).toBe("conflict");
    expect(refusal(releaseRunning(), exited("committed", null))).toBe("conflict");
    expect(refusal(releaseRunning(), exited("reverted", null))).toBe("conflict");
    expect(refusal(releaseRunning(), hardlinks("applied"))).toBe("conflict");
    expect(refusal(releaseRunning(), { type: "helper_exited", outcome: "committed" })).toBe(
      "conflict",
    );
  });

  it("ends a launch refused before any update record without effect, and settles it contained", () => {
    const attempted = run(
      releaseRecord(),
      { type: "fence_prepared", fence: fence("prepared") },
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
    ).record;
    const failed = run(attempted, {
      type: "step_terminal",
      ordinal: 0,
      outcome: "failed_without_effect",
    });
    expect(failed.effects).toEqual([{ type: "apply_failed", outcome: "failed_without_effect" }]);
    expect(failed.record).toMatchObject({ generation: "not_committed", release: null });
    expect(run(failed.record, { type: "settle_complete" }).record.fenceOutcome).toBe("contained");
    expect(
      refusal(releaseRunning(), {
        type: "step_terminal",
        ordinal: 0,
        outcome: "failed_without_effect",
      }),
    ).toBe("conflict");
  });

  it("settles the fence again on startup after data-manager did not answer", () => {
    const settling = run(releaseRunning(), exited("rolled_back", null)).record;
    expect(run(settling, { type: "settle_complete" }).effects).toEqual([]);
    const t = transitionMaintenance(settling, { type: "startup", fenceDelegated: true }, now);
    expect(t).toEqual({
      record: settling,
      effects: [{ type: "settle_fence", outcome: "contained" }],
      changed: false,
    });
    const notLaunched = run(
      releaseRecord(),
      { type: "fence_prepared", fence: fence("prepared") },
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
      { type: "step_terminal", ordinal: 0, outcome: "failed_without_effect" },
      { type: "settle_complete" },
    ).record;
    expect(run(notLaunched, { type: "startup", fenceDelegated: true }).effects).toEqual([
      { type: "settle_fence", outcome: "contained" },
    ]);
  });

  it("applies the data links once after a restart between the fence settlement and the links", () => {
    const fenced = run(
      releaseRunning(),
      exited("committed", committedRevisionId),
      fenceSettled,
    ).record;
    const restarted = transitionMaintenance(fenced, { type: "startup", fenceDelegated: true }, now);
    expect(restarted).toEqual({
      record: fenced,
      effects: [{ type: "apply_release_hardlinks", revisionId: committedRevisionId }],
      changed: false,
    });
    const applied = run(restarted.record, hardlinks("applied"));
    expect(applied.effects).toEqual([{ type: "release_lease" }]);
    expect(run(applied.record, hardlinks("applied")).changed).toBe(false);
    const again = run(applied.record, { type: "startup", fenceDelegated: true });
    expect(again).toMatchObject({ effects: [], changed: false });
  });

  it("keeps a release settling after data-manager refused its settlement for good", () => {
    const settling = run(releaseRunning(), exited("committed", committedRevisionId)).record;
    const refused = run(settling, { type: "settlement_refused" });
    expect(refused.effects).toEqual([]);
    expect(refused.record).toMatchObject({
      state: "settling",
      fenceOutcome: "applied",
      settlementRefusedAt: now.toISOString(),
    });
    expect(run(refused.record, { type: "settlement_refused" }).changed).toBe(false);
    expect(run(refused.record, { type: "startup", fenceDelegated: true }).effects).toEqual([]);
    expect(refusal(refused.record, { type: "resolve", as: "committed" })).toBe("conflict");
    // The operator's resolution settles the fence; the agent then applies the links.
    const fenced = run(refused.record, fenceSettled);
    expect(fenced.effects).toEqual([
      { type: "apply_release_hardlinks", revisionId: committedRevisionId },
    ]);
    expect(run(fenced.record, { type: "startup", fenceDelegated: true }).effects).toEqual([
      { type: "apply_release_hardlinks", revisionId: committedRevisionId },
    ]);
    expect(
      maintenanceRecordSchema.safeParse({ ...prepared(), settlementRefusedAt: now.toISOString() })
        .success,
    ).toBe(false);
  });

  it("records the owed data links failed when the operator settles a committed release", () => {
    const refused = run(releaseRunning(), exited("committed", committedRevisionId), {
      type: "settlement_refused",
    }).record;
    const settled = run(refused, { type: "operator_settled" });
    expect(settled.record).toMatchObject({
      state: "settled",
      generation: "committed",
      release: { outcome: "committed", hardlinks: "failed" },
    });
    expect(settled.effects).toEqual([{ type: "release_lease" }]);
    // Other outcomes owe no links here: `partial` leaves them to finishing the update.
    const partial = run(
      releaseRunning(),
      exited("partial", committedRevisionId),
      { type: "settlement_refused" },
      { type: "operator_settled" },
    ).record;
    expect(partial).toMatchObject({ state: "settled", release: { hardlinks: null } });
  });

  it("records the data links a finish applied once, only on a settled partial or unknown release", () => {
    const finished = (result: "unchanged" | "applied" | "failed"): MaintenanceEvent => ({
      type: "release_finish_hardlinks",
      result,
    });
    const partial = run(releaseRunning(), exited("partial", committedRevisionId), fenceSettled);
    expect(partial.record).toMatchObject({ state: "settled", release: { hardlinks: null } });
    const recorded = run(partial.record, finished("applied"));
    expect(recorded.effects).toEqual([]);
    expect(recorded.record).toMatchObject({
      state: "settled",
      release: { outcome: "partial", hardlinks: "applied" },
    });
    // Recorded once: a repeat changes nothing, whatever it reports.
    expect(run(recorded.record, finished("failed")).changed).toBe(false);
    const unknown = run(releaseRunning(), exited("unknown", committedRevisionId), fenceSettled);
    expect(run(unknown.record, finished("failed")).record.release?.hardlinks).toBe("failed");
    // A committed release's links are the maintenance's own, a reverted one owes none.
    const committed = run(
      releaseRunning(),
      exited("committed", committedRevisionId),
      fenceSettled,
      hardlinks("unchanged"),
    ).record;
    expect(refusal(committed, finished("applied"))).toBe("conflict");
    const settling = run(releaseRunning(), exited("partial", committedRevisionId)).record;
    expect(refusal(settling, finished("applied"))).toBe("conflict");
    expect(refusal(releaseRunning(), finished("applied"))).toBe("conflict");
  });

  it("records once the owed data links a converge applied, and only owed ones", () => {
    const converged = (result: "unchanged" | "applied" | "failed"): MaintenanceEvent => ({
      type: "converge_hardlinks",
      result,
    });
    // A committed release whose own links failed owes them to the converge.
    const failed = run(
      releaseRunning(),
      exited("committed", committedRevisionId),
      fenceSettled,
      hardlinks("failed"),
    ).record;
    expect(releaseLinksOwed(failed, false)).toBe(true);
    const applied = run(failed, converged("applied"));
    expect(applied.effects).toEqual([]);
    expect(applied.record).toMatchObject({
      state: "settled",
      release: { outcome: "committed", hardlinks: "applied" },
    });
    expect(releaseLinksOwed(applied.record, false)).toBe(false);
    // Applied once: a later converge changes nothing.
    expect(run(applied.record, converged("failed")).changed).toBe(false);
    expect(run(failed, converged("failed")).changed).toBe(false);
    // A partial release owes them to the converge once a host finish committed.
    const partial = run(releaseRunning(), exited("partial", committedRevisionId), fenceSettled);
    expect(releaseLinksOwed(partial.record, false)).toBe(false);
    expect(releaseLinksOwed(partial.record, true)).toBe(true);
    const unchanged = run(partial.record, converged("unchanged")).record;
    expect(unchanged.release?.hardlinks).toBe("unchanged");
    const stillOwed = run(partial.record, converged("failed")).record;
    expect(stillOwed.release?.hardlinks).toBe("failed");
    expect(releaseLinksOwed(stillOwed, false)).toBe(true);
    // A reverted release owes none, and an unsettled one is not the converge's.
    const reverted = run(releaseRunning(), exited("rolled_back", null), fenceSettled).record;
    expect(releaseLinksOwed(reverted, true)).toBe(false);
    expect(refusal(reverted, converged("applied"))).toBe("conflict");
    const settling = run(releaseRunning(), exited("partial", committedRevisionId)).record;
    expect(releaseLinksOwed(settling, true)).toBe(false);
    expect(refusal(settling, converged("applied"))).toBe("conflict");
  });

  it("keeps a launch refusal's message, only in a release maintenance", () => {
    const refused = run(
      releaseRecord(),
      { type: "fence_prepared", fence: fence("prepared") },
      { type: "apply", apiJobId },
      { type: "step_start", ordinal: 0 },
      {
        type: "step_terminal",
        ordinal: 0,
        outcome: "failed_without_effect",
        refusal: "1.1.0 cannot be applied by the running release's updater.",
      },
    ).record;
    expect(refused).toMatchObject({
      release: null,
      releaseRefusal: "1.1.0 cannot be applied by the running release's updater.",
    });
    expect(maintenanceRecordSchema.safeParse({ ...prepared(), releaseRefusal: "no" }).success).toBe(
      false,
    );
  });

  it("resolves an unknown release by the operator's answer, and never as committed without a revision", () => {
    const recovering = (applied: string | null): MaintenanceRecord => ({
      ...run(releaseRunning(), exited("unknown", applied)).record,
      state: "recovery_required",
    });
    expect(refusal(recovering(null), { type: "resolve", as: "committed" })).toBe("conflict");
    const committed = run(recovering(committedRevisionId), { type: "resolve", as: "committed" });
    expect(committed.record).toMatchObject({
      state: "settling",
      generation: "committed",
      appliedRevisionId: committedRevisionId,
      fenceOutcome: "applied",
      release: { outcome: "unknown" },
    });
    expect(committed.effects).toEqual([{ type: "settle_fence", outcome: "applied" }]);
    const failed = run(recovering(committedRevisionId), { type: "resolve", as: "failed" });
    expect(failed.record).toMatchObject({
      generation: "not_committed",
      appliedRevisionId: null,
      fenceOutcome: "contained",
    });
    const partial: MaintenanceRecord = {
      ...run(releaseRunning(), exited("partial", committedRevisionId)).record,
      state: "recovery_required",
    };
    expect(run(partial, { type: "resolve", as: "failed" }).record).toMatchObject({
      generation: "committed",
      appliedRevisionId: committedRevisionId,
      fenceOutcome: "applied",
    });
  });
});
