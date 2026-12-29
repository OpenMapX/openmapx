import { beforeEach, describe, expect, it, vi } from "vitest";

const query = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  overpassQuery: query,
}));

import { fetchWinterSportsFeatures } from "./overpass";

beforeEach(() => query.mockReset());

const a = { lon: 6.7, lat: 51.2 };
const b = { lon: 6.71, lat: 51.21 };
const c = { lon: 6.71, lat: 51.2 };
const line = [a, b];
const ring = [a, b, c, a];
const coordinates = (points: typeof line) => points.map(({ lon, lat }) => [lon, lat]);
const polygon = [coordinates(ring)];
const site = { type: "site", site: "piste" };
const area = { landuse: "winter_sports" };
const member = (ref: number, geometry: (typeof a | null)[], role = "outer") => ({
  type: "way",
  ref,
  geometry,
  role,
});

async function features(main: unknown[], areas: unknown[]) {
  query.mockResolvedValueOnce({ elements: main }).mockResolvedValueOnce({ elements: areas });
  return fetchWinterSportsFeatures(51.16, 6.6, 51.24, 6.8);
}

async function polygons(members: unknown[]) {
  const result = await features(
    [],
    [{ type: "relation", id: 9, tags: { type: "multipolygon", ...area }, members }],
  );
  return result.areas[0]?.geometry.coordinates;
}

