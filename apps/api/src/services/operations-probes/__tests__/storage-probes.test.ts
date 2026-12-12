import type { FilesystemStatus, StorageStatus } from "@openmapx/core/storage";
import { describe, expect, it } from "vitest";
import { createSweepHarness } from "../../__tests__/sweep-harness";
import { createStorageProbe, storageReadings } from "../storage-probes";

const fs = (over: Partial<FilesystemStatus>): FilesystemStatus => ({
  id: "data",
  totalBytes: 1e12,
  freeBytes: 4e11,
  totalInodes: 1e7,
  freeInodes: 5e6,
  sharedWith: [],
  level: "ok",
  ...over,
});
const status = (filesystems: FilesystemStatus[]): StorageStatus => ({
  measuredAt: "",
  filesystems,
});

describe("storageReadings", () => {
  it("withholds good readings only for the backup disk when inventory is unknown", () => {
    const disks = status([fs({ sharedWith: ["backups"] }), fs({ id: "state" })]);
    expect(storageReadings(disks, undefined, new Set()).readings).toMatchObject([
      { key: "storage-low:state", kind: "good" },
    ]);
    expect(storageReadings(disks, null, new Set()).readings).toHaveLength(2);
    expect(
      storageReadings(status([fs({ id: "backups", level: "warning" })]), undefined, new Set())
        .readings,
    ).toMatchObject([{ kind: "bad" }]);
  });

  it("reads the level, the backups rule and the hysteresis band", () => {
    const out = storageReadings(
      status([
        fs({ id: "data", freeBytes: 4e10, level: "warning" }),
        fs({ id: "backups", freeBytes: 1e11, level: "ok" }),
        fs({ id: "state", freeBytes: 5.6e10, level: "ok" }),
      ]),
      8e10,
      new Set(),
    );
    expect(
      out.readings.map((r) => [r.key, r.kind, r.kind === "bad" ? r.item.severity : null]),
    ).toEqual([
      ["storage-low:data", "bad", "warning"],
      ["storage-low:backups", "bad", "warning"],
    ]); // state sits in the band: 50 GiB ≤ 56 GB < 1.1 × 50 GiB
  });

  it("applies the backups rule to the entry that holds backups on a one-disk host", () => {
    const out = storageReadings(
      status([
        fs({
          id: "data",
          freeBytes: 1e11,
          level: "ok",
          sharedWith: ["backups", "state", "docker"],
        }),
      ]),
      8e10,
      new Set(),
    );
    expect(out.readings).toEqual([
      expect.objectContaining({
        key: "storage-low:data",
        kind: "bad",
        item: expect.objectContaining({ severity: "warning" }),
      }),
    ]);
  });

  it("names shared paths and gives nothing when the agent cannot measure", () => {
    const out = storageReadings(
      status([
        fs({ id: "data", level: "critical", freeBytes: 1e9, sharedWith: ["backups", "state"] }),
      ]),
      null,
      new Set(["storage-low:docker"]),
    );
    expect(out.readings[0]).toMatchObject({
      kind: "bad",
      item: { severity: "critical", title: "Disk space low (data, backups, state)" },
    });
    expect(out.gone).toEqual(["storage-low:docker"]);
    expect(
      storageReadings({ unavailable: "agent unreachable" }, null, new Set(["storage-low:data"])),
    ).toEqual({ readings: [], gone: [] });
  });

  it("reads good only above the band, for the level and for the backups rule", () => {
    const out = storageReadings(
      status([
        fs({ id: "data", freeBytes: 4e11 }),
        // 1.5 × 8e10 = 1.2e11 ≤ free, but 1.25e11 / 1.1 is below it.
        fs({ id: "backups", freeBytes: 1.25e11 }),
        fs({ id: "state", freeBytes: 1.4e11 }),
      ]),
      8e10,
      new Set(),
    );
    expect(out.readings.map((r) => [r.key, r.kind])).toEqual([
      ["storage-low:data", "good"],
      ["storage-low:state", "good"],
    ]);
    const inodes = storageReadings(
      status([fs({ id: "docker", freeInodes: 1.05e6 })]),
      null,
      new Set(),
    );
    expect(inodes.readings).toEqual([]);
  });

  it("raises after two readings, at the level's severity, and clears after two", async () => {
    let current: StorageStatus = status([fs({ id: "data", freeBytes: 2e9, level: "critical" })]);
    const probe = createStorageProbe(async () => ({ status: current, newestInstanceBytes: null }));
    const harness = createSweepHarness();
    await harness.run([probe]);
    expect(harness.raised).toEqual([]);
    await harness.run([probe]);
    expect(harness.raised).toEqual([
      expect.objectContaining({
        key: "storage-low:data",
        severity: "critical",
        source: "operations",
        action: { label: "Open Health", href: "/admin/system/health" },
      }),
    ]);
    current = status([fs({ id: "data" })]);
    await harness.runTimes(2, [probe]);
    expect(harness.resolved).toEqual(["storage-low:data"]);
    expect(harness.observation("storage-low:data")).toBeUndefined();
  });

  it("reports nothing when the instance is not self-hosted", async () => {
    let called = false;
    const probe = createStorageProbe(async () => {
      called = true;
      return { status: status([fs({ level: "critical" })]), newestInstanceBytes: null };
    });
    const harness = createSweepHarness({ selfHosted: false, items: ["storage-low:data"] });
    await harness.runTimes(3, [probe]);
    expect(called).toBe(false);
    expect(harness.raised).toEqual([]);
    expect(harness.resolved).toEqual([]);
  });
});
