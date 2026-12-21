import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveOperationsProfile } from "../../src/jobs/transitous/operations-profile.js";
import { buildJobContext } from "../../src/jobs/transitous/pipeline.js";
import {
  measureTransitInputs,
  run,
  runMotisPreflight,
} from "../../src/jobs/transitous/preflight.js";
import { StateStore } from "../../src/state.js";

const regional = resolveOperationsProfile({ countries: ["de"], source: "mirror" });

function preflight(overrides: Partial<Parameters<typeof runMotisPreflight>[0]> = {}) {
  return runMotisPreflight({
    policy: regional,
    feedCount: 10,
    measuredCompressedBytes: 1024 ** 3,
    osmBytes: 2 * 1024 ** 3,
    osmAvailable: true,
    capacity: {
      freeDiskBytes: 500 * 1024 ** 3,
      freeInodes: 1_000_000,
      slotMemoryGb: 16,
      slotCpu: 4,
      fileDescriptorLimit: 65_536,
      buildTimeoutHours: 12,
    },
    ...overrides,
  });
}

describe("MOTIS capacity preflight", () => {
  it("charges isolation only on a subsequent refresh with shared archives", () => {
    const root = mkdtempSync(join(tmpdir(), "omx-motis-shared-"));
    try {
      mkdirSync(join(root, "gtfs"));
      const file = join(root, "gtfs", "de_test.gtfs.zip");
      writeFileSync(file, "test");
      const check = (freeDiskBytes: number) =>
        preflight({
          ...measureTransitInputs(root, [{ region: "de", name: "test" }]),
          osmAvailable: true,
          osmBytes: 32,
          capacity: { ...preflight().capacity, freeDiskBytes },
        });
      const floor = 40 * 1024 ** 3 + 64 * 1024 ** 2;
      expect(check(floor - 1).ok).toBe(true);
      linkSync(file, join(root, "live"));
      expect(check(floor - 1).ok).toBe(false);
      expect(check(floor).ok).toBe(true);
      expect(check(floor).estimate.requiredDiskBytes).toBe(floor);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("admits a single replacement alongside the live data and refuses a shortfall", () => {
    const capacity = preflight().capacity;
    const result = preflight({ capacity: { ...capacity, freeDiskBytes: 30 * 1024 ** 3 } });
    expect(result.ok).toBe(true);
    // Allow room for the street indexes as well as feeds, copying and headroom.
    expect(result.estimate.requiredDiskBytes).toBeGreaterThan(18 * 1024 ** 3);
    const short = preflight({
      capacity: { ...capacity, freeDiskBytes: result.estimate.requiredDiskBytes - 1 },
    });
    expect(short.blockers.join(" ")).toMatch(/disk/);
  });

  it("charges the fallback only for missing sources and finds subdivision and mirrored archives", async () => {
    const root = mkdtempSync(join(tmpdir(), "omx-motis-sizes-"));
    try {
      const ctx = buildJobContext({
        dataDir: root,
        store: new StateStore(root),
        countries: ["de"],
      });
      mkdirSync(ctx.outDir, { recursive: true });
      const sources = ["City.East", "West", "New"].map((name) => ({
        id: name,
        sourceId: name,
        name,
        region: "de-be",
        format: "gtfs" as const,
        origin: "catalog" as const,
      }));
      ctx.state.selectedFeedFiles = [
        { id: "de-be", country: "de", path: "", url: "", activeScheduleSources: sources },
      ];
      ctx.state.selectedCount = 3;
      writeFileSync(join(ctx.outDir, "de-be_City.East.gtfs.zip"), "12345");
      writeFileSync(join(ctx.outDir, "de-be_West.netex.zip"), "123");
      writeFileSync(join(ctx.outDir, "de-be_unselected.gtfs.zip"), "irrelevant");
      const result = await run(ctx);
      expect(result.artifacts?.estimate).toMatchObject({
        measuredCompressedBytes: 8,
        compressedBytes: 25 * 1024 ** 2 + 8,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains the independent planet capacity floor for small source selections", () => {
    const policy = resolveOperationsProfile({ profile: "planet", confirmPlanet: true });
    const result = preflight({
      policy,
      capacity: {
        ...preflight().capacity,
        freeDiskBytes: 499 * 1024 ** 3,
        slotMemoryGb: 64,
        slotCpu: 8,
      },
    });
    expect(result.blockers.join(" ")).toMatch(/disk/);
  });

  it("does not reserve a phantom street graph for timetable-only jobs", () => {
    const result = preflight({ osmAvailable: false, osmBytes: undefined });
    expect(result.estimate.osmBytes).toBe(0);
  });

  it("passes a provisioned regional dry run and exposes estimates", () => {
    const result = preflight();
    expect(result.ok).toBe(true);
    expect(result.estimate.requiredDiskBytes).toBeGreaterThan(0);
    expect(result.estimate.basis).toBe("measured-and-conservative");
  });

  it("blocks insufficient disk, inodes, memory, CPU and file descriptors", () => {
    const result = preflight({
      capacity: {
        freeDiskBytes: 1,
        freeInodes: 1,
        slotMemoryGb: 1,
        slotCpu: 1,
        fileDescriptorLimit: 1,
        buildTimeoutHours: 1,
      },
    });
    expect(result.ok).toBe(false);
    expect(result.blockers.join(" ")).toMatch(/disk/);
    expect(result.blockers.join(" ")).toMatch(/inodes/);
    expect(result.blockers.join(" ")).toMatch(/memory/);
    expect(result.blockers.join(" ")).toMatch(/CPU/);
    expect(result.blockers.join(" ")).toMatch(/file-descriptor/);
  });

  it("blocks excessive feed counts and sovereign builds without local OSM", () => {
    expect(preflight({ feedCount: regional.maxFeedCount + 1 }).blockers.join(" ")).toMatch(
      /exceeds profile maximum/,
    );
    const sovereign = resolveOperationsProfile({
      profile: "regional-sovereign",
      countries: ["de"],
      source: "build",
      osmInput: "germany.osm.pbf",
    });
    expect(preflight({ policy: sovereign, osmAvailable: false }).blockers.join(" ")).toMatch(
      /matching local OSM/,
    );
  });

  it("enforces sovereign source isolation and explicit feed allow-lists", () => {
    const sovereign = resolveOperationsProfile({
      profile: "regional-sovereign",
      countries: ["de"],
      source: "build",
      osmInput: "germany.osm.pbf",
    });
    expect(
      preflight({
        policy: sovereign,
        selectedSources: [
          {
            id: "de_bvg",
            originUrl: "https://api.transitous.org/feeds/de.json",
            license: { "spdx-identifier": "CC-BY-4.0" },
          },
        ],
      }).blockers.join(" "),
    ).toMatch(/hosted\/invalid Transitous URLs/);

    expect(
      preflight({
        policy: sovereign,
        selectedSources: [{ id: "de_unknown", originUrl: "https://operator.example/gtfs" }],
      }).blockers.join(" "),
    ).toMatch(/missing license metadata: de_unknown/);

    const allowListed = resolveOperationsProfile({
      countries: [],
      feedAllowList: ["de_bvg"],
      source: "mirror",
    });
    expect(
      preflight({
        policy: allowListed,
        selectedFeedIds: ["de_bvg", "de_vbb"],
      }).blockers.join(" "),
    ).toMatch(/outside allow-list: de_vbb/);
  });

  const sovereign = resolveOperationsProfile({
    profile: "regional-sovereign",
    countries: ["de"],
    source: "build",
    osmInput: "germany.osm.pbf",
  });

  it.each([
    "https://transitous.org/",
    "https://api.transitous.org:8443/feeds/de.json",
    "https://A.B.TRANSITOUS.ORG/gtfs/",
    "https://TRANSITOUS.ORG./gtfs/",
    "http://API.TRANSITOUS.ORG.:8080/gtfs/",
    "not a URL",
    "https://[bad",
    "https://",
  ])("blocks hosted or malformed source URL %s", (originUrl) => {
    const result = preflight({
      policy: sovereign,
      selectedSources: [{ id: "de_bvg", originUrl, license: { "spdx-identifier": "CC-BY-4.0" } }],
    });
    expect(result.ok).toBe(false);
    expect(result.blockers).toContain("sovereign input contains hosted/invalid Transitous URLs");
  });

  it.each([
    "https://nottransitous.org/gtfs/",
    "https://nottransitous.org.:8443/gtfs/",
    "https://mirror-transitous.org/gtfs/",
    "https://transitous.org.example/gtfs/",
    "https://sub.transitous.org.example/gtfs/",
    "https://operator.example/transitous.org?next=https://api.transitous.org/",
    "https://transitous.org@operator.example:8443/gtfs/",
    "http://operator.example:8080/gtfs/",
  ])("allows unrelated source hostname in %s with other requirements met", (originUrl) => {
    const result = preflight({
      policy: sovereign,
      selectedSources: [{ id: "de_bvg", originUrl, license: { "spdx-identifier": "CC-BY-4.0" } }],
    });
    expect(result.ok).toBe(true);
    expect(result.blockers).toEqual([]);
  });

  it.each([
    ["https://nottransitous.org/feed.zip", true],
    ["https://transitous.org/feed.zip", false],
    ["https://api.transitous.org./feed.zip", false],
    ["not a URL", false],
  ])("applies the same boundary to sourceUrls fallback %s", (url, ok) => {
    expect(preflight({ policy: sovereign, sourceUrls: [url] }).ok).toBe(ok);
  });

  it("keeps license, origin, allow-list and local OSM blockers for unrelated hosts", () => {
    const result = preflight({
      policy: { ...sovereign, feedAllowList: ["de_bvg"] },
      selectedFeedIds: ["de_unknown"],
      selectedSources: [
        { id: "de_unknown", originUrl: "https://nottransitous.org/feed.zip" },
        { id: "de_missing_origin", license: { "spdx-identifier": "CC-BY-4.0" } },
      ],
      osmAvailable: false,
    });
    expect(result.ok).toBe(false);
    expect(result.blockers.join(" ")).not.toMatch(/hosted\/invalid/);
    expect(result.blockers.join(" ")).toMatch(/outside allow-list: de_unknown/);
    expect(result.blockers.join(" ")).toMatch(/missing license metadata: de_unknown/);
    expect(result.blockers.join(" ")).toMatch(/missing origin URLs: de_missing_origin/);
    expect(result.blockers.join(" ")).toMatch(/matching local OSM/);
  });

  it("labels unknown-size estimates instead of pretending they are measured", () => {
    const result = preflight({ measuredCompressedBytes: undefined });
    expect(result.estimate.basis).toBe("conservative-defaults");
    expect(result.warnings.join(" ")).toMatch(/conservative defaults/);
  });
});
it("treats the actual schedule and artifact identities as aliases of one allowed feed", () => {
  const policy = resolveOperationsProfile({ countries: ["de"], feedAllowList: ["de_demo_test"] });
  const result = runMotisPreflight({
    policy,
    feedCount: 1,
    osmAvailable: false,
    capacity: {
      freeDiskBytes: 10 ** 15,
      slotMemoryGb: 16,
      slotCpu: 4,
      fileDescriptorLimit: 65536,
      buildTimeoutHours: 12,
    },
    selectedFeedIds: ["de_demo_test", "de_demo.test"],
    selectedSources: [{ id: "de_demo_test", artifactId: "de_demo.test" }],
  });
  expect(result.blockers.filter((message) => message.includes("allow-list"))).toEqual([]);
});
