import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureTrafficExtract, isTrafficExtractStale } from "../jobs/traffic/ensure-extract.js";

let root: string;
const generation = "a".repeat(64);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "traffic-inspect-"));
  vi.stubEnv("TRAFFIC_TAR_PATH", join(root, "traffic.tar"));
  await mkdir(join(root, "valhalla_tiles"));
  await writeFile(join(root, "traffic.tar"), "");
  await writeFile(
    join(root, "traffic-generations.json"),
    JSON.stringify({
      schemaVersion: 1,
      graphGeneration: generation,
      extractGeneration: generation,
      waysToEdgesGeneration: generation,
      completedAt: new Date().toISOString(),
    }),
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
it("checks local extract and graph freshness, without restarting on an unknown tile mtime", async () => {
  await expect(ensureTrafficExtract()).resolves.toEqual({ built: false });
  await utimes(join(root, "traffic.tar"), 1, 1);
  expect(await isTrafficExtractStale()).toBe(true);
  await rm(join(root, "valhalla_tiles"), { recursive: true });
  expect(await isTrafficExtractStale()).toBe(false);
  await rm(join(root, "traffic.tar"));
  expect(await isTrafficExtractStale()).toBe(true);
});
it.each([".traffic-maintenance.json", "traffic-generations.unverified.json"])(
  "defers even a missing manifest while %s exists",
  async (file) => {
    await writeFile(join(root, "traffic-generations.json"), "{}");
    expect(await isTrafficExtractStale()).toBe(true);
    await writeFile(join(root, file), "{}");
    expect(await isTrafficExtractStale()).toBe(false);
  },
);
it("requires execution ownership even for a forced rebuild", async () => {
  await expect(ensureTrafficExtract({ force: true })).rejects.toThrow(/data execution/);
});
