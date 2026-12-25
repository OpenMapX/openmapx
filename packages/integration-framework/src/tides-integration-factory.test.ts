import type { Place, TidesPayload } from "@openmapx/core";
import { getPlaceResolver } from "@openmapx/place-ids";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { setup as canada } from "../../../integrations/knowledge-tides-canada/index";
import { setup as ioc } from "../../../integrations/knowledge-tides-ioc/index";
import { setup as norway } from "../../../integrations/knowledge-tides-norway/index";
import { setup as pegel } from "../../../integrations/knowledge-tides-pegelonline/index";
import {
  createFencedMemoryCache,
  createMockIntegrationContext,
  createRecordingReply,
  fakeHttpClient,
  httpStatus,
} from "./testing";
import { createTidesIntegration, tidePredictionWindow } from "./tides-integration-factory";

/**
 * The adapters share one stubbed global fetch. Station catalogs come through
 * the host client, so its JSON and text requests answer from that same stub.
 */
const textFromStubbedFetch = fakeHttpClient(async (request) => {
  const response = await fetch(request.url);
  if (request.method === "get") {
    if (!response.ok) return httpStatus(response.status);
    return response.json();
  }
  if (request.method !== "getText") throw new Error(`unexpected ${request.method} request`);
  return { status: response.status, headers: {}, body: await response.text() };
});