describe("winter sports overpass", () => {
  it("uses way and relation geometry and skips clipped lines and rings", async () => {
    const piste = { "piste:type": "downhill" };
    const lift = { aerialway: "chair_lift" };
    const result = await features(
      [
        { type: "way", id: 1, tags: piste, geometry: [...line, null] },
        { type: "way", id: 2, tags: lift, geometry: [null, ...line] },
        { type: "way", id: 3, tags: piste, geometry: line },
        { type: "way", id: 4, tags: lift, geometry: line },
        {
          type: "relation",
          id: 5,
          tags: { "piste:type": "nordic" },
          members: [
            member(1, [...line, null], ""),
            member(3, line, ""),
            { type: "node", ref: 9, geometry: line },
            member(10, [], ""),
          ],
        },
      ],
      [
        { type: "way", id: 6, tags: area, geometry: [...ring, null] },
        { type: "way", id: 7, tags: area, geometry: ring },
        {
          type: "relation",
          id: 8,
          tags: site,
          members: [member(6, [...ring, null]), member(7, ring), member(11, ring, "inner")],
        },
      ],
    );
    const run = { type: "LineString", coordinates: coordinates(line) };
    expect(result.pistes).toMatchObject([
      { id: "osm:way/3", geometry: run },
      {
        id: "osm:relation/5",
        geometry: { type: "MultiLineString", coordinates: [run.coordinates] },
      },
    ]);
    expect(result.lifts).toMatchObject([{ id: "osm:way/4", geometry: run }]);
    expect(result.areas).toMatchObject([
      { id: "osm:way/7", geometry: { type: "Polygon", coordinates: polygon } },
      { id: "osm:relation/8", geometry: { type: "MultiPolygon", coordinates: [polygon] } },
    ]);
  });

  it("keeps closed runs and joined empty-role ways out of piste sites", async () => {
    const members = [line, [b, c], [c, a]].map((points, i) => member(i, points, ""));
    const result = await features(
      [],
      [
        { type: "relation", id: 1, tags: site, members },
        { type: "relation", id: 2, tags: site, members: [member(1, ring, "")] },
      ],
    );
    expect(result.areas).toEqual([]);
    expect(await polygons(members)).toEqual([polygon]);
  });

  it("joins unordered and reversed ways into a split outer", async () => {
    expect(await polygons([member(1, line), member(2, [c, a], ""), member(3, [c, b])])).toEqual([
      polygon,
    ]);
  });

  it("backtracks past a dangling branch and discards an open tail at the same ring", async () => {
    const start = { ...a, lon: 6.7000001 };
    const geometry = await polygons([
      member(1, [start, { lon: 6.69, lat: 51.19 }, { lon: 6.69, lat: 51.2 }, a]),
      { type: "way", ref: 2, role: "outer" },
      member(3, [a, null, start]),
      member(4, line),
      member(5, [b, { lon: 6.72, lat: 51.22 }]),
      member(6, [b, c]),
      member(7, [c, a]),
    ]);
    expect(geometry).toEqual([polygon]);
  });

  it("ignores an inherited slab index when assigning a hole to its shell", async () => {
    const hole = [
      { lon: 6.705, lat: 51.201 },
      { lon: 6.707, lat: 51.201 },
      { lon: 6.707, lat: 51.203 },
      { lon: 6.705, lat: 51.201 },
    ];
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "slabIndex");
    try {
      Object.defineProperty(Object.prototype, "slabIndex", {
        configurable: true,
        get() {
          throw new Error("inherited slab index");
        },
      });
      const result = await polygons([member(1, ring), member(2, hole, "inner")]);
      expect(result).toEqual([[coordinates(ring), coordinates(hole)]]);
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "slabIndex", previous);
      else Reflect.deleteProperty(Object.prototype, "slabIndex");
    }
  });

  it("places a split hole touching a vertex in the innermost containing outer", async () => {
    const square = (lo: number, hi: number) => [
      { lon: lo, lat: lo },
      { lon: hi, lat: lo },
      { lon: hi, lat: hi },
      { lon: lo, lat: hi },
      { lon: lo, lat: lo },
    ];
    const outside = square(0, 10);
    const island = square(3, 7);
    const vertex = { lon: 3, lat: 3 };
    const hole = [vertex, { lon: 4, lat: 5 }, { lon: 5, lat: 4 }, vertex];
    const geometry = await polygons([
      member(1, outside),
      member(2, hole.slice(0, 3), "inner"),
      member(3, island),
      member(4, hole.slice(2), "inner"),
    ]);
    expect(geometry).toEqual([[coordinates(outside)], [coordinates(island), coordinates(hole)]]);
  });

  it("requests geometry directly without recursion", async () => {
    await features([], []);
    for (const [ql] of query.mock.calls) {
      expect(ql).toMatch(/out body geom;$/);
      expect(ql).not.toContain(">;");
    }
  });

  it("keeps independently acquired piste and area credits on their own records", async () => {
    const main = { sourceId: "osm-a", name: "Main archive" };
    const areas = { sourceId: "osm-b", name: "Area archive" };
    query
      .mockResolvedValueOnce({
        contributors: [main],
        elements: [{ type: "way", id: 10, geometry: line, tags: { "piste:type": "downhill" } }],
      })
      .mockResolvedValueOnce({
        contributors: [areas],
        elements: [{ type: "way", id: 20, geometry: ring, tags: area }],
      });
    const result = await fetchWinterSportsFeatures(51.16, 6.6, 51.24, 6.8);
    main.name = "Changed";
    areas.name = "Changed";
    expect(result.pistes[0]?.contributors).toEqual([{ sourceId: "osm-a", name: "Main archive" }]);
    expect(result.areas[0]?.contributors).toEqual([{ sourceId: "osm-b", name: "Area archive" }]);
  });

  it("reports a failed area lookup instead of passing it off as no areas", async () => {
    const onIncomplete = vi.fn();
    query
      .mockResolvedValueOnce({
        elements: [{ type: "way", id: 10, geometry: line, tags: { "piste:type": "downhill" } }],
      })
      .mockRejectedValueOnce(new Error("timeout"));
    const result = await fetchWinterSportsFeatures(51.16, 6.6, 51.24, 6.8, onIncomplete);
    expect(result.pistes).toHaveLength(1);
    expect(result.areas).toEqual([]);
    expect(onIncomplete).toHaveBeenCalled();
  });

  it("reports nothing missing when both lookups answer", async () => {
    const onIncomplete = vi.fn();
    query.mockResolvedValue({ elements: [] });
    await fetchWinterSportsFeatures(51.16, 6.6, 51.24, 6.8, onIncomplete);
    expect(onIncomplete).not.toHaveBeenCalled();
  });

  it("places shared-boundary holes and nested islands accurately inside large (>64v) outer shells", async () => {
    const circle = (cx: number, cy: number, r: number, vertices: number) => {
      const pts: Array<{ lon: number; lat: number }> = [];
      for (let i = 0; i < vertices; i++) {
        const angle = (i / vertices) * Math.PI * 2;
        pts.push({ lon: cx + Math.cos(angle) * r, lat: cy + Math.sin(angle) * r });
      }
      const first = pts[0];
      if (first) pts.push(first);
      return pts;
    };

    const giantOuter = circle(11.0, 47.0, 0.2, 240);
    const islandOuter = circle(11.0, 47.0, 0.05, 80);
    const disjointOuter = circle(12.0, 47.0, 0.05, 80);

    // Hole sharing 10 consecutive vertices with giantOuter and dipping inside it.
    const sharedHole = [
      ...giantOuter.slice(10, 20),
      { lon: 11.12, lat: 47.05 },
      giantOuter[10] ?? { lon: 11.2, lat: 47.0 },
    ];
    // Hole strictly inside islandOuter (must attach to islandOuter, not giantOuter).
    const islandHole = circle(11.0, 47.0, 0.01, 12);
    // Hole strictly outside all shells (must be ignored).
    const outsideHole = circle(13.0, 47.0, 0.01, 8);
    // Hole touching giantOuter at a vertex while extending outside (must be rejected).
    const externalTouch = [
      giantOuter[0] ?? { lon: 11.2, lat: 47.0 },
      { lon: 11.25, lat: 47.01 },
      { lon: 11.25, lat: 46.99 },
      giantOuter[0] ?? { lon: 11.2, lat: 47.0 },
    ];

    const result = await polygons([
      // Split giantOuter across two reversed ways to exercise assembleRings caching too.
      member(1, giantOuter.slice(0, 121).reverse()),
      member(2, giantOuter.slice(120)),
      member(3, islandOuter),
      member(4, disjointOuter),
      member(5, sharedHole, "inner"),
      member(6, islandHole, "inner"),
      member(7, outsideHole, "inner"),
      member(8, externalTouch, "inner"),
    ]);

    expect(result).toHaveLength(3);
    // giantOuter gets only sharedHole (islandOuter gets islandHole, disjointOuter gets none).
    expect(result?.[0]).toHaveLength(2);
    expect(result?.[0]?.[1]).toEqual(coordinates(sharedHole));
    expect(result?.[1]).toHaveLength(2);
    expect(result?.[1]?.[1]).toEqual(coordinates(islandHole));
    expect(result?.[2]).toHaveLength(1);
  });
});
