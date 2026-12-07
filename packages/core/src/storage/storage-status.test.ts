import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  filesystemFor,
  instanceStorageRoots,
  MEASURABLE_DOCKER_DRIVERS,
  measureStorage,
  storageLevel,
  storageStatusSchema,
  storageThresholds,
  unavailableSchema,
} from "./storage-status";

const GiB = 2 ** 30;
const device = (dev: number, totalGiB = 100, freeGiB = 50, files = 1_000_000, ffree = 900_000) => ({
  dev,
  statfs: {
    bsize: 4096,
    blocks: (totalGiB * GiB) / 4096,
    bavail: (freeGiB * GiB) / 4096,
    files,
    ffree,
  },
});
const fake = (paths: Record<string, ReturnType<typeof device> | "missing">) => ({
  stat: async (path: string) => {
    const entry = paths[path];
    if (!entry || entry === "missing") throw new Error("ENOENT");
    return { dev: entry.dev };
  },
  statfs: async (path: string) => {
    const entry = paths[path];
    if (!entry || entry === "missing") throw new Error("ENOENT");
    return entry.statfs;
  },
  now: () => new Date("2026-11-25T10:00:00.000Z"),
});

describe("storage status measurement", () => {
  it("reports roots on one device once, under the first id, with the others shared", async () => {
    const status = await measureStorage(
      { data: "/d", backups: "/b", state: "/s", docker: "/" },
      fake({ "/d": device(1), "/b": device(1), "/s": device(2), "/": device(1) }),
    );
    expect(status.measuredAt).toBe("2026-11-25T10:00:00.000Z");
    expect(status.filesystems.map((fs) => [fs.id, fs.sharedWith])).toEqual([
      ["data", ["backups", "docker"]],
      ["state", []],
    ]);
    expect(filesystemFor(status, "docker")?.id).toBe("data");
    expect(storageStatusSchema.parse(status)).toEqual(status);
  });

  it("reports Docker's overlay root as shared with the data disk although its device id differs", async () => {
    const status = await measureStorage(
      { data: "/d", backups: "/b", state: "/s", docker: "/" },
      fake({ "/d": device(1), "/b": device(1), "/s": device(1), "/": device(99) }),
    );
    expect(status.filesystems.map((fs) => [fs.id, fs.sharedWith])).toEqual([
      ["data", ["backups", "state", "docker"]],
    ]);
    expect(filesystemFor(status, "docker")?.id).toBe("data");
    expect(filesystemFor(status, "backups")?.id).toBe("data");
  });

  it("keeps a second data disk apart although its figures equal the first", async () => {
    const status = await measureStorage(
      { data: "/d", backups: "/b" },
      fake({ "/d": device(1), "/b": device(2) }),
    );
    expect(status.filesystems.map((fs) => fs.id)).toEqual(["data", "backups"]);
  });

  it("chooses Docker's root only for an overlay storage driver", () => {
    const infraDir = "/srv/openmapx/infra/docker";
    const base = {
      data: `${infraDir}/data`,
      backups: `${infraDir}/backups`,
      state: `${infraDir}/state`,
    };
    expect(instanceStorageRoots(infraDir, "overlay2")).toEqual({ ...base, docker: "/" });
    expect(instanceStorageRoots(infraDir, "overlayfs\n")).toEqual({ ...base, docker: "/" });
    expect(instanceStorageRoots(infraDir, "btrfs")).toEqual(base);
    expect(instanceStorageRoots(infraDir, null)).toEqual(base);
    expect(MEASURABLE_DOCKER_DRIVERS).toEqual(["overlay2", "overlayfs"]);
  });

  it("keeps the schema file free of node modules for the web bundle", () => {
    const source = readFileSync(new URL("./storage-schema.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from "node:/);
  });

  it("leaves out a root it cannot measure and keeps the others", async () => {
    const status = await measureStorage(
      { data: "/d", backups: "/gone" },
      fake({ "/d": device(1), "/gone": "missing" }),
    );
    expect(status.filesystems.map((fs) => fs.id)).toEqual(["data"]);
    expect(filesystemFor(status, "backups")).toBeUndefined();
  });

  it("reports no inodes for a filesystem that has none and judges it by bytes", async () => {
    const status = await measureStorage({ data: "/d" }, fake({ "/d": device(1, 100, 50, 0, 0) }));
    expect(status.filesystems[0]).toMatchObject({
      totalInodes: null,
      freeInodes: null,
      level: "ok",
    });
  });

  it("measures a real directory", async () => {
    const status = await measureStorage({ state: tmpdir() });
    expect(status.filesystems[0]?.id).toBe("state");
    expect(status.filesystems[0]?.totalBytes).toBeGreaterThan(0);
  });

  it.each([
    ["100 GiB, 10 GiB free", "ok", 100, 10],
    ["100 GiB, just under 10 GiB free", "warning", 100, 10 - 1 / GiB],
    ["100 GiB, just under 3 GiB free", "critical", 100, 3 - 1 / GiB],
    ["4000 GiB, 400 GiB free", "ok", 4000, 400],
    ["4000 GiB, 49 GiB free", "warning", 4000, 49],
    ["4000 GiB, 9 GiB free", "critical", 4000, 9],
  ] as const)("%s is %s", (_label, level, totalGiB, freeGiB) => {
    expect(
      storageLevel({
        totalBytes: totalGiB * GiB,
        freeBytes: freeGiB * GiB,
        totalInodes: null,
        freeInodes: null,
      }),
    ).toBe(level);
  });

  it("judges inodes beside bytes", () => {
    const space = { totalBytes: 100 * GiB, freeBytes: 90 * GiB, totalInodes: 1_000_000 };
    expect(storageLevel({ ...space, freeInodes: 100_000 })).toBe("ok");
    expect(storageLevel({ ...space, freeInodes: 99_999 })).toBe("warning");
    expect(storageLevel({ ...space, freeInodes: 29_999 })).toBe("critical");
    expect(storageLevel({ totalBytes: 0, freeBytes: 0, totalInodes: null, freeInodes: null })).toBe(
      "ok",
    );
  });

  it("exposes the thresholds it judges by", () => {
    expect(storageThresholds({ totalBytes: 100 * GiB, totalInodes: null })).toEqual({
      warningFreeBytes: 10 * GiB,
      criticalFreeBytes: 3 * GiB,
      warningFreeInodes: null,
      criticalFreeInodes: null,
    });
    expect(storageThresholds({ totalBytes: 4000 * GiB, totalInodes: 1_000 })).toEqual({
      warningFreeBytes: 50 * GiB,
      criticalFreeBytes: 10 * GiB,
      warningFreeInodes: 100,
      criticalFreeInodes: 30,
    });
  });

  it("validates unavailable payloads strictly", () => {
    expect(unavailableSchema.parse({ unavailable: "not-configured" })).toEqual({
      unavailable: "not-configured",
    });
    expect(() => unavailableSchema.parse({ unavailable: "" })).toThrow();
    expect(() => unavailableSchema.parse({ unavailable: "a".repeat(65) })).toThrow();
    expect(() => unavailableSchema.parse({ unavailable: "timeout", extra: true })).toThrow();
  });
});
