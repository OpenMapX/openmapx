import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquiredIdentity } from "../../src/data-operations.js";
import { parseConfigInputs, run } from "../../src/jobs/transitous/assemble-staging.js";
import {
  CANDIDATE_MANIFEST_FILENAME,
  CANDIDATE_PROXY_DIRNAME,
} from "../../src/jobs/transitous/candidate.js";
import { buildJobContext } from "../../src/jobs/transitous/pipeline.js";
import { readMotisSlotState } from "../../src/jobs/transitous/slot-state.js";
import { TRANSIT_SOURCE_MANIFEST_FILENAME } from "../../src/jobs/transitous/source-manifest.js";
import { StateStore } from "../../src/state.js";
import { owned } from "../helpers/owned-transit-unit.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

// parseConfigInputs — pure unit tests

// The real MOTIS config.yml format (as produced by generate-motis-config.py):
//
//   server:
//     port: 8080
//   timetable:
//     datasets:
//       feed-a:
//         path: feed-a.gtfs.zip
//       feed-b:
//         path: feed-b.gtfs.zip
//   osm: germany.osm.pbf
//
// `path:` is indented under a dataset key; `osm:` is at top level.
// The regex is `^\s*path:\s*["']?([^"'\s]+)["']?\s*$` — it matches any
// line where `path:` is preceded only by whitespace (no `- ` prefix).

describe("parseConfigInputs", () => {
  it("extracts two path entries (quoted and unquoted) and an osm entry", () => {
    const config = [
      "server:",
      "  port: 8080",
      "timetable:",
      "  datasets:",
      "    feed-a:",
      "      path: 'feed-a.gtfs.zip'",
      "    feed-b:",
      "      path: feed-b.gtfs.zip",
      "osm: 'germany.osm.pbf'",
    ].join("\n");
    const result = parseConfigInputs(config);
    expect(result.gtfs).toHaveLength(2);
    expect(result.gtfs).toContain("feed-a.gtfs.zip");
    expect(result.gtfs).toContain("feed-b.gtfs.zip");
    expect(result.osm).toBe("germany.osm.pbf");
  });

  it("returns undefined osm when no osm line is present", () => {
    const config = [
      "timetable:",
      "  datasets:",
      "    only-feed:",
      "      path: only-feed.gtfs.zip",
    ].join("\n");
    const result = parseConfigInputs(config);
    expect(result.gtfs).toEqual(["only-feed.gtfs.zip"]);
    expect(result.osm).toBeUndefined();
  });

  it("returns empty gtfs array and no osm for an empty string", () => {
    const result = parseConfigInputs("");
    expect(result.gtfs).toEqual([]);
    expect(result.osm).toBeUndefined();
  });

  it("deduplicates path entries that appear twice", () => {
    const config = [
      "timetable:",
      "  datasets:",
      "    dup-1:",
      "      path: dup.gtfs.zip",
      "    dup-2:",
      "      path: dup.gtfs.zip",
      "    other:",
      "      path: other.gtfs.zip",
    ].join("\n");
    const result = parseConfigInputs(config);
    expect(result.gtfs).toHaveLength(2);
    expect(result.gtfs).toContain("dup.gtfs.zip");
    expect(result.gtfs).toContain("other.gtfs.zip");
  });
});

// Fixture helpers for run()

interface FixtureOptions {
  /** Write config.yml referencing feeds + osm into outDir. */
  withConfig?: boolean;
  /** Feed basenames to create as real files in outDir. */
  feeds?: string[];
  /** OSM extract basename to create in the live dir (carried forward). */
  osmInLive?: string;
  /** OSM extract basename to reference in config but NOT create anywhere. */
  osmMissing?: string;
  /** Pre-seed staging dir with extra stale archive. */
  staleArchiveInStaging?: string;
  /** Pre-seed staging/data/ with a marker file to check preservation. */
  dataMarkerInStaging?: boolean;
}

/**
 * Build a minimal MOTIS config.yml in the format produced by
 * generate-motis-config.py: nested YAML maps, not YAML sequences.
 * `path:` is indented 6 spaces; `osm:` is at top level.
 */
function buildConfig(feeds: string[], osm?: string): string {
  const lines = ["server:", "  port: 8080", "timetable:", "  datasets:"];
  for (const f of feeds) {
    // dataset key = basename without extension (simplified)
    const key = f.replace(/\.(gtfs|netex)\.zip$/i, "").replace(/[^a-zA-Z0-9]/g, "-");
    lines.push(`    ${key}:`, `      path: ${f}`);
  }
  if (osm) lines.push(`osm: ${osm}`);
  return `${lines.join("\n")}\n`;
}

