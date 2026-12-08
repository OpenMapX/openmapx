import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/index", () => {
  throw new Error("the release status reader must not load the database");
});
vi.mock("../../db", () => {
  throw new Error("the release status reader must not load the database");
});

const executeAndWait = vi.hoisted(() => vi.fn());
const createApiOpsClient = vi.hoisted(() => vi.fn(() => ({})));

vi.mock("../ops-client", async (original) => ({
  ...(await original<typeof import("../ops-client")>()),
  createApiOpsClient,
  executeAndWait,
}));

const { readReleaseStatus, resetReleaseStatusCache } = await import("../release-status");

const closed = { update: null, progress: null, open: false };
const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";

afterEach(() => {
  resetReleaseStatusCache();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("readReleaseStatus", () => {
  it("asks the agent with the update it names", async () => {
    executeAndWait.mockResolvedValue(closed);
    await expect(readReleaseStatus({ updateId })).resolves.toEqual(closed);
    expect(executeAndWait).toHaveBeenCalledWith(
      expect.anything(),
      { kind: "release.status", updateId },
      expect.stringMatching(/^opk1_/),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await readReleaseStatus();
    expect(executeAndWait.mock.calls[1]?.[1]).toEqual({ kind: "release.status" });
  });

  it("asks again every time unless a recent answer is allowed", async () => {
    vi.useFakeTimers({ now: 0 });
    executeAndWait.mockResolvedValue(closed);
    await readReleaseStatus();
    await readReleaseStatus();
    expect(executeAndWait).toHaveBeenCalledTimes(2);
    await readReleaseStatus({ maxAgeMs: 2000 });
    expect(executeAndWait).toHaveBeenCalledTimes(2);
    vi.setSystemTime(2001);
    await readReleaseStatus({ maxAgeMs: 2000 });
    expect(executeAndWait).toHaveBeenCalledTimes(3);
  });

  it("keeps the answers for different updates apart", async () => {
    executeAndWait.mockResolvedValue(closed);
    await readReleaseStatus();
    await readReleaseStatus({ updateId, maxAgeMs: 60_000 });
    expect(executeAndWait).toHaveBeenCalledTimes(2);
  });

  it("reports unavailable when the agent cannot be asked or refuses", async () => {
    executeAndWait.mockRejectedValue(new Error("recovery_required"));
    await expect(readReleaseStatus()).resolves.toEqual({ unavailable: true });
    createApiOpsClient.mockImplementationOnce(() => {
      throw new Error("not configured");
    });
    await expect(readReleaseStatus()).resolves.toEqual({ unavailable: true });
  });

  it("marks an agent that cannot read the update's files as unreadable", async () => {
    const { ApiOpsError } = await import("../ops-client");
    executeAndWait.mockRejectedValue(new ApiOpsError("recovery_required"));
    await expect(readReleaseStatus()).resolves.toEqual({ unavailable: true, unreadable: true });
    executeAndWait.mockRejectedValue(new ApiOpsError("timeout"));
    await expect(readReleaseStatus()).resolves.toEqual({ unavailable: true });
  });

  it("does not keep an unavailable answer", async () => {
    executeAndWait.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(closed);
    await expect(readReleaseStatus({ maxAgeMs: 60_000 })).resolves.toEqual({ unavailable: true });
    await expect(readReleaseStatus({ maxAgeMs: 60_000 })).resolves.toEqual(closed);
  });
});
