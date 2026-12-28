/**
 * Promote drives the MOTIS wrappers through their request files and aliases;
 * a simulated wrapper answers each request at once in `serving-<role>.json`.
 */
vi.mock("../../src/jobs/transitous/slot-state.js", async () =>
  (await import("../helpers/owned-transit-unit.js")).simulatedSlotState(
    await vi.importActual("../../src/jobs/transitous/slot-state.js"),
  ),
);
vi.mock("../../src/jobs/transitous/feed-state-writer.js", () => ({
  recordPromotedSource: vi.fn(async () => {}),
  recordPromotedSources: vi.fn(async () => {}),
  removeUnpromotedFeeds: vi.fn(async () => {}),
}));

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DataExecutionContext } from "../../src/jobs/execution/runtime.js";
import { withDataExecutionScope } from "../../src/jobs/execution/worker-scope.js";
import {
  CANDIDATE_PROXY_DIRNAME,
  createCandidateManifest,
} from "../../src/jobs/transitous/candidate.js";
import {
  recordPromotedSource,
  recordPromotedSources,
  removeUnpromotedFeeds,
} from "../../src/jobs/transitous/feed-state-writer.js";
import { IMPORT_MARKER_FILE } from "../../src/jobs/transitous/internal.js";
import { probeHttp } from "../../src/jobs/transitous/motis-probe.js";
import { buildJobContext } from "../../src/jobs/transitous/pipeline.js";
import { run as promoteRun } from "../../src/jobs/transitous/promote.js";
import {
  aliasSlot,
  ensureMotisSlotLayout,
  readMotisSlotState,
} from "../../src/jobs/transitous/slot-state.js";
import { TRANSIT_SOURCE_MANIFEST_FILENAME } from "../../src/jobs/transitous/source-manifest.js";
import type { JobContext } from "../../src/jobs/transitous/types.js";
import { StateStore } from "../../src/state.js";
import { owned, simulatedWrapper as wrapper } from "../helpers/owned-transit-unit.js";

let tmp: string | undefined;
let originalFetch: typeof fetch;
const originalProbeGet = probeHttp.get;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  probeHttp.get = (url) => fetch(url);
  vi.mocked(recordPromotedSource).mockReset();
  vi.mocked(recordPromotedSources).mockReset();
  vi.mocked(removeUnpromotedFeeds).mockReset();
  wrapper.reset();
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  probeHttp.get = originalProbeGet;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
function successfulBody(url: string): unknown {
  if (url.includes("/health")) return { rt: true };
  if (url.includes("/map/initial")) return { lat: 1, lon: 2, zoom: 3, serverConfig: {} };
  if (url.includes("/map/stops")) return [];
  if (url.includes("/stoptimes"))
    return {
      stopTimes: [
        {
          place: { stopId: "a", lat: 1, lon: 2, departure: "2026-05-01T06:00:00Z" },
          nextStops: [{ stopId: "b", lat: 1.1, lon: 2.1 }],
        },
      ],
    };
  return {
    itineraries: [{ legs: [{ mode: "BUS", tripId: "trip" }] }],
    direct: [],
    requestParameters: {},
    debugOutput: {},
  };
}
function healthyMotis(primaryHealth = 200) {
  globalThis.fetch = vi.fn(async (input: unknown) => {
    const url = typeof input === "string" ? input : (input as Request | URL).toString();
    if (url.includes("/health") && url.includes(":8081") && primaryHealth !== 200)
      return new Response("loading", { status: primaryHealth });
    return jsonResponse(successfulBody(url));
  }) as unknown as typeof fetch;
}

