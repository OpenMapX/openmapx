import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCatalogPinSet, publishCatalogPinSet } from "@openmapx/core/catalog-pins";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createTransitPreflightController,
  normalizeTransitPreflightCountries,
  verifyTransitPreflightBinding,
} from "../../src/jobs/transitous/admin-preflight.js";
import { resolveOperationsProfile } from "../../src/jobs/transitous/operations-profile.js";
import { useCatalogPins } from "../helpers/catalog-pins.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, statfsSync: vi.fn(actual.statfsSync) };
});
let root: string;
const policy = () => resolveOperationsProfile({ countries: ["de", "at"] });
const makePins = (ref = "a") =>
  createCatalogPinSet(
    {
      ref: `main@${ref.repeat(40)}`,
      submodules: {},
      lockedAt: "2026-10-23T00:00:00.000Z",
      lockedBy: "fixture",
    },
    {
      schemaVersion: 1,
      source: "mobilitydata-gbfs",
      commit: "b".repeat(40),
      url: `https://raw.githubusercontent.com/MobilityData/gbfs/${"b".repeat(40)}/systems.csv`,
      sha256: "c".repeat(64),
      lockedAt: "2026-10-23T00:00:00.000Z",
      lockedBy: "fixture",
    },
  );
let pinStore: Awaited<ReturnType<typeof useCatalogPins>>;
beforeEach(async () => {
  pinStore = await useCatalogPins(makePins());
  root = mkdtempSync(join(tmpdir(), "omx-admin-preflight-"));
  mkdirSync(join(root, ".transitous-catalog/feeds"), { recursive: true });
  writeFileSync(
    join(root, ".transitous-catalog/feeds/de.json"),
    JSON.stringify({
      sources: [
        { name: "catalog", spec: "gtfs", type: "http", url: "https://example.test/feed.zip" },
      ],
    }),
  );
  for (const [key, value] of Object.entries({
    MOTIS_SLOT_MEMORY_GB: "16",
    MOTIS_SLOT_CPU: "4",
    MOTIS_FILE_DESCRIPTOR_LIMIT: "65536",
    MOTIS_IMPORT_TIMEOUT_MS: "3600000",
  }))
    vi.stubEnv(key, value);
  vi.mocked(fs.statfsSync).mockReturnValue({
    bsize: 4096,
    bavail: 2 ** 30,
    ffree: 10 ** 9,
  } as fs.StatsFs);
});
afterEach(() => {
  pinStore.release();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
it("normalizes a checked country subset without accepting empty or unauthorized selections", () => {
  expect(normalizeTransitPreflightCountries(["DE", "de"], policy())).toEqual(["de"]);
  expect(() => normalizeTransitPreflightCountries([], policy())).toThrow(/Select/);
  expect(() => normalizeTransitPreflightCountries(["de", "us"], policy())).toThrow(/scope/);
});
it("previews the managed street file and the effective staging timeout", async () => {
  const options = {
    dataDir: root,
    policy: resolveOperationsProfile({ countries: ["de"], osmInput: "de.osm.pbf" }),
  };
  mkdirSync(join(root, "osm"));
  writeFileSync(join(root, "osm/de.osm.pbf"), "managed");
  vi.stubEnv("MOTIS_IMPORT_TIMEOUT_MS", "5400000");
  const { result } = await createTransitPreflightController(options).inspect(["de"]);
  expect(result.capacity.buildTimeoutHours).toBe(1.5);
  expect(result.estimate.osmBytes).toBe(7);
});

it("rejects a preview if the regional download was replaced with a same-size file", async () => {
  const options = {
    dataDir: root,
    policy: resolveOperationsProfile({ countries: ["de"], osmInput: "de.osm.pbf" }),
  };
  mkdirSync(join(root, "osm"));
  const path = join(root, "osm/de.osm.pbf");
  writeFileSync(path, "old");
  const controller = createTransitPreflightController(options);
  const { preflightId, fingerprint } = await controller.inspect(["de"]);
  writeFileSync(path + ".tmp", "new");
  fs.renameSync(path + ".tmp", path);
  await expect(
    controller.verify({ countries: ["de"], preflightId, fingerprint }),
  ).rejects.toMatchObject({ code: "PREFLIGHT_STALE" });
});

it("uses the live slot street extract and producer archive for preview and honors a lower disk quota", async () => {
  const options = {
    dataDir: root,
    policy: resolveOperationsProfile({ countries: ["de"], osmInput: "de.osm.pbf" }),
  };
  mkdirSync(join(root, "motis/slots/B"), { recursive: true });
  writeFileSync(
    join(root, "motis/slot-state.json"),
    JSON.stringify({ schemaVersion: 1, activeSlot: "B" }),
  );
  writeFileSync(join(root, "motis/slots/B/de.osm.pbf"), "12345");
  mkdirSync(join(root, "gtfs"));
  writeFileSync(join(root, "gtfs/de_catalog.gtfs.zip"), "123");
  vi.stubEnv("MOTIS_FREE_DISK_BYTES", "100");
  const { result } = await createTransitPreflightController(options).inspect(["de"]);
  expect(result.estimate).toMatchObject({ osmBytes: 5, compressedBytes: 3 });
  expect(result.ok).toBe(false);
  expect(result.capacity.freeDiskBytes).toBe(100);
});
it("derives a bounded preview from actual desired sources, pins and capacity", async () => {
  vi.stubEnv("MOTIS_FREE_DISK_BYTES", String(2 ** 44));
  const controller = createTransitPreflightController({ dataDir: root, policy: policy() });
  const preview = await controller.inspect(["DE", "de"]);
  expect(preview.countries).toEqual(["de"]);
  expect(preview.result.ok).toBe(true);
  expect(preview.result.estimate.feedCount).toBe(1);
  expect(preview.result.capacity.freeDiskBytes).toBe(2 ** 42);
  const binding = await controller.verify({
    countries: ["de"],
    preflightId: preview.preflightId,
    fingerprint: preview.fingerprint,
  });
  await expect(
    verifyTransitPreflightBinding({ dataDir: root, policy: policy() }, ["de"], binding),
  ).resolves.toBeUndefined();
});
it.each(["catalog", "pins", "capacity", "timeout", "expiry"])(
  "refuses stale %s evidence at admission and worker execution",
  async (change) => {
    const options = { dataDir: root, policy: policy() },
      controller = createTransitPreflightController(options),
      preview = await controller.inspect(["de"]);
    const request = {
        countries: ["de"],
        preflightId: preview.preflightId,
        fingerprint: preview.fingerprint,
      },
      binding = await controller.verify(request);
    if (change === "catalog")
      writeFileSync(
        join(root, ".transitous-catalog/feeds/de.json"),
        JSON.stringify({ sources: [] }),
      );
    if (change === "pins")
      await publishCatalogPinSet({
        pinsDir: pinStore.pinsDir,
        pins: makePins("d"),
        expectedGenerationId: pinStore.pins.generationId,
      });
    if (change === "capacity")
      vi.mocked(fs.statfsSync).mockReturnValue({ bsize: 4096, bavail: 1, ffree: 1 } as fs.StatsFs);
    if (change === "timeout") vi.stubEnv("MOTIS_IMPORT_TIMEOUT_MS", "7200000");
    if (change === "expiry") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301000);
    await expect(controller.verify(request)).rejects.toMatchObject({ code: "PREFLIGHT_STALE" });
    await expect(verifyTransitPreflightBinding(options, ["de"], binding)).rejects.toMatchObject({
      code: "PREFLIGHT_STALE",
    });
  },
);
it("blocks unknown filesystem capacity and rejects invented preview identities", async () => {
  vi.mocked(fs.statfsSync).mockImplementation(() => {
    throw Error("fixture unavailable");
  });
  const controller = createTransitPreflightController({ dataDir: root, policy: policy() }),
    preview = await controller.inspect(["de"]);
  expect(preview.result.ok).toBe(false);
  expect(preview.result.capacity.freeDiskBytes).toBe(0);
  await expect(
    controller.verify({
      countries: ["de"],
      preflightId: preview.preflightId,
      fingerprint: "0".repeat(64),
    }),
  ).rejects.toMatchObject({ code: "PREFLIGHT_STALE" });
});
it("supports a country implied by a finite feed allow-list while retaining the feed constraint", async () => {
  const limited = resolveOperationsProfile({ countries: [], feedAllowList: ["de_catalog"] });
  expect(normalizeTransitPreflightCountries(["DE"], limited)).toEqual(["de"]);
  const preview = await createTransitPreflightController({
    dataDir: root,
    policy: limited,
  }).inspect(["de"]);
  expect(preview.allowedCountries).toEqual(["de"]);
  expect(preview.result.ok).toBe(true);
  expect(() => normalizeTransitPreflightCountries(["at"], limited)).toThrow(/scope/);
});
