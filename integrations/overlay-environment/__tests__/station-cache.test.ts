import {
  createFencedMemoryCache,
  createMockIntegrationContext,
  nth,
} from "@openmapx/integration-framework/testing";
import { afterEach, expect, it, vi } from "vitest";
import { setup } from "../index";

afterEach(() => vi.unstubAllGlobals());

/** Stations are shown with readings of the last hours only. */
const measuredAt = new Date().toISOString();

interface Box {
  _id: string;
  currentLocation: { coordinates: [number, number] };
}

/** An openSenseMap box with one measured temperature sensor. */
const box = (id: string, lng: number, lat: number) => ({
  _id: id,
  name: id,
  currentLocation: { coordinates: [lng, lat] as [number, number] },
  exposure: "outdoor",
  sensors: [
    {
      title: "Temperature",
      unit: "°C",
      sensorType: "t",
      lastMeasurement: { value: "20", createdAt: measuredAt },
    },
  ],
});

/** Upstream that answers openSenseMap with only the boxes inside the requested bbox. */
function honoringUpstream(boxes: Box[], sensorCommunity: unknown[] = []) {
  const fetch = vi.fn(async (url: string) => {
    const u = String(url);
    if (u.includes("opensensemap")) {
      const match = /bbox=([^&]+)/.exec(u);
      if (!match) throw new Error(`openSenseMap URL without bbox: ${u}`);
      const bbox = nth(match, 1).split(",").map(Number);
      const west = nth(bbox, 0);
      const south = nth(bbox, 1);
      const east = nth(bbox, 2);
      const north = nth(bbox, 3);
      const inside = (b: Box) => {
        const [lng, lat] = b.currentLocation.coordinates;
        return lat >= south && lat <= north && lng >= west && lng <= east;
      };
      return Response.json(boxes.filter(inside));
    }
    if (u.includes("data.sensor.community")) return Response.json(sensorCommunity);
    throw new Error(`Unexpected upstream URL: ${u}`);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const openSenseMapCalls = (fetch: ReturnType<typeof vi.fn>) =>
  fetch.mock.calls.filter(([u]) => String(u).includes("opensensemap"));

function stationsRoute() {
  const cache = createFencedMemoryCache();
  const shutdownHandlers: Array<() => Promise<void>> = [];
  const ctx = createMockIntegrationContext({ cache });
  ctx.onShutdown = (fn) => {
    shutdownHandlers.push(fn);
  };
  setup(ctx);
  const route = ctx.registered.routes.find((r) => r.path === "/stations");
  if (!route) throw new Error("Missing /stations route");
  return {
    route,
    cache,
    shutdown: async () => {
      for (const fn of shutdownHandlers) await fn();
    },
  };
}

type Route = ReturnType<typeof stationsRoute>["route"];

async function request(route: Route, query: Record<string, string>) {
  let status: number | undefined;
  let body: unknown;
  const reply = {
    send: (value: unknown) => {
      body = value;
    },
    status: (code: number) => {
      status = code;
      return reply;
    },
  };
  await route.handler({ query: { sensor: "temperature", ...query } } as never, reply as never);
  return { status, body };
}

const ids = (body: unknown) => (body as { id: string }[]).map((s) => s.id);

const wideArea = { south: "50", west: "5", north: "52", east: "7" };

it("serves each viewport sharing a cache key the stations inside its own bbox", async () => {
  const fetch = honoringUpstream([box("P1", 6.415, 50.415), box("P2", 6.445, 50.445)]);
  const { route } = stationsRoute();

  const a = await request(route, { south: "50.41", west: "6.41", north: "50.44", east: "6.44" });
  expect(ids(a.body)).toEqual(["P1"]);

  const b = await request(route, {
    south: "50.43",
    west: "6.43",
    north: "50.449",
    east: "6.449",
  });
  expect(ids(b.body)).toEqual(["P2"]);

  const calls = openSenseMapCalls(fetch);
  expect(calls).toHaveLength(1);
  expect(String(calls[0]?.[0])).toContain("bbox=6.4,50.4,6.5,50.5");
});

it("does not serve readings that an earlier version stored unchecked", async () => {
  const fetch = honoringUpstream([box("checked", 6, 51)]);
  const { route, cache } = stationsRoute();
  await cache.set("env:contributors-v2:temperature:outdoor:50.0,5.0,52.0,7.0", [
    { id: "unchecked", lat: 51, lng: 6, value: -143, unit: "°C" },
  ]);
  const { body } = await request(route, wideArea);
  expect(ids(body)).toEqual(["checked"]);
  expect(openSenseMapCalls(fetch)).toHaveLength(1);
});

it("does not cache a failed upstream read, so the next request retries and returns data", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("down", { status: 503 })),
  );
  const { route, cache } = stationsRoute();

  const failed = await request(route, wideArea);
  expect(failed.status).toBe(502);
  expect(cache.values.size).toBe(0);

  const fetch = honoringUpstream([box("station", 6, 51)]);
  const retried = await request(route, wideArea);
  expect(retried.status).not.toBe(502);
  expect(ids(retried.body)).toEqual(["station"]);
  expect(openSenseMapCalls(fetch)).toHaveLength(1);
});

