import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

vi.mock("../jobs/traffic/ways-to-edges.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../jobs/traffic/ways-to-edges.js")>()),
  filterWaysToEdges: vi.fn(async () => opsOrder.push("filterWaysToEdges")),
}));
const opsCalls: unknown[] = [];
// Shared with the per-test `callOrder` so watchdog requests and the remaining
// local steps can be ordered against each other.
const opsOrder: string[] = [];
const opsBehaviour = { fail: false };
vi.mock("../jobs/traffic/maintenance.js", () => ({
  requestTrafficMaintenance: vi.fn(async (operation: { plan: string }) => {
    opsCalls.push(operation);
    opsOrder.push(`ops:${operation.plan}`);
    if (opsBehaviour.fail && operation.plan === "apply-predicted-and-rebuild") {
      throw new Error("Operation apply-predicted-and-rebuild did not succeed (runtime)");
    }
    return { changed: true };
  }),
}));

import { withLoopbackServer } from "../../__tests__/helpers/loopback-server.js";
import {
  type BakePredictedDeps,
  bakePredicted,
  type ProfileSegment,
} from "../jobs/traffic/bake-predicted.js";
import { encodePredictedSpeeds, expandHourlyToBuckets } from "../jobs/traffic/predicted-encode.js";
import { combineProfiles } from "../jobs/traffic/profile-edges.js";
import type { WayEdge } from "../jobs/traffic/ways-to-edges.js";

describe("tileSuffix", () => {
  it("matches the validated FileSuffix examples", async () => {
    const { tileSuffix } = await import("../jobs/traffic/bake-predicted.js");
    expect(tileSuffix(0, 3198)).toBe("0/003/198");
    expect(tileSuffix(1, 51313)).toBe("1/051/313");
    expect(tileSuffix(2, 820133)).toBe("2/000/820/133");
  });

  it("pads a small level-2 tileid to the level's full width", async () => {
    const { tileSuffix } = await import("../jobs/traffic/bake-predicted.js");
    expect(tileSuffix(2, 5)).toBe("2/000/000/005");
  });
});

function flatHourly(kph: number): number[] {
  return Array<number>(168).fill(kph);
}

function expectedBase64(kph: number, freeFlow: number): string {
  return encodePredictedSpeeds(expandHourlyToBuckets(flatHourly(kph), freeFlow));
}

