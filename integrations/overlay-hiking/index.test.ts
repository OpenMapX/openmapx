import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { overpassQuery } = vi.hoisted(() => ({ overpassQuery: vi.fn() }));

vi.mock("@openmapx/core", async (importActual) => {
  const actual = await importActual<typeof import("@openmapx/core")>();
  return { ...actual, overpassQuery };
});

import {
  createMockIntegrationContext,
  createRecordingReply,
  fakeHttpClient,
  httpStatus,
  type MockIntegrationContext,
  nth,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { bboxToMercator, latToMercatorY, lngToMercatorX } from "./coord-transform.js";
import { setup } from "./index.js";
import { fetchRouteGeometry } from "./overpass-geometry.js";
import { buildRouteGeometryQuery } from "./query.js";
import { mapSummary } from "./waymarked-trails.js";

function mockOk(data: unknown) {
  return Response.json(data);
}

describe("coord-transform", () => {
  it("projects lng/lat to Web Mercator with antimeridian/equator anchors", () => {
    expect(lngToMercatorX(0)).toBe(0);
    expect(lngToMercatorX(180)).toBeCloseTo(20037508.34, 2);
    expect(lngToMercatorX(-180)).toBeCloseTo(-20037508.34, 2);
    expect(latToMercatorY(0)).toBeCloseTo(0, 6);
  });

  it("bboxToMercator orders output as [minX, minY, maxX, maxY]", () => {
    const [minX, minY, maxX, maxY] = bboxToMercator(45, 5, 47, 8);
    // south=45 west=5 north=47 east=8
    expect(minX).toBeCloseTo(556597.454, 2);
    expect(minY).toBeCloseTo(5621521.486, 2);
    expect(maxX).toBeCloseTo(890555.926, 2);
    expect(maxY).toBeCloseTo(5942074.072, 2);
    expect(maxX).toBeGreaterThan(minX);
    expect(maxY).toBeGreaterThan(minY);
  });
});

describe("mapSummary", () => {
  it("renames snake_case waymarked fields and fills defaults", () => {
    expect(
      mapSummary({
        type: "relation",
        id: 42,
        name: "GR 20",
        group: "INT",
        linear: "yes",
        symbol_description: "red/white blaze",
        symbol_id: "gr20",
      }),
    ).toEqual({
      type: "relation",
      id: 42,
      name: "GR 20",
      group: "INT",
      linear: "yes",
      symbolDescription: "red/white blaze",
      symbolId: "gr20",
    });
  });

  it("defaults missing name/group/linear", () => {
    const s = mapSummary({
      type: "relation",
      id: 1,
      name: "",
      group: "",
      linear: "",
      symbol_description: "",
      symbol_id: "",
    });
    expect(s).toMatchObject({ name: "", group: "LOC", linear: "no" });
  });
});

describe("fetchRouteGeometry", () => {
  it("builds an id-filtered, world-bounded query", () => {
    expect(buildRouteGeometryQuery(68443)).toBe(
      '[out:json][timeout:25][bbox:-90,-180,90,180];relation(id:68443)["route"];out body geom;way(r);out body;',
    );
  });

  beforeEach(() => {
    overpassQuery.mockReset();
  });

  it("turns relation members into [lng,lat] LineStrings and joins way tags by ref", async () => {
    overpassQuery.mockResolvedValueOnce({
      elements: [
        {
          type: "relation",
          id: 100,
          members: [
            {
              type: "way",
              ref: 11,
              role: "",
              geometry: [
                { lat: 45.0, lon: 6.0 },
                { lat: 45.1, lon: 6.1 },
              ],
            },
            // member with <2 points is skipped
            { type: "way", ref: 12, role: "", geometry: [{ lat: 1, lon: 1 }] },
          ],
        },
        {
          type: "way",
          id: 11,
          tags: { sac_scale: "mountain_hiking", surface: "ground", highway: "path" },
        },
      ],
    });

    const fc = await fetchRouteGeometry(100);

    expect(fc.type).toBe("FeatureCollection");
    expect(fc.features).toHaveLength(1);
    const f = nth(fc.features, 0);
    // lat/lon swapped to GeoJSON [lon, lat].
    expect(f.geometry.coordinates).toEqual([
      [6.0, 45.0],
      [6.1, 45.1],
    ]);
    expect(f.properties).toEqual({
      sac_scale: "mountain_hiking",
      surface: "ground",
      highway: "path",
    });
  });

  it("emits standalone ways with geometry and empty-string tag fallbacks", async () => {
    overpassQuery.mockResolvedValueOnce({
      elements: [
        {
          type: "way",
          id: 7,
          geometry: [
            { lat: 10, lon: 20 },
            { lat: 11, lon: 21 },
          ],
        },
      ],
    });

    const fc = await fetchRouteGeometry(7);
    expect(fc.features).toHaveLength(1);
    expect(nth(fc.features, 0).geometry.coordinates).toEqual([
      [20, 10],
      [21, 11],
    ]);
    expect(nth(fc.features, 0).properties).toEqual({ sac_scale: "", surface: "", highway: "" });
  });

  it("credits each line to the Overpass instance that answered", async () => {
    const credit = [{ sourceId: "overpass-kumi", name: "Overpass API (Kumi Systems mirror)" }];
    overpassQuery.mockResolvedValueOnce({
      elements: [
        {
          type: "way",
          id: 7,
          geometry: [
            { lat: 10, lon: 20 },
            { lat: 11, lon: 21 },
          ],
        },
      ],
      contributors: credit,
    });

    const fc = await fetchRouteGeometry(7);
    const credited = JSON.parse(nth(fc.features, 0).properties._mapAttributions ?? "[]");
    expect(credited.map((row: { sourceId: string }) => row.sourceId)).toEqual(["overpass-kumi"]);
  });

  it("matches the first way element when duplicate IDs or same-ID non-way elements exist", async () => {
    overpassQuery.mockResolvedValueOnce({
      elements: [
        {
          type: "node",
          id: 11,
          tags: { sac_scale: "node_should_be_ignored", surface: "wrong", highway: "wrong" },
        },
        {
          type: "relation",
          id: 200,
          members: [
            {
              type: "way",
              ref: 11,
              role: "",
              geometry: [
                { lat: 46.0, lon: 7.0 },
                { lat: 46.1, lon: 7.1 },
              ],
            },
            {
              type: "way",
              ref: 999,
              role: "",
              geometry: [
                { lat: 46.1, lon: 7.1 },
                { lat: 46.2, lon: 7.2 },
              ],
            },
          ],
        },
        {
          type: "way",
          id: 11,
          tags: { sac_scale: "alpine_hiking", surface: "rock", highway: "path" },
        },
        {
          type: "way",
          id: 11,
          tags: { sac_scale: "duplicate_must_lose", surface: "asphalt", highway: "track" },
        },
      ],
    });

    const fc = await fetchRouteGeometry(200);
    expect(fc.features).toHaveLength(2);
    expect(nth(fc.features, 0).properties).toEqual({
      sac_scale: "alpine_hiking",
      surface: "rock",
      highway: "path",
    });
    expect(nth(fc.features, 1).properties).toEqual({
      sac_scale: "",
      surface: "",
      highway: "",
    });
  });
});

describe("/hiking/shelters route", () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let ctx: MockIntegrationContext;

  function getRoute(path: string) {
    const route = ctx.registered.routes.find((r) => r.path === path);
    if (!route) throw new Error(`route ${path} not registered`);
    return route.handler;
  }

  function makeReply() {
    const result: { status: number; body: unknown } = { status: 200, body: undefined };
    const reply = {
      send: (data: unknown) => {
        result.body = data;
      },
      status: (code: number) => {
        result.status = code;
        return {
          send: (data: unknown) => {
            result.body = data;
          },
        };
      },
      header: () => {},
      type: () => {},
    };
    return { reply, result };
  }

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    ctx = createMockIntegrationContext();
    setup(ctx);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** A point as Refuges.info answers it at `detail=simple`. */
  function point(id: number, nom: string, type: number, etat = "", places: number | null = 0) {
    return {
      type: "Feature",
      id,
      geometry: { type: "Point", coordinates: [6.82, 45.85] },
      properties: {
        id,
        nom,
        type: { id: type, valeur: "", icone: "" },
        coord: { alt: 2100 },
        etat: { valeur: etat },
        places: { nom: "Places prévues pour dormir", valeur: places },
        lien: `https://www.refuges.info/point/${id}/`,
      },
    };
  }

  async function shelters(features: unknown[]) {
    mockFetch.mockResolvedValueOnce(mockOk({ type: "FeatureCollection", features }));
    const { reply, result } = makeReply();
    await getRoute("/hiking/shelters")(
      routeRequest({ query: { south: "45.8", west: "6.8", north: "45.95", east: "6.95" } }),
      reply,
    );
    expect(result.status).toBe(200);
    return (result.body as { features: { properties: Record<string, unknown> }[] }).features;
  }

  it("hands on every point of the view with its credit and page", async () => {
    const [hut] = await shelters([point(555, "Refuge du Goûter", 10, "", 120)]);

    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("nb_points=all");
    expect(hut).toMatchObject({
      type: "Feature",
      geometry: { type: "Point", coordinates: [6.82, 45.85] },
      properties: {
        id: 555,
        name: "Refuge du Goûter",
        type: "refuge",
        altitude: 2100,
        capacity: 120,
        url: "https://www.refuges.info/point/555/",
      },
    });
    expect(hut?.properties.status).toBeUndefined();
    expect(
      JSON.parse(String(hut?.properties._mapAttributions)).map(
        (credit: { sourceId: string }) => credit.sourceId,
      ),
    ).toEqual(["refuges-info"]);
  });

  it("leaves out what is destroyed, dried up or no shelter at all", async () => {
    const shown = await shelters([
      point(1, "Bivouac de Frébouze", 7, "Détruite"),
      point(2, "Refuge des Lacs", 10, "Détruit"),
      point(3, "Fontaine de Poutran", 23, "Tari définitivement"),
      point(4, "Cabane de l'Alpettaz", 28, "Inutilisable"),
      point(5, "Grange", 28),
      point(6, "Cabane du Bois", 7),
    ]);
    expect(shown.map(({ properties }) => properties.name)).toEqual(["Cabane du Bois"]);
  });

  it.each([
    ["Fermée", "closed"],
    ["Fermé au public", "closed"],
    ["Clés à récupérer", "collectKey"],
    ["Ouverture sur contact préalable", "onRequest"],
    ["Débit intermittent", "intermittent"],
  ])("tells that a point is %s", async (state, status) => {
    const [shown] = await shelters([point(1, "Point", 7, state)]);
    expect(shown?.properties.status).toBe(status);
  });

  it("passes on no places to sleep where the source does not name the figure", async () => {
    const fountain = point(9772, "Fontaine de Hohenlochehütte", 23);
    const [shown] = await shelters([
      { ...fountain, properties: { ...fountain.properties, places: { nom: "", valeur: 4 } } },
    ]);
    expect(shown?.properties.capacity).toBeNull();
  });

  it("keeps the other points when one lacks what the source normally tells", async () => {
    const without = (id: number, type: number, ...fields: string[]) => {
      const full = point(id, `Point ${id}`, type);
      const kept = Object.entries(full.properties).filter(([field]) => !fields.includes(field));
      return { ...full, properties: Object.fromEntries(kept) };
    };
    const shown = await shelters([
      without(1, 7, "etat"),
      without(2, 28, "etat"),
      without(3, 7, "type"),
      without(4, 10, "coord", "places"),
      point(5, "Point 5", 7, "Fermée"),
    ]);
    expect(shown.map(({ properties }) => [properties.id, properties.status])).toEqual([
      [1, undefined],
      [4, undefined],
      [5, "closed"],
    ]);
  });

  it("shows a point whose condition the source does not know", async () => {
    const unknown = point(1, "Refuge du Ruitor", 10);
    const [shown] = await shelters([
      { ...unknown, properties: { ...unknown.properties, etat: [] } },
    ]);
    expect(shown?.properties).toMatchObject({ name: "Refuge du Ruitor", type: "refuge" });
  });

  it.each([
    ["/hiking/shelters", { south: "40", west: "0", north: "45", east: "10" }],
    ["/hiking/shelters", { south: "40", west: "10.1", north: "40.1", east: "10" }],
    ["/hiking/area", { south: "40", west: "10.1", north: "40.1", east: "10" }],
  ])("%s rejects an over-large bounding box with 400", async (path, query) => {
    const { reply, result } = makeReply();
    await getRoute(path)(routeRequest({ query }), reply);
    expect(result.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("hiking tile route", () => {
  function tileRoute(responder: Parameters<typeof fakeHttpClient>[0]) {
    const http = fakeHttpClient(responder);
    const ctx = createMockIntegrationContext({ http });
    setup(ctx);
    const route = ctx.registered.routes.find((r) => r.path === "/tiles/:z/:x/:y.png");
    if (!route) throw new Error("tile route not registered");
    const call = async (params: Record<string, string>) => {
      const { reply, result } = createRecordingReply();
      await route.handler(
        { query: {}, params, body: undefined, clientKey: "c", headers: {} },
        reply,
      );
      return result;
    };
    return { http, route, call };
  }

  const png = () => ({
    status: 200,
    headers: { "content-type": "image/png" },
    stream: new Blob([new Uint8Array([1])]).stream(),
  });

  it("proxies a valid Waymarked Trails tile on the tile tier", async () => {
    const { http, route, call } = tileRoute(png);

    const result = await call({ z: "12", x: "2138", y: "1420" });

    expect(route.options?.rateLimitTier).toBe("tile");
    expect(result.status).toBe(200);
    expect(result.contentType).toBe("image/png");
    expect(http.calls[0]?.url).toBe("https://tile.waymarkedtrails.org/hiking/12/2138/1420.png");
  });

  it.each([
    ["a fractional coordinate", { z: "12", x: "2138.5", y: "1420" }],
    ["a zoom above 18", { z: "19", x: "0", y: "0" }],
    ["y outside the grid", { z: "1", x: "0", y: "2" }],
  ])("refuses %s without an upstream request", async (_label, params) => {
    const { http, call } = tileRoute(png);
    expect((await call(params)).status).toBe(400);
    expect(http.calls).toHaveLength(0);
  });

  it("answers 502 for upstream throttling", async () => {
    const { call } = tileRoute(() => httpStatus(429));
    expect((await call({ z: "1", x: "0", y: "0" })).status).toBe(502);
  });
});
