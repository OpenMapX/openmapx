vi.mock("../jobs/execution/local.js", () => ({
  runLocalDataExecution: async (_input: unknown, run: () => Promise<unknown>) => run(),
}));

const loadCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("../jobs/traffic/ways-to-edges.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../jobs/traffic/ways-to-edges.js")>();
  return {
    ...actual,
    loadWaysToEdgesWithShortcuts: vi.fn(
      async (deps?: Parameters<typeof actual.loadWaysToEdgesWithShortcuts>[0]) => {
        loadCalls.count++;
        return actual.loadWaysToEdgesWithShortcuts(deps);
      },
    ),
  };
});

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ShortcutEdges,
  saveShortcutIndex,
  waysToEdgesDigest,
} from "../jobs/traffic/shortcut-edges.js";
import type { WayEdge } from "../jobs/traffic/ways-to-edges.js";
import type { WriteLiveTrafficDeps, WriteLiveTrafficResult } from "../jobs/traffic/write-live.js";
import { createTrafficLiveService, type TrafficLiveService } from "../traffic-live-service.js";
import { atomicWriteFile } from "../utils/atomic-write.js";
import { conditionRow, conditionsBody } from "./fixtures/road-condition.js";
import { trafficFixture } from "./live-writer-fixture.js";

const FEED_URL = "http://road-conditions-feed:4100";

function writeGraphMetadata(graphDir: string, graphGeneration: string, bootId: string): void {
  mkdirSync(graphDir, { recursive: true });
  writeFileSync(
    join(graphDir, "traffic-generations.json"),
    JSON.stringify({
      schemaVersion: 1,
      graphGeneration,
      extractGeneration: graphGeneration,
      waysToEdgesGeneration: graphGeneration,
    }),
  );
  writeFileSync(
    join(graphDir, "traffic-engine.json"),
    JSON.stringify({ schemaVersion: 1, bootId }),
  );
}

async function writeWaysFile(
  path: string,
  graphGeneration: string,
  ways: Record<number, WayEdge[]>,
): Promise<string> {
  const raw = JSON.stringify({ graphGeneration, ways });
  await atomicWriteFile(path, raw, { durability: "visibility", createParentDirectory: true });
  return raw;
}

async function writeShortcutsFile(
  path: string,
  graphGeneration: string,
  waysRaw: string,
  shortcuts: ShortcutEdges[],
): Promise<void> {
  await saveShortcutIndex(
    path,
    { shortcuts, stats: { shortcuts: shortcuts.length, unrecovered: 0, kept: shortcuts.length } },
    { waysToEdgesDigest: waysToEdgesDigest(waysRaw), graphGeneration },
  );
}

function stubWriteResult(deps: WriteLiveTrafficDeps): WriteLiveTrafficResult {
  const requested = [...(deps.overrides?.values() ?? [])].map((o) => o.observationId);
  return {
    written: deps.waysToEdges.size,
    matched: deps.waysToEdges.size,
    total: deps.waysToEdges.size,
    outOfBounds: 0,
    closedEdges: requested.length,
    cappedEdges: 0,
    overridesUnresolved: 0,
    appliedObservationIds: [...new Set(requested)].sort(),
  };
}

