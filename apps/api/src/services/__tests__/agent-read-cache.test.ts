import { OpsClientError } from "@openmapx/core/ops";
import { afterEach, describe, expect, it, vi } from "vitest";

const executeAndWait = vi.hoisted(() => vi.fn());
const createApiOpsClient = vi.hoisted(() => vi.fn(() => ({})));
const createDurableOpsKey = vi.hoisted(() =>
  vi.fn((namespace: string, identity: string) => `${namespace}:${identity}`),
);
vi.mock("../ops-client", async (original) => ({
  ...(await original<typeof import("../ops-client")>()),
  createApiOpsClient,
  createDurableOpsKey,
  executeAndWait,
}));

const {
  classifyAgentReadFailure,
  readCachedServicesInspect,
  readCachedServicesStats,
  resetAgentReadCacheForTests,
} = await import("../agent-read-cache");
const { ApiOpsError, OpsObservationPending } = await import("../ops-client");

const INSPECT = { services: [{ serviceId: "api", state: "running", actions: {} }] };
const STATS = {
  host: { cpus: 4, memoryBytes: 8_160_437_862, dockerVersion: "27.3.1" },
  services: [{ serviceId: "api", cpuPercent: 3.5, memoryBytes: 1_048_576, memoryLimitBytes: null }],
};

function mockExecuteAndWait(value: unknown) {
  executeAndWait.mockResolvedValue(value);
  return executeAndWait;
}

afterEach(() => {
  resetAgentReadCacheForTests();
  vi.clearAllMocks();
  executeAndWait.mockReset();
});

describe("readCachedServicesInspect", () => {
  it("asks the agent once per 10 seconds however many callers ask", async () => {
    let clock = 0;
    const execute = mockExecuteAndWait(INSPECT);
    await Promise.all([
      readCachedServicesInspect(() => clock),
      readCachedServicesInspect(() => clock),
    ]);
    clock = 9_999;
    await readCachedServicesInspect(() => clock);
    expect(execute).toHaveBeenCalledTimes(1);
    clock = 10_000;
    await readCachedServicesInspect(() => clock);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]?.[1]).toEqual({ kind: "services.inspect" });
    expect(execute.mock.calls[0]?.[2]).toBe("admin.services.inspect:current");
    expect(execute.mock.calls[0]?.[3]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns the reading with the time it was taken", async () => {
    mockExecuteAndWait(INSPECT);
    await expect(readCachedServicesInspect(() => 1_234)).resolves.toEqual({
      ok: true,
      result: INSPECT,
      at: 1_234,
    });
  });

  it("keeps a failure for 10 seconds too", async () => {
    let clock = 0;
    executeAndWait.mockRejectedValue(new ApiOpsError("busy"));
    await expect(readCachedServicesInspect(() => clock)).resolves.toEqual({
      ok: false,
      failure: "refused",
      errorClass: "busy",
      at: 0,
    });
    clock = 5_000;
    executeAndWait.mockResolvedValue(INSPECT);
    await expect(readCachedServicesInspect(() => clock)).resolves.toMatchObject({ ok: false });
    clock = 10_000;
    await expect(readCachedServicesInspect(() => clock)).resolves.toMatchObject({ ok: true });
    expect(executeAndWait).toHaveBeenCalledTimes(2);
  });

  it("asks again when the clock steps back", async () => {
    let clock = 60_000;
    const execute = mockExecuteAndWait(INSPECT);
    await readCachedServicesInspect(() => clock);
    clock = 59_000;
    await readCachedServicesInspect(() => clock);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("reads an unconfigured agent as unreachable", async () => {
    createApiOpsClient.mockImplementationOnce(() => {
      throw new Error("Ops agent configuration is unavailable");
    });
    await expect(readCachedServicesInspect(() => 0)).resolves.toMatchObject({
      ok: false,
      failure: "unreachable",
    });
    expect(executeAndWait).not.toHaveBeenCalled();
  });

  it("starts afresh after a reset, and a reading begun before it does not land", async () => {
    let finish: (value: unknown) => void = () => undefined;
    executeAndWait.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const early = readCachedServicesInspect(() => 0);
    resetAgentReadCacheForTests();
    executeAndWait.mockResolvedValue({ services: [] });
    await expect(readCachedServicesInspect(() => 0)).resolves.toMatchObject({
      result: { services: [] },
    });
    finish(INSPECT);
    await early;
    await expect(readCachedServicesInspect(() => 1)).resolves.toMatchObject({
      result: { services: [] },
    });
    expect(executeAndWait).toHaveBeenCalledTimes(2);
  });
});

describe("readCachedServicesStats", () => {
  it("asks the agent once per 30 seconds and shares one request", async () => {
    let clock = 0;
    const execute = mockExecuteAndWait(STATS);
    const [first, second] = await Promise.all([
      readCachedServicesStats(() => clock),
      readCachedServicesStats(() => clock),
    ]);
    expect(first).toEqual({ ...STATS, at: 0 });
    expect(second).toEqual(first);
    clock = 29_999;
    await readCachedServicesStats(() => clock);
    expect(execute).toHaveBeenCalledTimes(1);
    clock = 30_000;
    await readCachedServicesStats(() => clock);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]?.[1]).toEqual({ kind: "services.stats" });
    expect(execute.mock.calls[0]?.[2]).toBe("admin.services.stats:current");
  });

  it("answers null on a failure and asks again on the next call", async () => {
    executeAndWait.mockRejectedValueOnce(new ApiOpsError("runtime"));
    await expect(readCachedServicesStats(() => 0)).resolves.toBeNull();
    executeAndWait.mockResolvedValueOnce(STATS);
    await expect(readCachedServicesStats(() => 1)).resolves.toEqual({ ...STATS, at: 1 });
    expect(executeAndWait).toHaveBeenCalledTimes(2);
  });
});

