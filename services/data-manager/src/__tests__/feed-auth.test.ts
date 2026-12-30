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
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The cron module reaches drizzle at import time (module-level pool) and the
// ops agent from a few handlers. Neither is involved in these reads.
vi.mock("../db/index.js", () => ({ db: {}, sql: {} }));

import { setupCron } from "../cron.js";
import { bakePredicted } from "../jobs/traffic/bake-predicted.js";
import { fetchCoveredWayIds } from "../jobs/traffic/covered-ways.js";

const TOKEN = "op-token";
const HEADER_ONLY_CSV =
  "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n";

type Seen = { url: string; authorization: string | undefined };

let ROAD_CONDITIONS_FEED_URL = "";
let seen: Seen[] = [];
/** A real provider answering every road-conditions feed path, recording what reached it. */
const provider = createServer((request, response) => {
  const url = request.url ?? "";
  seen.push({
    url: `${ROAD_CONDITIONS_FEED_URL}${url}`,
    authorization: request.headers.authorization,
  });
  if (url.split("?")[0]?.endsWith("/segments/speed.csv")) response.end(HEADER_ONLY_CSV);
  else if (url.endsWith("/segments/speed-ways.csv")) response.end("way_id");
  else if (url.split("?")[0]?.endsWith("/segments/profiles.json")) response.end("[]");
  else response.end(JSON.stringify({ schema_version: 2, complete: true, conditions: [] }));
});

function recordProbeRequests(): Seen[] {
  seen = [];
  return seen;
}

describe("road-conditions feed token", () => {
  let scratch: string;

  beforeAll(async () => {
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const address = provider.address() as AddressInfo;
    ROAD_CONDITIONS_FEED_URL = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
  });

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "feed-auth-"));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function cron(token: string | undefined) {
    return setupCron({
      dataDir: scratch,
      countries: [],
      store: {} as never,
      singleFlight: {} as never,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      syncCronExpression: "disabled",
      feedProxyReloadCronExpression: "disabled",
      stalenessCheckCronExpression: "disabled",
      trafficExtractCronExpression: "disabled",
      trafficLiveCronExpression: "disabled",
      trafficPredictedCronExpression: "disabled",
      roadConditionsFeedUrl: ROAD_CONDITIONS_FEED_URL,
      roadConditionsFeedToken: token,
      roadConditionsMode: "shadow",
      readTrafficGraphState: async () => ({
        generation: "fixture-engine-epoch",
        engineBootId: "e2630bd0-5a85-4c93-9b7d-cf174bd0dd45",
      }),
      fetchTrafficPolicy: async () => ({
        revision: "p1",
        validUntil: new Date(Date.now() + 150_000).toISOString(),
        disallowedSourceIds: [],
      }),
      trafficTarPath: join(scratch, "traffic.tar"),
      trafficLiveStatePath: join(scratch, "live-state.json"),
      loadWaysToEdges: async () => new Map(),
      writeLiveTraffic: async () => ({
        written: 0,
        matched: 0,
        total: 0,
        outOfBounds: 0,
        closedEdges: 0,
        cappedEdges: 0,
        overridesUnresolved: 0,
        appliedObservationIds: [],
      }),
      spanEdgeCachePath: join(scratch, "span-edges-cache.json"),
    });
  }

  it("the live-traffic fetch sends the operator token", async () => {
    const seen = recordProbeRequests();
    const handles = cron(TOKEN);
    try {
      await handles.trafficLive.run();
    } finally {
      handles.stop();
    }
    expect(seen.map((s) => s.url).sort()).toEqual([
      `${ROAD_CONDITIONS_FEED_URL}/segments/conditions.json?scheduled=1`,
      `${ROAD_CONDITIONS_FEED_URL}/segments/speed.csv?coverage=1`,
    ]);
    expect(seen.every((s) => s.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("the live-traffic fetch sends no Authorization header without a token", async () => {
    const seen = recordProbeRequests();
    const handles = cron(undefined);
    try {
      await handles.trafficLive.run();
    } finally {
      handles.stop();
    }
    expect(seen).toHaveLength(2);
    expect(seen.every((s) => s.authorization === undefined)).toBe(true);
  });

  it("the covered-way read sends the operator token to all four feeds", async () => {
    const seen = recordProbeRequests();
    await fetchCoveredWayIds(ROAD_CONDITIONS_FEED_URL, TOKEN, () => {});
    expect(seen.map((s) => s.url.slice(ROAD_CONDITIONS_FEED_URL.length)).sort()).toEqual([
      "/segments/conditions.json",
      "/segments/profiles.json",
      "/segments/speed-ways.csv",
      "/segments/speed.csv",
    ]);
    expect(seen.every((s) => s.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("the predicted-profile fetch sends the operator token", async () => {
    const seen = recordProbeRequests();
    // Every later step is stubbed: an empty profile feed bakes nothing and
    // stops before the tiles and the operations agent.
    const result = await bakePredicted({
      roadConditionsFeedUrl: ROAD_CONDITIONS_FEED_URL,
      roadConditionsFeedToken: TOKEN,
      csvDir: scratch,
      preparedGeneration: "22222222-2222-4222-8222-222222222222",
      readGeneration: async () => "epoch",
      hasPredictions: async () => false,
      getCoveredWayIds: async () => new Set(),
      loadWaysToEdges: async () => new Map(),
      refreshWaysToEdges: async () => ({ wayCount: 0, edgeCount: 0 }),
    });
    expect(result).toMatchObject({ segments: 0, rows: 0, tiles: 0, built: false });
    expect(seen).toEqual([
      {
        url: `${ROAD_CONDITIONS_FEED_URL}/segments/profiles.json?coverage=1`,
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
  });
});
