import type { CacheClient, RouteHandler } from "@openmapx/integration-framework";
import {
  createFencedMemoryCache,
  createMockIntegrationContext,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestApp } from "../../apps/api/src/test/app";
import { marineFixture } from "./__fixtures__/models";
import {
  buildCurrent,
  douglasFromWaveHeight,
  type MarineHourlyPoint,
  normalizeMarineModels,
  setup,
} from "./index.js";
import manifest from "./manifest.json";

// Open-Meteo Marine returns parallel hourly arrays (wave/swell/current + a
// modeled MSL sea level). These tests pin the array-zip mapper, the Douglas Sea
// Scale classification from significant wave height, the "closest hour to now"
// current picker, and the route's inland-detection (error sentinel / all-null
// wave series → 204).

describe("douglasFromWaveHeight", () => {
  const cases: Array<[number, string]> = [
    [0, "calm-glassy"],
    [0.05, "calm-rippled"],
    [0.3, "smooth"],
    [1.0, "slight"],
    [2.0, "moderate"],
    [3.5, "rough"],
    [5.0, "very-rough"],
    [7.5, "high"],
    [12, "very-high"],
    [20, "phenomenal"],
  ];

  it.each(cases)("classifies %p m as %s", (height, expected) => {
    expect(douglasFromWaveHeight(height)).toBe(expected);
  });
});

describe("normalizeMarineModels", () => {
  it("uses only the intended model for each column including complementary nulls", () => {
    const data = marineFixture();
    data.hourly.wave_height_meteofrance_wave = [1.2, null];
    data.hourly.wave_height_meteofrance_currents = [9, 9];
    const hourly = normalizeMarineModels(data);
    expect(hourly).toHaveLength(2);
    expect(hourly[0]).toEqual({
      time: "2026-06-14T00:00:00.000Z",
      waveHeightM: 1.2,
      waveDirectionDeg: 210,
      wavePeriodS: 6.5,
      windWaveHeightM: 0.8,
      windWaveDirectionDeg: 200,
      windWavePeriodS: 4.0,
      swellHeightM: 0.9,
      swellDirectionDeg: 220,
      swellPeriodS: 9.0,
      currentVelocityMs: 0.3,
      currentDirectionDeg: 180,
      seaLevelHeightM: 0.12,
    });
    // null wave_height on the 2nd hour becomes undefined.
    expect(hourly[1]?.waveHeightM).toBeUndefined();
    expect(hourly[1]?.seaLevelHeightM).toBe(-0.05);
  });

  it("converts a reported km/h velocity, never converting a value already in m/s", () => {
    const data = marineFixture();
    data.hourly_units.ocean_current_velocity_meteofrance_currents = "km/h";
    data.hourly.ocean_current_velocity_meteofrance_currents = [3.6];
    const hourly = normalizeMarineModels(data);
    expect(hourly[0]?.currentVelocityMs).toBe(1);
    expect(hourly[1]?.currentVelocityMs).toBeUndefined();
  });
  it("rejects a non-GMT clock, a missing model, bad units, bad dates and nonfinite fields", () => {
    const cases: ((r: ReturnType<typeof marineFixture>) => void)[] = [
      (r) => {
        r.utc_offset_seconds = -14400;
      },
      (r) => {
        delete r.hourly.ocean_current_velocity_meteofrance_currents;
      },
      (r) => {
        r.hourly_units.wave_height_meteofrance_wave = "ft";
      },
      (r) => {
        r.hourly_units.ocean_current_velocity_meteofrance_currents = "kn";
      },
      (r) => {
        r.hourly.time[0] = "2026-02-31T00:00";
      },
      (r) => {
        r.hourly.wave_height_meteofrance_wave = [Number.POSITIVE_INFINITY];
      },
    ];
    for (const mutate of cases) {
      const data = marineFixture();
      mutate(data);
      expect(() => normalizeMarineModels(data)).toThrow();
    }
    expect(() => normalizeMarineModels({})).toThrow();
  });
});