it("asks Sensor.Community while openSenseMap is still answering", async () => {
  const boxes = Promise.withResolvers<Response>();
  const fetch = vi.fn((url: string) =>
    url.includes("opensensemap") ? boxes.promise : Promise.resolve(Response.json([])),
  );
  vi.stubGlobal("fetch", fetch);
  const { route } = stationsRoute();

  const pending = request(route, wideArea);
  await vi.waitFor(() =>
    expect(fetch.mock.calls.some(([url]) => url.includes("sensor.community"))).toBe(true),
  );
  boxes.resolve(Response.json([box("station", 6, 51)]));

  expect(ids((await pending).body)).toEqual(["station"]);
});

it("serves a partial read without caching it", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      String(url).includes("opensensemap")
        ? new Response("down", { status: 503 })
        : Response.json([
            {
              id: 1,
              timestamp: "2026-01-01 00:00:00",
              location: { id: 7, latitude: "51", longitude: "6", indoor: 0 },
              sensor: { id: 1, sensor_type: { name: "BME280" } },
              sensordatavalues: [{ value_type: "temperature", value: "20" }],
            },
          ]),
    ),
  );
  const { route, cache } = stationsRoute();

  const partial = await request(route, wideArea);
  expect(ids(partial.body)).toEqual(["sc-7"]);
  expect(cache.values.size).toBe(0);
});

it("still caches a complete successful read", async () => {
  const fetch = honoringUpstream([box("station", 6, 51)]);
  const { route, cache } = stationsRoute();

  const first = await request(route, wideArea);
  const second = await request(route, wideArea);
  expect(second.body).toEqual(first.body);
  expect(openSenseMapCalls(fetch)).toHaveLength(1);
  expect(cache.values.size).toBe(1);
  expect([...cache.ttls.values()]).toEqual([600]);
});

it("coalesces concurrent cold requests sharing a snapped cell and filters each caller bbox independently", async () => {
  const gate = Promise.withResolvers<void>();
  let osmCalls = 0;
  let scCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("opensensemap")) {
        osmCalls++;
        await gate.promise;
        return Response.json([box("P1", 6.415, 50.415), box("P2", 6.445, 50.445)]);
      }
      scCalls++;
      await gate.promise;
      return Response.json([]);
    }),
  );
  const { route, cache } = stationsRoute();

  const reqA = request(route, { south: "50.41", west: "6.41", north: "50.44", east: "6.44" });
  const reqB = request(route, { south: "50.43", west: "6.43", north: "50.449", east: "6.449" });
  const reqC = request(route, { south: "50.41", west: "6.41", north: "50.449", east: "6.449" });

  await vi.waitFor(() => expect(osmCalls).toBe(1));
  gate.resolve();
  const [resA, resB, resC] = await Promise.all([reqA, reqB, reqC]);

  expect(osmCalls).toBe(1);
  expect(scCalls).toBe(2); // temperature queries BME280 + DHT22 once
  expect(ids(resA.body)).toEqual(["P1"]);
  expect(ids(resB.body)).toEqual(["P2"]);
  expect(ids(resC.body)).toEqual(["P1", "P2"]);
  // Callers receive independent filtered arrays, never a shared mutable reference.
  expect(resA.body).not.toBe(resC.body);
  expect(cache.values.size).toBe(1);
});