/** A candidate in `dir`, as assemble-staging, motis-import and motis-health leave it. */
function writeCandidate(dir: string, options: { marker?: boolean } = {}) {
  mkdirSync(join(dir, "data"), { mode: 0o700, recursive: true });
  writeFileSync(join(dir, "data", "tt.bin"), "tt", { mode: 0o600 });
  if (options.marker !== false) writeFileSync(join(dir, IMPORT_MARKER_FILE), "{}", { mode: 0o600 });
  writeFileSync(
    join(dir, "config.yml"),
    "timetable:\n  datasets:\n    demo:\n      path: demo.gtfs.zip\n",
    { mode: 0o600 },
  );
  writeFileSync(join(dir, "demo.gtfs.zip"), "gtfs", { mode: 0o600 });
  writeFileSync(join(dir, "license.json"), "{}\n", { mode: 0o600 });
  writeFileSync(
    join(dir, TRANSIT_SOURCE_MANIFEST_FILENAME),
    `${JSON.stringify({
      version: 1,
      generatedAt: "2026-05-01T00:00:00.000Z",
      sources: [
        {
          sourceId: "catalog:de:demo",
          region: "de",
          name: "demo",
          format: "gtfs",
          origin: "catalog",
          license: {},
          transformations: ["transitous-cleaning"],
          artifact: {
            relativePath: "demo.gtfs.zip",
            sha256: "0".repeat(64),
            sizeBytes: 4,
            modifiedAt: "2026-05-01T00:00:00.000Z",
          },
        },
      ],
    })}\n`,
    { mode: 0o600 },
  );
  const proxy = join(dir, CANDIDATE_PROXY_DIRNAME);
  mkdirSync(join(proxy, "conf"), { mode: 0o700, recursive: true });
  writeFileSync(join(proxy, "conf", "default.conf"), "server {}\n", { mode: 0o600 });
  writeFileSync(join(proxy, "feed-proxy-vars.json"), "{}\n", { mode: 0o600 });
  const manifest = createCandidateManifest(dir, "test-epoch", "2026-05-01T00:00:00.000Z");
  writeFileSync(
    join(dir, "mobility-capabilities.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      testedAt: "2026-05-01T00:00:00.000Z",
      epoch: manifest.epoch,
      pins: { motis: "2.11.3", transitous: "test" },
      artifacts: manifest.artifacts,
      expectations: manifest.expectations,
      health: { rt: true },
      probes: [],
    })}\n`,
    { mode: 0o600 },
  );
}

function context(): JobContext {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-promote-"));
  return owned(
    buildJobContext({
      dataDir: tmp,
      store: new StateStore(tmp),
      now: () => "2026-05-01T00:00:00.000Z",
    }),
  );
}
function readyContext() {
  const ctx = context();
  writeCandidate(ctx.motisStagingDataDir);
  healthyMotis();
  return ctx;
}

describe("promote stage", () => {
  it("skips when the inactive slot holds no candidate", async () => {
    const ctx = context();
    expect((await promoteRun(ctx)).status).toBe("skipped");
    expect(wrapper.requests).toEqual([]);
  });

  it("skips a slot with junk but no config.yml or MOTIS output", async () => {
    const ctx = context();
    writeFileSync(join(ctx.motisStagingDataDir, "leftover.log"), "junk", { mode: 0o600 });
    expect((await promoteRun(ctx)).status).toBe("skipped");
    expect(wrapper.requests).toEqual([]);
  });

  it("stops staging before the primary serves the candidate, then records the activation", async () => {
    const ctx = readyContext();
    const result = await promoteRun(ctx);
    expect(result.status).toBe("succeeded");
    expect(wrapper.requests).toEqual([
      { role: "staging", slot: null },
      { role: "live", slot: "B" },
    ]);
    expect(aliasSlot(ctx.slotLayout, "live")).toBe("B");
    expect(aliasSlot(ctx.slotLayout, "staging")).toBeNull();
    expect(readMotisSlotState(ctx.dataDir)).toMatchObject({
      activeSlot: "B",
      previousHealthySlot: "A",
      datasetEpoch: "test-epoch",
    });
    expect(recordPromotedSources).toHaveBeenCalledWith([
      expect.objectContaining({ sourceId: "catalog:de:demo" }),
    ]);
    expect(removeUnpromotedFeeds).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ sourceId: "catalog:de:demo" }),
    ]);
  });

  it("keeps a served promotion when the freshness records cannot be written", async () => {
    const ctx = readyContext();
    vi.mocked(recordPromotedSources).mockRejectedValue(new Error("connection refused"));
    vi.mocked(removeUnpromotedFeeds).mockRejectedValue(new Error("connection refused"));
    const publications: unknown[] = [];
    const execution = {
      execution: { deadlineAt: Date.now() + 60_000 },
      signal: ctx.abortSignal,
      assertForward: async () => {},
      record: async () => ({ status: { publication: "not_started" } }),
      checkpoint: async (patch: { publication?: unknown }) => {
        publications.push(patch.publication);
      },
    } as unknown as DataExecutionContext;

    const result = await withDataExecutionScope(execution, () => promoteRun(ctx));

    expect(result).toMatchObject({ status: "succeeded" });
    expect(publications.at(-1)).toBe("committed");
  });

  it("does not touch either MOTIS when staging probes fail", async () => {
    const ctx = context();
    writeCandidate(ctx.motisStagingDataDir);
    globalThis.fetch = vi.fn(
      async () => new Response("no", { status: 500 }),
    ) as unknown as typeof fetch;
    const result = await promoteRun(ctx);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/staging probe "health" failed/);
    expect(wrapper.requests).toEqual([]);
    expect(aliasSlot(ctx.slotLayout, "live")).toBe("A");
  });

  it("refuses to swap while staging cannot be stopped", async () => {
    const ctx = readyContext();
    wrapper.refused.add("staging");
    const result = await promoteRun(ctx);
    expect(result.status).toBe("failed");
    expect(wrapper.requests).toEqual([]);
    expect(aliasSlot(ctx.slotLayout, "live")).toBe("A");
    expect(readMotisSlotState(ctx.dataDir)?.activeSlot).toBe("A");
  });

  it("serves the previous slot again when the candidate fails to start", async () => {
    const ctx = readyContext();
    wrapper.failing.add("live:B");
    const result = await promoteRun(ctx);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/slot B did not start serving.*rollback ok/);
    expect(wrapper.requests).toEqual([
      { role: "staging", slot: null },
      { role: "live", slot: "B" },
      { role: "live", slot: "A" },
    ]);
    expect(aliasSlot(ctx.slotLayout, "live")).toBe("A");
    expect(readMotisSlotState(ctx.dataDir)).toMatchObject({ activeSlot: "A" });
    expect(readMotisSlotState(ctx.dataDir)?.datasetEpoch).toBeUndefined();
    expect(recordPromotedSources).not.toHaveBeenCalled();
    expect(removeUnpromotedFeeds).not.toHaveBeenCalled();
  });

  it("rolls back and says why when the primary finds no journey", async () => {
    const ctx = readyContext();
    const staging = globalThis.fetch;
    globalThis.fetch = vi.fn((input: unknown) =>
      `${input}`.includes(":8081/api/v1/stoptimes")
        ? Promise.resolve(jsonResponse({ stopTimes: [] }))
        : staging(input as string),
    ) as unknown as typeof fetch;
    const result = await promoteRun(ctx);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(
      /probe "departures" failed: found no departures ahead in the timetable.*rollback ok/,
    );
    expect(aliasSlot(ctx.slotLayout, "live")).toBe("A");
  });

  it("rolls back when the primary serves the candidate but does not become healthy", async () => {
    vi.stubEnv("MOTIS_PROMOTE_RESTART_TIMEOUT_MS", "1");
    vi.stubEnv("MOTIS_PROMOTE_RESTART_POLL_INTERVAL_MS", "1");
    try {
      vi.resetModules();
      const { run } = await import("../../src/jobs/transitous/promote.js");
      const probe = await import("../../src/jobs/transitous/motis-probe.js");
      probe.probeHttp.get = (url) => fetch(url);
      const ctx = readyContext();
      healthyMotis(400);
      const result = await run(ctx);
      expect(result.status).toBe("failed");
      expect(result.message).toMatch(/did not become healthy/);
      expect(aliasSlot(ctx.slotLayout, "live")).toBe("A");
      expect(readMotisSlotState(ctx.dataDir)?.activeSlot).toBe("A");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("reports a failed rollback instead of a clean one", async () => {
    const ctx = readyContext();
    wrapper.failing.add("live:B");
    wrapper.failing.add("live:A");
    const result = await promoteRun(ctx);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/rollback MOTIS live failed on slot A/);
    expect((result.artifacts as { rollback: boolean }).rollback).toBe(false);
    expect(readMotisSlotState(ctx.dataDir)?.activeSlot).toBe("A");
  });

  it("rejects a candidate whose epoch duplicates the active dataset", async () => {
    const ctx = readyContext();
    ctx.slotLayout.record.datasetEpoch = "test-epoch";
    const result = await promoteRun(ctx);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/duplicates the active dataset epoch/);
    expect(wrapper.requests).toEqual([]);
  });

  it("rejects a world-writable candidate before any request", async () => {
    const ctx = readyContext();
    chmodSync(ctx.motisStagingDataDir, 0o777);
    expect((await promoteRun(ctx)).status).toBe("failed");
    expect(wrapper.requests).toEqual([]);
  });

  it("promotes through the MOTIS output fallback when the import marker is absent", async () => {
    const ctx = context();
    writeCandidate(ctx.motisStagingDataDir, { marker: false });
    healthyMotis();
    expect((await promoteRun(ctx)).status).toBe("succeeded");
  });

  it("recovers an interrupted swap to the recorded slot when the layout is opened", async () => {
    const ctx = readyContext();
    const { requestMotisSlot } = await import("../../src/jobs/transitous/slot-state.js");
    // Killed after pointing live at the candidate and starting staging, before
    // the activation was recorded.
    requestMotisSlot(ctx.slotLayout, "live", "B", "interrupted");
    requestMotisSlot(ctx.slotLayout, "staging", "A", "interrupted");
    expect(aliasSlot(ctx.slotLayout, "live")).toBe("B");
    const reopened = ensureMotisSlotLayout(ctx.dataDir);
    expect(aliasSlot(reopened, "live")).toBe("A");
    expect(aliasSlot(reopened, "staging")).toBeNull();
  });
});