function host() {
  const ctx = createMockIntegrationContext({ http: textFromStubbedFetch });
  const values = new Map<string, unknown>();
  // Deliberately return references: consumers must not mutate retained cache objects.
  ctx.cache.get = async <T>(key: string) => (values.get(key) as T) ?? null;
  ctx.cache.set = async (key, value) => {
    values.set(key, structuredClone(value));
  };
  let terms = "Acquired terms";
  Object.defineProperty(ctx, "attributionIndex", {
    value: {
      getById: (sourceId: string) => ({ sourceId, name: terms, attributionText: terms }),
    } as typeof ctx.attributionIndex,
  });
  const request = async (query: Record<string, string>) => {
    const { reply, result } = createRecordingReply();
    const route = ctx.registered.routes.find((r) => r.path === "/tides");
    if (!route) throw new Error("missing tides route");
    await route.handler(
      { params: {}, headers: {}, body: null, query, clientKey: "test-client" },
      reply,
    );
    return result;
  };
  const read = async (query: Record<string, string>) => (await request(query)).body as TidesPayload;
  return {
    ctx,
    values,
    request,
    read,
    terms: (value: string) => {
      terms = value;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([
  { contributors: undefined },
  { contributors: [] },
  { contributors: [{ sourceId: "native", name: "Native terms" }] },
])("does not replace native tide capture %j", async ({ contributors }) => {
  const { ctx, read } = host();
  createTidesIntegration(ctx, {
    scheme: "test-receipts",
    sourceId: "wrapper",
    loadStations: async () => [{ lat: 54, lng: 10 }],
    findStationById: (stations) => stations[0],
    createPlace: () => null,
    buildTidesResponse: async () => ({
      station: { id: "s", name: "S", lat: 54, lng: 10, distanceKm: 0 },
      events: [],
      curve: [],
      datum: "MLLW",
      units: "english",
      heightSource: "prediction",
      contributors,
    }),
    maxStationDistanceKm: 10,
    nearestCacheTtl: 60,
    cacheControlMaxAge: 60,
    unavailableMessage: "empty",
  });
  expect((await read({ station: "s" })).contributors).toEqual(contributors);
  expect((await read({ lat: "54", lng: "10" })).contributors).toEqual(contributors);
});

const cases = [
  {
    name: "Norway",
    setup: norway,
    id: "s",
    sourceId: "kartverket-sehavniva",
    datum: "chart_datum",
    heightSource: "prediction",
    catalog: '<location name="Station" code="s" latitude="54" longitude="10" type="PERM"/>',
    data: '<waterlevel value="100" time="2026-10-15T12:00:00Z" flag="pre"/><waterlevel value="100" time="2026-10-15T12:00:00Z" flag="high"/>',
  },
  {
    name: "Canada",
    setup: canada,
    id: "s",
    sourceId: "dfo-iwls",
    datum: "chart_datum",
    heightSource: "prediction",
    catalog: [
      {
        id: "s",
        code: "s",
        officialName: "Station",
        latitude: 54,
        longitude: 10,
        operating: true,
        timeSeries: [{ code: "wlp" }, { code: "wlp-hilo" }, { code: "wlo" }],
      },
    ],
    data: [
      { eventDate: "2026-10-15T12:00:00Z", value: 1 },
      { eventDate: "2026-10-15T12:30:00Z", value: 1.1 },
    ],
  },
  {
    name: "IOC",
    setup: ioc,
    id: "s",
    sourceId: "ioc-sealevel",
    datum: "sensor_reference",
    heightSource: "observation",
    catalog: [{ Code: "s", Location: "Station", Lat: 54, Lon: 10, status: 1 }],
    data: [
      { slevel: 1, stime: "2026-10-15 12:00:00", sensor: "rad" },
      { slevel: 1.1, stime: "2026-10-15 12:30:00", sensor: "rad" },
    ],
  },
  {
    name: "Pegelonline",
    setup: pegel,
    id: "s",
    sourceId: "wsv-pegelonline",
    datum: "gauge_zero",
    heightSource: "observation",
    catalog: [
      {
        uuid: "s",
        shortname: "Station",
        latitude: 54,
        longitude: 10,
        water: { shortname: "OSTSEE" },
      },
    ],
    data: [{ timestamp: "2026-10-15T12:00:00Z", value: 100 }],
  },
];

describe.each(cases)("$name acquisition", (adapter) => {
  it("names the reference its heights are measured from and gives exact times", async () => {
    const h = host();
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = String(input);
      const isCatalog =
        url.includes("stationlist") || url.includes("/stations?") || url.includes("/stations.json");
      const value = isCatalog ? adapter.catalog : adapter.data;
      return new Response(typeof value === "string" ? value : JSON.stringify(value), {
        status: 200,
      });
    });
    adapter.setup(h.ctx);
    const direct = await h.read({ station: adapter.id });
    const nearest = await h.read({ lat: "54", lng: "10" });
    for (const payload of [direct, nearest]) {
      expect(payload.datum).toBe(adapter.datum);
      expect(payload.heightSource).toBe(adapter.heightSource);
      for (const event of payload.events) expect(event.time).toMatch(/(Z|[+-]\d{2}:\d{2})$/);
    }
  });

  it("gives each caller its own distance to a station fetched once", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-15T12:00:00Z"));
    const h = host();
    let dataFetches = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = String(input);
      const isCatalog =
        url.includes("stationlist") || url.includes("/stations?") || url.includes("/stations.json");
      if (!isCatalog) dataFetches += 1;
      const value = isCatalog ? adapter.catalog : adapter.data;
      return new Response(typeof value === "string" ? value : JSON.stringify(value), {
        status: 200,
      });
    });
    adapter.setup(h.ctx);
    const fetchesPerAcquisition = async () => {
      const before = dataFetches;
      await h.read({ station: adapter.id });
      return dataFetches - before;
    };

    const perAcquisition = await fetchesPerAcquisition();
    const near = await h.read({ lat: "54.01", lng: "10" });
    const far = await h.read({ lat: "54.05", lng: "10" });
    const direct = await h.read({ station: adapter.id });

    expect(perAcquisition).toBeGreaterThan(0);
    expect(dataFetches).toBe(perAcquisition);
    expect(near.station.distanceKm).toBe(1.11);
    expect(far.station.distanceKm).toBe(5.56);
    expect(direct.station.distanceKm).toBe(0);
    for (const [key, value] of h.values) {
      if (key.startsWith("tides:")) {
        expect((value as TidesPayload).station).not.toHaveProperty("distanceKm");
      }
    }
  });

  it("rebuilds coordinate lookups cached before heights named their source", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-15T12:00:00Z"));
    const h = host();
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = String(input);
      const isCatalog =
        url.includes("stationlist") || url.includes("/stations?") || url.includes("/stations.json");
      const value = isCatalog ? adapter.catalog : adapter.data;
      return new Response(typeof value === "string" ? value : JSON.stringify(value), {
        status: 200,
      });
    });
    for (const generation of ["datum-v1", "sea-level-sensor-v1"]) {
      h.values.set(`nearest:${generation}:54,10:2026-10-15`, { datum: adapter.datum });
    }
    adapter.setup(h.ctx);

    const nearest = await h.read({ lat: "54", lng: "10" });

    expect(nearest.heightSource).toBe(adapter.heightSource);
  });

  it("retains old inner-cache capture for direct station and a fresh coordinate key", async () => {
    const h = host();
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = String(input);
      const isCatalog =
        url.includes("stationlist") || url.includes("/stations?") || url.includes("/stations.json");
      if (!isCatalog) h.terms("Changed during acquisition");
      const value = isCatalog ? adapter.catalog : adapter.data;
      return new Response(typeof value === "string" ? value : JSON.stringify(value), {
        status: 200,
      });
    });
    adapter.setup(h.ctx);
    const first = await h.read({ station: adapter.id });
    h.terms("New terms");
    const direct = await h.read({ station: adapter.id });
    const nearest = await h.read({ lat: "54.0001", lng: "10" });
    expect(first.fieldContributors?.events).toEqual([
      { sourceId: adapter.sourceId, name: "Acquired terms", attributionText: "Acquired terms" },
    ]);
    expect(first.contributors?.map((receipt) => receipt.name)).toEqual(
      adapter.name === "Canada"
        ? ["Acquired terms", "Changed during acquisition"]
        : ["Acquired terms"],
    );
    expect(direct.contributors).toEqual(first.contributors);
    expect(nearest.contributors).toEqual(first.contributors);
    // Refresh the prediction generation while retaining the older catalog.
    for (const key of h.values.keys()) if (key.startsWith("tides:")) h.values.delete(key);
    h.terms("Replacement predictions");
    const replaced = await h.read({ station: adapter.id });
    expect(replaced.fieldContributors?.station?.[0]?.name).toBe("Acquired terms");
    expect(replaced.fieldContributors?.events?.[0]?.name).toBe("Replacement predictions");
    const schemes: Record<string, string> = {
      Norway: "kartverket",
      Canada: "ca-iwls",
      IOC: "ioc",
      Pegelonline: "pegel",
    };
    const scheme = schemes[adapter.name];
    assert.isDefined(scheme);
    const resolver = getPlaceResolver<Place>(scheme);
    assert.exists(resolver);
    const resolved = await resolver(adapter.id, {});
    expect(resolved?.contributors?.map((receipt) => receipt.name)).toEqual(["Acquired terms"]);
  });
});