function setupFixture(opts: FixtureOptions): {
  dataDir: string;
  outDir: string;
  stagingDir: string;
  liveDir: string;
} {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-assemble-staging-"));

  const dataDir = tmp;
  const outDir = join(dataDir, "gtfs");
  // A fresh slot layout serves slot A and builds the candidate in slot B.
  const stagingDir = join(dataDir, "motis", "slots", "B");
  const liveDir = join(dataDir, "motis", "slots", "A");

  mkdirSync(outDir, { mode: 0o700, recursive: true });
  mkdirSync(liveDir, { mode: 0o700, recursive: true });

  const feeds = opts.feeds ?? [];
  const osm = opts.osmInLive ?? opts.osmMissing;

  if (opts.withConfig) {
    const configText = buildConfig(feeds, osm);
    writeFileSync(join(outDir, "config.yml"), configText, { mode: 0o600 });
  }

  for (const feed of feeds) {
    writeFileSync(join(outDir, feed), `fake-gtfs-data-${feed}`, { mode: 0o600 });
  }

  // Create OSM in live dir only when osmInLive is set (not when osmMissing)
  if (opts.osmInLive) {
    writeFileSync(join(liveDir, opts.osmInLive), "fake-osm-data", { mode: 0o600 });
  }

  // scripts/ + license.json in outDir (small text files the stage copies)
  const scriptsDir = join(outDir, "scripts");
  mkdirSync(scriptsDir, { mode: 0o700, recursive: true });
  writeFileSync(join(scriptsDir, "coloring.lua"), "-- lua script\n", { mode: 0o600 });
  writeFileSync(join(outDir, "license.json"), JSON.stringify({ licenses: [] }), { mode: 0o600 });
  writeFileSync(join(outDir, TRANSIT_SOURCE_MANIFEST_FILENAME), '{"version":1,"sources":[]}\n', {
    mode: 0o600,
  });
  const proxyDir = join(outDir, CANDIDATE_PROXY_DIRNAME);
  mkdirSync(join(proxyDir, "conf"), { mode: 0o700, recursive: true });
  writeFileSync(join(proxyDir, "conf", "default.conf"), "server { listen 80; }\n", { mode: 0o600 });
  writeFileSync(join(proxyDir, "feed-proxy-vars.json"), "{}\n", { mode: 0o600 });

  if (opts.staleArchiveInStaging) {
    mkdirSync(stagingDir, { mode: 0o700, recursive: true });
    writeFileSync(join(stagingDir, opts.staleArchiveInStaging), "stale-content", { mode: 0o600 });
  }

  if (opts.dataMarkerInStaging) {
    mkdirSync(join(stagingDir, "data"), { mode: 0o700, recursive: true });
    writeFileSync(join(stagingDir, "data", "tt.bin"), "compiled-timetable", { mode: 0o600 });
  }

  return { dataDir, outDir, stagingDir, liveDir };
}

function makeCtx(dataDir: string, refreshStreet?: { filename: string; sourceIdentity: string }) {
  return buildJobContext({
    dataDir,
    refreshStreet,
    store: new StateStore(dataDir),
    runner: async () => {
      throw new Error("runner should not be invoked by assemble-staging");
    },
    now: () => "2026-05-01T00:00:00.000Z",
  });
}

// run() behaviour tests

