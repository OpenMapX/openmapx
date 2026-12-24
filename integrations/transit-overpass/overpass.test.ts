import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import { createMockIntegrationContext, nth } from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let mockFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  setOsmQueryEngineState({
    engines: [{ serviceId: "overpass", url: "http://openmapx-overpass:80" }],
    selectionVerified: true,
    allowPublicOverpass: false,
  });
  mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  setOsmQueryEngineState(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A real response, which the client reads as text before parsing it as JSON. */
function mockOk(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200 });
}

function mockNotOk() {
  return { ok: false, status: 429 } as Response;
}

async function loadModule() {
  return import("@integrations/transit-overpass/provider.js");
}

describe("overpass provider", () => {
  describe("getStops", () => {
    it("returns stops with osm: prefix", async () => {
      mockFetch.mockResolvedValueOnce(
        mockOk({
          elements: [
            {
              id: 12345,
              lat: 48.14,
              lon: 11.56,
              tags: { name: "Hauptbahnhof", train: "yes" },
            },
          ],
        }),
      );

      const { getStops } = await loadModule();
      const stops = await getStops([11.5, 48.1, 11.6, 48.2]);

      expect(stops).toHaveLength(1);
      expect(nth(stops, 0).id).toBe("osm:node/12345");
      expect(nth(stops, 0).name).toBe("Hauptbahnhof");
      expect(nth(stops, 0).lat).toBe(48.14);
      expect(nth(stops, 0).lng).toBe(11.56);
      expect(nth(stops, 0).provider).toBe("overpass");
    });

    it.each([
      ["train", "rail", { train: "yes" }],
      ["subway", "subway", { subway: "yes" }],
      ["bus", "bus", { bus: "yes" }],
      ["aerialway gondola", "gondola", { aerialway: "gondola" }],
      ["aerialway cable_car", "cable_car", { aerialway: "cable_car" }],
      ["unknown", "bus", {}],
      ["railway stop", "rail", { railway: "stop" }],
      ["light rail", "rail", { light_rail: "yes" }],
      ["ferry", "ferry", { ferry: "yes" }],
      ["monorail", "monorail", { monorail: "yes" }],
      ["funicular", "funicular", { funicular: "yes" }],
    ] as const)("maps %s tags to %s mode", async (_label, mode, tags) => {
      mockFetch.mockResolvedValueOnce(
        mockOk({ elements: [{ id: 1, lat: 0, lon: 0, tags: { name: "Stop", ...tags } }] }),
      );
      const { getStops } = await loadModule();
      const stops = await getStops([0, 0, 1, 1]);
      expect(nth(stops, 0).modes).toEqual([mode]);
    });

    it("maps multiple modes from combined tags", async () => {
      mockFetch.mockResolvedValueOnce(
        mockOk({
          elements: [
            {
              id: 7,
              lat: 0,
              lon: 0,
              tags: { name: "Multi-Modal", train: "yes", bus: "yes", tram: "yes" },
            },
          ],
        }),
      );

      const { getStops } = await loadModule();
      const stops = await getStops([0, 0, 1, 1]);

      expect(nth(stops, 0).modes).toContain("rail");
      expect(nth(stops, 0).modes).toContain("bus");
      expect(nth(stops, 0).modes).toContain("tram");
    });

    it("uses POST to the applied local engine", async () => {
      mockFetch.mockResolvedValueOnce(mockOk({ elements: [] }));

      const { getStops } = await loadModule();
      await getStops([11.5, 48.1, 11.6, 48.2]);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("http://openmapx-overpass:80/api/interpreter");
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "Open-MapX/1.0",
      });
      expect(init.body).toContain("data=");
    });

    it("returns empty array on non-ok response", async () => {
      mockFetch.mockResolvedValueOnce(mockNotOk());

      const { getStops } = await loadModule();
      const stops = await getStops([0, 0, 1, 1]);

      expect(stops).toEqual([]);
    });

    it("returns empty array on fetch error", async () => {
      mockFetch.mockRejectedValueOnce(new Error("timeout"));

      const { getStops } = await loadModule();
      const stops = await getStops([0, 0, 1, 1]);

      expect(stops).toEqual([]);
    });

    it("uses name:en fallback when name is missing", async () => {
      mockFetch.mockResolvedValueOnce(
        mockOk({
          elements: [{ id: 8, lat: 0, lon: 0, tags: { "name:en": "English Name" } }],
        }),
      );

      const { getStops } = await loadModule();
      const stops = await getStops([0, 0, 1, 1]);

      expect(nth(stops, 0).name).toBe("English Name");
    });

    it("uses ref tag as platformCode", async () => {
      mockFetch.mockResolvedValueOnce(
        mockOk({
          elements: [{ id: 9, lat: 0, lon: 0, tags: { name: "Platform Stop", ref: "3A" } }],
        }),
      );

      const { getStops } = await loadModule();
      const stops = await getStops([0, 0, 1, 1]);

      expect(nth(stops, 0).platformCode).toBe("3A");
    });
  });
});

it("preserves the actual Overpass response supplier on converted transit stops", async () => {
  mockFetch.mockResolvedValueOnce(
    mockOk({ elements: [{ id: 1, lat: 50, lon: 8, tags: { name: "Stop" } }] }),
  );
  const { getStops } = await loadModule();
  const stops = await getStops([7, 49, 9, 51]);
  expect(nth(stops, 0).contributors?.map((receipt) => receipt.sourceId)).toEqual(["openstreetmap"]);
});

it("asks for exactly the map area, and for the radius on every side of a point", async () => {
  vi.stubEnv("OPENMAPX_OVERPASS_TRANSIT_FALLBACK", "true");
  const { setup } = await import("@integrations/transit-overpass/index.js");
  const ctx = createMockIntegrationContext({ id: "transit-overpass" });
  setup(ctx);
  const provider = nth(ctx.registered.transit, 0);
  mockFetch.mockImplementation(async () => mockOk({ elements: [] }));
  await provider.getStopsInBbox?.([13.3, 52.5, 13.5, 52.55]);
  // At 60° north a degree of longitude is half as long as one of latitude.
  await provider.getStopsNearby?.(60, 10, 1113.2);
  const boxes = mockFetch.mock.calls.map(([, init]) =>
    (decodeURIComponent(String(init?.body)).match(/\(([-\d.,]+)\)/)?.[1] ?? "")
      .split(",")
      .map((edge) => Number(Number(edge).toFixed(4))),
  );
  expect(boxes).toEqual([
    [52.5, 13.3, 52.55, 13.5],
    [59.99, 9.98, 60.01, 10.02],
  ]);
});