const isCatalogUrl = (url: string) =>
  url.includes("stationlist") || url.includes("/stations?") || url.includes("/stations.json");
const answer = (value: unknown) =>
  new Response(typeof value === "string" ? value : JSON.stringify(value), { status: 200 });
const remembered = (values: Map<string, unknown>) =>
  [...values.keys()].filter((key) => key.startsWith("nearest:") || key.startsWith("tides:"));

describe.each(cases)("$name outage", (adapter) => {
  it.each(["catalog", "data"])("reports a failed %s and recovers with it", async (failing) => {
    const h = host();
    let down = true;
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const catalog = isCatalogUrl(String(input));
      if (down && catalog === (failing === "catalog")) return new Response("", { status: 503 });
      return answer(catalog ? adapter.catalog : adapter.data);
    });
    adapter.setup(h.ctx);

    expect((await h.request({ lat: "54", lng: "10" })).status).toBe(502);
    expect((await h.request({ station: adapter.id })).status).toBe(502);
    expect(remembered(h.values)).toEqual([]);

    down = false;
    expect((await h.request({ lat: "54", lng: "10" })).status).toBe(200);
    expect(remembered(h.values)).toHaveLength(2);
  });

  it("does not keep a station list without stations", async () => {
    const h = host();
    let catalog: unknown = typeof adapter.catalog === "string" ? "<error>busy</error>" : [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) =>
      answer(isCatalogUrl(String(input)) ? catalog : adapter.data),
    );
    adapter.setup(h.ctx);
    expect((await h.request({ lat: "54", lng: "10" })).status).toBe(502);
    expect(h.values.size).toBe(0);

    catalog = adapter.catalog;
    expect((await h.request({ lat: "54", lng: "10" })).status).toBe(200);
  });
});

