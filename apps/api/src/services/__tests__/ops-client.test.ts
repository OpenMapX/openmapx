import { getEventListeners } from "node:events";
import {
  OpsClientError,
  type OpsEventBatch,
  type OpsJobStatusFor,
  type OpsOperationKind,
  type OpsSettlement,
  type OpsSubmitResult,
  opsBusyHolderMessage,
} from "@openmapx/core/ops";
import { describe, expect, it, vi } from "vitest";
import {
  type ApiOpsClient,
  ApiOpsError,
  createApiOpsClient,
  createDurableOpsKey,
  executeAndWait,
  executeTrustedConfigurationAndWait,
  followOpsEvents,
  OpsObservationPending,
  OpsSettledByOtherRelease,
  submitOpsOperationWithRecovery,
  waitForOpsResult,
} from "../ops-client.js";

// Typed transport fixture only; not an ownership or image-source proof.
const pullResult = {
  changed: true as const,
  revisionId: `cfg1_${"a".repeat(43)}`,
  imageReference: "example/redis:1",
  imageId: `sha256:${"b".repeat(64)}`,
  releaseSelectionDigest: null,
};
// The execution identity every admission and status carries.
const identity = {
  version: 1 as const,
  admittedAt: 0,
  deadlineAt: 3_600_000,
  fingerprint: "a".repeat(64),
};

function fakeClient(overrides: Partial<Record<keyof ApiOpsClient, unknown>> = {}): ApiOpsClient {
  return {
    execute: vi.fn(),
    status: vi.fn(),
    events: vi.fn(),
    cancel: vi.fn(),
    lookup: vi.fn(),
    ...overrides,
  } as ApiOpsClient;
}

describe("API ops client construction", () => {
  it("requires the private agent URL and token-file path without accepting a raw token", () => {
    expect(() => createApiOpsClient({})).toThrow("Ops agent configuration is unavailable");
    expect(() =>
      createApiOpsClient({
        OPS_AGENT_URL: "http://openmapx-ops-agent:4300",
        OPS_AGENT_TOKEN: "secret-must-not-be-supported",
      }),
    ).toThrow("Ops agent configuration is unavailable");

    expect(
      createApiOpsClient({
        OPS_AGENT_URL: "http://openmapx-ops-agent:4300",
        OPS_AGENT_TOKEN_FILE: "/run/secrets/ops-agent-api-token",
      }),
    ).toBeDefined();
  });

  it("derives stable, domain-separated operation keys from durable identities", () => {
    const first = createDurableOpsKey("admin-job.service.start", "job-123");
    expect(first).toBe(createDurableOpsKey("admin-job.service.start", "job-123"));
    expect(first).not.toBe(createDurableOpsKey("admin-job.service.stop", "job-123"));
    expect(first).not.toBe(createDurableOpsKey("admin-job.service.start", "job-456"));
    expect(first).toMatch(/^opk1_[A-Za-z0-9_-]{43}$/);
  });
});

