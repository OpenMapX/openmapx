import { beforeEach, describe, expect, it, vi } from "vitest";

const query = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  overpassQuery: query,
}));

import { fetchWinterSportsFeatures } from "./overpass";
import { buildWinterSportsAreaQuery, buildWinterSportsQuery } from "./query";

beforeEach(() => query.mockReset());

const line = [
  { lat: 51.2, lon: 6.7 },
  { lat: 51.21, lon: 6.71 },
];
const ring = [...line, { lat: 51.2, lon: 6.71 }, line[0]];
const lineCoordinates = [
  [6.7, 51.2],
  [6.71, 51.21],
];
const ringCoordinates = [...lineCoordinates, [6.71, 51.2], [6.7, 51.2]];

async function features(main: unknown[], areas: unknown[] = []) {
  query.mockResolvedValueOnce({ elements: main }).mockResolvedValueOnce({ elements: areas });
  return fetchWinterSportsFeatures(51.16, 6.6, 51.24, 6.8);
}

async function relationGeometry(members: unknown[]) {
  const result = await features(
    [],
    [
      {
        type: "relation",
        id: 9,
        tags: { type: "multipolygon", landuse: "winter_sports" },
        members,
      },
    ],
  );
  return result.areas[0]?.geometry;
}

describe("winter sports overpass", () => {
  it("piste way geometry from geometry array", async () => {
    const result = await features([
      { type: "way", id: 1, tags: { "piste:type": "downhill" }, geometry: line },
    ]);
    expect(result.pistes[0]?.geometry).toEqual({
      type: "LineString",
      coordinates: lineCoordinates,
    });
  });

  it("relation piste from member geometry", async () => {
    const result = await features([
      {
        type: "relation",
        id: 2,
        tags: { "piste:type": "nordic" },
        members: [
          { type: "way", ref: 1, role: "", geometry: line },
          { type: "node", ref: 3, role: "", geometry: line },
          { type: "way", ref: 4, role: "", geometry: [] },
        ],
      },
    ]);
    expect(result.pistes[0]?.geometry).toEqual({
      type: "MultiLineString",
      coordinates: [lineCoordinates],
    });
  });

  it("area way polygon from geometry", async () => {
    const result = await features(
      [],
      [{ type: "way", id: 3, tags: { landuse: "winter_sports" }, geometry: ring }],
    );
    expect(result.areas[0]?.geometry).toEqual({ type: "Polygon", coordinates: [ringCoordinates] });
  });

  it("area relation outer rings from member geometry", async () => {
    const result = await features(
      [],
      [
        {
          type: "relation",
          id: 4,
          tags: { type: "site", site: "piste" },
          members: [
            { type: "way", ref: 1, role: "outer", geometry: ring },
            { type: "way", ref: 2, role: "", geometry: ring },
            { type: "way", ref: 3, role: "inner", geometry: ring },
            { type: "way", ref: 4, role: "outer", geometry: line },
          ],
        },
      ],
    );
    expect(result.areas[0]?.geometry).toEqual({
      type: "MultiPolygon",
      coordinates: [[ringCoordinates]],
    });
  });

  it("does not fill a closed empty-role run in a piste site", async () => {
    const run = { type: "way", ref: 1, role: "", geometry: ring };
    const result = await features(
      [],
      [{ type: "relation", id: 5, tags: { type: "site", site: "piste" }, members: [run] }],
    );
    expect(result.areas).toEqual([]);
  });

  it("stitches empty roles only in multipolygons, never runs and lifts in a piste site", async () => {
    const members = [0, 1, 2].map((i) => ({
      type: "way",
      ref: i,
      role: "",
      geometry: ring.slice(i, i + 2),
    }));
    const result = await features(
      [],
      [
        { type: "relation", id: 1, tags: { type: "site", site: "piste" }, members },
        {
          type: "relation",
          id: 2,
          tags: { type: "multipolygon", landuse: "winter_sports" },
          members,
        },
      ],
    );
    expect(result.areas.map(({ id, geometry }) => [id, geometry.coordinates])).toEqual([
      ["osm:relation/2", [[ringCoordinates]]],
    ]);
  });

  it("backtracks from B–X before joining B–C and C–A", async () => {
    const geometry = await relationGeometry([
      { type: "way", ref: 1, role: "outer", geometry: line },
      { type: "way", ref: 2, role: "outer", geometry: [line[1], { lon: 6.72, lat: 51.22 }] },
      { type: "way", ref: 3, role: "outer", geometry: ring.slice(1, 3) },
      { type: "way", ref: 4, role: "outer", geometry: ring.slice(2) },
    ]);
    expect(geometry).toEqual({ type: "MultiPolygon", coordinates: [[ringCoordinates]] });
  });

  it("assigns a hole touching a vertex to the innermost containing outer", async () => {
    const outside = [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ];
    const island = [
      [3, 3],
      [7, 3],
      [7, 7],
      [3, 7],
      [3, 3],
    ];
    const hole = [
      [3, 3],
      [4, 5],
      [5, 4],
      [3, 3],
    ];
    const geometry = await relationGeometry(
      [outside, island, hole].map((points, ref) => ({
        type: "way",
        ref,
        role: ref === 2 ? "inner" : "outer",
        geometry: points.map(([lon, lat]) => ({ lon, lat })),
      })),
    );
    expect(geometry?.coordinates).toEqual([[outside], [island, hole]]);
  });

  it("joins a split outer across unordered ways including a reversed way", async () => {
    const geometry = await relationGeometry([
      { type: "way", ref: 1, role: "outer", geometry: line },
      { type: "way", ref: 2, role: "", geometry: ring.slice(2) },
      { type: "way", ref: 3, role: "outer", geometry: [ring[2], ring[1]] },
    ]);
    expect(geometry).toEqual({ type: "MultiPolygon", coordinates: [[ringCoordinates]] });
  });

  it("assigns a split inner to the outer that contains it", async () => {
    const a = { lon: 6.72, lat: 51.2 };
    const b = { lon: 6.76, lat: 51.2 };
    const c = { lon: 6.76, lat: 51.24 };
    const d = { lon: 6.72, lat: 51.24 };
    const p = { lon: 6.73, lat: 51.21 };
    const q = { lon: 6.74, lat: 51.22 };
    const r = { lon: 6.74, lat: 51.21 };
    const geometry = await relationGeometry([
      { type: "way", ref: 1, role: "outer", geometry: ring },
      { type: "way", ref: 2, role: "inner", geometry: [p, q, r] },
      { type: "way", ref: 3, role: "outer", geometry: [a, b, c, d, a] },
      { type: "way", ref: 4, role: "inner", geometry: [r, p] },
    ]);
    expect(geometry).toEqual({
      type: "MultiPolygon",
      coordinates: [
        [ringCoordinates],
        [
          [
            [6.72, 51.2],
            [6.76, 51.2],
            [6.76, 51.24],
            [6.72, 51.24],
            [6.72, 51.2],
          ],
          [
            [6.73, 51.21],
            [6.74, 51.22],
            [6.74, 51.21],
            [6.73, 51.21],
          ],
        ],
      ],
    });
  });

  it("drops an unclosable outer without losing a ring at its endpoint", async () => {
    const start = { lon: 6.7000001, lat: 51.2 };
    const open = [start, { lon: 6.69, lat: 51.19 }, { lon: 6.69, lat: 51.2 }, line[0]];
    const geometry = await relationGeometry([
      { type: "way", ref: 1, role: "outer", geometry: open },
      { type: "way", ref: 2, role: "outer" },
      { type: "way", ref: 3, role: "outer", geometry: [line[0], null, start] },
      { type: "way", ref: 4, role: "outer", geometry: line },
      { type: "way", ref: 5, role: "outer", geometry: ring.slice(1) },
    ]);
    expect(geometry).toEqual({ type: "MultiPolygon", coordinates: [[ringCoordinates]] });
  });

  it("lift from way geometry", async () => {
    const result = await features([
      { type: "way", id: 5, tags: { aerialway: "chair_lift" }, geometry: line },
    ]);
    expect(result.lifts[0]?.geometry).toEqual({ type: "LineString", coordinates: lineCoordinates });
  });

  it("queries have no recursion", async () => {
    await features([]);
    expect(query.mock.calls.map(([ql]) => ql)).toEqual([
      buildWinterSportsQuery(51.16, 6.6, 51.24, 6.8),
      buildWinterSportsAreaQuery(51.16, 6.6, 51.24, 6.8),
    ]);
    for (const [ql] of query.mock.calls) {
      expect(ql).toMatch(/out body geom;$/);
      expect(ql).not.toContain(">;");
    }
  });

  it("keeps independently acquired piste and area credits on their own records", async () => {
    const a = { sourceId: "osm-a", name: "Main archive" },
      b = { sourceId: "osm-b", name: "Area archive" };
    const nodes = [
      { type: "node", id: 1, lat: 50, lon: 8 },
      { type: "node", id: 2, lat: 50.01, lon: 8 },
      { type: "node", id: 3, lat: 50.01, lon: 8.01 },
    ];
    query
      .mockResolvedValueOnce({
        contributors: [a],
        elements: [
          ...nodes,
          {
            type: "way",
            id: 10,
            nodes: [1, 2],
            geometry: nodes.slice(0, 2),
            tags: { "piste:type": "downhill", name: "Piste" },
          },
        ],
      })
      .mockResolvedValueOnce({
        contributors: [b],
        elements: [
          ...nodes,
          {
            type: "way",
            id: 20,
            nodes: [1, 2, 3, 1],
            geometry: [...nodes, nodes[0]],
            tags: { landuse: "winter_sports", name: "Area" },
          },
        ],
      });
    const result = await fetchWinterSportsFeatures(50, 8, 50.1, 8.1);
    expect(result.pistes[0]?.contributors).toEqual([a]);
    expect(result.areas[0]?.contributors).toEqual([b]);
    a.name = "Changed";
    b.name = "Changed";
    expect(result.pistes[0]?.contributors?.[0]?.name).toBe("Main archive");
    expect(result.areas[0]?.contributors?.[0]?.name).toBe("Area archive");
  });

  it("skips clipped lines and rings without losing the rest of the response", async () => {
    const result = await features(
      [
        { type: "way", id: 1, tags: { "piste:type": "downhill" }, geometry: [...line, null] },
        { type: "way", id: 2, tags: { aerialway: "chair_lift" }, geometry: [null, ...line] },
        { type: "way", id: 3, tags: { "piste:type": "downhill" }, geometry: line },
        { type: "way", id: 4, tags: { aerialway: "chair_lift" }, geometry: line },
        {
          type: "relation",
          id: 5,
          tags: { "piste:type": "nordic" },
          members: [
            { type: "way", ref: 1, role: "", geometry: [...line, null] },
            { type: "way", ref: 3, role: "", geometry: line },
          ],
        },
      ],
      [
        { type: "way", id: 6, tags: { landuse: "winter_sports" }, geometry: [...ring, null] },
        { type: "way", id: 7, tags: { landuse: "winter_sports" }, geometry: ring },
        {
          type: "relation",
          id: 8,
          tags: { site: "piste" },
          members: [
            { type: "way", ref: 6, role: "outer", geometry: [...ring, null] },
            { type: "way", ref: 7, role: "outer", geometry: ring },
          ],
        },
      ],
    );
    expect(result.pistes.map(({ id, geometry }) => ({ id, geometry }))).toEqual([
      { id: "osm:way/3", geometry: { type: "LineString", coordinates: lineCoordinates } },
      {
        id: "osm:relation/5",
        geometry: { type: "MultiLineString", coordinates: [lineCoordinates] },
      },
    ]);
    expect(result.lifts.map(({ id }) => id)).toEqual(["osm:way/4"]);
    expect(result.areas.map(({ id, geometry }) => ({ id, geometry }))).toEqual([
      { id: "osm:way/7", geometry: { type: "Polygon", coordinates: [ringCoordinates] } },
      {
        id: "osm:relation/8",
        geometry: { type: "MultiPolygon", coordinates: [[ringCoordinates]] },
      },
    ]);
  });
});