it("coalesces concurrent partial reads without caching them, so a subsequent request retries", async () => {
  const gate = Promise.withResolvers<void>();
  let osmCalls = 0;
  let scCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("opensensemap")) {
        osmCalls++;
        await gate.promise;
        return new Response("down", { status: 503 });
      }
      scCalls++;
      await gate.promise;
      return Response.json([
        {
          id: 1,
          timestamp: "2026-01-01 00:00:00",
          location: { id: 7, latitude: "51", longitude: "6", indoor: 0 },
          sensor: { id: 1, sensor_type: { name: "BME280" } },
          sensordatavalues: [{ value_type: "temperature", value: "20" }],
        },
      ]);
    }),
  );
  const { route, cache } = stationsRoute();

  const p1 = request(route, wideArea);
  const p2 = request(route, wideArea);
  await vi.waitFor(() => expect(osmCalls).toBe(1));
  gate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);

  expect(osmCalls).toBe(1);
  expect(scCalls).toBe(2);
  expect(ids(r1.body)).toEqual(["sc-7"]);
  expect(ids(r2.body)).toEqual(["sc-7"]);
  expect(cache.values.size).toBe(0);

  // Subsequent request must retry instead of reusing an old in-flight promise.
  const r3 = await request(route, wideArea);
  expect(osmCalls).toBe(2);
  expect(ids(r3.body)).toEqual(["sc-7"]);
  expect(cache.values.size).toBe(0);
});

it("clears in-flight coalescing state on shutdown", async () => {
  const firstGate = Promise.withResolvers<void>();
  let osmCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("opensensemap")) {
        osmCalls++;
        if (osmCalls === 1) {
          await firstGate.promise;
          return Response.json([box("first", 6, 51)]);
        }
        return Response.json([box("after-shutdown", 6, 51)]);
      }
      return Response.json([]);
    }),
  );
  const { route, shutdown } = stationsRoute();

  const inflightReq = request(route, wideArea);
  await vi.waitFor(() => expect(osmCalls).toBe(1));

  await shutdown();

  // After shutdown, a new request must not coalesce onto the retired generation's promise.
  const secondRes = await request(route, wideArea);
  expect(osmCalls).toBe(2);
  expect(ids(secondRes.body)).toEqual(["after-shutdown"]);

  firstGate.resolve();
  const firstRes = await inflightReq;
  expect(ids(firstRes.body)).toEqual(["first"]);
});

it("coalesces concurrent all-failed requests to 502 without caching and allows retry", async () => {
  const gate = Promise.withResolvers<void>();
  let osmCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("opensensemap")) osmCalls++;
      await gate.promise;
      return new Response("down", { status: 503 });
    }),
  );
  const { route, cache } = stationsRoute();

  const p1 = request(route, wideArea);
  const p2 = request(route, wideArea);
  await vi.waitFor(() => expect(osmCalls).toBe(1));
  gate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);

  expect(osmCalls).toBe(1);
  expect(r1.status).toBe(502);
  expect(r2.status).toBe(502);
  expect(cache.values.size).toBe(0);

  const fetch = honoringUpstream([box("recovered", 6, 51)]);
  const r3 = await request(route, wideArea);
  expect(r3.status).not.toBe(502);
  expect(ids(r3.body)).toEqual(["recovered"]);
  expect(openSenseMapCalls(fetch)).toHaveLength(1);
});