describe("bounded async ops helpers", () => {
  it.each([
    "service.start",
    "service.recreate",
    "service.recreateIsolated",
    "service.remove",
  ] as const)("derives a 635-second bounded result wait for %s", async (kind) => {
    let now = 0;
    const admission = {
      execution: "async" as const,
      ...identity,
      operationId: "job1_abcdefghijklmnop",
      operationKey: "opk1_abcdefghijklmnop",
      kind,
      state: "running" as const,
    };
    const client = fakeClient({
      status: async () => ({
        ...identity,
        operationId: admission.operationId,
        operationKey: admission.operationKey,
        kind,
        resourceId: "postgis",
        state: "running",
        submittedAt: "2026-08-23T10:00:00.000Z",
        updatedAt: "2026-08-23T10:00:00.000Z",
      }),
    });
    const checkpoints: number[] = [];
    await expect(
      waitForOpsResult(client, kind, admission, {
        now: () => now,
        pollIntervalMs: 10_000,
        sleep: async (ms) => {
          now += ms;
          checkpoints.push(now);
        },
      }),
    ).rejects.toMatchObject({ name: "OpsObservationPending" });
    expect(checkpoints).toContain(630_000);
    expect(now).toBe(635_000);
    expect(client.execute).not.toHaveBeenCalled();
    expect(client.cancel).not.toHaveBeenCalled();
  });

  it("recovers a disconnected admission by key lookup without creating a fresh follow", async () => {
    const controller = new AbortController();
    controller.abort();
    const operationKey = "opk1_lookupDisconnected000";
    const execute = vi.fn().mockRejectedValue(new DOMException("Aborted", "AbortError"));
    const lookup = vi.fn().mockResolvedValue({
      ...identity,
      operationId: "job1_lookupDisconnected000",
      operationKey,
      kind: "service.logs.follow",
      resourceId: "redis",
      state: "running",
      submittedAt: "2026-08-23T10:00:00.000Z",
      updatedAt: "2026-08-23T10:00:01.000Z",
    });
    const { submitOpsOperationWithRecovery } = await import("../ops-client.js");
    await expect(
      submitOpsOperationWithRecovery(
        fakeClient({ execute, lookup }),
        { kind: "service.logs.follow", serviceId: "redis", tail: 20, maxDurationSeconds: 900 },
        operationKey,
        { signal: controller.signal, admissionAlreadyAttempted: true },
      ),
    ).resolves.toMatchObject({ execution: "async", operationId: "job1_lookupDisconnected000" });
    expect(execute).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalled();
  });

  it("sends an attempted request again under its key when the agent never received it", async () => {
    const operationKey = "opk1_noOriginalAdmission000";
    const execute = vi.fn().mockResolvedValue({
      execution: "async",
      ...identity,
      operationId: "job1_noOriginalAdmission000",
      operationKey,
      kind: "service.logs.follow",
      state: "queued",
    });
    const lookup = vi.fn().mockRejectedValue(new ApiOpsError("not_found"));
    const operation = {
      kind: "service.logs.follow" as const,
      serviceId: "redis",
      tail: 20,
      maxDurationSeconds: 900,
    };
    const { submitOpsOperationWithRecovery } = await import("../ops-client.js");
    await expect(
      submitOpsOperationWithRecovery(fakeClient({ execute, lookup }), operation, operationKey, {
        admissionAlreadyAttempted: true,
        recoveryTimeoutMs: 5,
      }),
    ).resolves.toMatchObject({ operationId: "job1_noOriginalAdmission000" });
    expect(lookup).toHaveBeenCalled();
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      operation,
      expect.objectContaining({ operationKey }),
    );
  });

  it("keeps an attempted request pending while the agent cannot be asked about it", async () => {
    const execute = vi.fn();
    const lookup = vi.fn().mockRejectedValue(new DOMException("Aborted", "AbortError"));
    const { submitOpsOperationWithRecovery } = await import("../ops-client.js");
    await expect(
      submitOpsOperationWithRecovery(
        fakeClient({ execute, lookup }),
        { kind: "service.logs.follow", serviceId: "redis", tail: 20, maxDurationSeconds: 900 },
        "opk1_unreachableAgent00000",
        { admissionAlreadyAttempted: true, recoveryTimeoutMs: 5 },
      ),
    ).rejects.toMatchObject({ name: "OpsObservationPending" });
    expect(execute).not.toHaveBeenCalled();
  });
  it("fails a synchronous operation at once instead of looking it up", async () => {
    const execute = vi.fn().mockRejectedValue(new ApiOpsError("runtime"));
    const lookup = vi.fn();
    const { submitOpsOperationWithRecovery } = await import("../ops-client.js");
    await expect(
      submitOpsOperationWithRecovery(
        fakeClient({ execute, lookup }),
        { kind: "communityServices.inspect" },
        "opk1_syncNotJournaled00000",
      ),
    ).rejects.toMatchObject({ errorClass: "runtime" });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("recovers an admitted-but-response-lost operation with the exact same key", async () => {
    const operationKey = "opk1_ambiguousAdmission00";
    const admission = {
      execution: "async" as const,
      ...identity,
      operationId: "job1_ambiguousAdmission00",
      operationKey,
      kind: "service.pull" as const,
      state: "running" as const,
    };
    const execute = vi.fn().mockRejectedValueOnce(new ApiOpsError("runtime"));
    const status = vi.fn().mockResolvedValue({
      ...identity,
      operationId: admission.operationId,
      operationKey,
      kind: admission.kind,
      resourceId: "redis",
      state: "succeeded",
      submittedAt: "2026-08-23T10:00:00.000Z",
      updatedAt: "2026-08-23T10:00:01.000Z",
      result: pullResult,
    });
    const lookup = vi.fn().mockResolvedValue({
      ...identity,
      operationId: admission.operationId,
      operationKey,
      kind: admission.kind,
      resourceId: "redis",
      state: "running",
      submittedAt: "2026-08-23T10:00:00.000Z",
      updatedAt: "2026-08-23T10:00:00.500Z",
    });
    await expect(
      executeAndWait(
        fakeClient({ execute, status, lookup }),
        {
          kind: "service.pull",
          serviceId: "redis",
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
        },
        operationKey,
        { parentAssertion: "retained-test-parent" },
      ),
    ).resolves.toEqual(pullResult);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenNthCalledWith(
      1,
      {
        kind: "service.pull",
        serviceId: "redis",
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
      },
      expect.objectContaining({ operationKey }),
    );
    expect(lookup).toHaveBeenCalledWith(
      {
        kind: "service.pull",
        serviceId: "redis",
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
      },
      operationKey,
      expect.anything(),
    );
  });

  it("retries bounded transient status failures but not authorization failures", async () => {
    const admission = {
      execution: "async" as const,
      ...identity,
      operationId: "job1_transientStatus000",
      operationKey: "opk1_transientStatus000",
      kind: "service.pull" as const,
      state: "running" as const,
    };
    const success = {
      ...identity,
      operationId: admission.operationId,
      operationKey: admission.operationKey,
      kind: admission.kind,
      resourceId: "redis",
      state: "succeeded" as const,
      submittedAt: "2026-08-23T10:00:00.000Z",
      updatedAt: "2026-08-23T10:00:01.000Z",
      result: pullResult,
    };
    const transient = vi
      .fn()
      .mockRejectedValueOnce(new ApiOpsError("runtime"))
      .mockResolvedValue(success);
    await expect(
      waitForOpsResult(fakeClient({ status: transient }), admission.kind, admission, {
        sleep: async () => undefined,
      }),
    ).resolves.toEqual(pullResult);
    expect(transient).toHaveBeenCalledTimes(2);

    const denied = vi.fn().mockRejectedValue(new ApiOpsError("authorization"));
    await expect(
      waitForOpsResult(fakeClient({ status: denied }), admission.kind, admission),
    ).rejects.toMatchObject({ name: "OpsObservationPending", reason: "unavailable" });
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it("waits for and returns the exact typed terminal result", async () => {
    const admission: OpsSubmitResult<"service.start"> = {
      execution: "async",
      ...identity,
      operationId: "job1_abcdefghijklmnop",
      operationKey: "opk1_abcdefghijklmnop",
      kind: "service.start",
      state: "queued",
    };
    const statuses: OpsJobStatusFor<"service.start">[] = [
      {
        ...identity,
        operationId: admission.operationId,
        operationKey: admission.operationKey,
        kind: "service.start",
        resourceId: "redis",
        state: "running",
        submittedAt: "2026-08-23T10:00:00.000Z",
        updatedAt: "2026-08-23T10:00:01.000Z",
      },
      {
        ...identity,
        operationId: admission.operationId,
        operationKey: admission.operationKey,
        kind: "service.start",
        resourceId: "redis",
        state: "succeeded",
        submittedAt: "2026-08-23T10:00:00.000Z",
        updatedAt: "2026-08-23T10:00:02.000Z",
        result: { changed: true },
      },
    ];
    const client = fakeClient({
      status: vi.fn(async (): Promise<OpsJobStatusFor<OpsOperationKind>> => {
        const status = statuses.shift();
        if (!status) throw new Error("The test polled more statuses than it scripted");
        return status;
      }),
    });

    await expect(
      waitForOpsResult(client, "service.start", admission, {
        pollIntervalMs: 1,
        timeoutMs: 100,
        sleep: async () => undefined,
      }),
    ).resolves.toEqual({ changed: true });
    expect(client.status).toHaveBeenCalledTimes(2);
  });

  it("translates terminal failure and local timeout without leaking details", async () => {
    const admission = {
      execution: "async" as const,
      ...identity,
      operationId: "job1_abcdefghijklmnop",
      operationKey: "opk1_abcdefghijklmnop",
      kind: "service.remove" as const,
      state: "running" as const,
    };
    const failed = fakeClient({
      status: vi.fn(async () => ({
        ...identity,
        operationId: admission.operationId,
        operationKey: admission.operationKey,
        kind: admission.kind,
        resourceId: "redis",
        state: "failed",
        errorClass: "runtime",
        submittedAt: "2026-08-23T10:00:00.000Z",
        updatedAt: "2026-08-23T10:00:01.000Z",
      })),
    });
    await expect(waitForOpsResult(failed, admission.kind, admission)).rejects.toMatchObject({
      name: "ApiOpsError",
      errorClass: "runtime",
      message: "Operations request failed",
    });

    let now = 0;
    const running = fakeClient({
      status: vi.fn(async () => ({
        ...identity,
        operationId: admission.operationId,
        operationKey: admission.operationKey,
        kind: admission.kind,
        resourceId: "redis",
        state: "running",
        submittedAt: "2026-08-23T10:00:00.000Z",
        updatedAt: "2026-08-23T10:00:01.000Z",
      })),
    });
    const timedOut = waitForOpsResult(running, admission.kind, admission, {
      timeoutMs: 10,
      pollIntervalMs: 5,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    await expect(timedOut).rejects.toMatchObject({
      name: "OpsObservationPending",
      reason: "observer_deadline",
    });
  });

  it("rejects a status bound to a different operation key", async () => {
    const admission = {
      execution: "async" as const,
      ...identity,
      operationId: "job1_abcdefghijklmnop",
      operationKey: "opk1_abcdefghijklmnop",
      kind: "service.start" as const,
      state: "running" as const,
    };
    const client = fakeClient({
      status: vi.fn(async () => ({
        ...identity,
        operationId: admission.operationId,
        operationKey: "opk1_ponmlkjihgfedcba",
        kind: admission.kind,
        resourceId: "redis",
        state: "succeeded",
        submittedAt: "2026-08-23T10:00:00.000Z",
        updatedAt: "2026-08-23T10:00:01.000Z",
        result: { changed: true },
      })),
    });
    await expect(waitForOpsResult(client, admission.kind, admission)).rejects.toMatchObject({
      name: "OpsObservationPending",
      reason: "invalid_identity",
    });
  });

  it("removes the sleep abort listener after every normal poll", async () => {
    const controller = new AbortController();
    const admission = {
      execution: "async" as const,
      ...identity,
      operationId: "job1_abcdefghijklmnop",
      operationKey: "opk1_abcdefghijklmnop",
      kind: "service.remove" as const,
      state: "queued" as const,
    };
    let effectiveSignal: AbortSignal | undefined;
    let reads = 0;
    const client = fakeClient({
      status: async (_kind: unknown, _id: unknown, options: { signal: AbortSignal }) => {
        effectiveSignal = options.signal;
        reads++;
        return {
          ...identity,
          operationId: admission.operationId,
          operationKey: admission.operationKey,
          kind: admission.kind,
          resourceId: "redis",
          state: reads === 1 ? "running" : "succeeded",
          submittedAt: "2026-08-23T10:00:00.000Z",
          updatedAt: "2026-08-23T10:00:01.000Z",
          ...(reads === 1 ? {} : { result: { changed: true } }),
        };
      },
    });
    await expect(
      waitForOpsResult(client, admission.kind, admission, {
        signal: controller.signal,
        pollIntervalMs: 1,
        timeoutMs: 100,
      }),
    ).resolves.toEqual({ changed: true });
    if (!effectiveSignal) throw new Error("Status did not receive the observer signal");
    expect(getEventListeners(effectiveSignal, "abort")).toHaveLength(0);
    expect(reads).toBe(2);
  });

  it("streams bounded event pages and stops promptly on caller cancellation", async () => {
    const controller = new AbortController();
    const batches: OpsEventBatch[] = [
      {
        version: 1,
        operationId: "job1_abcdefghijklmnop",
        nextCursor: 2,
        terminal: false,
        truncated: false,
        events: [
          { cursor: 1, type: "state", state: "running" },
          { cursor: 2, type: "log", stream: "stdout", message: "ready" },
        ],
      },
    ];
    const events = vi.fn(async () => {
      const batch = batches.shift();
      if (!batch) throw new Error("must not fetch after cancellation");
      controller.abort();
      return batch;
    });
    const client = fakeClient({ events });
    const seen: string[] = [];

    await expect(
      followOpsEvents(client, "job1_abcdefghijklmnop", {
        signal: controller.signal,
        maxEvents: 2,
        maxBytes: 5,
        onLog: (stream, message) => {
          seen.push(`${stream}:${message}`);
        },
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toEqual(["stdout:ready"]);
    expect(events).toHaveBeenCalledWith("job1_abcdefghijklmnop", {
      after: 0,
      limit: 2,
      signal: controller.signal,
    });
    expect(events).toHaveBeenCalledTimes(1);
    expect(client.cancel).toHaveBeenCalledWith("job1_abcdefghijklmnop", {
      signal: expect.any(AbortSignal),
    });
  });

  it("resumes from a durable cursor and preserves the total event and byte budgets", async () => {
    const progress = vi.fn();
    const events = vi.fn().mockResolvedValue({
      version: 1,
      operationId: "job1_abcdefghijklmnop",
      nextCursor: 42,
      terminal: true,
      truncated: false,
      events: [{ cursor: 42, type: "log", stream: "stderr", message: "new" }],
    });
    const result = await followOpsEvents(fakeClient({ events }), "job1_abcdefghijklmnop", {
      maxEvents: 2_000,
      maxBytes: 1024 * 1024,
      initial: { cursor: 41, events: 17, bytes: 99, truncated: false },
      onProgress: progress,
      onLog: vi.fn(),
    });
    expect(events).toHaveBeenCalledWith("job1_abcdefghijklmnop", {
      after: 41,
      limit: 100,
      signal: undefined,
    });
    expect(result).toEqual({ cursor: 42, events: 18, bytes: 102, truncated: false });
    expect(progress).toHaveBeenLastCalledWith(result);
  });

  it("durably checkpoints an already-exhausted event budget before returning truncated", async () => {
    const progress = vi.fn();
    const events = vi.fn();
    const result = await followOpsEvents(fakeClient({ events }), "job1_abcdefghijklmnop", {
      maxEvents: 2_000,
      maxBytes: 1024 * 1024,
      initial: { cursor: 10, events: 2_000, bytes: 99, truncated: false },
      onProgress: progress,
      onLog: vi.fn(),
    });

    expect(events).not.toHaveBeenCalled();
    expect(result).toEqual({ cursor: 10, events: 2_000, bytes: 99, truncated: true });
    expect(progress).toHaveBeenLastCalledWith(result);
  });

  it("checkpoints past an over-budget event so a restart cannot replay its page", async () => {
    const progress = vi.fn();
    const onLog = vi.fn();
    const events = vi.fn().mockResolvedValue({
      version: 1,
      operationId: "job1_abcdefghijklmnop",
      nextCursor: 12,
      terminal: true,
      truncated: false,
      events: [
        { cursor: 11, type: "log", stream: "stdout", message: "aaaa" },
        { cursor: 12, type: "log", stream: "stdout", message: "over-budget" },
      ],
    });
    const result = await followOpsEvents(fakeClient({ events }), "job1_abcdefghijklmnop", {
      maxEvents: 2_000,
      maxBytes: 8,
      initial: { cursor: 10, events: 0, bytes: 0, truncated: false },
      onProgress: progress,
      onLog,
    });

    // The first event fit and was emitted; the second exceeded the budget.
    expect(onLog).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ cursor: 12, events: 2, bytes: 4, truncated: true });
    expect(result.cursor).toBeGreaterThan(10);
    expect(progress).toHaveBeenLastCalledWith(result);
  });

  it("checkpoints truncation when the final page exactly reaches the event limit", async () => {
    const progress = vi.fn();
    const events = vi.fn().mockResolvedValue({
      version: 1,
      operationId: "job1_abcdefghijklmnop",
      nextCursor: 12,
      terminal: false,
      truncated: false,
      events: [{ cursor: 12, type: "log", stream: "stdout", message: "x" }],
    });
    const result = await followOpsEvents(fakeClient({ events }), "job1_abcdefghijklmnop", {
      maxEvents: 2,
      maxBytes: 1024,
      initial: { cursor: 11, events: 1, bytes: 0, truncated: false },
      onProgress: progress,
      onLog: vi.fn(),
      cancelOnExit: false,
    });

    expect(result).toEqual({ cursor: 12, events: 2, bytes: 1, truncated: true });
    expect(progress).toHaveBeenLastCalledWith(result);
  });
});

describe("configuration outcome evidence", () => {
  const operation = {
    expectedCurrentRevisionId: null,
    expectedSourceRevision: "11111111-1111-4111-8111-111111111111",
    coordinatorMode: "ensure-running" as const,
    kind: "stack.render" as const,
    revisionId: `cfg1_${"a".repeat(43)}`,
    payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  };
  it("treats arbitrary submission failure as unknown and submits once", async () => {
    const client = fakeClient({
      execute: vi.fn().mockRejectedValue(new Error("connection lost after send")),
    });
    expect(
      await executeTrustedConfigurationAndWait(client, operation, "opk1_configOutcome123", {
        parentAssertion: "retained-test-parent",
      }),
    ).toEqual({ outcome: "unknown", reason: "transport_or_result" });
    expect(client.execute).toHaveBeenCalledTimes(1);
  });
  it.each(["failed", "timed_out"] as const)(
    "does not infer non-commit from generic %s job state",
    async (state) => {
      const client = fakeClient({
        execute: vi.fn().mockResolvedValue({
          execution: "async",
          ...identity,
          kind: operation.kind,
          operationId: "job",
          operationKey: "opk1_configOutcome123",
          state: "queued",
        }),
        status: vi.fn().mockResolvedValue({
          ...identity,
          operationId: "job",
          operationKey: "opk1_configOutcome123",
          kind: operation.kind,
          state,
          submittedAt: "2026-08-23T10:00:00.000Z",
          updatedAt: "2026-08-23T10:00:01.000Z",
          errorClass: "runtime",
        }),
      });
      expect(
        await executeTrustedConfigurationAndWait(client, operation, "opk1_configOutcome123", {
          parentAssertion: "retained-test-parent",
        }),
      ).toEqual({ outcome: "unknown", reason: "transport_or_result" });
      expect(client.execute).toHaveBeenCalledTimes(1);
    },
  );
  it("accepts explicit conflict and rejects a committed result for another candidate", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        execution: "sync",
        value: {
          outcome: "not_committed",
          reason: "conflict",
          currentRevisionId: null,
          cleanupFailed: false,
        },
      })
      .mockResolvedValueOnce({
        execution: "sync",
        value: {
          outcome: "committed",
          revisionId: `cfg1_${"b".repeat(43)}`,
          enabledServiceIds: [],
          followUp: "complete",
          cleanupFailed: false,
        },
      });
    const client = fakeClient({ execute });
    expect(
      await executeTrustedConfigurationAndWait(client, operation, "opk1_configOutcome123", {
        parentAssertion: "retained-test-parent",
      }),
    ).toMatchObject({ outcome: "not_committed", reason: "conflict" });
    expect(
      await executeTrustedConfigurationAndWait(client, operation, "opk1_configOutcome456", {
        parentAssertion: "retained-test-parent",
      }),
    ).toEqual({ outcome: "unknown", reason: "transport_or_result" });
  });
});

describe("operations another release recorded", () => {
  const admission = {
    execution: "async" as const,
    ...identity,
    kind: "configurationMaintenance.apply" as const,
    operationId: "job1_abcdefghijklmnop",
    operationKey: "opk1_abcdefghijklmnop",
    state: "running" as const,
  };
  const otherRelease = (settlement?: OpsSettlement) =>
    Object.assign(new OpsClientError("other_release", 409), settlement ? { settlement } : {});

  it("settles a finished configuration apply from its settlement", async () => {
    const client = fakeClient({
      status: async () => {
        throw otherRelease({
          outcome: "committed",
          summary: {
            revisionId: `cfg1_${"c".repeat(43)}`,
            enabledServiceIds: ["api"],
            followUp: "complete",
            cleanupFailed: false,
          },
        });
      },
    });
    const settled = await waitForOpsResult(client, admission.kind, admission).catch(
      (error: unknown) => error,
    );
    expect(settled).toBeInstanceOf(OpsSettledByOtherRelease);
    expect((settled as OpsSettledByOtherRelease).configuration).toEqual({
      outcome: "committed",
      revisionId: `cfg1_${"c".repeat(43)}`,
      enabledServiceIds: ["api"],
      followUp: "complete",
      cleanupFailed: false,
    });
  });

  it("settles from the row found by key when the operation id was never kept", async () => {
    const execute = vi.fn();
    const lookup = vi.fn(async () => {
      throw otherRelease({
        outcome: "not_committed",
        summary: { reason: "failed", cleanupFailed: false },
      });
    });
    const { submitOpsOperationWithRecovery } = await import("../ops-client.js");
    const settled = await submitOpsOperationWithRecovery(
      fakeClient({ execute, lookup }),
      {
        kind: "configurationMaintenance.apply",
        maintenanceId: "0c8d7f4e-1c42-4b77-9f0e-0f1a2b3c4d5e",
      },
      admission.operationKey,
      { admissionAlreadyAttempted: true, recoveryTimeoutMs: 5 },
    ).catch((error: unknown) => error);
    expect(settled).toBeInstanceOf(OpsSettledByOtherRelease);
    expect((settled as OpsSettledByOtherRelease).configuration).toEqual({
      outcome: "not_committed",
      reason: "failed",
      cleanupFailed: false,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("leaves a row without a settlement to recovery", async () => {
    const client = fakeClient({
      status: async () => {
        throw otherRelease();
      },
    });
    await expect(waitForOpsResult(client, admission.kind, admission)).rejects.toMatchObject({
      name: "OpsObservationPending",
      reason: "recovery_required",
    });
  });
});

describe("independent observation deadlines", () => {
  it("observes beyond thirty minutes without extending or canceling backend work", async () => {
    let now = 0;
    const admission = {
      execution: "async" as const,
      ...identity,
      kind: "system.diagnostics" as const,
      operationId: "job1_abcdefghijklmnop",
      operationKey: "opk1_abcdefghijklmnop",
      state: "running" as const,
      deadlineAt: 12 * 3600_000,
    };
    let polls = 0;
    const client = fakeClient({
      status: async () => ({
        ...admission,
        resourceId: "valhalla",
        submittedAt: new Date(0).toISOString(),
        updatedAt: new Date(now).toISOString(),
        state: ++polls === 1 ? "running" : "succeeded",
        ...(polls === 1 ? {} : { result: { ok: true, checks: [] } }),
      }),
    });
    await expect(
      waitForOpsResult(client, admission.kind, admission, {
        now: () => now,
        observerDeadlineAt: admission.deadlineAt,
        sleep: async () => {
          now = 31 * 60_000;
        },
      }),
    ).resolves.toEqual({ ok: true, checks: [] });
    expect(client.cancel).not.toHaveBeenCalled();
    expect(client.execute).not.toHaveBeenCalled();
  });
  it("allows a separately selected observer beyond the kind's budget and reports loss as pending", async () => {
    const controller = new AbortController();
    const admission = {
      execution: "async" as const,
      ...identity,
      kind: "system.diagnostics" as const,
      operationId: "job1_abcdefghijklmnop",
      operationKey: "opk1_abcdefghijklmnop",
      state: "running" as const,
    };
    const client = fakeClient({
      status: async () => {
        controller.abort();
        throw new DOMException("Aborted", "AbortError");
      },
    });
    await expect(
      waitForOpsResult(client, admission.kind, admission, {
        signal: controller.signal,
        timeoutMs: 72 * 3600_000,
      }),
    ).rejects.toBeInstanceOf(OpsObservationPending);
    expect(client.cancel).not.toHaveBeenCalled();
  });
});

it("bounds an inflight status read by the observer deadline without canceling execution", async () => {
  const admission = {
    execution: "async" as const,
    ...identity,
    kind: "system.diagnostics" as const,
    operationId: "job1_abcdefghijklmnop",
    operationKey: "opk1_abcdefghijklmnop",
    state: "running" as const,
  };
  const client = fakeClient({
    status: async (_kind: unknown, _id: unknown, options: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            resolve({
              ...admission,
              resourceId: "valhalla",
              state: "succeeded",
              result: { completed: true },
              submittedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
          200,
        );
        options.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      }),
  });
  await expect(
    waitForOpsResult(client, admission.kind, admission, { observerDeadlineAt: Date.now() + 20 }),
  ).rejects.toMatchObject({ name: "OpsObservationPending", reason: "observer_deadline" });
  expect(client.cancel).not.toHaveBeenCalled();
});

it("records validated busy holder detail on OpsObservationPending for fresh and resubmitted 409 refusals", async () => {
  const heldBy = opsBusyHolderMessage({
    target: "data-manager",
    executor: "data-manager",
    operationKey: `opk1_${"h".repeat(24)}`,
    ownerKind: "notable-places-build",
    state: "held",
  });
  const busyError = new OpsClientError("busy", 409);
  busyError.message = heldBy;
  const unvalidatedBusy = new OpsClientError("busy", 409);
  unvalidatedBusy.message = "unvalidated free text";
  const client = fakeClient({
    execute: vi
      .fn()
      .mockRejectedValueOnce(busyError)
      .mockRejectedValueOnce(busyError)
      .mockRejectedValueOnce(unvalidatedBusy),
    lookup: vi.fn().mockRejectedValue(new OpsClientError("not_found", 404)),
  });
  const operation = {
    kind: "service.start" as const,
    serviceId: "svc-one",
    expectedConfigurationRevisionId: `cfg1_${"r".repeat(43)}`,
  };
  await expect(
    submitOpsOperationWithRecovery(client, operation, "opk1_busyHolderTest00001", {
      recoveryTimeoutMs: 20,
    }),
  ).rejects.toMatchObject({
    name: "OpsObservationPending",
    reason: "busy",
    detail: heldBy,
  });
  await expect(
    submitOpsOperationWithRecovery(client, operation, "opk1_busyHolderTest00001", {
      admissionAlreadyAttempted: true,
      recoveryTimeoutMs: 20,
    }),
  ).rejects.toMatchObject({
    name: "OpsObservationPending",
    reason: "busy",
    detail: heldBy,
  });
  await expect(
    submitOpsOperationWithRecovery(client, operation, "opk1_busyHolderTest00002", {
      recoveryTimeoutMs: 20,
    }),
  ).rejects.toMatchObject({
    name: "OpsObservationPending",
    reason: "busy",
    detail: undefined,
  });
});

it("translates an expired resubmission 409 recovery_required confirmed not_found into ApiOpsError(expired)", async () => {
  const operation = {
    kind: "service.start" as const,
    serviceId: "svc-one",
    expectedConfigurationRevisionId: `cfg1_${"r".repeat(43)}`,
  };
  const operationKey = "opk1_expiredResubmitTest01";

  const expiredClient = fakeClient({
    execute: vi.fn().mockRejectedValue(new OpsClientError("recovery_required", 409)),
    lookup: vi.fn().mockRejectedValue(new OpsClientError("not_found", 404)),
  });
  await expect(
    submitOpsOperationWithRecovery(expiredClient, operation, operationKey, {
      admissionAlreadyAttempted: true,
      recoveryTimeoutMs: 20,
      execution: { requestedDeadlineAt: Date.now() - 1_000 },
    }),
  ).rejects.toMatchObject({
    name: "ApiOpsError",
    errorClass: "expired",
  });
  expect(expiredClient.execute).toHaveBeenCalledTimes(1);

  const unexpiredClient = fakeClient({
    execute: vi.fn().mockRejectedValue(new OpsClientError("recovery_required", 409)),
    lookup: vi.fn().mockRejectedValue(new OpsClientError("not_found", 404)),
  });
  await expect(
    submitOpsOperationWithRecovery(unexpiredClient, operation, operationKey, {
      admissionAlreadyAttempted: true,
      recoveryTimeoutMs: 20,
      execution: { requestedDeadlineAt: Date.now() + 60_000 },
    }),
  ).rejects.toMatchObject({
    name: "ApiOpsError",
    errorClass: "recovery_required",
  });

  const foundStatus = {
    ...identity,
    operationId: "job1_foundAfterRecovery00",
    operationKey,
    kind: "service.start" as const,
    resourceId: "svc-one",
    state: "running" as const,
    submittedAt: "2026-08-23T10:00:00.000Z",
    updatedAt: "2026-08-23T10:00:01.000Z",
  };
  const racingClient = fakeClient({
    execute: vi.fn().mockRejectedValue(new OpsClientError("recovery_required", 409)),
    lookup: vi
      .fn()
      .mockRejectedValueOnce(new OpsClientError("not_found", 404))
      .mockResolvedValue(foundStatus),
  });
  await expect(
    submitOpsOperationWithRecovery(racingClient, operation, operationKey, {
      admissionAlreadyAttempted: true,
      recoveryTimeoutMs: 20,
      execution: { requestedDeadlineAt: Date.now() - 1_000 },
    }),
  ).resolves.toMatchObject({
    execution: "async",
    operationId: "job1_foundAfterRecovery00",
    operationKey,
  });
});

it("keeps the public message for release_refused errors", async () => {
  const { OPS_PUBLIC_ERROR_MESSAGES } = await import("@openmapx/core/ops");
  const error = new ApiOpsError("release_refused");
  expect(error.message).toBe(OPS_PUBLIC_ERROR_MESSAGES.release_refused);
});

it("tells the operator that no stable release has been published", async () => {
  const { services } = await import("@openmapx/core/server");
  expect(new ApiOpsError("release_unpublished").message).toBe(
    services.STABLE_RELEASE_UNPUBLISHED_MESSAGE,
  );
});