describe("buildCurrent", () => {
  it("returns null for an empty series", () => {
    expect(buildCurrent([])).toBeNull();
    expect(buildCurrent([{ time: "2026-06-14T00:00:00Z", currentVelocityMs: 0.2 }])).toBeNull();
  });

  it("picks the hour closest to now and tags the Douglas sea state", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-14T01:20:00Z"));
    const hourly: MarineHourlyPoint[] = [
      { time: "2026-06-14T00:00:00Z", waveHeightM: 0.4 },
      { time: "2026-06-14T01:00:00Z", waveHeightM: 1.4 },
      { time: "2026-06-14T02:00:00Z", waveHeightM: 3.2 },
    ];

    const current = buildCurrent(hourly);

    expect(current).toMatchObject({
      time: "2026-06-14T01:00:00Z",
      waveHeightM: 1.4,
      seaState: "moderate",
    });
    vi.useRealTimers();
  });
});

interface FakeReply {
  send: (p: unknown) => FakeReply;
  status: (n: number) => FakeReply;
  header: (k: string, v: string) => FakeReply;
  type: (c: string) => FakeReply;
  headers: Record<string, string>;
  payload: unknown;
  statusCode: number;
}

function makeReply(): FakeReply {
  const reply: FakeReply = {
    headers: {},
    payload: undefined,
    statusCode: 200,
    send(p) {
      reply.payload = p;
      return reply;
    },
    status(n) {
      reply.statusCode = n;
      return reply;
    },
    header(k, v) {
      reply.headers[k] = v;
      return reply;
    },
    type() {
      return reply;
    },
  };
  return reply;
}

function mockOk(data: unknown) {
  return Response.json(data);
}

function getHandler(cache?: CacheClient): RouteHandler {
  const ctx = createMockIntegrationContext(cache ? { cache } : {});
  ctx.manifest.dataSources = structuredClone(
    manifest.dataSources,
  ) as typeof ctx.manifest.dataSources;
  setup(ctx);
  const route = ctx.registered.routes.find((r) => r.path === "/marine");
  if (!route) throw new Error("/marine route was not registered");
  return route.handler;
}

async function invoke(query: Record<string, string>, cache?: CacheClient): Promise<FakeReply> {
  const reply = makeReply();
  await getHandler(cache)(routeRequest({ query }), reply);
  return reply;
}

let mockFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const service = { sourceId: "open-meteo-marine" };
const waves = { sourceId: "open-meteo-marine-mfwam" };
const currents = { sourceId: "open-meteo-marine-smoc" };
describe("GET /marine route", () => {
  it("serializes the revision and the full union for old clients with the original location and reading fields", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(marineFixture()));
    const handler = getHandler();
    const app = await buildTestApp(async (server: Awaited<ReturnType<typeof buildTestApp>>) => {
      server.get("/marine", async (request, reply) =>
        handler(routeRequest({ query: request.query as Record<string, string> }), reply),
      );
    });
    try {
      const result = await app.inject({
        method: "GET",
        url: "/marine?lat=48&lng=-4&marineRevision=mfwam-smoc-ms-v1",
      });
      expect(result.statusCode).toBe(200);
      expect(result.headers["cache-control"]).toBe("public, max-age=1800");
      expect(result.json()).toMatchObject({
        source: "open-meteo-marine",
        marineRevision: "mfwam-smoc-ms-v1",
        current: {
          waveHeightM: expect.any(Number),
          seaState: "slight",
          currentVelocityMs: expect.any(Number),
        },
        location: { lat: 48, lng: -4 },
        fieldContributors: { "current.wave": [service, waves] },
        contributors: expect.arrayContaining([
          expect.objectContaining(service),
          expect.objectContaining(waves),
          expect.objectContaining(currents),
        ]),
      });
      const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
      expect(Object.fromEntries(url.searchParams)).toEqual({
        latitude: "48.00",
        longitude: "-4.00",
        forecast_days: "3",
        timezone: "GMT",
        models: "meteofrance_wave,meteofrance_currents",
        wind_speed_unit: "ms",
        hourly:
          "wave_height,wave_direction,wave_period,wind_wave_height,wind_wave_direction,wind_wave_period,swell_wave_height,swell_wave_direction,swell_wave_period,ocean_current_velocity,ocean_current_direction,sea_level_height_msl",
      });
    } finally {
      await app.close();
    }
  });
  it.each([true, false])(
    "pairs the nearest real wave only with that hour, including sea-level-only secondary input (%s)",
    async (hasOtherCurrent) => {
      const data = marineFixture();
      data.hourly.wave_height_meteofrance_wave = [1.2, null];
      data.hourly.ocean_current_velocity_meteofrance_currents = [
        null,
        hasOtherCurrent ? 0.3 : null,
      ];
      data.hourly.ocean_current_direction_meteofrance_currents = [null, null];
      mockFetch.mockResolvedValueOnce(mockOk(data));
      const reply = await invoke({ lat: "54", lng: "8" });
      const body = JSON.parse(JSON.stringify(reply.payload));
      expect(body.current).toMatchObject({
        time: "2026-06-14T00:00:00.000Z",
        waveHeightM: 1.2,
        seaState: "slight",
      });
      expect(body.current.currentVelocityMs).toBeUndefined();
      expect(body.fieldContributors["current.current"]).toBeUndefined();
      expect(Boolean(body.fieldContributors["hourly.current"])).toBe(hasOtherCurrent);
      expect(body.fieldContributors["hourly.seaLevel"]).toMatchObject([service, currents]);
      expect(body.contributors).toContainEqual(expect.objectContaining(currents));
    },
  );
  it("returns the mapped current + hourly payload for a coastal point", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(marineFixture()));
    const reply = await invoke({ lat: "54.0", lng: "8.0" });

    expect(reply.statusCode).toBe(200);
    const payload = reply.payload as {
      location: { lat: number; lng: number };
      source: string;
      current: { seaState: string };
      hourly: unknown[];
    };
    expect(payload.location).toEqual({ lat: 54.0, lng: 8.0 });
    expect(payload.source).toBe("open-meteo-marine");
    expect(payload.current.seaState).toBe("slight");
    expect(payload.hourly).toHaveLength(2);
    expect(reply.payload).toMatchObject({
      marineRevision: "mfwam-smoc-ms-v1",
      fieldContributors: {
        "current.wave": [service, waves],
        "current.swell": [service, waves],
        "current.seaState": [
          { ...service, modified: true },
          { ...waves, modified: true },
        ],
        "current.current": [service, currents],
        "hourly.wave": [service, waves],
        "hourly.current": [service, currents],
        "hourly.seaLevel": [service, currents],
      },
    });
  });

  it("reports the step at the current instant for a coastal point outside UTC", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-31T14:08:00Z"));
    const time = Array.from({ length: 72 }, (_, i) => {
      const step = new Date(Date.UTC(2026, 9, 31, i));
      return step.toISOString().slice(0, 16);
    });
    const data = marineFixture(time);
    data.hourly.wave_height_meteofrance_wave = time.map((_, i) => i / 100);
    mockFetch.mockResolvedValueOnce(mockOk(data));
    try {
      const reply = await invoke({ lat: "40.5", lng: "-73.9" });

      const requested = new URL(String(mockFetch.mock.calls[0]?.[0]));
      expect(requested.searchParams.get("timezone")).toBe("GMT");
      const payload = reply.payload as {
        current: { time: string; waveHeightM: number };
        hourly: Array<{ time: string }>;
      };
      expect(payload.current).toMatchObject({
        time: "2026-10-31T14:00:00.000Z",
        waveHeightM: 0.14,
      });
      expect(payload.hourly[0]?.time).toBe("2026-10-31T00:00:00.000Z");
      expect(payload.hourly).toHaveLength(48);
    } finally {
      vi.useRealTimers();
    }
  });

  it("400s on out-of-range coordinates without calling upstream", async () => {
    const reply = await invoke({ lat: "200", lng: "8.0" });

    expect(reply.statusCode).toBe(400);
    expect(reply.payload).toEqual({ error: "Out-of-range coordinates" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("204s when Open-Meteo flags the point as inland (error sentinel)", async () => {
    mockFetch.mockResolvedValueOnce(mockOk({ error: true, reason: "no marine data" }));

    const reply = await invoke({ lat: "50.78", lng: "6.08" });

    expect(reply.statusCode).toBe(204);
    expect(reply.payload).toBeNull();
  });

  it("204s when the wave series is entirely null (silent inland grid cell)", async () => {
    const data = marineFixture();
    data.hourly.wave_height_meteofrance_wave = [null, null];
    mockFetch.mockResolvedValueOnce(mockOk(data));
    const reply = await invoke({ lat: "50.78", lng: "6.08" });

    expect(reply.statusCode).toBe(204);
    expect(reply.payload).toBeNull();
  });
});

describe("GET /marine caching", () => {
  const coastal = marineFixture();
  const inland = marineFixture();
  inland.hourly.wave_height_meteofrance_wave = [null, null];
  it("keeps a response fetched across an admin cache clear out of the cache", async () => {
    const cache = createFencedMemoryCache();
    let release!: () => void;
    let fetching!: () => void;
    const started = new Promise<void>((resolve) => {
      fetching = resolve;
    });
    mockFetch.mockImplementationOnce(async () => {
      fetching();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return mockOk(coastal);
    });

    const request = invoke({ lat: "54.0", lng: "8.0" }, cache);
    await started;
    cache.clear();
    release();
    const reply = await request;

    expect(reply.statusCode).toBe(200);
    expect(cache.values.size).toBe(0);
  });

  it("stores answers and inland results with their own TTLs", async () => {
    const cache = createFencedMemoryCache();
    mockFetch.mockResolvedValueOnce(mockOk(coastal));
    mockFetch.mockResolvedValueOnce(mockOk(inland));

    await invoke({ lat: "54.0", lng: "8.0" }, cache);
    await invoke({ lat: "50.78", lng: "6.08" }, cache);

    expect(Object.fromEntries(cache.ttls)).toEqual({
      "marine:utc-v3:54.00,8.00": 30 * 60,
      "marine:utc-v3:50.78,6.08": 60 * 60,
    });
    expect(cache.values.get("marine:utc-v3:50.78,6.08")).toEqual({ notFound: true });
  });

  it("does not cache a failed upstream call and serves the recovered answer next", async () => {
    const cache = createFencedMemoryCache();
    mockFetch.mockResolvedValueOnce(new Response("upstream down", { status: 503 }));
    mockFetch.mockResolvedValueOnce(mockOk(coastal));

    const failed = await invoke({ lat: "54.0", lng: "8.0" }, cache);

    expect(failed.statusCode).toBe(204);
    expect(cache.values.size).toBe(0);

    const recovered = await invoke({ lat: "54.0", lng: "8.0" }, cache);

    expect(recovered.statusCode).toBe(200);
    expect(recovered.payload).toHaveProperty("current");
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(cache.ttls.get("marine:utc-v3:54.00,8.00")).toBe(30 * 60);
  });

  it("does not cache a network error", async () => {
    const cache = createFencedMemoryCache();
    mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));

    const reply = await invoke({ lat: "54.0", lng: "8.0" }, cache);

    expect(reply.statusCode).toBe(204);
    expect(cache.values.size).toBe(0);
  });

  it.each([
    Response.json({ error: true, reason: "Invalid models" }, { status: 400 }),
    Response.json({ error: true }),
    Response.json({ hourly: { time: ["2026-10-31T00:00"], wave_height: [1] } }),
  ])(
    "keeps unsupported requests and unavailable model schemas out of the negative cache",
    async (response) => {
      const cache = createFencedMemoryCache();
      mockFetch.mockResolvedValueOnce(response);
      const reply = await invoke({ lat: "50.78", lng: "6.08" }, cache);
      expect(reply.statusCode).toBe(204);
      expect(reply.headers["Cache-Control"]).toBe("no-store");
      expect(cache.values.size).toBe(0);
    },
  );
  it("does not commit an answer after the shared acquisition is cancelled", async () => {
    const controller = new AbortController();
    const cache = createFencedMemoryCache();
    cache.withCache = async (_key, _ttl, load) => load(controller.signal);
    mockFetch.mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve(mockOk(coastal));
    });
    await expect(invoke({ lat: "54", lng: "8" }, cache)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(cache.values.size).toBe(0);
  });
});
