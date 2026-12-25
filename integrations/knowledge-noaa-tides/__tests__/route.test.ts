import type { Place, TidesPayload } from "@openmapx/core";
import {
  createMockIntegrationContext,
  createPassthroughCache,
  createRecordingReply,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { getPlaceResolver } from "@openmapx/place-ids";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { station, fetchTideCurve, loadStations } = vi.hoisted(() => {
  const station = {
    id: "8518750",
    name: "The Battery",
    lat: 40.7006,
    lng: -74.0142,
    types: ["tide-predictions"],
  };
  return { station, fetchTideCurve: vi.fn(), loadStations: vi.fn() };
});

vi.mock("@openmapx/noaa-coops-data", async (importActual) => ({
  ...(await importActual<typeof import("@openmapx/noaa-coops-data")>()),
  fetchHighLowPredictions: async () => [{ time: "2026-10-31T04:12Z", type: "H", valueFt: 4.9 }],
  fetchTideCurve,
  fetchLatestWaterLevel: async () => null,
  fetchLatestMet: async () => null,
  loadStations,
}));

import { setup } from "../index";

beforeEach(() => {
  loadStations.mockReset().mockResolvedValue({ stations: [station], unavailable: [] });
  fetchTideCurve.mockReset().mockResolvedValue([{ time: "2026-10-31T04:00Z", valueFt: 4.8 }]);
});

afterEach(() => {
  vi.useRealTimers();
});

async function requestTides(query: Record<string, string>, values = new Map<string, unknown>()) {
  const cache = createPassthroughCache();
  cache.get = async <T>(key: string) => (values.get(key) as T) ?? null;
  cache.set = async (key, value) => {
    values.set(key, value);
  };
  const ctx = createMockIntegrationContext({ cache });
  setup(ctx);
  const route = ctx.registered.routes.find((r) => r.path === "/tides");
  if (!route) throw new Error("missing tides route");
  const { reply, result } = createRecordingReply();
  await route.handler(routeRequest({ body: null, query }), reply);
  return result;
}

async function readTides(query: Record<string, string>, values?: Map<string, unknown>) {
  return (await requestTides(query, values)).body as TidesPayload;
}

describe("NOAA tides route", () => {
  it("rebuilds coordinate lookups cached with the station's wall-clock times", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
    const values = new Map<string, unknown>([
      [
        "tides:height-source-v1:40.7006,-74.0142:2026-10-31",
        { station, events: [{ time: "2026-10-31 00:12", type: "H", valueFt: 4.9 }] },
      ],
    ]);

    const payload = await readTides({ lat: "40.7006", lng: "-74.0142" }, values);

    expect(payload.events[0]?.time).toBe("2026-10-31T04:12Z");
  });

  it("labels heights with the MLLW datum it requests", async () => {
    const payload = await readTides({ station: station.id });
    expect(payload.datum).toBe("MLLW");
    expect(payload.heightSource).toBe("prediction");
  });

  const here = { lat: "40.7006", lng: "-74.0142" };
  const coordinateEntries = (values: Map<string, unknown>) =>
    [...values.keys()].filter((key) => key.startsWith("tides:"));

  it("reports an outage instead of remembering that no station is near", async () => {
    loadStations.mockResolvedValue({ stations: [], unavailable: ["tide-predictions"] });
    const values = new Map<string, unknown>();

    expect((await requestTides(here, values)).status).toBe(502);
    expect(coordinateEntries(values)).toEqual([]);

    loadStations.mockResolvedValue({ stations: [], unavailable: ["water-level"] });
    expect((await requestTides(here, values)).status).toBe(204);
    expect(coordinateEntries(values)).toHaveLength(1);
  });

  it("answers 404 for a station only when every list was searched", async () => {
    loadStations.mockResolvedValue({ stations: [station], unavailable: ["water-level"] });
    expect((await requestTides({ station: "unknown" })).status).toBe(502);

    loadStations.mockResolvedValue({ stations: [station], unavailable: [] });
    expect((await requestTides({ station: "unknown" })).status).toBe(404);
  });

  it("serves the events without a curve that failed, but asks again next time", async () => {
    const values = new Map<string, unknown>();
    fetchTideCurve.mockResolvedValue(null);
    const first = await requestTides(here, values);
    expect((first.body as TidesPayload).events).toHaveLength(1);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(coordinateEntries(values)).toEqual([]);

    fetchTideCurve.mockResolvedValue([]);
    await requestTides(here, values);
    expect(coordinateEntries(values)).toHaveLength(1);
  });

  it("does not resolve a station as unknown while a list is unavailable", async () => {
    setup(createMockIntegrationContext());
    const resolve = getPlaceResolver<Place>("coops");
    loadStations.mockResolvedValue({ stations: [], unavailable: ["tide-predictions"] });
    await expect(resolve?.(station.id, {})).rejects.toThrow("station list");

    loadStations.mockResolvedValue({ stations: [], unavailable: [] });
    await expect(resolve?.(station.id, {})).resolves.toBeNull();
  });
});