describe.each([
  { adapter: cases[0], curveMarker: "datatype=PRE" },
  { adapter: cases[1], curveMarker: "time-series-code=wlp&" },
])("$adapter.name with a failed curve", ({ adapter, curveMarker }) => {
  it("serves the events but asks for the curve again", async () => {
    assert.isDefined(adapter);
    const h = host();
    let down = true;
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = String(input);
      if (down && url.includes(curveMarker)) return new Response("", { status: 503 });
      return answer(isCatalogUrl(url) ? adapter.catalog : adapter.data);
    });
    adapter.setup(h.ctx);

    const partial = await h.request({ lat: "54", lng: "10" });
    expect((partial.body as TidesPayload).events.length).toBeGreaterThan(0);
    expect((partial.body as TidesPayload).curve).toEqual([]);
    expect(partial.headers["cache-control"]).toBe("no-store");
    expect(remembered(h.values)).toEqual([]);

    down = false;
    const complete = await h.request({ lat: "54", lng: "10" });
    expect((complete.body as TidesPayload).curve.length).toBeGreaterThan(0);
    expect(complete.headers["cache-control"]).toMatch(/max-age/);
    expect(remembered(h.values)).toHaveLength(2);
  });
});

it("remembers that a station publishes nothing", async () => {
  const h = host();
  createTidesIntegration(h.ctx, {
    scheme: "test-silent",
    sourceId: "wrapper",
    loadStations: async () => [{ lat: 54, lng: 10 }],
    findStationById: (stations) => stations[0],
    createPlace: () => null,
    buildTidesResponse: async () => null,
    maxStationDistanceKm: 10,
    nearestCacheTtl: 60,
    cacheControlMaxAge: 60,
    unavailableMessage: "empty",
  });
  expect((await h.request({ lat: "54", lng: "10" })).status).toBe(204);
  expect((await h.request({ lat: "10", lng: "10" })).status).toBe(204);
  expect(remembered(h.values)).toHaveLength(2);
});

it("passes over a nearer station whose own reach ends before the place", async () => {
  const h = host();
  const stations = [
    { id: "river", lat: 54.1, lng: 10, reachKm: 10 },
    { id: "sea", lat: 54.2, lng: 10 },
  ];
  createTidesIntegration(h.ctx, {
    scheme: "test-reach",
    sourceId: "wrapper",
    loadStations: async () => stations,
    findStationById: (all, id) => all.find((station) => station.id === id),
    createPlace: () => null,
    buildTidesResponse: async (_ctx, station) => ({
      station: { ...station, name: station.id },
      events: [],
      curve: [],
      datum: "gauge_zero",
      units: "english",
      heightSource: "observation",
    }),
    maxStationDistanceKm: 25,
    nearestCacheTtl: 60,
    cacheControlMaxAge: 60,
    unavailableMessage: "empty",
  });

  // 11 km south of the river gauge, 22 km south of the one by the sea.
  expect((await h.read({ lat: "54", lng: "10" })).station.id).toBe("sea");
  expect((await h.read({ lat: "54.05", lng: "10" })).station.id).toBe("river");
});

it("rebuilds IOC levels cached before sea-level sensor selection, in metres", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
  const h = host();
  // Abashiri: the station list names the JMA originator's feet, but the data
  // endpoint serves metres on a 0.01 ft grid (467 * 0.003048 m).
  const catalog = [
    { Code: "abas", Location: "Abashiri", Lat: 54, Lon: 10, status: 1, sensor: "rad", units: "F" },
  ];
  const data = [
    { slevel: 0, stime: "2026-10-31 11:58:00", sensor: "bat" },
    { slevel: 0, stime: "2026-10-31 11:59:00", sensor: "bat" },
    { slevel: 1.4234, stime: "2026-10-31 11:58:00", sensor: "rad" },
    { slevel: 1.4112, stime: "2026-10-31 11:59:00", sensor: "rad" },
  ];
  vi.stubGlobal("fetch", async (input: string | URL | Request) =>
    Response.json(String(input).includes("stationlist") ? catalog : data),
  );
  h.values.set("nearest:datum-v1:54,10:2026-10-31", { currentLevel: { valueFt: 0 } });
  h.values.set("tides:datum-v1:abas:2026-10-31T12", { currentLevel: { valueFt: 0 } });
  ioc(h.ctx);

  const nearest = await h.read({ lat: "54", lng: "10" });
  const direct = await h.read({ station: "abas" });

  for (const payload of [nearest, direct]) {
    expect(payload.currentLevel?.valueFt).toBe(4.63);
    expect(payload.curve.map((point) => point.valueFt)).toEqual([4.67, 4.63]);
  }
});

