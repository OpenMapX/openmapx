import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertOvertureDiskCapacity,
  estimateOvertureIngestBytes,
  estimateOverturePullBytes,
  freeBytesInPostgresContainer,
} from "../../src/jobs/overture/capacity.js";

const status = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core/build-artifacts", () => ({ readHostStatus: status }));
describe("Overture capacity preflight", () => {
  it("uses only fresh PostGIS capacity and refuses missing or stale status", async () => {
    status
      .mockReturnValueOnce({ postgres: { availableBytes: 123 } })
      .mockReturnValueOnce(null)
      .mockReturnValueOnce({ postgres: null });
    await expect(freeBytesInPostgresContainer()).resolves.toBe(123);
    for (let i = 0; i < 2; i++)
      await expect(freeBytesInPostgresContainer()).rejects.toThrow("openmapx services recover-due");
  });
  const previousReserve = process.env.OVERTURE_DISK_RESERVE_BYTES;
  const previousBytesPerRow = process.env.OVERTURE_INGEST_BYTES_PER_ROW;

  afterEach(() => {
    if (previousReserve === undefined) delete process.env.OVERTURE_DISK_RESERVE_BYTES;
    else process.env.OVERTURE_DISK_RESERVE_BYTES = previousReserve;
    if (previousBytesPerRow === undefined) delete process.env.OVERTURE_INGEST_BYTES_PER_ROW;
    else process.env.OVERTURE_INGEST_BYTES_PER_ROW = previousBytesPerRow;
  });

  it("fails with an actionable working-space and reserve calculation", () => {
    process.env.OVERTURE_DISK_RESERVE_BYTES = "100";
    expect(() =>
      assertOvertureDiskCapacity({
        stage: "test ingest",
        workingBytes: 500,
        freeBytes: 599,
      }),
    ).toThrow(/599 bytes free.*600 required.*500 working.*100 safety reserve/);
  });

  it("uses the largest previous regional parquet as the next-pull estimate", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-overture-capacity-"));
    const previousFirstPull = process.env.OVERTURE_FIRST_PULL_ESTIMATE_BYTES;
    try {
      process.env.OVERTURE_FIRST_PULL_ESTIMATE_BYTES = "100";
      const releaseDir = join(dataDir, "overture", "2026-07-22.0");
      mkdirSync(releaseDir, { recursive: true });
      writeFileSync(join(releaseDir, "europe-germany.parquet"), Buffer.alloc(1_000));
      expect(estimateOverturePullBytes(dataDir, "europe-germany")).toBe(1_500);
    } finally {
      if (previousFirstPull === undefined) delete process.env.OVERTURE_FIRST_PULL_ESTIMATE_BYTES;
      else process.env.OVERTURE_FIRST_PULL_ESTIMATE_BYTES = previousFirstPull;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("budgets for the larger of contracted row count, active-schema replacement, and floor", () => {
    expect(estimateOvertureIngestBytes(100_000, 0)).toBe(4 * 1024 ** 3);
    expect(estimateOvertureIngestBytes(3_000_000, 2_000_000_000)).toBe(3_000_000 * 4096);
    expect(estimateOvertureIngestBytes(1_000_000, 8_000_000_000)).toBe(12_000_000_000);
  });

  it("supports overriding the per-row ingest allowance via OVERTURE_INGEST_BYTES_PER_ROW", () => {
    process.env.OVERTURE_INGEST_BYTES_PER_ROW = "8192";
    expect(estimateOvertureIngestBytes(2_000_000, 0)).toBe(2_000_000 * 8192);
  });

  it("waits for PostGIS health before startup recovery runs", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "..", "..", "..", "..");
    const manifest = JSON.parse(
      readFileSync(join(repoRoot, "services", "data-manager", "service.json"), "utf8"),
    ) as {
      container?: {
        dependsOn?: Array<{ service: string; condition: string }>;
      };
    };
    expect(manifest.container?.dependsOn).toEqual(
      expect.arrayContaining([{ service: "postgis", condition: "service_healthy" }]),
    );
  });
});
