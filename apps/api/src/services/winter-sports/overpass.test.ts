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
});