describe("assemble-staging run()", () => {
  it.each(["wrong region", "live fallback", "replaced download"])(
    "keeps the previous candidate when a full refresh would stage a %s",
    async (problem) => {
      const filename = "europe-germany.osm.pbf";
      const other = "europe-france.osm.pbf";
      const feeds = ["feed.gtfs.zip"];
      const fx = setupFixture({ withConfig: true, feeds, osmInLive: filename });
      mkdirSync(join(fx.dataDir, "osm"));
      const file = join(fx.dataDir, "osm", filename);
      writeFileSync(file, "downloaded");
      writeFileSync(join(fx.dataDir, "osm", other), "different region");
      const ctx = makeCtx(fx.dataDir, {
        filename,
        sourceIdentity: acquiredIdentity(fx.dataDir, "osm"),
      });
      const previous = join(fx.stagingDir, "config.yml");
      writeFileSync(previous, "previous candidate");
      if (problem === "wrong region")
        writeFileSync(
          join(fx.outDir, "config.yml"),
          buildConfig(feeds, `'${other}' # previous region`),
        );
      if (problem === "live fallback") rmSync(file);
      if (problem === "replaced download") {
        writeFileSync(`${file}.new`, "replacement");
        renameSync(`${file}.new`, file);
      }

      expect((await run(ctx)).status).toBe("failed");
      expect(readFileSync(previous, "utf8")).toBe("previous candidate");
    },
  );

  it("allows a transit-only config during an update that also downloaded streets", async () => {
    const fx = setupFixture({ withConfig: true, feeds: ["feed.gtfs.zip"] });
    const filename = "europe-germany.osm.pbf";
    mkdirSync(join(fx.dataDir, "osm"));
    writeFileSync(join(fx.dataDir, "osm", filename), "downloaded");
    const ctx = makeCtx(fx.dataDir, {
      filename,
      sourceIdentity: acquiredIdentity(fx.dataDir, "osm"),
    });
    expect(await run(ctx)).toMatchObject({ status: "succeeded", artifacts: { osmSource: "none" } });
  });

  it("pins the regional download ahead of stale feed and live copies", async () => {
    const osm = "germany.osm.pbf";
    const fx = setupFixture({ withConfig: true, feeds: ["feed.gtfs.zip"], osmInLive: osm });
    mkdirSync(join(fx.dataDir, "osm"));
    const current = join(fx.dataDir, "osm", osm);
    writeFileSync(current, "fresh");
    writeFileSync(join(fx.outDir, osm), "stale");
    const result = await run(
      makeCtx(fx.dataDir, { filename: osm, sourceIdentity: acquiredIdentity(fx.dataDir, "osm") }),
    );
    expect(result.status).toBe("succeeded");
    expect(result.artifacts?.osmSource).toBe("regional");
    const staged = join(fx.stagingDir, osm);
    const original = statSync(current);
    writeFileSync(current + ".new", "next");
    renameSync(current + ".new", current);
    expect(readFileSync(staged, "utf8")).toBe("fresh");
    expect(statSync(staged)).toMatchObject({ dev: original.dev, ino: original.ino });
    expect(readFileSync(join(fx.liveDir, osm), "utf8")).toBe("fake-osm-data");
  });

  it("refuses an unsafe regional file instead of silently reusing the live slot", async () => {
    const osm = "germany.osm.pbf";
    const fx = setupFixture({ withConfig: true, feeds: ["feed.gtfs.zip"], osmInLive: osm });
    mkdirSync(join(fx.dataDir, "osm"));
    symlinkSync(join(fx.liveDir, osm), join(fx.dataDir, "osm", osm));
    expect((await run(makeCtx(fx.dataDir))).status).toBe("failed");
  });

  it("stops before import when the downloaded feeds outgrow the remaining disk budget", async () => {
    const fx = setupFixture({
      withConfig: true,
      feeds: ["large.gtfs.zip"],
      osmInLive: "area.osm.pbf",
    });
    const live = join(fx.liveDir, "area.osm.pbf");
    const before = readFileSync(live);
    const ctx = makeCtx(fx.dataDir);
    ctx.slotLayout.record.previousHealthySlot = "B";
    writeFileSync(ctx.slotLayout.statePath, JSON.stringify(ctx.slotLayout.record));
    const rollback = join(fx.stagingDir, CANDIDATE_MANIFEST_FILENAME);
    writeFileSync(rollback, "previously healthy");
    writeFileSync(join(fx.stagingDir, "old.gtfs.zip"), "previous archive");
    vi.stubEnv("MOTIS_FREE_DISK_BYTES", String(1000 * 1024 ** 2));
    try {
      // Sparse archive simulates a first download much larger than its initial allowance.
      truncateSync(join(fx.outDir, "large.gtfs.zip"), 50 * 1024 ** 2);
      const result = await run(ctx);
      expect(result.status).toBe("failed");
      expect(result.message).toMatch(/disk/);
      expect(readFileSync(rollback, "utf8")).toBe("previously healthy");
      expect(readMotisSlotState(fx.dataDir)?.previousHealthySlot).toBe("B");
      expect(readFileSync(join(fx.stagingDir, "old.gtfs.zip"), "utf8")).toBe("previous archive");
      expect(readFileSync(live)).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("stops advertising a healthy rollback slot once a build starts replacing it", async () => {
    const fx = setupFixture({ withConfig: true, feeds: ["feed.gtfs.zip"] });
    const ctx = owned(makeCtx(fx.dataDir));
    ctx.slotLayout.record.previousHealthySlot = "B";
    writeFileSync(ctx.slotLayout.statePath, JSON.stringify(ctx.slotLayout.record));
    rmSync(join(fx.outDir, "license.json"));
    const result = await run(ctx);
    expect(result.message).toMatch(/attribution/);
    const record = readMotisSlotState(fx.dataDir);
    expect(record?.activeSlot).toBe("A");
    expect(record?.previousHealthySlot).toBeUndefined();
  });

  it("keeps candidate metadata immutable when the producer rewrites its next config", async () => {
    const fx = setupFixture({ withConfig: true, feeds: ["feed.gtfs.zip"] });
    expect((await run(makeCtx(fx.dataDir))).status).toBe("succeeded");
    for (const name of ["config.yml", "license.json", TRANSIT_SOURCE_MANIFEST_FILENAME]) {
      const original = readFileSync(join(fx.stagingDir, name));
      writeFileSync(join(fx.outDir, name), "next producer generation", { mode: 0o600 });
      expect(readFileSync(join(fx.stagingDir, name))).toEqual(original);
    }
  });
  it.each(["config.yml", CANDIDATE_MANIFEST_FILENAME])(
    "refuses a stale %s if no fresh config was generated",
    async (name) => {
      const fx = setupFixture({});
      const ctx = makeCtx(fx.dataDir);
      writeFileSync(join(fx.stagingDir, name), "previous");
      expect((await run(ctx)).status).toBe("failed");
    },
  );

  it("returns status 'skipped' when config.yml is absent from outDir", async () => {
    const fx = setupFixture({});
    const result = await run(makeCtx(fx.dataDir));
    expect(result.status).toBe("skipped");
    expect(result.message).toMatch(/no config\.yml at/);
    expect(result.message).toMatch(/nothing to assemble/);
  });

  it("happy path: status 'ok', feeds + osm + scripts + license assembled", async () => {
    const feeds = ["region-a.gtfs.zip", "region-b.gtfs.zip"];
    const fx = setupFixture({
      withConfig: true,
      feeds,
      osmInLive: "germany.osm.pbf",
    });
    expect(existsSync(fx.stagingDir)).toBe(false);
    const result = await run(makeCtx(fx.dataDir));
    expect(result.status).toBe("succeeded");
    expect(statSync(fx.stagingDir).mode & 0o777).toBe(0o700);

    // config.yml in staging
    expect(readFileSync(join(fx.stagingDir, "config.yml"), "utf-8")).toBe(
      buildConfig(feeds, "germany.osm.pbf"),
    );

    // both feed archives present
    for (const feed of feeds) {
      expect(readFileSync(join(fx.stagingDir, feed), "utf-8")).toBe(`fake-gtfs-data-${feed}`);
    }

    // OSM extract carried from live dir
    expect(readFileSync(join(fx.stagingDir, "germany.osm.pbf"), "utf-8")).toBe("fake-osm-data");

    // scripts/ and license.json
    expect(readFileSync(join(fx.stagingDir, "scripts", "coloring.lua"), "utf-8")).toBe(
      "-- lua script\n",
    );
    expect(readFileSync(join(fx.stagingDir, "license.json"), "utf-8")).toBe('{"licenses":[]}');

    // artifacts
    const artifacts = result.artifacts as Record<string, unknown>;
    expect(artifacts.linkedFeeds).toBe(2);
    expect(artifacts.missingFeeds).toEqual([]);
    expect(artifacts.osmSource).toBe("live");
  });

  it("refuses a referenced feed present only in the inactive slot", async () => {
    // Set up with one present feed, then overwrite config to also reference a missing one.
    const fx = setupFixture({
      withConfig: true,
      feeds: ["present.gtfs.zip"],
    });
    // Overwrite config to reference a second feed that was never written to disk.
    writeFileSync(
      join(fx.outDir, "config.yml"),
      buildConfig(["present.gtfs.zip", "missing-feed.gtfs.zip"]),
      { mode: 0o600 },
    );

    const ctx = makeCtx(fx.dataDir);
    writeFileSync(join(fx.stagingDir, "missing-feed.gtfs.zip"), "stale");
    const result = await run(ctx);
    expect(result.status).toBe("failed");
    const artifacts = result.artifacts as Record<string, unknown>;
    expect((artifacts.missingFeeds as string[]).includes("missing-feed.gtfs.zip")).toBe(true);
  });

  it("returns status 'error' (empty-staging guard) when the config references no feeds", async () => {
    // gen-full-config with --skip-missing-files emits a config with 0 datasets
    // when nothing was acquired. Staging 0 feeds would import + promote an empty
    // timetable, so the stage must error (it's a hardStop in the pipeline).
    const fx = setupFixture({ withConfig: true, feeds: [] });
    const result = await run(makeCtx(fx.dataDir));
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/refusing to import\/promote an empty timetable/);
    expect((result.artifacts as Record<string, unknown>).linkedFeeds).toBe(0);
  });

  it("returns status 'error' when every referenced feed is missing from output", async () => {
    const fx = setupFixture({ withConfig: true, feeds: [] });
    // Config references a feed that was never written to disk → 0 linked.
    writeFileSync(join(fx.outDir, "config.yml"), buildConfig(["gone.gtfs.zip"]), { mode: 0o600 });
    const result = await run(makeCtx(fx.dataDir));
    expect(result.status).toBe("failed");
    expect((result.artifacts as Record<string, unknown>).missingFeeds).toContain("gone.gtfs.zip");
  });

  it("prunes stale archives in staging dir not referenced by current config", async () => {
    const fx = setupFixture({
      withConfig: true,
      feeds: ["current-feed.gtfs.zip"],
      staleArchiveInStaging: "old-feed.gtfs.zip",
    });

    // Verify stale file is present before run
    expect(existsSync(join(fx.stagingDir, "old-feed.gtfs.zip"))).toBe(true);

    const result = await run(makeCtx(fx.dataDir));
    expect(result.status).toBe("succeeded");

    // Stale archive gone; current feed present
    expect(existsSync(join(fx.stagingDir, "old-feed.gtfs.zip"))).toBe(false);
    expect(existsSync(join(fx.stagingDir, "current-feed.gtfs.zip"))).toBe(true);
  });

  it("preserves pre-existing staging/data/ subdir across assembly (MOTIS import cache)", async () => {
    const fx = setupFixture({
      withConfig: true,
      feeds: ["feed.gtfs.zip"],
      dataMarkerInStaging: true,
    });

    // Marker file must exist before run
    expect(existsSync(join(fx.stagingDir, "data", "tt.bin"))).toBe(true);

    const result = await run(makeCtx(fx.dataDir));
    expect(result.status).toBe("succeeded");

    // data/tt.bin still present and unchanged
    expect(existsSync(join(fx.stagingDir, "data", "tt.bin"))).toBe(true);
    expect(readFileSync(join(fx.stagingDir, "data", "tt.bin"), "utf-8")).toBe("compiled-timetable");
  });

  it.each([true, false])(
    "rejects a missing street extract even if an old one remains in staging (%s)",
    async (stale) => {
      const fx = setupFixture({
        withConfig: true,
        feeds: ["feed.gtfs.zip"],
        osmMissing: "nowhere.osm.pbf",
      });

      const ctx = makeCtx(fx.dataDir);
      if (stale) writeFileSync(join(fx.stagingDir, "nowhere.osm.pbf"), "stale");
      const result = await run(ctx);
      expect(result.status).toBe("failed");
      const artifacts = result.artifacts as Record<string, unknown>;
      expect(artifacts.osmSource).toBe("missing");
    },
  );

  it("picks up osm from outDir when it exists there (osmSource = 'out')", async () => {
    const feeds = ["feed.gtfs.zip"];
    const fx = setupFixture({ withConfig: true, feeds });
    // Write config referencing osm, and put the osm file in outDir (not live dir)
    writeFileSync(join(fx.outDir, "config.yml"), buildConfig(feeds, "local.osm.pbf"), {
      mode: 0o600,
    });
    writeFileSync(join(fx.outDir, "local.osm.pbf"), "osm-data-from-out", { mode: 0o600 });

    const result = await run(makeCtx(fx.dataDir));
    expect(result.status).toBe("succeeded");
    const artifacts = result.artifacts as Record<string, unknown>;
    expect(artifacts.osmSource).toBe("out");
    expect(existsSync(join(fx.stagingDir, "local.osm.pbf"))).toBe(true);
  });
});
