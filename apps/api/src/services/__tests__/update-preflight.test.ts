import type { FilesystemId, FilesystemStatus, StorageStatus } from "@openmapx/core/storage";
import { afterEach, describe, expect, it, vi } from "vitest";

const readStorageStatus = vi.hoisted(() => vi.fn());
const readReleaseStatus = vi.hoisted(() => vi.fn());
const executeAndWait = vi.hoisted(() => vi.fn());

vi.mock("../storage-status", () => ({ readStorageStatus }));
vi.mock("../release-status", () => ({ readReleaseStatus }));
vi.mock("../ops-client", () => ({
  createApiOpsClient: () => ({}),
  createDurableOpsKey: () => `opk1_${"a".repeat(43)}`,
  executeAndWait,
}));

const { updatePreflight } = await import("../update-preflight");

const closedRelease = { update: null, progress: null, open: false };
const unavailable = { unavailable: "timeout" };
type Measured = Pick<FilesystemStatus, "totalBytes" | "freeBytes"> &
  Partial<Pick<FilesystemStatus, "totalInodes" | "freeInodes">>;
const ok = (measured: Partial<Measured> = {}): Measured => ({
  totalBytes: 100e9,
  freeBytes: 50e9,
  ...measured,
});
const free = (freeBytes: number): Partial<Measured> => ({ freeBytes, totalBytes: 10e9 });
const critical = (freeBytes: number, totalBytes: number): Measured => ({ freeBytes, totalBytes });

function storage(
  value:
    | typeof unavailable
    | (Partial<Record<FilesystemId, Measured>> & {
        aliases?: Partial<Record<FilesystemId, FilesystemId>>;
      }),
) {
  if ("unavailable" in value) {
    readStorageStatus.mockResolvedValue(value);
    return;
  }
  const { aliases = {}, ...measured } = value;
  const status: StorageStatus = {
    measuredAt: "2026-12-08T10:00:00.000Z",
    filesystems: Object.entries(measured).map(([id, fs]) => ({
      id: id as FilesystemId,
      totalInodes: null,
      freeInodes: null,
      level: "ok",
      sharedWith: Object.entries(aliases)
        .filter(([, target]) => target === id)
        .map(([alias]) => alias as FilesystemId),
      ...fs,
    })),
  };
  readStorageStatus.mockResolvedValue(status);
}
function imagesBytes(currentImagesBytes: number | undefined) {
  executeAndWait.mockResolvedValue({ currentReleaseId: "1.0.0", currentImagesBytes });
}

afterEach(() => {
  readStorageStatus.mockReset();
  readReleaseStatus.mockReset().mockResolvedValue(closedRelease);
  executeAndWait.mockReset();
});
readReleaseStatus.mockResolvedValue(closedRelease);

describe("the update's free-space preflight", () => {
  it("refuses when storage cannot be read, names critical filesystems, and checks twice the image size", async () => {
    storage(unavailable);
    expect((await updatePreflight()).refusal?.code).toBe("storage_unavailable");
    storage({ data: critical(10, 1000) });
    const refused = (await updatePreflight()).refusal;
    expect(refused?.code).toBe("storage_critical");
    expect(refused?.message).toContain("data");
    expect(refused?.message).toContain("10 B free of 1.0 kB");
    storage({ docker: ok(free(5e9)) });
    imagesBytes(3e9);
    expect((await updatePreflight()).refusal?.code).toBe("docker_space");
  });

  it("names every critical filesystem among docker, data and state, and ignores backups", async () => {
    storage({
      data: critical(10, 1000),
      state: critical(20, 2000),
      docker: ok(),
      backups: critical(1, 1000),
    });
    imagesBytes(1e9);
    const refused = (await updatePreflight()).refusal;
    expect(refused?.code).toBe("storage_critical");
    expect(refused?.message).toContain("data has 10 B free of 1.0 kB");
    expect(refused?.message).toContain("state has 20 B free of 2.0 kB");
    expect(refused?.message).not.toContain("backups");
  });

  it("finds docker through filesystemFor when it shares the data filesystem", async () => {
    storage({ data: ok(free(5e9)), aliases: { docker: "data" } });
    imagesBytes(3e9);
    const refused = (await updatePreflight()).refusal;
    expect(refused?.code).toBe("docker_space");
    expect(refused?.message).toContain("5.0 GB free");
    expect(refused?.message).toContain("6.0 GB");
  });

  it("admits the update when docker has twice the image size free", async () => {
    storage({ data: ok(), state: ok(), docker: ok(free(6e9)) });
    imagesBytes(3e9);
    expect(await updatePreflight()).toEqual({ refusal: null, log: [] });
    expect(executeAndWait.mock.calls[0]?.[1]).toEqual({ kind: "release.inspect" });
  });

  it("skips the image rule when docker was not measured and says so", async () => {
    storage({ data: ok(), state: ok() });
    expect(await updatePreflight()).toEqual({
      refusal: null,
      log: ["The docker filesystem was not measured; the image-size check was skipped."],
    });
    expect(executeAndWait).not.toHaveBeenCalled();
  });

  it("refuses when the running release's image size cannot be read", async () => {
    const refusal = {
      code: "docker_space",
      message:
        "The update was refused: the size of the running release's images could not be read; try again.",
    };
    storage({ docker: ok() });
    executeAndWait.mockRejectedValue(new Error("agent busy"));
    expect(await updatePreflight()).toEqual({ refusal, log: [] });
    imagesBytes(undefined);
    expect(await updatePreflight()).toEqual({ refusal, log: [] });
  });

  it("names the inode amounts when a filesystem is critical for lack of inodes", async () => {
    storage({
      data: { ...ok(), totalInodes: 1_000_000, freeInodes: 120 },
      docker: ok(),
      state: ok(),
    });
    imagesBytes(1e9);
    const refused = (await updatePreflight()).refusal;
    expect(refused?.code).toBe("storage_critical");
    expect(refused?.message).toContain(
      "data has 50.0 GB free of 100.0 GB and 120 of 1,000,000 inodes free",
    );
  });

  it("names only bytes when a filesystem with enough inodes is critical for lack of space", async () => {
    storage({ data: { ...critical(10, 1000), totalInodes: 1000, freeInodes: 900 } });
    const refused = (await updatePreflight()).refusal;
    expect(refused?.message).toContain("data has 10 B free of 1.0 kB.");
    expect(refused?.message).not.toContain("inodes");
  });

  it("refuses while an update is open, or when the agent cannot say, before reading storage", async () => {
    readReleaseStatus.mockResolvedValue({
      update: {
        updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f",
        from: { releaseId: "1.0.0" },
        to: { releaseId: "1.1.0" },
      },
      progress: null,
      open: true,
    });
    expect((await updatePreflight()).refusal).toEqual({
      code: "update_open",
      message: "An update to 1.1.0 is open. Finish it or return to 1.0.0 first.",
    });
    readReleaseStatus.mockResolvedValue({ unavailable: true });
    expect((await updatePreflight()).refusal).toEqual({
      code: "update_open",
      message: "The operations agent did not report whether an update is open; try again.",
    });
    expect(readStorageStatus).not.toHaveBeenCalled();
  });
});
