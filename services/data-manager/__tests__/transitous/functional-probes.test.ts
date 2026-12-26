import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MotisCandidateManifest } from "../../src/jobs/transitous/candidate.js";
import { runFunctionalProbes } from "../../src/jobs/transitous/functional-probes.js";
import { probeHttp } from "../../src/jobs/transitous/motis-probe.js";

const originalFetch = globalThis.fetch;
const originalProbeGet = probeHttp.get;
// Route the probe HTTP layer back through the mocked global fetch (production
// uses node:http to dodge an undici parser bug on large MOTIS responses).
beforeEach(() => {
  probeHttp.get = (url) => fetch(url);
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  probeHttp.get = originalProbeGet;
});

function manifest(expectsGbfs = true): MotisCandidateManifest {
  const artifact = { path: "x", sha256: "a".repeat(64), sizeBytes: 1 };
  return {
    schemaVersion: 1,
    epoch: "epoch-1",
    createdAt: "2026-01-01T00:00:00Z",
    expectations: {
      timetableDatasets: 1,
      realtimeFeeds: 0,
      gbfsFeeds: expectsGbfs ? 1 : 0,
      expectsGbfs,
      tilesEnabled: false,
      elevationEnabled: false,
      routedTransfersEnabled: false,
      gbfsProxyUrl: expectsGbfs ? "http://motis-feed-proxy" : null,
      feedProxyUrls: [],
    },
    canary: {
      bbox: { minLat: 1, minLng: 2, maxLat: 3, maxLng: 4 },
      plan: { fromLat: 1, fromLng: 2, toLat: 3, toLng: 4 },
      expectedRentalProviderIds: expectsGbfs ? ["provider-1"] : [],
    },
    artifacts: {
      config: artifact,
      license: artifact,
      proxyConfig: artifact,
      proxyVars: artifact,
      datasets: [artifact],
      sourceManifest: artifact,
    },
  };
}

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

function validBody(url: string): unknown {
  if (url.includes("/health")) return { rt: true, gbfs: true };
  if (url.includes("/map/initial")) return { lat: 1, lon: 2, zoom: 3, serverConfig: {} };
  if (url.includes("/map/stops")) return [];
  if (url.includes("/rentals")) {
    return {
      providerGroups: [
        { id: "group-1", name: "Group", providers: ["provider-1"], formFactors: ["BICYCLE"] },
      ],
      providers: [
        {
          id: "provider-1",
          name: "Provider",
          groupId: "group-1",
          bbox: [1, 2, 3, 4],
          formFactors: ["BICYCLE"],
          vehicleTypes: [
            {
              id: "bike",
              formFactor: "BICYCLE",
              propulsionType: "HUMAN",
              returnConstraint: "STATION",
              returnConstraintGuessed: false,
            },
          ],
          defaultRestrictions: {
            vehicleTypeIdxs: [],
            rideStartAllowed: true,
            rideEndAllowed: true,
            rideThroughAllowed: true,
          },
          globalGeofencingRules: [],
        },
      ],
      stations: [],
      vehicles: [],
      zones: [],
    };
  }
  return { itineraries: [{}], direct: [], requestParameters: {}, debugOutput: {} };
}

