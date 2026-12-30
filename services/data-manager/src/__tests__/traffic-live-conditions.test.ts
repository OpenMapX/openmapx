// Unit boundary: these tests exercise traffic/auth/async response behavior.
// SQL admission and retained ownership are qualified by the owned PostgreSQL
// legacy-admission/configuration-maintenance suites, never by this collaborator.
vi.mock("../jobs/execution/local.js", () => ({
  runLocalDataExecution: async (_input: unknown, run: () => Promise<unknown>) => run(),
  startLocalDataExecution: async (_input: unknown, run: () => Promise<unknown>) => ({
    status: {},
    completion: run(),
  }),
}));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The cron module reaches drizzle at import time (module-level pool) and the
// ops agent from a few handlers. Neither is involved in the live-traffic
// cycle, so stub both rather than stand up a database.
vi.mock("../db/index.js", () => ({ db: {}, sql: {} }));

import { type CronSetupOptions, setupCron } from "../cron.js";
import type { WayEdge } from "../jobs/traffic/ways-to-edges.js";
import type { WriteLiveTrafficDeps, WriteLiveTrafficResult } from "../jobs/traffic/write-live.js";
import { TRAFFIC_LEASE_RENEWAL_MS } from "../traffic-live-service.js";
import { conditionRow, conditionsBody } from "./fixtures/road-condition.js";

/** A full closure of situation `recordId`, fresh for twenty minutes from now. */
function liveClosure(
  recordId: string,
  options: { wayId?: number; startFraction?: number; geometry?: [number, number][] } = {},
) {
  return conditionRow(recordId, {
    ...options,
    evidence: {
      source_checked_at: new Date(Date.now() - 60_000).toISOString(),
      fresh_until: new Date(Date.now() + 1_200_000).toISOString(),
    },
  });
}

const A1 = "a:1#closure";
const ROAD_CONDITIONS_FEED_URL = "http://road-conditions-feed:4100";
const HEADER_ONLY_CSV =
  "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n";

/** One exact, feed-origin closure bound to way 10 in the forward direction. */
function closureFeed(): string {
  return conditionsBody([liveClosure("a:1")]);
}

/** The same closure plus a second one, `a:2`, bound to way 20. */
function twoClosureFeed(): string {
  return conditionsBody([liveClosure("a:1"), liveClosure("a:2", { wayId: 20 })]);
}

function waysToEdgesWithWay10(): Map<number, WayEdge[]> {
  return new Map([[10, [{ forward: true, level: 0, tile: 1, index: 2 }]]]);
}

/** The same closure as `closureFeed`, but with the occupied geometry a trace needs. */
function closureFeedWithGeometry(): string {
  return conditionsBody([
    liveClosure("a:1", {
      startFraction: 0.5,
      geometry: [
        [6.81, 51.2],
        [6.82, 51.2],
      ],
    }),
  ]);
}

/** Way 10 runs over two forward edges, so a trace can narrow the closure to one of them. */
function waysToEdgesWithTwoForwardEdges(): Map<number, WayEdge[]> {
  return new Map([
    [
      10,
      [
        { forward: true, level: 0, tile: 1, index: 5 },
        { forward: false, level: 0, tile: 1, index: 6 },
        { forward: true, level: 0, tile: 1, index: 7 },
      ],
    ],
  ]);
}