it("refreshes Canadian current-level ownership without relabelling predictions or mutating caches", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-15T12:00:00Z"));
  const h = host();
  const adapter = cases[1];
  assert.isDefined(adapter);
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input);
    return new Response(
      JSON.stringify(url.includes("/stations?") ? adapter.catalog : adapter.data),
      { status: 200 },
    );
  });
  canada(h.ctx);
  await h.read({ lat: "54", lng: "10" });
  const predictionCaches = () =>
    [...h.values.entries()].filter(
      ([key]) => key.startsWith("tides:") || key.startsWith("nearest:"),
    );
  const retained = structuredClone(predictionCaches());
  for (const key of h.values.keys()) if (key.startsWith("obs:")) h.values.delete(key);
  h.terms("Fresh observation terms");
  const refreshed = await h.read({ lat: "54", lng: "10" });
  expect(refreshed.fieldContributors?.events?.[0]?.name).toBe("Acquired terms");
  expect(refreshed.fieldContributors?.currentLevel?.[0]?.name).toBe("Fresh observation terms");
  expect(refreshed.contributors?.map((receipt) => receipt.name)).toEqual([
    "Acquired terms",
    "Fresh observation terms",
  ]);
  expect(predictionCaches()).toEqual(retained);
});

it.each([
  ["Pacific/Kiritimati", 14],
  ["America/Chicago", -6],
  ["Pacific/Pago_Pago", -11],
])(
  "predicts today and tomorrow in %s all through the UTC day and six hours on",
  (_zone, offsetHours) => {
    vi.useFakeTimers();
    const hours = (count: number) => count * 3_600_000;
    for (const [time, age] of [
      ["00:00:00", 0],
      ["23:59:59", 0],
      ["23:59:59", 6],
    ] as const) {
      const asked = Date.parse(`2026-10-15T${time}Z`);
      vi.setSystemTime(asked);
      const now = asked + hours(age);
      const today = new Date(now + hours(offsetHours)).setUTCHours(0, 0, 0, 0) - hours(offsetHours);

      const events = tidePredictionWindow("events");
      expect(events.from.getTime()).toBeLessThanOrEqual(today);
      expect(events.to.getTime()).toBeGreaterThanOrEqual(today + hours(48));

      const curve = tidePredictionWindow("curve");
      expect(curve.from.getTime()).toBeLessThanOrEqual(now - hours(12));
      expect(curve.to.getTime()).toBeGreaterThanOrEqual(now + hours(12));
    }
  },
);

it("does not refill a cache cleared while the station response is in flight", async () => {
  const ctx = createMockIntegrationContext();
  const cache = createFencedMemoryCache();
  Object.defineProperty(ctx, "cache", { value: cache });
  let finishFetch!: () => void;
  let fetching!: () => void;
  const started = new Promise<void>((resolve) => {
    fetching = resolve;
  });
  createTidesIntegration(ctx, {
    scheme: "test-clear",
    sourceId: "wrapper",
    loadStations: async () => [{ lat: 54, lng: 10 }],
    findStationById: (stations) => stations[0],
    createPlace: () => null,
    buildTidesResponse: async () => {
      fetching();
      await new Promise<void>((resolve) => {
        finishFetch = resolve;
      });
      return {
        station: { id: "s", name: "S", lat: 54, lng: 10 },
        events: [],
        curve: [],
        datum: "MLLW",
        units: "english",
        heightSource: "prediction",
      };
    },
    maxStationDistanceKm: 10,
    nearestCacheTtl: 60,
    cacheControlMaxAge: 60,
    unavailableMessage: "empty",
  });
  const route = ctx.registered.routes.find((r) => r.path === "/tides");
  const reply = { header: () => reply, status: () => reply, send: () => reply, type: () => reply };
  const request = route?.handler(
    {
      params: {},
      headers: {},
      body: null,
      query: { lat: "54", lng: "10" },
      clientKey: "test-client",
    },
    reply,
  );

  await started;
  cache.clear();
  finishFetch();
  await request;

  expect(cache.values.size).toBe(0);
});
