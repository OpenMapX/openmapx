import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/index", () => {
  throw new Error("the storage reader must not load the database");
});
vi.mock("../../db", () => {
  throw new Error("the storage reader must not load the database");
});

const executeAndWait = vi.hoisted(() => vi.fn());
const createApiOpsClient = vi.hoisted(() => vi.fn(() => ({})));
const createDurableOpsKey = vi.hoisted(() => vi.fn(() => "opk1_storagereadstorageread"));

vi.mock("../ops-client", async (original) => ({
  ...(await original<typeof import("../ops-client")>()),
  createApiOpsClient,
  createDurableOpsKey,
  executeAndWait,
}));

const { readStorageStatus, resetStorageStatusCache } = await import("../storage-status");
const { ApiOpsError } = await import("../ops-client");

const status = { measuredAt: "2026-11-25T10:00:00.000Z", filesystems: [] };

afterEach(() => {
  resetStorageStatusCache();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("readStorageStatus", () => {
  it("reads the agent once a minute and shares one request", async () => {
    vi.useFakeTimers({ now: 0 });
    executeAndWait.mockResolvedValue(status);
    await expect(Promise.all([readStorageStatus(), readStorageStatus()])).resolves.toEqual([
      status,
      status,
    ]);
    vi.setSystemTime(59_999);
    await readStorageStatus();
    expect(executeAndWait).toHaveBeenCalledTimes(1);
    expect(executeAndWait.mock.calls[0]?.[1]).toEqual({ kind: "host.storage.inspect" });
    expect(executeAndWait.mock.calls[0]?.[2]).toBe("opk1_storagereadstorageread");
    expect(executeAndWait.mock.calls[0]?.[3]?.signal).toBeInstanceOf(AbortSignal);
    expect(createDurableOpsKey).toHaveBeenCalledWith("admin.storage.inspect", "current");
    vi.setSystemTime(60_001);
    await readStorageStatus();
    expect(executeAndWait).toHaveBeenCalledTimes(2);
  });

  it("says why it is unavailable and does not keep a failure", async () => {
    executeAndWait.mockRejectedValueOnce(new ApiOpsError("busy"));
    await expect(readStorageStatus()).resolves.toEqual({ unavailable: "busy" });
    executeAndWait.mockRejectedValueOnce(new ApiOpsError("runtime"));
    await expect(readStorageStatus()).resolves.toEqual({ unavailable: "runtime" });
    executeAndWait.mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
    await expect(readStorageStatus()).resolves.toEqual({ unavailable: "unreachable" });
    createApiOpsClient.mockImplementationOnce(() => {
      throw new Error("Ops agent configuration is unavailable");
    });
    await expect(readStorageStatus()).resolves.toEqual({ unavailable: "not-configured" });
    executeAndWait.mockResolvedValueOnce(status);
    await expect(readStorageStatus()).resolves.toEqual(status);
  });
});