describe("classifyAgentReadFailure", () => {
  it.each([
    [new OpsClientError("busy", 429), "refused"],
    [new OpsClientError("busy", 409), "refused"],
    [new OpsClientError("recovery_required", 409), "refused"],
    [new OpsClientError("recovery_required", 500), "refused"],
    [new OpsClientError("authentication", 401), "unreachable"],
    [new OpsClientError("other_release", 409), "unreachable"],
    [new OpsClientError("validation", 400), "unreachable"],
    [new OpsClientError("conflict", 409), "unreachable"],
    [new OpsClientError("timeout"), "unreachable"],
    [new OpsClientError("runtime", 502), "unreachable"],
    [
      Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }),
      "unreachable",
    ],
    [new DOMException("timed out", "AbortError"), "unreachable"],
  ])("classifies %o as %s", (error, expected) =>
    expect(classifyAgentReadFailure(error).failure).toBe(expected),
  );

  it.each([
    "authorization",
    "not_wired",
    "unsupported_peer",
    "release_state_epoch",
    "host_update_required",
    "configuration_prerequisite",
  ] as const)("reads %s as a bad reading", (errorClass) => {
    expect(classifyAgentReadFailure(new OpsClientError(errorClass, 409))).toEqual({
      failure: "unreachable",
      errorClass,
    });
  });

  it("keeps the class the API's client translated, and a busy agent's 5xx is a bad reading", () => {
    expect(classifyAgentReadFailure(new ApiOpsError("busy"))).toEqual({
      failure: "refused",
      errorClass: "busy",
    });
    expect(classifyAgentReadFailure(new ApiOpsError("recovery_required"))).toEqual({
      failure: "refused",
      errorClass: "recovery_required",
    });
    expect(classifyAgentReadFailure(new OpsClientError("busy", 503))).toEqual({
      failure: "unreachable",
      errorClass: "busy",
    });
    expect(classifyAgentReadFailure(new ApiOpsError("expired"))).toEqual({
      failure: "unreachable",
      errorClass: "timeout",
    });
  });

  it("names transport failures network or timeout", () => {
    expect(classifyAgentReadFailure(new TypeError("fetch failed"))).toEqual({
      failure: "unreachable",
      errorClass: "network",
    });
    expect(classifyAgentReadFailure(new DOMException("timed out", "TimeoutError"))).toEqual({
      failure: "unreachable",
      errorClass: "timeout",
    });
    expect(classifyAgentReadFailure(new DOMException("aborted", "AbortError"))).toEqual({
      failure: "unreachable",
      errorClass: "timeout",
    });
  });

  it("reads a pending observation by its reason", () => {
    const identity = { kind: "services.inspect" as const, operationKey: "opk1_x" };
    expect(
      classifyAgentReadFailure(new OpsObservationPending(identity, "recovery_required")),
    ).toEqual({ failure: "refused", errorClass: "recovery_required" });
    expect(classifyAgentReadFailure(new OpsObservationPending(identity, "busy"))).toEqual({
      failure: "refused",
      errorClass: "busy",
    });
    expect(
      classifyAgentReadFailure(new OpsObservationPending(identity, "observer_deadline")),
    ).toEqual({ failure: "unreachable", errorClass: "timeout" });
    expect(classifyAgentReadFailure(new OpsObservationPending(identity, "transport"))).toEqual({
      failure: "unreachable",
      errorClass: "network",
    });
  });
});