describe("traffic-live graph data caching", () => {
  const dirs: string[] = [];
  const services: TrafficLiveService[] = [];

  beforeEach(() => {
    loadCalls.count = 0;
  });

  afterEach(async () => {
    for (const svc of services) svc.stop();
    try {
      await Promise.all(services.splice(0).map((svc) => svc.closeWriter()));
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupFixtureDir() {
    const dataDir = mkdtempSync(join(tmpdir(), "traffic-live-cache-"));
    dirs.push(dataDir);
    vi.stubEnv("DATA_DIR", dataDir);
    const graphDir = join(dataDir, "valhalla", "osm-pbf");
    mkdirSync(graphDir, { recursive: true });
    const tarPath = join(graphDir, "traffic.tar");
    writeFileSync(tarPath, trafficFixture(2, 8));
    const waysPath = join(dataDir, "traffic", "ways_to_edges.json");
    const shortcutPath = join(dataDir, "traffic", "shortcut_edges.json");
    return { dataDir, graphDir, tarPath, waysPath, shortcutPath };
  }

  function makeService(
    dataDir: string,
    tarPath: string,
    overrides: {
      writeLiveTraffic?: (deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>;
      refresh?: () => Promise<void>;
      csv?: () => string;
      conditions?: () => string;
    } = {},
  ) {
    const svc = createTrafficLiveService({
      dataDir,
      roadConditionsFeedUrl: FEED_URL,
      roadConditionsFeedToken: "",
      nextScheduledRun: () => undefined,
      scheduleGraphMaintenanceCheck: () => {},
      refreshWaysToEdges: overrides.refresh ?? (async () => {}),
      log: { info: () => {}, warn: () => {}, error: () => {} },
      options: {
        trafficTarPath: tarPath,
        roadConditionsMode: "active",
        fetchLiveTrafficCsv: async () =>
          overrides.csv
            ? overrides.csv()
            : "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n10,f,30,50,queuing,0,1,\n",
        fetchConditionsJson: async () =>
          overrides.conditions ? overrides.conditions() : conditionsBody([]),
        fetchTrafficPolicy: async () => ({
          revision: "p1",
          validUntil: new Date(Date.now() + 300_000).toISOString(),
          disallowedSourceIds: [],
        }),
        ...(overrides.writeLiveTraffic ? { writeLiveTraffic: overrides.writeLiveTraffic } : {}),
      },
    });
    services.push(svc);
    return svc;
  }

  it("distinguishes known graph misses from new speed ways on both cold and cached reads", async () => {
    const { dataDir, graphDir, tarPath, waysPath, shortcutPath } = setupFixtureDir();
    writeGraphMetadata(graphDir, "gen-1", "boot-1");
    const raw = JSON.stringify({ graphGeneration: "gen-1", ways: {}, absentWayIds: [10] });
    await atomicWriteFile(waysPath, raw, { durability: "visibility", createParentDirectory: true });
    await writeShortcutsFile(shortcutPath, "gen-1", raw, []);
    const refresh = vi.fn(async () => {});
    let id = 10;
    const svc = makeService(dataDir, tarPath, {
      refresh,
      writeLiveTraffic: async (d) => stubWriteResult(d),
      csv: () =>
        `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${id},f,30,50,queuing,0,1,`,
    });
    await svc.run();
    await svc.run();
    expect(refresh).not.toHaveBeenCalled();
    id = 11;
    await svc.run();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("reuses cached waysToEdges, shortcuts, hostGraphGeneration, and graphDataKey across steady-state cycles without re-reading disk", async () => {
    const { dataDir, graphDir, tarPath, waysPath, shortcutPath } = setupFixtureDir();
    writeGraphMetadata(graphDir, "gen-1", "boot-1");
    const waysRaw = await writeWaysFile(waysPath, "gen-1", {
      10: [{ forward: true, level: 2, tile: 0, index: 1 }],
    });
    const shortcut: ShortcutEdges = {
      level: 2,
      tile: 0,
      index: 5,
      parts: [{ level: 2, tile: 0, index: 1, length: 400, speed: 50 }],
    };
    await writeShortcutsFile(shortcutPath, "gen-1", waysRaw, [shortcut]);

    const calls: WriteLiveTrafficDeps[] = [];
    const svc = makeService(dataDir, tarPath, {
      writeLiveTraffic: async (deps) => {
        calls.push(deps);
        return stubWriteResult(deps);
      },
    });

    await svc.run();
    await svc.run();
    await svc.run();

    expect(loadCalls.count).toBe(1);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.graphDataKey).toBeTruthy();
    expect(calls[1]?.waysToEdges).toBe(calls[0]?.waysToEdges);
    expect(calls[2]?.waysToEdges).toBe(calls[0]?.waysToEdges);
    expect(calls[1]?.shortcuts).toBe(calls[0]?.shortcuts);
    expect(calls[2]?.shortcuts).toBe(calls[0]?.shortcuts);
    expect(calls[1]?.graphGeneration).toBe(calls[0]?.graphGeneration);
    expect(calls[2]?.graphGeneration).toBe(calls[0]?.graphGeneration);
    expect(calls[1]?.graphDataKey).toBe(calls[0]?.graphDataKey);
    expect(calls[2]?.graphDataKey).toBe(calls[0]?.graphDataKey);

    const expectedEngineGen = createHash("sha256")
      .update(JSON.stringify(["gen-1", "boot-1"]))
      .digest("hex");
    const expectedHostGen = createHash("sha256")
      .update(
        JSON.stringify([
          expectedEngineGen,
          [[10, [{ forward: true, level: 2, tile: 0, index: 1 }]]],
        ]),
      )
      .digest("hex");
    expect(calls[0]?.graphGeneration).toBe(expectedHostGen);
  });

  it("invalidates and reloads when ways_to_edges.json is atomically replaced", async () => {
    const { dataDir, graphDir, tarPath, waysPath } = setupFixtureDir();
    writeGraphMetadata(graphDir, "gen-1", "boot-1");
    await writeWaysFile(waysPath, "gen-1", {
      10: [{ forward: true, level: 2, tile: 0, index: 1 }],
    });

    const calls: WriteLiveTrafficDeps[] = [];
    const svc = makeService(dataDir, tarPath, {
      writeLiveTraffic: async (deps) => {
        calls.push(deps);
        return stubWriteResult(deps);
      },
    });

    await svc.run();
    await svc.run();
    expect(loadCalls.count).toBe(1);

    await writeWaysFile(waysPath, "gen-1", {
      10: [{ forward: true, level: 2, tile: 0, index: 2 }],
      20: [{ forward: true, level: 2, tile: 0, index: 3 }],
    });

    await svc.run();
    await svc.run();
    expect(loadCalls.count).toBe(2);
    expect(calls[2]?.waysToEdges).not.toBe(calls[0]?.waysToEdges);
    expect(calls[2]?.waysToEdges.get(10)).toEqual([{ forward: true, level: 2, tile: 0, index: 2 }]);
    expect(calls[2]?.graphGeneration).not.toBe(calls[0]?.graphGeneration);
    expect(calls[2]?.graphDataKey).not.toBe(calls[0]?.graphDataKey);
    expect(calls[3]?.waysToEdges).toBe(calls[2]?.waysToEdges);
    expect(calls[3]?.graphDataKey).toBe(calls[2]?.graphDataKey);
  });

  it("invalidates and reloads when shortcut_edges.json is added, modified, or deleted", async () => {
    const { dataDir, graphDir, tarPath, waysPath, shortcutPath } = setupFixtureDir();
    writeGraphMetadata(graphDir, "gen-1", "boot-1");
    const waysRaw = await writeWaysFile(waysPath, "gen-1", {
      10: [{ forward: true, level: 2, tile: 0, index: 1 }],
    });

    const calls: WriteLiveTrafficDeps[] = [];
    const svc = makeService(dataDir, tarPath, {
      writeLiveTraffic: async (deps) => {
        calls.push(deps);
        return stubWriteResult(deps);
      },
    });

    // 1. Missing shortcut_edges.json -> shortcuts is null
    await svc.run();
    await svc.run();
    expect(loadCalls.count).toBe(1);
    expect(calls[0]?.shortcuts).toBeNull();
    expect(calls[1]?.shortcuts).toBeNull();

    // 2. Added shortcut_edges.json
    const s1: ShortcutEdges = {
      level: 2,
      tile: 0,
      index: 5,
      parts: [{ level: 2, tile: 0, index: 1, length: 400, speed: 50 }],
    };
    await writeShortcutsFile(shortcutPath, "gen-1", waysRaw, [s1]);
    await svc.run();
    expect(loadCalls.count).toBe(2);
    expect(calls[2]?.shortcuts).toEqual([s1]);
    expect(calls[2]?.graphDataKey).not.toBe(calls[1]?.graphDataKey);

    // 3. Modified shortcut_edges.json
    const s2: ShortcutEdges = {
      level: 2,
      tile: 0,
      index: 6,
      parts: [{ level: 2, tile: 0, index: 1, length: 800, speed: 70 }],
    };
    await writeShortcutsFile(shortcutPath, "gen-1", waysRaw, [s2]);
    await svc.run();
    expect(loadCalls.count).toBe(3);
    expect(calls[3]?.shortcuts).toEqual([s2]);
    expect(calls[3]?.graphDataKey).not.toBe(calls[2]?.graphDataKey);

    // 4. Deleted shortcut_edges.json
    unlinkSync(shortcutPath);
    await svc.run();
    expect(loadCalls.count).toBe(4);
    expect(calls[4]?.shortcuts).toBeNull();
    expect(calls[4]?.graphDataKey).not.toBe(calls[3]?.graphDataKey);
  });

  it("invalidates and reloads when traffic-generations.json or traffic-engine.json changes", async () => {
    const { dataDir, graphDir, tarPath, waysPath } = setupFixtureDir();
    writeGraphMetadata(graphDir, "gen-1", "boot-1");
    await writeWaysFile(waysPath, "gen-1", {
      10: [{ forward: true, level: 2, tile: 0, index: 1 }],
    });

    const calls: WriteLiveTrafficDeps[] = [];
    const svc = makeService(dataDir, tarPath, {
      writeLiveTraffic: async (deps) => {
        calls.push(deps);
        return stubWriteResult(deps);
      },
    });

    await svc.run();
    expect(loadCalls.count).toBe(1);

    // Engine restart (bootId changes, same graphGeneration)
    writeGraphMetadata(graphDir, "gen-1", "boot-2");
    await svc.run();
    expect(loadCalls.count).toBe(2);
    expect(calls[1]?.graphGeneration).not.toBe(calls[0]?.graphGeneration);
    expect(calls[1]?.graphDataKey).not.toBe(calls[0]?.graphDataKey);

    // Full graph rebuild (new graphGeneration + matching ways_to_edges.json)
    writeGraphMetadata(graphDir, "gen-2", "boot-2");
    await writeWaysFile(waysPath, "gen-2", {
      10: [{ forward: true, level: 2, tile: 1, index: 2 }],
    });
    await svc.run();
    expect(loadCalls.count).toBe(3);
    expect(calls[2]?.waysToEdges.get(10)).toEqual([{ forward: true, level: 2, tile: 1, index: 2 }]);
    expect(calls[2]?.graphGeneration).not.toBe(calls[1]?.graphGeneration);
    expect(calls[2]?.graphDataKey).not.toBe(calls[1]?.graphDataKey);
  });

  it("clears the cache during maintenance and cleanly reloads once maintenance ends", async () => {
    const { dataDir, graphDir, tarPath, waysPath } = setupFixtureDir();
    writeGraphMetadata(graphDir, "gen-1", "boot-1");
    await writeWaysFile(waysPath, "gen-1", {
      10: [{ forward: true, level: 2, tile: 0, index: 1 }],
    });

    const calls: WriteLiveTrafficDeps[] = [];
    const svc = makeService(dataDir, tarPath, {
      writeLiveTraffic: async (deps) => {
        calls.push(deps);
        return stubWriteResult(deps);
      },
    });

    await svc.run();
    expect(loadCalls.count).toBe(1);
    expect(calls[0]?.waysToEdges.size).toBe(1);
    expect(calls[0]?.graphDataKey).toBeTruthy();

    // Maintenance starts -> cache cleared, live effects withheld
    const maintenanceFile = join(graphDir, ".traffic-maintenance.json");
    writeFileSync(maintenanceFile, JSON.stringify({ startedAt: new Date().toISOString() }));
    await svc.run();
    expect(calls[1]?.waysToEdges.size).toBe(0);
    expect(calls[1]?.graphDataKey).toBeUndefined();

    // Maintenance ends -> must reload from disk even though files did not change
    unlinkSync(maintenanceFile);
    await svc.run();
    expect(loadCalls.count).toBe(2);
    expect(calls[2]?.waysToEdges.size).toBe(1);
    expect(calls[2]?.graphDataKey).toBeTruthy();
    expect(calls[2]?.graphDataKey).not.toBe(calls[0]?.graphDataKey);
  });

  it("matches uncached cold load bit-for-bit across real traffic.tar and worker thread cycles", async () => {
    const now = Date.now();

    const cachedEnv = setupFixtureDir();
    const coldEnv = setupFixtureDir();
    const ways: Record<number, WayEdge[]> = {
      10: [{ forward: true, level: 2, tile: 0, index: 1 }],
      20: [{ forward: true, level: 2, tile: 1, index: 2 }],
    };
    const shortcuts: ShortcutEdges[] = [
      {
        level: 2,
        tile: 0,
        index: 5,
        parts: [{ level: 2, tile: 0, index: 1, length: 500, speed: 60 }],
      },
    ];
    for (const env of [cachedEnv, coldEnv]) {
      writeGraphMetadata(env.graphDir, "gen-parity", "boot-parity");
      const waysRaw = await writeWaysFile(env.waysPath, "gen-parity", ways);
      await writeShortcutsFile(env.shortcutPath, "gen-parity", waysRaw, shortcuts);
    }

    const cycleCsvs = [
      "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n10,f,32,60,queuing,0,1,\n",
      "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n10,f,24,60,congested,0,1,\n20,f,48,60,free,0,1,\n",
      "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n20,f,42,60,free,0,1,\n",
    ];
    const closureDoc = conditionsBody([
      conditionRow("obs:1", {
        wayId: 20,
        evidence: {
          source_checked_at: new Date(now - 60_000).toISOString(),
          fresh_until: new Date(now + 1_200_000).toISOString(),
        },
      }),
    ]);

    let cycleIdx = 0;
    vi.stubEnv("DATA_DIR", cachedEnv.dataDir);
    const cachedSvc = makeService(cachedEnv.dataDir, cachedEnv.tarPath, {
      csv: () => cycleCsvs[cycleIdx] as string,
      conditions: () => closureDoc,
    });
    for (cycleIdx = 0; cycleIdx < cycleCsvs.length; cycleIdx++) {
      await cachedSvc.run();
    }
    expect(loadCalls.count).toBe(1);

    // Run the exact same 3 cycles with brand new cold service instances each cycle
    vi.stubEnv("DATA_DIR", coldEnv.dataDir);
    let lastColdSvc!: TrafficLiveService;
    for (let i = 0; i < cycleCsvs.length; i++) {
      const coldSvc = makeService(coldEnv.dataDir, coldEnv.tarPath, {
        csv: () => cycleCsvs[i] as string,
        conditions: () => closureDoc,
      });
      await coldSvc.run();
      lastColdSvc = coldSvc;
    }

    expect(cachedSvc.conditionsApplied().graphGeneration).toBe(
      lastColdSvc.conditionsApplied().graphGeneration,
    );
    expect(cachedSvc.conditionsApplied().observationIds).toEqual(
      lastColdSvc.conditionsApplied().observationIds,
    );
    expect(cachedSvc.conditionsApplied().observationIds).toEqual(["obs:1#closure"]);

    // Verify byte-for-byte identical speed records (and tile headers) in traffic.tar
    const cachedTar = readFileSync(cachedEnv.tarPath);
    const coldTar = readFileSync(coldEnv.tarPath);
    // Worker thread uses real clock for last_update (8 bytes at +8 in each 32-byte tile header);
    // compare index.bin + full tile records and verify tile headers match aside from last_update.
    expect(cachedTar.length).toBe(coldTar.length);
    const tile1Data = 1536;
    const tile2Data = tile1Data + 512 + 512;
    expect(cachedTar.subarray(0, tile1Data + 8)).toEqual(coldTar.subarray(0, tile1Data + 8));
    expect(cachedTar.subarray(tile1Data + 16, tile2Data + 8)).toEqual(
      coldTar.subarray(tile1Data + 16, tile2Data + 8),
    );
    expect(cachedTar.subarray(tile2Data + 16)).toEqual(coldTar.subarray(tile2Data + 16));
  }, 15000);
});