const roots: string[] = [];
const crons: ReturnType<typeof setupCron>[] = [];
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "traffic-live-conditions-"));
  roots.push(root);
  return root;
}
async function tempCachePath(): Promise<string> {
  return join(tempRoot(), "span-edges-cache.json");
}
afterEach(async () => {
  for (const cron of crons) cron.stop();
  try {
    await Promise.all(crons.splice(0).map((cron) => cron.trafficLive.closeWriter()));
  } finally {
    vi.useRealTimers();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A writer that applied every override it was handed. The cron reads the
 * applied set off THIS result, so each test states what the writer managed to
 * put on disk rather than what the merge asked for.
 */
function writeResult(deps: WriteLiveTrafficDeps): WriteLiveTrafficResult {
  const requested = [...(deps.overrides?.values() ?? [])].map((o) => o.observationId);
  return {
    written: 1,
    matched: 0,
    total: 0,
    outOfBounds: 0,
    closedEdges: 1,
    cappedEdges: 0,
    overridesUnresolved: 0,
    appliedObservationIds: [...new Set(requested)].sort(),
  };
}

interface Seams {
  trafficLiveCronExpression?: string;
  readTrafficGraphState?: CronSetupOptions["readTrafficGraphState"];
  roadConditionsMode?: "shadow" | "active";
  fetchLiveTrafficCsv?: () => Promise<string>;
  fetchConditionsJson?: () => Promise<string>;
  loadWaysToEdges?: () => Promise<Map<number, WayEdge[]>>;
  loadShortcutEdges?: CronSetupOptions["loadShortcutEdges"];
  writeLiveTraffic?: (deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>;
  trafficConditionsStaleMs?: number;
  getCoveredWayIds?: CronSetupOptions["getCoveredWayIds"];
  refreshWaysToEdges?: CronSetupOptions["refreshWaysToEdges"];
  traceSpanEdges?: CronSetupOptions["traceSpanEdges"];
  spanEdgeCachePath?: string;
  logger?: CronSetupOptions["logger"];
  fetchTrafficPolicy?: CronSetupOptions["fetchTrafficPolicy"];
}

function setupCronWithSeams(seams: Seams) {
  const dataDir = tempRoot();
  const cron = setupCron({
    dataDir,
    countries: [],
    store: {} as never,
    singleFlight: {} as never,
    logger: seams.logger ?? { info: () => {}, warn: () => {}, error: () => {} },
    // Every other schedule stays off so the only clock this suite moves is the
    // conditions staleness window.
    syncCronExpression: "disabled",
    feedProxyReloadCronExpression: "disabled",
    stalenessCheckCronExpression: "disabled",
    trafficExtractCronExpression: "disabled",
    trafficLiveCronExpression: seams.trafficLiveCronExpression ?? "disabled",
    trafficPredictedCronExpression: "disabled",
    roadConditionsFeedUrl: ROAD_CONDITIONS_FEED_URL,
    roadConditionsMode: seams.roadConditionsMode ?? "active",
    readTrafficGraphState:
      seams.readTrafficGraphState ??
      (async () => ({
        generation: "fixture-engine-epoch",
        engineBootId: "e2630bd0-5a85-4c93-9b7d-cf174bd0dd45",
      })),
    fetchTrafficPolicy:
      seams.fetchTrafficPolicy ??
      (async () => ({
        revision: "p1",
        validUntil: new Date(Date.now() + 150_000).toISOString(),
        disallowedSourceIds: [],
      })),
    trafficTarPath: "/data/osm/traffic.tar",
    fetchLiveTrafficCsv: seams.fetchLiveTrafficCsv ?? (async () => HEADER_ONLY_CSV),
    fetchConditionsJson: seams.fetchConditionsJson ?? (async () => closureFeed()),
    loadWaysToEdges: seams.loadWaysToEdges ?? (async () => waysToEdgesWithWay10()),
    loadShortcutEdges: seams.loadShortcutEdges,
    writeLiveTraffic: seams.writeLiveTraffic ?? (async (deps) => writeResult(deps)),
    trafficConditionsStaleMs: seams.trafficConditionsStaleMs,
    getCoveredWayIds: seams.getCoveredWayIds,
    refreshWaysToEdges: seams.refreshWaysToEdges,
    traceSpanEdges: seams.traceSpanEdges,
    // Never the real `<dataDir>/traffic` path: each cron gets its own scratch
    // file unless a test deliberately shares one.
    spanEdgeCachePath: seams.spanEdgeCachePath ?? join(dataDir, "span-edges-cache.json"),
  });
  crons.push(cron);
  return cron;
}

/** Lets a `void`-fired background refresh settle before assertions. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe("traffic-live conditions merge", () => {
  it("keeps shadow candidates out of the shared graph and applied receipts", async () => {
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const cron = setupCronWithSeams({ roadConditionsMode: "shadow", writeLiveTraffic: write });
    await cron.trafficLive.run();
    expect(write.mock.calls[0]?.[0].overrides?.size).toBe(0);
    expect(cron.trafficLive.conditionsApplied().observationIds).toEqual([]);
    cron.stop();
  });

  it("withholds the old edge map when maintenance completes while loading it", async () => {
    let generation = "before";
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const handles = setupCronWithSeams({
      readTrafficGraphState: async () => ({
        generation,
        engineBootId: "e2630bd0-5a85-4c93-9b7d-cf174bd0dd45",
      }),
      loadWaysToEdges: async () => {
        generation = "after";
        return waysToEdgesWithWay10();
      },
      writeLiveTraffic: write,
    });
    await handles.trafficLive.run();
    expect(write.mock.calls[0]?.[0].overrides?.size).toBe(0);
    expect(write.mock.calls[0]?.[0].waysToEdges.size).toBe(0);
    expect(handles.trafficLive.conditionsApplied().receipts).toEqual([]);
    expect(handles.trafficLive.conditionsApplied().engineBootId).toBeNull();
    handles.stop();
  });

  it("checks upcoming closures in the planning window without closing live traffic", async () => {
    const now = Date.now();
    const start = new Date(now + 3600000).toISOString();
    const upcoming = conditionRow("a:1", {
      geometry: [
        [6.81, 51.2],
        [6.82, 51.2],
      ],
      evidence: {
        source_checked_at: new Date(now - 60000).toISOString(),
        fresh_until: new Date(now + 1200000).toISOString(),
        valid_from: start,
      },
    });
    const body = { ...JSON.parse(conditionsBody([])), scheduled_closures: [upcoming] };
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const { trafficLive } = setupCronWithSeams({
      writeLiveTraffic: write,
      fetchConditionsJson: async () => JSON.stringify(body),
    });
    await trafficLive.run();
    expect(write.mock.calls[0]?.[0].overrides?.size ?? 0).toBe(0);
    expect(trafficLive.conditionsApplied().observationIds).toEqual([]);
    const box = [6.7, 51.1, 6.9, 51.3] as const;
    expect(trafficLive.plannedClosures(box, now)?.closures).toHaveLength(0);
    expect(trafficLive.plannedClosures(box, now, now + 7200000)?.closures).toMatchObject([
      { id: A1, validity: { start } },
    ]);
    delete body.scheduled_closures;
    await trafficLive.run();
    expect(trafficLive.plannedClosures(box, now, now + 7200000)).toMatchObject({
      complete: false,
      closures: [],
    });
  });

  it("checks an inherited window without changing the open-ended live override", async () => {
    const active = liveClosure("a:1", {
      geometry: [
        [6.81, 51.2],
        [6.82, 51.2],
      ],
    });
    const window = {
      status: "active",
      periods: [{ scheduleTimezone: "UTC", startTime: "00:00", duration: "PT24H" }],
    };
    const body = {
      ...JSON.parse(conditionsBody([{ ...active, planning_validity: window }])),
      scheduled_closures: [],
    };
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const handles = setupCronWithSeams({
      writeLiveTraffic: write,
      fetchConditionsJson: async () => JSON.stringify(body),
    });
    try {
      await handles.trafficLive.run();
      expect(write.mock.calls[0]?.[0].overrides?.size).toBeGreaterThan(0);
      expect(
        handles.trafficLive.plannedClosures(
          [6.7, 51.1, 6.9, 51.3],
          Date.now(),
          Date.now() + 3600000,
        )?.closures,
      ).toMatchObject([{ id: A1, validity: window }]);
    } finally {
      handles.stop();
    }
  });

  it("falls back to known active closures when the optional document is malformed or too large", async () => {
    const active = liveClosure("a:1", {
      geometry: [
        [6.81, 51.2],
        [6.82, 51.2],
      ],
    });
    const plain = conditionsBody([active]);
    const read = vi
      .fn()
      .mockResolvedValueOnce(JSON.stringify({ ...JSON.parse(plain), scheduled_closures: [{}] }))
      .mockResolvedValueOnce(plain)
      .mockRejectedValueOnce(new Error("size limit"))
      .mockResolvedValueOnce(plain);
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const handles = setupCronWithSeams({ writeLiveTraffic: write, fetchConditionsJson: read });
    for (let i = 0; i < 2; i++) {
      await handles.trafficLive.run();
      expect(write.mock.calls[i]?.[0].overrides?.size).toBeGreaterThan(0);
      expect(
        handles.trafficLive.plannedClosures(
          [6.7, 51.1, 6.9, 51.3],
          Date.now(),
          Date.now() + 3600000,
        ),
      ).toMatchObject({ complete: false, closures: [{ id: A1 }] });
    }
    handles.stop();
  });

  it("passes closure overrides to the writer and exposes the applied set", async () => {
    const writeLive = vi.fn<(deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>>(
      async (deps) => writeResult(deps),
    );
    const handles = setupCronWithSeams({ writeLiveTraffic: writeLive });

    await handles.trafficLive.run();

    const call = writeLive.mock.calls[0]?.[0];
    expect(call?.overrides?.get("0:1:2")).toMatchObject({ closed: true, observationId: A1 });

    const applied = handles.trafficLive.conditionsApplied();
    expect(applied.observationIds).toEqual([A1]);
    expect(applied.writtenAt).not.toBeNull();
    expect(applied.resolverVersion).toBe("r1");
    expect(applied).toMatchObject({
      mode: "active",
      writeId: call?.writeId,
      engineBootId: call?.engineBootId,
      graphGeneration: call?.graphGeneration,
    });
    expect(applied.writeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(applied.engineBootId).toBe("e2630bd0-5a85-4c93-9b7d-cf174bd0dd45");

    handles.stop();
  });

  it("withholds effects when tracing crosses the last-good deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-06T00:00:00.000Z"));
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const handles = setupCronWithSeams({
      fetchConditionsJson: async () => closureFeedWithGeometry(),
      writeLiveTraffic: write,
      trafficConditionsStaleMs: 600_000,
      traceSpanEdges: async () => {
        vi.advanceTimersByTime(600_001);
        return [{ forward: true, level: 0, tile: 1, index: 2 }];
      },
    });
    await handles.trafficLive.run();
    expect(write.mock.calls[0]?.[0].overrides?.size).toBe(0);
    expect(handles.trafficLive.conditionsApplied().observationIds).toEqual([]);
    handles.stop();
  });

  it("keeps the last good conditions until a renewal before TRAFFIC_CONDITIONS_STALE_MS, then drops them", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-06T00:00:00.000Z"));

    const staleMs = 600_000;
    let failing = false;
    const writeLive = vi.fn<(deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>>(
      async (deps) => writeResult(deps),
    );
    const handles = setupCronWithSeams({
      writeLiveTraffic: writeLive,
      trafficConditionsStaleMs: staleMs,
      fetchConditionsJson: async () => {
        if (failing) throw new Error("conditions feed responded 503");
        return closureFeed();
      },
    });

    await handles.trafficLive.run();
    expect(writeLive.mock.calls[0]?.[0].overrides?.size).toBe(1);

    // Second cycle fails while a renewal could still replace the last good set.
    failing = true;
    vi.advanceTimersByTime(staleMs - TRAFFIC_LEASE_RENEWAL_MS - 1);
    await handles.trafficLive.run();
    expect(writeLive.mock.calls[1]?.[0].overrides?.get("0:1:2")).toMatchObject({ closed: true });
    expect(handles.trafficLive.conditionsApplied().observationIds).toEqual([A1]);
    expect(writeLive.mock.calls[1]?.[0].validUntil).toBe("2026-09-06T00:10:00.000Z");
    expect(handles.trafficLive.conditionsApplied().validUntil).toBe("2026-09-06T00:10:00.000Z");

    // Past it the closures are dropped rather than held open forever.
    vi.advanceTimersByTime(2);
    await handles.trafficLive.run();
    expect(writeLive.mock.calls[2]?.[0].overrides?.size).toBe(0);
    expect(handles.trafficLive.conditionsApplied().observationIds).toEqual([]);

    // Past the window the set itself is gone.
    vi.advanceTimersByTime(TRAFFIC_LEASE_RENEWAL_MS);
    await handles.trafficLive.run();
    expect(handles.trafficLive.conditionsApplied().resolverVersion).toBeNull();

    handles.stop();
  });

  it("leases live speeds alone for the full term, whatever the policy or a shadow effect's deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-06T00:00:00.000Z"));
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const handles = setupCronWithSeams({ roadConditionsMode: "shadow", writeLiveTraffic: write });
    await handles.trafficLive.run();
    expect(write.mock.calls[0]?.[0].overrides?.size).toBe(0);
    expect(write.mock.calls[0]?.[0].validUntil).toBe("2026-09-06T00:05:00.000Z");
    handles.stop();
  });

  it("holds written overrides to the policy lease and renews them before it lapses", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-06T00:00:00.000Z"));
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const handles = setupCronWithSeams({
      // The next scheduled cycle is a year away: only a renewal can come in time.
      trafficLiveCronExpression: "0 0 1 1 *",
      writeLiveTraffic: write,
    });
    await handles.trafficLive.run();
    expect(write.mock.calls[0]?.[0].overrides?.size).toBe(1);
    expect(write.mock.calls[0]?.[0].validUntil).toBe("2026-09-06T00:02:30.000Z");

    await vi.advanceTimersByTimeAsync(150_000 - TRAFFIC_LEASE_RENEWAL_MS - 1);
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(Date.parse(write.mock.calls[1]?.[0].validUntil ?? "")).toBeGreaterThan(
      Date.parse("2026-09-06T00:02:30.000Z"),
    );
    handles.stop();
  });

  it("leaves out an effect that ends before a renewal could replace it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-06T00:00:00.000Z"));
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const handles = setupCronWithSeams({
      writeLiveTraffic: write,
      fetchConditionsJson: async () =>
        conditionsBody([
          conditionRow("a:1", {
            evidence: {
              source_checked_at: new Date(Date.now() - 60_000).toISOString(),
              fresh_until: new Date(Date.now() + TRAFFIC_LEASE_RENEWAL_MS - 1).toISOString(),
            },
          }),
        ]),
    });
    await handles.trafficLive.run();
    expect(write.mock.calls[0]?.[0].overrides?.size).toBe(0);
    expect(write.mock.calls[0]?.[0].validUntil).toBe("2026-09-06T00:05:00.000Z");
    handles.stop();
  });

  it("batches speed-only misses even without incidents or partial shapes", async () => {
    const refreshWaysToEdges = vi.fn(async () => ({ wayCount: 0, edgeCount: 0 }));
    const handles = setupCronWithSeams({
      fetchConditionsJson: async () => conditionsBody([]),
      fetchLiveTrafficCsv: async () =>
        `${HEADER_ONLY_CSV}12,f,40,60,heavy,0,1,\n13,b,30,50,heavy,0,1,`,
      getCoveredWayIds: async () => new Set([10, 12, 13]),
      refreshWaysToEdges,
    });
    await handles.trafficLive.run();
    await flush();
    await handles.trafficLive.run();
    await flush();
    expect(refreshWaysToEdges).toHaveBeenCalledTimes(1);
    expect(refreshWaysToEdges).toHaveBeenCalledWith(new Set([10, 12, 13]), expect.anything());
    handles.stop();
  });

  it("limits the lease to the first retained speed deadline and clears it before renewal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.parse("2026-09-06T00:00:00Z");
    vi.setSystemTime(now);
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const handles = setupCronWithSeams({
      fetchConditionsJson: async () => conditionsBody([]),
      fetchLiveTrafficCsv: async () =>
        [
          `${HEADER_ONLY_CSV.trim()},valid_until_ms,speed_sites`,
          `10,f,25,100,heavy,0,1,,${now + 90000},tt:${now}:1`,
          `10,b,50,100,heavy,0,1,,,link:${now}:2`,
          `10,f,13,100,heavy,0,1,,${now + 45000},tt:${now}:3`,
          `10,f,12,100,heavy,0,1,,oops,tt:${now}:4`,
          `truncated,${now + 60000},tt:${now}:5`,
        ].join("\n"),
      writeLiveTraffic: write,
    });
    await handles.trafficLive.run();
    const first = write.mock.calls[0]?.[0];
    expect(first?.validUntil).toBe(new Date(now + 90000).toISOString());
    expect(first?.csv).toContain("10,f,25,");
    expect(first?.csv).not.toContain("10,f,13,");
    expect(first?.csv).not.toContain("10,f,12,");
    vi.setSystemTime(now + 50000);
    await handles.trafficLive.run();
    expect(write.mock.calls[1]?.[0].csv).not.toContain("10,f,25,");
    expect(write.mock.calls[1]?.[0].csv).toContain("10,b,50,");
    expect(write.mock.calls[1]?.[0].validUntil).toBe(new Date(now + 350000).toISOString());
    handles.stop();
  });

  it("drops the speed when tracing crosses its renewal margin", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.parse("2026-09-06T00:00:00Z");
    vi.setSystemTime(now);
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const handles = setupCronWithSeams({
      fetchConditionsJson: async () => conditionsBody([]),
      fetchLiveTrafficCsv: async () =>
        `${HEADER_ONLY_CSV.trim()},valid_until_ms,speed_sites\n10,f,40,,heavy,0.25,0.75,5.1225 52.12;5.1275 52.12,${now + 50000},tt:${now}:1`,
      traceSpanEdges: async () => {
        vi.setSystemTime(now + 7000);
        return null;
      },
      writeLiveTraffic: write,
    });
    await handles.trafficLive.run();
    expect(write.mock.calls[0]?.[0].csv).not.toContain("10,f,40,");
    expect(write.mock.calls[0]?.[0].validUntil).toBe(new Date(now + 307000).toISOString());
    handles.stop();
  });

  it("triggers a ways-to-edges refresh at most once per hour when bound ways are missing from the map", async () => {
    const refreshWaysToEdges = vi.fn(async () => ({ wayCount: 0, edgeCount: 0 }));
    const handles = setupCronWithSeams({
      loadWaysToEdges: async () => new Map<number, WayEdge[]>(),
      getCoveredWayIds: async () => new Set<number>([10]),
      refreshWaysToEdges,
    });

    await handles.trafficLive.run();
    await flush();
    await handles.trafficLive.run();
    await flush();

    expect(refreshWaysToEdges).toHaveBeenCalledTimes(1);
    expect(refreshWaysToEdges).toHaveBeenCalledWith(new Set([10]), expect.anything());

    handles.stop();
  });

  it("does not schedule a refresh when every bound way is in the map", async () => {
    const refreshWaysToEdges = vi.fn(async () => ({ wayCount: 1, edgeCount: 1 }));
    const handles = setupCronWithSeams({
      getCoveredWayIds: async () => new Set<number>([10]),
      refreshWaysToEdges,
    });

    await handles.trafficLive.run();
    await flush();

    expect(refreshWaysToEdges).not.toHaveBeenCalled();

    handles.stop();
  });

  it("hands the writer the shortcuts above the map's edges", async () => {
    const shortcut = {
      level: 0,
      tile: 1,
      index: 9,
      parts: [{ level: 0, tile: 1, index: 5, length: 1200, speed: 100 }],
    };
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const refreshWaysToEdges = vi.fn(async () => ({ wayCount: 1, edgeCount: 1 }));
    const handles = setupCronWithSeams({
      loadShortcutEdges: async () => [shortcut],
      getCoveredWayIds: async () => new Set<number>([10]),
      refreshWaysToEdges,
      writeLiveTraffic: write,
    });

    await handles.trafficLive.run();
    await flush();

    expect(write.mock.calls[0]?.[0].shortcuts).toEqual([shortcut]);
    expect(refreshWaysToEdges).not.toHaveBeenCalled();
    handles.stop();
  });

  it("asks for a refresh at most once per hour while the map has no shortcut index, and still writes", async () => {
    const warn = vi.fn();
    const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
    const refreshWaysToEdges = vi.fn(async () => ({ wayCount: 1, edgeCount: 1 }));
    const handles = setupCronWithSeams({
      loadShortcutEdges: async () => null,
      getCoveredWayIds: async () => new Set<number>([10]),
      refreshWaysToEdges,
      writeLiveTraffic: write,
      logger: { info: () => {}, warn, error: () => {} },
    });

    await handles.trafficLive.run();
    await flush();
    await handles.trafficLive.run();
    await flush();

    expect(refreshWaysToEdges).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no shortcut index"));
    expect(write).toHaveBeenCalledTimes(2);
    // The writer is told the shortcuts are unknown, not that there are none.
    expect(write.mock.calls[0]?.[0].shortcuts).toBeNull();
    // The closure on the regular edge is still written.
    expect(write.mock.calls[0]?.[0].overrides?.size).toBe(1);
    handles.stop();
  });

  it("retries a refresh that yields no shortcut index at doubling intervals", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-06T00:00:00.000Z"));
    const refreshWaysToEdges = vi.fn(async () => ({ wayCount: 1, edgeCount: 1 }));
    const handles = setupCronWithSeams({
      loadShortcutEdges: async () => null,
      getCoveredWayIds: async () => new Set<number>([10]),
      refreshWaysToEdges,
    });
    const cycleAfter = async (minutes: number) => {
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
      await handles.trafficLive.run();
      await vi.advanceTimersByTimeAsync(0);
      return refreshWaysToEdges.mock.calls.length;
    };

    expect(await cycleAfter(0)).toBe(1);
    expect(await cycleAfter(59)).toBe(1);
    // An hour after the first, then two hours after the second.
    expect(await cycleAfter(2)).toBe(2);
    expect(await cycleAfter(119)).toBe(2);
    expect(await cycleAfter(2)).toBe(3);
    handles.stop();
  });

  it("writes live speeds without overrides when the conditions feed has never succeeded", async () => {
    const errorLog = vi.fn();
    const writeLive = vi.fn<(deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>>(
      async (deps) => writeResult(deps),
    );
    const handles = setupCronWithSeams({
      writeLiveTraffic: writeLive,
      fetchConditionsJson: async () => "{not json",
      logger: { info: () => {}, warn: () => {}, error: errorLog },
    });

    await handles.trafficLive.run();

    expect(writeLive).toHaveBeenCalledTimes(1);
    expect(writeLive.mock.calls[0]?.[0].overrides?.size).toBe(0);
    // A bad conditions body is not a failed cycle: the live speeds still land.
    expect(errorLog).not.toHaveBeenCalled();
    expect(handles.trafficLive.conditionsApplied().observationIds).toEqual([]);

    handles.stop();
  });

  it("traces spans through Valhalla and passes the edge subset to the writer", async () => {
    const infoLog = vi.fn();
    const trace = vi.fn(async () => [{ forward: true, level: 0, tile: 1, index: 7 }]);
    const writeLive = vi.fn<(deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>>(
      async (deps) => writeResult(deps),
    );
    const handles = setupCronWithSeams({
      fetchConditionsJson: async () => closureFeedWithGeometry(),
      loadWaysToEdges: async () => waysToEdgesWithTwoForwardEdges(),
      writeLiveTraffic: writeLive,
      traceSpanEdges: trace,
      logger: { info: infoLog, warn: () => {}, error: () => {} },
    });

    await handles.trafficLive.run();

    expect(trace).toHaveBeenCalledTimes(1);
    expect([...(writeLive.mock.calls[0]?.[0].overrides?.keys() ?? [])]).toEqual(["0:1:7"]);
    expect(infoLog).toHaveBeenCalledWith(
      "traffic-live: conditions applied",
      expect.objectContaining({ edgeExactSpans: 1, wholeWaySpans: 0 }),
    );
    expect(infoLog).toHaveBeenCalledWith(
      "traffic-live: span tracing",
      expect.objectContaining({
        traced: 1,
        unanswered: 0,
        negative: 0,
        skippedBudget: 0,
        cacheHits: 0,
      }),
    );

    handles.stop();
  });

  it("withholds a partial span when tracing returns null", async () => {
    const infoLog = vi.fn();
    const writeLive = vi.fn<(deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>>(
      async (deps) => writeResult(deps),
    );
    const handles = setupCronWithSeams({
      fetchConditionsJson: async () => closureFeedWithGeometry(),
      loadWaysToEdges: async () => waysToEdgesWithTwoForwardEdges(),
      writeLiveTraffic: writeLive,
      traceSpanEdges: async () => null,
      logger: { info: infoLog, warn: () => {}, error: () => {} },
    });

    await handles.trafficLive.run();

    expect([...(writeLive.mock.calls[0]?.[0].overrides?.keys() ?? [])].sort()).toEqual([]);
    expect(infoLog).toHaveBeenCalledWith(
      "traffic-live: conditions applied",
      expect.objectContaining({
        edgeExactSpans: 0,
        wholeWaySpans: 0,
        skipped: expect.objectContaining({ incompleteSpans: 1, ineligible: 0 }),
        withheld: null,
      }),
    );

    handles.stop();
  });

  it("names an unattested graph, not the policy, when the engine's graph cannot be read", async () => {
    const infoLog = vi.fn();
    const handles = setupCronWithSeams({
      readTrafficGraphState: async () => {
        throw new Error("traffic-generations.json missing");
      },
      logger: { info: infoLog, warn: () => {}, error: () => {} },
    });

    await handles.trafficLive.run();

    expect(infoLog).toHaveBeenCalledWith(
      "traffic-live: conditions applied",
      expect.objectContaining({ withheld: "graph_unattested", candidateEdges: 0 }),
    );

    handles.stop();
  });

  it("says why it classified nothing when the policy authority is unavailable", async () => {
    const infoLog = vi.fn();
    const writeLive = vi.fn<(deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>>(
      async (deps) => writeResult(deps),
    );
    const handles = setupCronWithSeams({
      writeLiveTraffic: writeLive,
      fetchTrafficPolicy: async () => {
        throw new Error("policy service down");
      },
      logger: { info: infoLog, warn: () => {}, error: () => {} },
    });

    await handles.trafficLive.run();

    expect(writeLive.mock.calls[0]?.[0].overrides?.size).toBe(0);
    expect(infoLog).toHaveBeenCalledWith(
      "traffic-live: conditions applied",
      expect.objectContaining({
        withheld: "policy_unavailable",
        skipped: expect.objectContaining({ ineligible: 0, incompleteSpans: 0 }),
      }),
    );

    handles.stop();
  });

  it("withholds a partial span when tracing throws", async () => {
    const infoLog = vi.fn();
    const writeLive = vi.fn<(deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>>(
      async (deps) => writeResult(deps),
    );
    const handles = setupCronWithSeams({
      fetchConditionsJson: async () => closureFeedWithGeometry(),
      loadWaysToEdges: async () => waysToEdgesWithTwoForwardEdges(),
      writeLiveTraffic: writeLive,
      traceSpanEdges: (async () => {
        throw new Error("valhalla refused the connection");
      }) as unknown as CronSetupOptions["traceSpanEdges"],
      logger: { info: infoLog, warn: () => {}, error: () => {} },
    });

    await handles.trafficLive.run();

    const overrides = writeLive.mock.calls[0]?.[0].overrides;
    expect([...(overrides?.keys() ?? [])].sort()).toEqual([]);
    expect(infoLog).toHaveBeenCalledWith(
      "traffic-live: conditions applied",
      expect.objectContaining({ edgeExactSpans: 0, wholeWaySpans: 0 }),
    );
    // Unanswered rather than negative, so the next cycle traces the span again.
    expect(infoLog).toHaveBeenCalledWith(
      "traffic-live: span tracing",
      expect.objectContaining({ unanswered: 1, negative: 0 }),
    );
    expect(handles.trafficLive.conditionsApplied().observationIds).toEqual([]);

    handles.stop();
  });

  it("writes live speeds with no overrides when classification throws", async () => {
    // The only cheap injection point: classification reads the way→edge map,
    // which is a seam, so a map that throws on lookup stands in for any
    // unexpected failure inside `conditionsToEdges`.
    class ThrowingWayMap extends Map<number, WayEdge[]> {
      override get(): WayEdge[] | undefined {
        throw new Error("way to edge lookup exploded");
      }
    }
    const warnLog = vi.fn();
    const writeLive = vi.fn<(deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>>(
      async (deps) => writeResult(deps),
    );
    const handles = setupCronWithSeams({
      writeLiveTraffic: writeLive,
      loadWaysToEdges: async () => new ThrowingWayMap([[10, []]]),
      // Keeps the real tracer, which also reads the map, out of the picture so
      // the throw lands in classification.
      traceSpanEdges: async () => null,
      logger: { info: () => {}, warn: warnLog, error: () => {} },
    });

    await handles.trafficLive.run();

    expect(writeLive).toHaveBeenCalledTimes(1);
    expect(writeLive.mock.calls[0]?.[0].overrides?.size).toBe(0);
    expect(warnLog).toHaveBeenCalledWith(
      "traffic-live: conditions classification failed, writing no overrides",
      expect.objectContaining({ err: "way to edge lookup exploded" }),
    );
    expect(handles.trafficLive.conditionsApplied().observationIds).toEqual([]);

    handles.stop();
  });

  it("persists the span cache and reloads it across setupCron instances", async () => {
    const spanEdgeCachePath = await tempCachePath();
    const first = setupCronWithSeams({
      fetchConditionsJson: async () => closureFeedWithGeometry(),
      loadWaysToEdges: async () => waysToEdgesWithTwoForwardEdges(),
      traceSpanEdges: async () => [{ forward: true, level: 0, tile: 1, index: 7 }],
      spanEdgeCachePath,
    });
    await first.trafficLive.run();
    first.stop();

    const infoLog = vi.fn();
    const trace = vi.fn(async () => {
      throw new Error("the second cycle must not trace");
    });
    const writeLive = vi.fn<(deps: WriteLiveTrafficDeps) => Promise<WriteLiveTrafficResult>>(
      async (deps) => writeResult(deps),
    );
    const second = setupCronWithSeams({
      fetchConditionsJson: async () => closureFeedWithGeometry(),
      loadWaysToEdges: async () => waysToEdgesWithTwoForwardEdges(),
      writeLiveTraffic: writeLive,
      traceSpanEdges: trace as unknown as CronSetupOptions["traceSpanEdges"],
      spanEdgeCachePath,
      logger: { info: infoLog, warn: () => {}, error: () => {} },
    });

    await second.trafficLive.run();

    expect(trace).not.toHaveBeenCalled();
    expect([...(writeLive.mock.calls[0]?.[0].overrides?.keys() ?? [])]).toEqual(["0:1:7"]);
    expect(infoLog).toHaveBeenCalledWith(
      "traffic-live: span tracing",
      expect.objectContaining({ traced: 0, cacheHits: 1, edgeExactSpans: 1, wholeWaySpans: 0 }),
    );

    second.stop();
  });

  it("keeps the span cache through a conditions-feed outage", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-06T00:00:00.000Z"));
    let failing = false;
    const trace = vi.fn(async () => [{ forward: true, level: 0, tile: 1, index: 7 }]);
    const handles = setupCronWithSeams({
      fetchConditionsJson: async () => {
        if (failing) throw new Error("conditions feed responded 503");
        return closureFeedWithGeometry();
      },
      loadWaysToEdges: async () => waysToEdgesWithTwoForwardEdges(),
      traceSpanEdges: trace,
      trafficConditionsStaleMs: 1_000,
    });

    await handles.trafficLive.run();
    expect(trace).toHaveBeenCalledTimes(1);

    // Past the stale window, so the outage cycle runs with no conditions at all.
    failing = true;
    vi.advanceTimersByTime(2_000);
    await handles.trafficLive.run();

    // Back up: the trace from before the outage is still cached.
    failing = false;
    await handles.trafficLive.run();
    expect(trace).toHaveBeenCalledTimes(1);

    handles.stop();
  });

  it("drops cached traces once the condition stops being reported", async () => {
    let feed = closureFeedWithGeometry();
    const trace = vi.fn(async () => [{ forward: true, level: 0, tile: 1, index: 7 }]);
    const handles = setupCronWithSeams({
      fetchConditionsJson: async () => feed,
      loadWaysToEdges: async () => waysToEdgesWithTwoForwardEdges(),
      traceSpanEdges: trace,
    });

    await handles.trafficLive.run();
    expect(trace).toHaveBeenCalledTimes(1);

    // The closure is lifted: its span leaves both the file and this process.
    feed = conditionsBody([]);
    await handles.trafficLive.run();

    // Re-reported later, it is traced again rather than served from a cache
    // entry that was never pruned.
    feed = closureFeedWithGeometry();
    await handles.trafficLive.run();
    expect(trace).toHaveBeenCalledTimes(2);

    handles.stop();
  });

  it("omits an observation the writer could not resolve onto any edge", async () => {
    const handles = setupCronWithSeams({
      fetchConditionsJson: async () => twoClosureFeed(),
      loadWaysToEdges: async () =>
        new Map<number, WayEdge[]>([
          [10, [{ forward: true, level: 0, tile: 1, index: 2 }]],
          [20, [{ forward: true, level: 0, tile: 9999, index: 0 }]],
        ]),
      // Way 20's tile is absent from this tar, so `a:2` was requested but
      // never written: the applied set must not claim it.
      writeLiveTraffic: async () => ({
        written: 1,
        matched: 0,
        total: 0,
        outOfBounds: 0,
        closedEdges: 1,
        cappedEdges: 0,
        overridesUnresolved: 1,
        appliedObservationIds: [A1],
      }),
    });

    await handles.trafficLive.run();

    expect(handles.trafficLive.conditionsApplied().observationIds).toEqual([A1]);

    handles.stop();
  });
});

it("reconciles conditions even when the flow request fails", async () => {
  let checks = 0;
  let writes = 0;
  const cron = setupCronWithSeams({
    fetchLiveTrafficCsv: async () => {
      throw new Error("flow unavailable");
    },
    fetchConditionsJson: async () => {
      checks++;
      return conditionsBody([]);
    },
    writeLiveTraffic: async (deps) => {
      writes++;
      return writeResult(deps);
    },
  });
  await cron.trafficLive.run();
  expect(checks).toBe(1);
  expect(writes).toBe(1);
  cron.stop();
});

it("keeps a speed trace on unrelated index growth and drops it on remapping", async () => {
  let ways = waysToEdgesWithTwoForwardEdges();
  const trace = vi.fn(async () => null);
  const handles = setupCronWithSeams({
    fetchConditionsJson: async () => conditionsBody([]),
    fetchLiveTrafficCsv: async () =>
      `${HEADER_ONLY_CSV}10,f,40,,heavy,0.25,0.75,5.1225 52.12;5.1275 52.12`,
    loadWaysToEdges: async () => ways,
    traceSpanEdges: trace,
  });
  await handles.trafficLive.run();
  ways = waysToEdgesWithTwoForwardEdges();
  ways.set(20, ways.get(10) ?? []);
  await handles.trafficLive.run();
  expect(trace).toHaveBeenCalledTimes(1);
  ways = waysToEdgesWithWay10();
  await handles.trafficLive.run();
  expect(trace).toHaveBeenCalledTimes(2);
  handles.stop();
});

it("reuses measured geometry across speed changes but never across graph generations", async () => {
  let generation = "before",
    speed = 30;
  const edge = { forward: true, level: 0, tile: 1, index: 7, portion: { from: 0.33, to: 1 } };
  const trace = vi.fn(async () => (generation === "before" ? [edge] : null));
  const write = vi.fn(async (deps: WriteLiveTrafficDeps) => writeResult(deps));
  const handles = setupCronWithSeams({
    readTrafficGraphState: async () => ({
      generation,
      engineBootId: "e2630bd0-5a85-4c93-9b7d-cf174bd0dd45",
    }),
    fetchLiveTrafficCsv: async () =>
      `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n10,f,${speed},,heavy,0.25,0.75,5.1225 52.12;5.1275 52.12`,
    fetchConditionsJson: async () => conditionsBody([]),
    loadWaysToEdges: async () => waysToEdgesWithTwoForwardEdges(),
    traceSpanEdges: trace,
    writeLiveTraffic: write,
  });
  await handles.trafficLive.run();
  speed = 42;
  await handles.trafficLive.run();
  expect(trace).toHaveBeenCalledTimes(1);
  expect(trace).toHaveBeenCalledWith(
    expect.objectContaining({
      wayId: 10,
      geometry: [
        [5.1225, 52.12],
        [5.1275, 52.12],
      ],
    }),
    expect.anything(),
    "speed",
  );
  expect(write.mock.calls[1]?.[0].csv).toContain("10,f,42,");
  expect(Array.from(write.mock.calls[1]?.[0].speedEdges?.values() ?? [])).toEqual([[edge]]);
  generation = "after";
  await handles.trafficLive.run();
  expect(trace).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[2]?.[0].speedEdges?.size).toBe(0);
  handles.stop();
});