describe("bakePredicted", () => {
  let csvDir: string;
  let refreshWaysCalls: Array<Set<number>>;
  let callOrder: string[];

  beforeEach(() => {
    csvDir = mkdtempSync(join(tmpdir(), "bake-predicted-"));
    opsCalls.length = 0;
    refreshWaysCalls = [];
    callOrder = opsOrder;
    opsOrder.length = 0;
  });

  afterEach(() => {
    rmSync(csvDir, { recursive: true, force: true });
  });

  function makeDeps(overrides: Partial<BakePredictedDeps> = {}): BakePredictedDeps {
    const profiles: ProfileSegment[] = overrides.fetchProfiles
      ? []
      : [
          {
            way_id: "3001",
            dir: "f",
            free_flow_kph: 50,
            constrained_kph: 30,
            hourly: flatHourly(50),
          },
          {
            way_id: "3001",
            dir: "b",
            free_flow_kph: 50,
            constrained_kph: 30,
            hourly: flatHourly(20),
          },
        ];

    const waysToEdges = new Map<number, WayEdge[]>([
      [
        3001,
        [
          { forward: true, level: 0, tile: 3198, index: 5 },
          { forward: false, level: 1, tile: 51313, index: 9 },
        ],
      ],
    ]);

    return {
      roadConditionsFeedUrl: "http://road-conditions-feed.local",
      csvDir,
      preparedGeneration: "22222222-2222-4222-8222-222222222222",
      getCoveredWayIds: async () => new Set([3001]),
      readGeneration: async () => "epoch",
      hasPredictions: async () => false,
      fetchProfiles: async () => profiles,
      loadWaysToEdges: async () => waysToEdges,
      refreshWaysToEdges: async (coveredWayIds) => {
        refreshWaysCalls.push(coveredWayIds);
        callOrder.push("refreshWaysToEdges");
        return { wayCount: coveredWayIds.size, edgeCount: 2 };
      },
      ...overrides,
    };
  }

  const profileFor = (wayId: string, dir: "f" | "b" = "f"): ProfileSegment => ({
    way_id: wayId,
    dir,
    free_flow_kph: 100,
    constrained_kph: 90,
    hourly: flatHourly(80),
  });

  const edgeAt = (index: number, forward = true): WayEdge => ({
    forward,
    level: 0,
    tile: 3196,
    index,
  });

  it("never follows a redirect from the profiles feed, so its token reaches no other address", async () => {
    const reached: Array<string | undefined> = [];
    await withLoopbackServer(
      (request, response) => {
        reached.push(request.headers.authorization);
        response.writeHead(200, { "content-type": "application/json" });
        response.end("[]");
      },
      async (target) =>
        withLoopbackServer(
          (_request, response) => {
            response.writeHead(302, { location: target });
            response.end();
          },
          async (provider) => {
            const deps = makeDeps({
              roadConditionsFeedUrl: provider.replace(/\/fixture$/, ""),
              roadConditionsFeedToken: "operator-token",
            });
            delete deps.fetchProfiles;
            await expect(bakePredicted(deps)).rejects.toThrow();
          },
        ),
    );
    expect(reached).toEqual([]);
  });

  it("refuses a profiles document that does not match its schema", async () => {
    await withLoopbackServer(
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify([{ way_id: "3001", dir: "sideways", hourly: [] }]));
      },
      async (provider) => {
        const deps = makeDeps({ roadConditionsFeedUrl: provider.replace(/\/fixture$/, "") });
        delete deps.fetchProfiles;
        await expect(bakePredicted(deps)).rejects.toThrow(
          "Predicted traffic inputs are unavailable: road-conditions-feed from 127.0.0.1: profiles feed is malformed",
        );
      },
    );
  });

  it("waits for a delayed sibling write before removing a failed preparation", async () => {
    const failure = new Error("out of space");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let siblingFinished = false;
    vi.mocked(writeFile)
      .mockRejectedValueOnce(failure)
      .mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await fs.writeFile(...args);
        siblingFinished = true;
      });

    await expect(bakePredicted(makeDeps())).rejects.toBe(failure);
    expect(siblingFinished).toBe(true);
    expect(existsSync(csvDir)).toBe(false);
    expect(opsCalls).toEqual([]);
  });

  it("combines adjacent measurements on their one proven edge by elapsed time", async () => {
    const a = {
      ...profileFor("3001"),
      from_fraction: 0.1,
      to_fraction: 0.2,
      geometry: [
        [6, 50],
        [6.1, 50],
      ] as [number, number][],
      hourly: flatHourly(40),
      constrained_kph: 40,
    };
    const b = {
      ...a,
      from_fraction: 0.2,
      to_fraction: 0.3,
      geometry: [
        [6.1, 50],
        [6.2, 50],
      ] as [number, number][],
      hourly: flatHourly(80),
      constrained_kph: 80,
    };
    const result = await bakePredicted(
      makeDeps({
        fetchProfiles: async () => [b, a],
        loadWaysToEdges: async () => new Map([[3001, [edgeAt(1), edgeAt(2), edgeAt(3, false)]]]),
        trace: async (span) => [
          {
            ...edgeAt(2),
            portion: span.startFraction === 0.1 ? { from: 0, to: 0.5 } : { from: 0.5, to: 1 },
          },
        ],
      }),
    );
    expect(result).toMatchObject({ rows: 1, matched: 2 });
    expect(readFileSync(join(csvDir, "0", "003", "196.csv"), "utf8").trim()).toBe(
      `0/3196/2,100,53,${expectedBase64(160 / 3, 100)}`,
    );
  });
  it("gives a larger trace pass more than two minutes but never publishes a timed-out prefix", async () => {
    const profiles = Array.from({ length: 1300 }, (_, i) => ({
      ...profileFor("3001"),
      from_fraction: i / 1300,
      to_fraction: (i + 1) / 1300,
      geometry: [
        [6, 50],
        [6.1, 50],
      ] as [number, number][],
    }));
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const deps = makeDeps({
        fetchProfiles: async () => profiles,
        hasPredictions: async () => true,
        trace: async () => {
          clock += 101;
          return null;
        },
      });
      await expect(bakePredicted(deps)).rejects.toThrow("Incomplete predicted traffic trace pass");
      expect(opsCalls).toHaveLength(0);
      deps.trace = async (span) => {
        clock += 95;
        return span.startFraction === 0 ? [edgeAt(1)] : null;
      };
      expect(await bakePredicted(deps)).toMatchObject({ built: true, rows: 1 });
    } finally {
      now.mockRestore();
    }
  });

  const stretch: ProfileSegment = {
    ...profileFor("3001"),
    from_fraction: 0.1,
    to_fraction: 0.2,
    geometry: [
      [6, 50],
      [6.1, 50],
    ],
  };
  const fetchStretches = async () => [
    stretch,
    { ...stretch, from_fraction: 0.3, to_fraction: 0.4 },
    { ...stretch, from_fraction: 0.5, to_fraction: 0.6 },
  ];

  // Exercise the HTTP adapter as well as the bake. Both requests go to
  // Valhalla's trace_attributes endpoint, but only one shape can snap.
  function bakeWithTraceError(status: number, errorCode: number) {
    const warn = vi.fn();
    const calls = { matched: 0, rejected: 0 };
    const bake = withLoopbackServer(
      async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        res.setHeader("Content-Type", "application/json");
        if (JSON.parse(body).shape[0].lon === 7) {
          calls.rejected++;
          res.writeHead(status).end(JSON.stringify({ error_code: errorCode }));
          return;
        }
        calls.matched++;
        res.end(
          JSON.stringify({
            edges: [{ id: 5 * 2 ** 25 + 3198 * 8, way_id: 3001 }],
            matched_points: [0.2, 0.6].map((distance) => ({
              type: "matched",
              edge_index: 0,
              distance_along_edge: distance,
              distance_from_trace_point: 0,
            })),
          }),
        );
      },
      async (url) => {
        vi.stubEnv("TRAFFIC_VALHALLA_URL", new URL(url).origin);
        try {
          return await bakePredicted(
            makeDeps({
              fetchProfiles: async () => [
                stretch,
                {
                  ...stretch,
                  from_fraction: 0.4,
                  to_fraction: 0.5,
                  geometry: [
                    [7, 50],
                    [7.1, 50],
                  ],
                },
              ],
              hasPredictions: async () => true,
              logger: { info: () => {}, warn },
            }),
          );
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );
    return { bake, calls, warn };
  }

  it("bakes the proven portion beside a Valhalla map_snap mismatch", async () => {
    const { bake, calls, warn } = bakeWithTraceError(400, 444);
    await expect(bake).resolves.toMatchObject({ rows: 1, matched: 1, built: true });
    expect(calls).toEqual({ matched: 1, rejected: 1 });
    expect(opsCalls).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      "bake-predicted: skipped unmatched stretches",
      expect.objectContaining({ unmatched: 1 }),
    );
    const kph = 1 / (0.4 / 80 + 0.6 / 100);
    expect(readFileSync(join(csvDir, "0/003/198.csv"), "utf8").trim()).toBe(
      `0/3198/5,100,91,${expectedBase64(kph, 100)}`,
    );
  });

  it.each([
    [503, 444],
    [429, 444],
    [400, 158],
  ])(
    "preserves the previous bake on HTTP %i with Valhalla code %i beside a match",
    async (status, errorCode) => {
      const { bake, calls, warn } = bakeWithTraceError(status, errorCode);
      await expect(bake).rejects.toThrow("Incomplete predicted traffic trace pass");
      expect(calls).toEqual({ matched: 1, rejected: 2 });
      expect(warn).toHaveBeenCalledWith(
        "bake-predicted: incomplete trace pass",
        expect.objectContaining({
          examples: [expect.objectContaining({ wayId: 3001, status, code: errorCode })],
        }),
      );
      expect(opsCalls).toEqual([]);
      expect(readdirSync(csvDir)).toEqual([]);
    },
  );

  it("does not accept an error payload delivered with HTTP 200 as a mismatch", async () => {
    const { bake, calls } = bakeWithTraceError(200, 444);
    await expect(bake).rejects.toThrow("Incomplete predicted traffic trace pass");
    expect(calls).toEqual({ matched: 1, rejected: 2 });
    expect(opsCalls).toEqual([]);
  });

  it("retries only unanswered traces and keeps both matches and definitive mismatches", async () => {
    const calls: number[] = [];
    const result = await bakePredicted(
      makeDeps({
        fetchProfiles: fetchStretches,
        trace: async ({ startFraction }) => {
          calls.push(startFraction);
          if (startFraction === 0.1) return null;
          if (startFraction === 0.3) return [edgeAt(1)];
          if (calls.length === 3) throw new Error("timeout");
          return [edgeAt(2)];
        },
      }),
    );
    expect(calls).toEqual([0.1, 0.3, 0.5, 0.5]);
    expect(result).toMatchObject({ rows: 2, matched: 2 });
  });

  it.each(["matched", "unmatched", "unanswered"])(
    "keeps the previous bake when an unanswered trace persists beside a %s trace",
    async (other) => {
      const trace = vi.fn<NonNullable<BakePredictedDeps["trace"]>>(async (span) => {
        if (span.startFraction !== 0.1 || other === "unanswered") return undefined;
        return other === "matched" ? [edgeAt(1)] : null;
      });
      await expect(
        bakePredicted(
          makeDeps({
            fetchProfiles: fetchStretches,
            trace,
            hasPredictions: async () => true,
          }),
        ),
      ).rejects.toThrow("Incomplete predicted traffic trace pass");
      expect(trace).toHaveBeenCalledTimes(other === "unanswered" ? 6 : 5);
      expect(opsCalls).toEqual([]);
      expect(readdirSync(csvDir)).toEqual([]);
    },
  );

  it("does not grant a retry a new time budget", async () => {
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const trace = vi.fn(async () => {
        clock += 120_001;
        return undefined;
      });
      await expect(
        bakePredicted(makeDeps({ fetchProfiles: async () => [stretch], trace })),
      ).rejects.toThrow("Incomplete predicted traffic trace pass");
      expect(trace).toHaveBeenCalledOnce();
      expect(opsCalls).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("never widens an untraceable stretch to the way or clears the old bake", async () => {
    await expect(
      bakePredicted(
        makeDeps({
          fetchProfiles: async () => [stretch],
          trace: async () => null,
          hasPredictions: async () => true,
        }),
      ),
    ).rejects.toThrow("no rows matched");
    expect(opsCalls).toEqual([]);
  });

  it("uses free flow only on gaps and falls back by hour on overlaps, independent of order", () => {
    const partial = {
      ...profileFor("3001"),
      from_fraction: 0.1,
      to_fraction: 0.2,
      geometry: [
        [6, 50],
        [6.1, 50],
      ] as [number, number][],
      hourly: [null, ...flatHourly(20).slice(1)],
    };
    const local = { profile: partial, from: 0.2, to: 0.7 };
    const wide = { profile: profileFor("3001"), from: 0, to: 1 };
    const alone = combineProfiles([local]);
    expect(alone?.hourly[0]).toBeNull();
    expect(alone?.hourly[1]).toBeCloseTo(1 / (0.5 / 20 + 0.5 / 100));
    const combined = combineProfiles([wide, local]);
    expect(combined).toEqual(combineProfiles([local, wide]));
    expect(combined?.hourly[0]).toBeCloseTo(80);
    expect(combined?.hourly[1]).toBeCloseTo(32);
  });

  it("discards prepared profiles if the serving engine changes", async () => {
    const readGeneration = vi.fn().mockResolvedValueOnce("before").mockResolvedValueOnce("after");
    await expect(
      bakePredicted(
        makeDeps({
          readGeneration,
          fetchProfiles: async () => [
            {
              ...profileFor("3001"),
              from_fraction: 0.1,
              to_fraction: 0.2,
              geometry: [
                [6, 50],
                [6.1, 50],
              ],
            },
          ],
          trace: async () => [edgeAt(1)],
        }),
      ),
    ).rejects.toThrow("Valhalla changed");
    expect(existsSync(csvDir)).toBe(false);
    expect(opsCalls).toEqual([]);
  });

  it("writes one CSV per tile at its tileSuffix path with the forward-matching row only", async () => {
    const result = await bakePredicted(makeDeps());

    // way 3001 has one forward edge (level 0, tile 3198) and one backward
    // edge (level 1, tile 51313). The "f" profile matches the forward edge;
    // the "b" profile matches the backward edge. Each profile produces
    // exactly one row because each way has exactly one matching-direction edge.
    const forwardPath = join(csvDir, "0", "003", "198.csv");
    const backwardPath = join(csvDir, "1", "051", "313.csv");

    const forwardCsv = readFileSync(forwardPath, "utf8");
    const backwardCsv = readFileSync(backwardPath, "utf8");

    const forwardBase64 = expectedBase64(50, 50);
    const backwardBase64 = expectedBase64(20, 50);

    expect(forwardCsv).toBe(`0/3198/5,50,30,${forwardBase64}\n`);
    expect(backwardCsv).toBe(`1/51313/9,50,30,${backwardBase64}\n`);

    expect(result.segments).toBe(2);
    expect(result.rows).toBe(2);
    expect(result.tiles).toBe(2);
  });

  it("excludes a non-matching-direction edge (b edge for an f profile)", async () => {
    const waysToEdges = new Map<number, WayEdge[]>([
      [4002, [{ forward: false, level: 0, tile: 10, index: 0 }]],
    ]);
    const profiles: ProfileSegment[] = [
      { way_id: "4002", dir: "f", free_flow_kph: 60, constrained_kph: 40, hourly: flatHourly(60) },
    ];

    await expect(
      bakePredicted(
        makeDeps({ fetchProfiles: async () => profiles, loadWaysToEdges: async () => waysToEdges }),
      ),
    ).rejects.toThrow("no rows matched");
    expect(opsCalls).toEqual([]);
  });

  it("bakes through the typed watchdog request, naming no container or csv path", async () => {
    opsCalls.length = 0;
    await bakePredicted(makeDeps());
    expect(opsCalls).toContainEqual({
      plan: "apply-predicted-and-rebuild",
      preparedGeneration: "22222222-2222-4222-8222-222222222222",
    });
    const serialized = JSON.stringify(opsCalls);
    for (const forbidden of ["openmapx-valhalla-1", "/custom_files", "predicted-csv"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("defaults the host CSV dir to the valhalla/osm-pbf mount both containers share (not /data/osm)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bake-predicted-data-"));
    const prev = process.env.DATA_DIR;
    const prevCsvDir = process.env.TRAFFIC_PREDICTED_CSV_DIR;
    process.env.DATA_DIR = dataDir;
    delete process.env.TRAFFIC_PREDICTED_CSV_DIR;
    try {
      const deps = makeDeps();
      // Exercise the real default by dropping the explicit csvDir override.
      deps.csvDir = undefined;
      await bakePredicted(deps);

      // Valhalla's /custom_files == host data/valhalla/osm-pbf; data-manager
      // reaches the SAME host dir at /data/valhalla/osm-pbf. Writing to
      // /data/osm (the produce/hardlink dir) would make the bake a no-op.
      const expected = join(
        dataDir,
        "valhalla",
        "osm-pbf",
        "predicted-csv",
        "22222222-2222-4222-8222-222222222222",
        "0",
        "003",
        "198.csv",
      );
      expect(readFileSync(expected, "utf8")).toContain("0/3198/5,50,30,");
    } finally {
      if (prev === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prev;
      if (prevCsvDir === undefined) delete process.env.TRAFFIC_PREDICTED_CSV_DIR;
      else process.env.TRAFFIC_PREDICTED_CSV_DIR = prevCsvDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("refreshes the way-to-edge map BEFORE reading it, then bakes and rebuilds the extract", async () => {
    await bakePredicted(makeDeps());

    // Exactly one refresh, and it must precede the bake. Reading a map written
    // by an earlier, unrelated job is what made a production bake emit 33 of
    // 2,787 rows.
    expect(refreshWaysCalls).toHaveLength(1);
    expect([...(refreshWaysCalls[0] ?? [])].sort()).toEqual([3001]);

    const maintenanceIndex = callOrder.indexOf("ops:apply-predicted-and-rebuild");

    const refreshIndex = callOrder.indexOf("refreshWaysToEdges");
    expect(refreshIndex).toBe(0);
    expect(refreshIndex).toBeLessThan(maintenanceIndex);
    expect(opsOrder.indexOf("filterWaysToEdges")).toBeGreaterThan(maintenanceIndex);
  });

  it("aborts before any docker call when the pre-bake map refresh fails", async () => {
    await expect(
      bakePredicted(
        makeDeps({
          refreshWaysToEdges: async () => {
            throw new Error("valhalla_ways_to_edges exited 1");
          },
        }),
      ),
    ).rejects.toThrow(/valhalla_ways_to_edges exited 1/);

    // Never fall back to the map on disk: proceeding on a stale map is the
    // failure this whole change exists to prevent.
    expect(opsCalls).toHaveLength(0);
  });

  it("propagates a failed atomic maintenance operation", async () => {
    opsBehaviour.fail = true;
    try {
      await expect(bakePredicted(makeDeps())).rejects.toThrow(/did not succeed/);
    } finally {
      opsBehaviour.fail = false;
    }
  });

  it("reports matched and matchRatePct over map-resolvable profiles", async () => {
    // Three profiles: two resolve, one is for a way outside the graph.
    const waysToEdges = new Map<number, WayEdge[]>([
      [1, [edgeAt(10)]],
      [2, [edgeAt(11)]],
    ]);
    const result = await bakePredicted(
      makeDeps({
        fetchProfiles: async () => [profileFor("1"), profileFor("2"), profileFor("999")],
        loadWaysToEdges: async () => waysToEdges,
      }),
    );

    expect(result.segments).toBe(3);
    expect(result.resolvable).toBe(2);
    expect(result.matched).toBe(2);
    // 999 is not in the map, so it is not counted against the rate.
    expect(result.matchRatePct).toBe(100);
  });

  it("skips and counts profiles without a full week of hourly speeds", async () => {
    const waysToEdges = new Map<number, WayEdge[]>([
      [1, [edgeAt(10)]],
      [2, [edgeAt(11)]],
      [3, [edgeAt(12)]],
    ]);
    const warn = vi.fn();
    const result = await bakePredicted(
      makeDeps({
        fetchProfiles: async () => [
          profileFor("1"),
          { ...profileFor("2"), hourly: Array<number>(24).fill(80) },
          { ...profileFor("3"), hourly: Array<number>(169).fill(80) },
        ],
        loadWaysToEdges: async () => waysToEdges,
        logger: { info: () => {}, warn },
      }),
    );

    expect(result).toMatchObject({
      segments: 3,
      malformed: 2,
      resolvable: 1,
      matched: 1,
      rows: 1,
      matchRatePct: 100,
      coverageRatePct: 100,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "bake-predicted: skipped profiles without a full week of hourly speeds",
      { segments: 3, malformed: 2 },
    );
    const csv = readFileSync(join(csvDir, "0/003/196.csv"), "utf8");
    expect(csv).toBe(`0/3196/10,100,90,${expectedBase64(80, 100)}\n`);
  });

  it("fails before refreshing or baking when every profile lacks a full week", async () => {
    await expect(
      bakePredicted(
        makeDeps({
          fetchProfiles: async () => [
            { ...profileFor("1"), hourly: Array<number>(24).fill(80) },
            { ...profileFor("2"), hourly: Array<number>(167).fill(80) },
          ],
        }),
      ),
    ).rejects.toThrow(
      "bake-predicted: all 2 profiles from http://road-conditions-feed.local/segments/profiles.json lack a full week of hourly speeds",
    );
    expect(refreshWaysCalls).toHaveLength(0);
    expect(opsCalls).toHaveLength(0);
  });

  it("warns when the rate falls below fifty percent", async () => {
    // Four resolvable ways; only one has an edge in the profile's direction.
    const waysToEdges = new Map<number, WayEdge[]>([
      [1, [edgeAt(10, true)]],
      [2, [edgeAt(11, false)]],
      [3, [edgeAt(12, false)]],
      [4, [edgeAt(13, false)]],
    ]);
    const warn = vi.fn();
    await bakePredicted(
      makeDeps({
        fetchProfiles: async () => [
          profileFor("1"),
          profileFor("2"),
          profileFor("3"),
          profileFor("4"),
        ],
        loadWaysToEdges: async () => waysToEdges,
        logger: { info: () => {}, warn },
      }),
    );

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ resolvable: 4, matched: 1, matchRatePct: 25 });
  });

  it("does not warn at a healthy rate", async () => {
    const warn = vi.fn();
    await bakePredicted(makeDeps({ logger: { info: () => {}, warn } }));
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns when the map covers too little of the feed, which matchRatePct cannot see", async () => {
    // The shape of the 2026-07-27 incident: a wide feed, a map holding almost
    // none of it, and every way it does hold matching perfectly. matchRatePct
    // reads 100 here, only coverageRatePct moves.
    const profiles = Array.from({ length: 100 }, (_, i) => profileFor(String(i + 1)));
    const waysToEdges = new Map<number, WayEdge[]>([
      [1, [edgeAt(10)]],
      [2, [edgeAt(11)]],
    ]);
    const warn = vi.fn();
    const result = await bakePredicted(
      makeDeps({
        fetchProfiles: async () => profiles,
        loadWaysToEdges: async () => waysToEdges,
        logger: { info: () => {}, warn },
      }),
    );

    expect(result.matchRatePct).toBe(100);
    expect(result.coverageRatePct).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("covers too little");
  });

  it("explicitly withdraws the last prediction after a successful empty snapshot", async () => {
    const result = await bakePredicted(
      makeDeps({
        fetchProfiles: async () => [],
        hasPredictions: async () => true,
      }),
    );
    expect(result).toMatchObject({ rows: 0, tiles: 0, built: true });
    expect(opsCalls).toHaveLength(1);
    expect(readdirSync(csvDir)).toEqual([".empty"]);
  });

  it("does not interpret a failed feed read as a withdrawal", async () => {
    await expect(
      bakePredicted(
        makeDeps({
          fetchProfiles: async () => {
            throw new Error("offline");
          },
          hasPredictions: async () => true,
        }),
      ),
    ).rejects.toThrow();
    expect(opsCalls).toHaveLength(0);
  });

  it("rejects a nonempty snapshot when the refreshed map resolves no ways", async () => {
    await expect(
      bakePredicted(
        makeDeps({
          fetchProfiles: async () => [profileFor("999")],
          loadWaysToEdges: async () => new Map<number, WayEdge[]>(),
          hasPredictions: async () => true,
        }),
      ),
    ).rejects.toThrow("no rows matched");
    expect(refreshWaysCalls).toHaveLength(1);
    expect(opsCalls).toEqual([]);
  });

  it("skips an empty snapshot when the graph has no predictions", async () => {
    const result = await bakePredicted(makeDeps({ fetchProfiles: async () => [] }));
    expect(result).toMatchObject({ rows: 0, tiles: 0, built: false });
    expect(opsCalls).toEqual([]);
  });

  it("yields to the event loop and preserves exact encoded CSV output on large bakes", async () => {
    const count = 600;
    const profiles: ProfileSegment[] = Array.from({ length: count }, (_, idx) => ({
      way_id: String(10_000 + idx),
      dir: idx % 2 === 0 ? "f" : "b",
      free_flow_kph: 50 + (idx % 60),
      constrained_kph: 30 + (idx % 40),
      hourly: Array.from({ length: 168 }, (_, h) =>
        h % 24 === 8 ? null : 20 + ((idx * 7 + h * 3) % 100),
      ),
    }));
    const waysToEdges = new Map<number, WayEdge[]>(
      profiles.map((p, idx) => [
        Number(p.way_id),
        [{ forward: p.dir === "f", level: 0, tile: 3196 + (idx % 3), index: idx }],
      ]),
    );

    let immediateTicks = 0;
    let keepTicking = true;
    const scheduleTick = (): void => {
      if (!keepTicking) return;
      setImmediate(() => {
        immediateTicks++;
        scheduleTick();
      });
    };
    scheduleTick();

    const result = await bakePredicted(
      makeDeps({
        fetchProfiles: async () => profiles,
        getCoveredWayIds: async () => new Set(waysToEdges.keys()),
        loadWaysToEdges: async () => waysToEdges,
      }),
    );
    keepTicking = false;

    expect(result.rows).toBe(count);
    expect(result.tiles).toBe(3);
    // 600 encoded profiles trigger at least two periodic yields inside the loop
    // plus async I/O turns, keeping concurrent handlers responsive.
    expect(immediateTicks).toBeGreaterThanOrEqual(2);

    const tile0Csv = readFileSync(join(csvDir, "0/003/196.csv"), "utf8").trim().split("\n");
    expect(tile0Csv).toHaveLength(200);
    for (const checkIdx of [0, 99, 199]) {
      const profileIdx = checkIdx * 3;
      const p = profiles[profileIdx] as ProfileSegment;
      const expected = encodePredictedSpeeds(expandHourlyToBuckets(p.hourly, p.free_flow_kph));
      expect(tile0Csv[checkIdx]).toBe(
        `0/3196/${profileIdx},${p.free_flow_kph},${p.constrained_kph},${expected}`,
      );
    }
  });

  it("writes exact CSV contents across many tiles and subdirectories concurrently", async () => {
    const tileCount = 120;
    const rowsPerTile = 3;
    const profiles: ProfileSegment[] = [];
    const waysToEdges = new Map<number, WayEdge[]>();
    const expectedByPath = new Map<string, string[]>();

    let nextWay = 20_000;
    for (let t = 0; t < tileCount; t++) {
      const level = t % 3;
      const tile = level === 2 ? t * 137 + 5 : t * 17 + 1;
      const suffix = (await import("../jobs/traffic/bake-predicted.js")).tileSuffix(level, tile);
      const relPath = `${suffix}.csv`;
      const lines: string[] = [];

      for (let r = 0; r < rowsPerTile; r++) {
        const wayId = nextWay++;
        const kph = 30 + ((t + r * 11) % 70);
        const freeFlow = 90 + (r % 20);
        const constrained = 45 + (r % 15);
        const hourly = flatHourly(kph);
        profiles.push({
          way_id: String(wayId),
          dir: "f",
          free_flow_kph: freeFlow,
          constrained_kph: constrained,
          hourly,
        });
        waysToEdges.set(wayId, [{ forward: true, level, tile, index: r }]);
        lines.push(
          `${level}/${tile}/${r},${freeFlow},${constrained},${expectedBase64(kph, freeFlow)}`,
        );
      }
      expectedByPath.set(relPath, lines);
    }

    const result = await bakePredicted(
      makeDeps({
        fetchProfiles: async () => profiles,
        getCoveredWayIds: async () => new Set(waysToEdges.keys()),
        loadWaysToEdges: async () => waysToEdges,
      }),
    );

    expect(result.tiles).toBe(tileCount);
    expect(result.rows).toBe(tileCount * rowsPerTile);

    const collectFiles = (dir: string, prefix = ""): string[] => {
      const found: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) found.push(...collectFiles(join(dir, entry.name), rel));
        else found.push(rel);
      }
      return found;
    };

    const actualFiles = collectFiles(csvDir).sort();
    expect(actualFiles).toEqual([...expectedByPath.keys()].sort());

    for (const [relPath, lines] of expectedByPath) {
      expect(readFileSync(join(csvDir, relPath), "utf8")).toBe(`${lines.join("\n")}\n`);
    }
  });
});