describe("typed MOTIS functional probes", () => {
  it("observes server limits and verifies intermodal one-to-many without gating promotion", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET" });
      if (url.includes("/map/initial")) {
        return response({
          lat: 1,
          lon: 2,
          zoom: 3,
          serverConfig: {
            motisVersion: "2.11.3",
            hasStreetRouting: true,
            maxOneToManySize: 128,
            maxOneToAllTravelTimeLimit: 90,
            maxPrePostTransitTimeLimit: 900,
            maxDirectTimeLimit: 1800,
          },
        });
      }
      if (url.includes("one-to-many-intermodal")) {
        return response({ street_durations: [{}], transit_durations: [[]] });
      }
      return response(validBody(url));
    }) as typeof fetch;
    const report = await runFunctionalProbes("http://motis", manifest(), Date.now() + 10_000);
    expect(report.ok).toBe(true);
    expect(report.reachability).toMatchObject({
      motisVersion: "2.11.3",
      hasStreetRouting: true,
      maxOneToManySize: 128,
      oneToManyIntermodalVerified: true,
    });
    expect(calls).toContainEqual({
      url: "http://motis/api/experimental/one-to-many-intermodal",
      method: "POST",
    });
  });

  it("disables only exact reachability when the experimental canary fails", async () => {
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/map/initial")) {
        return response({
          lat: 1,
          lon: 2,
          zoom: 3,
          serverConfig: { hasStreetRouting: true, maxOneToManySize: 128 },
        });
      }
      if (url.includes("one-to-many-intermodal")) {
        return new Response("unavailable", { status: 500 });
      }
      return response(validBody(url));
    }) as typeof fetch;
    const report = await runFunctionalProbes("http://motis", manifest(), Date.now() + 10_000);
    expect(report.ok).toBe(true);
    expect(report.reachability.oneToManyIntermodalVerified).toBe(false);
    expect(report.outcomes.at(-1)).toMatchObject({ name: "one-to-many-intermodal", ok: false });
  });

  it("accepts station-only or temporarily empty inventory when provider enumeration is valid", async () => {
    globalThis.fetch = vi.fn(async (input: unknown) =>
      response(validBody(String(input))),
    ) as typeof fetch;
    const report = await runFunctionalProbes("http://motis", manifest(), Date.now() + 10_000);
    expect(report.ok).toBe(true);
    expect(report.rentals).toMatchObject({
      providerIds: ["provider-1"],
      providerGroupIds: ["group-1"],
      formFactors: ["BICYCLE"],
      returnConstraints: ["STATION"],
    });
  });

  it("fails closed when configured GBFS reports unhealthy", async () => {
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      return response(url.includes("/health") ? { gbfs: false } : validBody(url));
    }) as typeof fetch;
    const report = await runFunctionalProbes("http://motis", manifest(), Date.now() + 10_000);
    expect(report.ok).toBe(false);
    expect(report.failure).toMatchObject({ name: "health" });
    expect(report.failure?.evidence).toContain("health.gbfs");
  });

  it("fails on empty provider enumeration instead of treating zero inventory as coverage", async () => {
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      return response(
        url.includes("/rentals")
          ? { providerGroups: [], providers: [], stations: [], vehicles: [], zones: [] }
          : validBody(url),
      );
    }) as typeof fetch;
    const report = await runFunctionalProbes("http://motis", manifest(), Date.now() + 10_000, {
      sleep: async () => {},
      rentalsWarmupMs: 30,
      rentalsPollIntervalMs: 10,
    });
    expect(report.ok).toBe(false);
    expect(report.failure).toMatchObject({ name: "rentals" });
  });

  it("retries the rentals probe through GBFS warm-up until inventory appears", async () => {
    // MOTIS reports healthy before its first GBFS poll lands, so a freshly
    // (re)started instance enumerates zero rentals for a few seconds. The probe
    // must tolerate that warm-up window rather than fail the whole promote.
    let rentalCalls = 0;
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/rentals")) {
        rentalCalls++;
        if (rentalCalls <= 2) {
          return response({
            providerGroups: [],
            providers: [],
            stations: [],
            vehicles: [],
            zones: [],
          });
        }
      }
      return response(validBody(url));
    }) as typeof fetch;
    const report = await runFunctionalProbes("http://motis", manifest(), Date.now() + 10_000, {
      sleep: async () => {},
      rentalsWarmupMs: 100,
      rentalsPollIntervalMs: 10,
    });
    expect(report.ok).toBe(true);
    expect(rentalCalls).toBeGreaterThanOrEqual(3);
    expect(report.rentals?.providerIds).toEqual(["provider-1"]);
  });

  it("does not call rentals when the exact candidate has no GBFS configuration", async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: unknown) => {
      calls.push(String(input));
      return response(validBody(String(input)));
    }) as typeof fetch;
    const report = await runFunctionalProbes("http://motis", manifest(false), Date.now() + 10_000);
    expect(report.ok).toBe(true);
    expect(calls.some((url) => url.includes("/rentals"))).toBe(false);
  });

  describe("without coordinates from the operator", () => {
    const stop = (stopId: string, lat: number, lon: number) => ({ name: stopId, stopId, lat, lon });
    const departure = (id: string, ...nextStops: unknown[]) => ({
      place: { ...stop(id, -36.87, 174.777), departure: "2026-01-01T05:14:00Z" },
      nextStops,
    });
    const beach = stop("nz_beach", -36.848, 174.833);
    /** What MOTIS answers for a circle: departures, or a refusal of too many. */
    type Departures = (radiusMeters: number) => unknown[] | "refused" | "unavailable";
    const ride = { itineraries: [{ legs: [{ mode: "BUS", tripId: "trip" }] }], direct: [] };

    function setup(departures: Departures, plan: (from: string) => unknown = () => ride) {
      const candidate = manifest();
      candidate.canary = { expectedRentalProviderIds: ["provider-1"] };
      const calls: URL[] = [];
      globalThis.fetch = vi.fn(async (input: unknown) => {
        const url = new URL(String(input));
        calls.push(url);
        if (url.pathname.endsWith("/map/initial"))
          return response({ lat: -39.1, lon: 174.8, zoom: 6, serverConfig: {} });
        if (url.pathname.endsWith("/stoptimes")) {
          const stopTimes = departures(Number(url.searchParams.get("radius")));
          if (stopTimes === "refused") return new Response("too many", { status: 422 });
          if (stopTimes === "unavailable") return new Response("later", { status: 503 });
          return response({ stopTimes });
        }
        if (url.pathname.endsWith("/plan"))
          return response(plan(url.searchParams.get("fromPlace") ?? ""));
        return response(validBody(String(url)));
      }) as typeof fetch;
      return {
        run: () => runFunctionalProbes("http://motis", candidate, Date.now() + 10_000),
        query: (path: string) =>
          calls.filter((url) => url.pathname.endsWith(path)).map((url) => url.searchParams),
      };
    }
    const noRide = { itineraries: [{ legs: [{ mode: "WALK" }] }], direct: [{}] };

    it("plans a ride from the timetable to the farthest stop it may leave at", async () => {
      const ring = departure(
        "nz_hill",
        stop("nz_park", -36.857, 174.765),
        beach,
        { ...stop("nz_depot", -36.7, 174.9), dropoffType: "NOT_ALLOWED" },
        stop("nz_school", -36.869, 174.776),
      );
      const { run, query } = setup((radius) => (radius >= 256_000 ? [ring] : []));
      expect((await run()).ok).toBe(true);
      expect(query("/stoptimes").map((params) => params.get("radius"))).toEqual([
        "1000",
        "4000",
        "16000",
        "64000",
        "256000",
      ]);
      expect(Object.fromEntries(query("/plan")[0] ?? [])).toEqual({
        fromPlace: "nz_hill",
        toPlace: "nz_beach",
        time: "2026-01-01T05:14:00Z",
        maxDirectTime: "0",
        realtimeMode: "OFF",
      });
      expect(query("/map/stops")[0]?.get("max")).toMatch(/^-36\.86,174\.78/);
      expect(Object.fromEntries(query("/rentals")[0] ?? [])).toMatchObject({
        min: "-90,-180",
        max: "90,180",
        withVehicles: "false",
      });
    });

    it("narrows a circle with more departures than the server returns", async () => {
      const { run, query } = setup((radius) =>
        radius >= 64_000 ? "refused" : radius > 30_000 ? [departure("nz_hill", beach)] : [],
      );
      expect((await run()).ok).toBe(true);
      expect(query("/stoptimes").map((params) => params.get("radius"))).toEqual([
        "1000",
        "4000",
        "16000",
        "64000",
        "40000",
      ]);
    });

    it("tries the next departures, up to five, when one cannot be planned", async () => {
      const ferry = departure("nz_ferry", stop("nz_island", -44, 183));
      const bus = departure("nz_bus", beach);
      const closed = departure("nz_closed", beach);
      Object.assign(closed.place, { pickupType: "NOT_ALLOWED" });
      const { run, query } = setup(
        () => [departure("nz_last"), closed, ferry, bus],
        (from) => (from === "nz_bus" ? ride : noRide),
      );
      expect((await run()).ok).toBe(true);
      expect(query("/plan").map((params) => params.get("fromPlace"))).toEqual([
        "nz_ferry",
        "nz_bus",
        "nz_bus",
        "nz_bus",
      ]);

      const hopeless = setup(
        () => Array.from({ length: 8 }, () => ferry),
        () => noRide,
      );
      expect(await hopeless.run()).toMatchObject({
        ok: false,
        failure: {
          name: "plan",
          evidence: "plan response contains no journey by public transport",
        },
      });
      expect(hopeless.query("/plan")).toHaveLength(5);
    });

    it("fails when the timetable has no departures ahead", async () => {
      expect(await setup(() => []).run()).toMatchObject({
        ok: false,
        failure: { name: "departures", evidence: "found no departures ahead in the timetable" },
      });
    });

    it("fails with the server's answer when it never lists departures", async () => {
      const { run, query } = setup(() => "refused");
      expect(await run()).toMatchObject({
        ok: false,
        failure: { name: "departures", evidence: "HTTP 422" },
      });
      expect(query("/stoptimes")).toHaveLength(16);
    });

    it("does not take a server error for a circle that is too wide", async () => {
      const { run, query } = setup((radius) => (radius > 1_000 ? "unavailable" : []));
      expect(await run()).toMatchObject({
        ok: false,
        failure: { name: "departures", evidence: "HTTP 503" },
      });
      expect(query("/stoptimes")).toHaveLength(2);
    });
  });
});
