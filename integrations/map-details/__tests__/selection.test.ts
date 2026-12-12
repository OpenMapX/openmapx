import { describe, expect, it, vi } from "vitest";
import { INSTANCE_STRIDE, type Instances, type ModelKind } from "../web/derive/forest";
import { EARTH_CIRCUMFERENCE_M, tileCentreLat } from "../web/derive/units";
import {
  CELL_CACHE_SIZE,
  cellKey,
  MAX_CELLS,
  type Selection,
  selectInstances,
  visibleCells,
} from "../web/selection";

const N = 2 ** 16;
const lngOf = (x: number) => (x / N) * 360 - 180;
const latOf = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / N))) * 180) / Math.PI;
const CELL = { x: 35209, y: 21492 };
const SIZE = (EARTH_CIRCUMFERENCE_M * Math.cos((tileCentreLat(16, CELL.y) * Math.PI) / 180)) / N;

/** Instances at (x, y) metres in a cell, one row per point. */
function instances(kind: ModelKind, points: Array<[number, number]>): Instances {
  const data = new Float32Array(points.length * INSTANCE_STRIDE);
  for (const [i, [x, y]] of points.entries())
    data.set([x, y, 0, 10, 6, 0, 0, 1], i * INSTANCE_STRIDE);
  return { kind, count: points.length, data };
}
const count = (sets: Selection["near"]) => sets.reduce((s, set) => s + set.count, 0);

describe("visible cells", () => {
  it("covers the view with a one-cell ring", () => {
    const west = lngOf(CELL.x + 0.2);
    const east = lngOf(CELL.x + 1.8);
    const north = latOf(CELL.y + 0.2);
    const south = latOf(CELL.y + 0.8);
    const cells = visibleCells([west, south, east, north]);
    const keys = new Set(cells.map((c) => cellKey(c.x, c.y)));
    for (let x = CELL.x - 1; x <= CELL.x + 2; x++)
      for (let y = CELL.y - 1; y <= CELL.y + 1; y++) expect(keys.has(cellKey(x, y))).toBe(true);
    expect(cells).toHaveLength(12);
  });

  it("caches more cells than a view can show, so visible cells are never evicted", () => {
    expect(MAX_CELLS).toBe(400);
    expect(CELL_CACHE_SIZE).toBeGreaterThan(MAX_CELLS);
  });

  it("lists a world-wide view without enumerating every cell", () => {
    const cells = visibleCells([-180, -85, 180, 85]);
    expect(cells).toHaveLength(400);
  });

  it("caps the count at 400 cells nearest the view centre", () => {
    const cells = visibleCells([
      lngOf(CELL.x - 40),
      latOf(CELL.y + 40),
      lngOf(CELL.x + 40),
      latOf(CELL.y - 40),
    ]);
    expect(cells).toHaveLength(400);
    expect(cells.some((c) => c.x === CELL.x && c.y === CELL.y)).toBe(true);
  });

  it("orders the worker queue from the foreground even below the cell cap", () => {
    const cells = visibleCells(
      [lngOf(CELL.x), latOf(CELL.y + 2), lngOf(CELL.x + 2), latOf(CELL.y)],
      [lngOf(CELL.x + 1.6), latOf(CELL.y + 1.8)],
    );
    expect(cells[0]).toEqual({ x: CELL.x + 1, y: CELL.y + 1 });
  });

  it("keeps the cells under a steeply tilted camera's foreground, not the far horizon", () => {
    // A view reaching 80 cells north of the camera; its foreground sits at the bottom edge.
    const bounds: [number, number, number, number] = [
      lngOf(CELL.x - 10),
      latOf(CELL.y + 1),
      lngOf(CELL.x + 10),
      latOf(CELL.y - 80),
    ];
    const focus: [number, number] = [lngOf(CELL.x + 0.5), latOf(CELL.y + 0.5)];
    const cells = visibleCells(bounds, focus);
    expect(cells).toHaveLength(400);
    const keys = new Set(cells.map((c) => cellKey(c.x, c.y)));
    for (let x = CELL.x - 3; x <= CELL.x + 3; x++)
      for (let y = CELL.y - 3; y <= CELL.y; y++) expect(keys.has(cellKey(x, y))).toBe(true);
    expect(keys.has(cellKey(CELL.x, CELL.y - 70))).toBe(false);
  });

  it("measures nearness from inside the view when the focus falls outside it", () => {
    const bounds: [number, number, number, number] = [
      lngOf(CELL.x - 40),
      latOf(CELL.y + 40),
      lngOf(CELL.x + 40),
      latOf(CELL.y - 40),
    ];
    const cells = visibleCells(bounds, [0, 0]);
    expect(cells).toHaveLength(400);
    expect(cells.every((c) => Math.abs(c.x - CELL.x) <= 41 && Math.abs(c.y - CELL.y) <= 41)).toBe(
      true,
    );
  });
});

describe("instance selection", () => {
  const camera = { lng: lngOf(CELL.x + 0.5), lat: latOf(CELL.y + 0.5) };

  it("takes the nearest instances within each class budget and splits near from far", () => {
    const centre = SIZE / 2;
    const cells = new Map([
      [
        cellKey(CELL.x, CELL.y),
        [
          instances("broadleaf", [
            [centre + 10, centre],
            [centre + 300, centre],
            [centre, centre + 360],
            [centre - 50, centre],
          ]),
          instances("lamp_arm", [
            [centre + 5, centre],
            [centre + 100, centre],
          ]),
        ],
      ],
    ]);
    const selection = selectInstances(cells, camera, { trees: 3, furniture: 1 }, 17);
    expect(count(selection.near)).toBe(4);
    expect(count(selection.far)).toBe(0);
    const near = selection.near.find((s) => s.kind === "broadleaf");
    // The 360 m tree is the farthest and falls outside the budget of three.
    const xs = Array.from({ length: near?.count ?? 0 }, (_, i) => near?.data[i * INSTANCE_STRIDE]);
    expect(xs.sort()).toEqual(
      [centre - 50, centre + 10, centre + 300].map((v) => Math.fround(v)).sort(),
    );
    expect(selection.near.find((s) => s.kind === "lamp_arm")?.count).toBe(1);
    expect(selection.cells).toEqual([{ key: cellKey(CELL.x, CELL.y), x: CELL.x, y: CELL.y }]);
    expect(Array.from(near?.cell ?? [])).toEqual([0, 0, 0]);

    const far = selectInstances(cells, camera, { trees: 10, furniture: 10 }, 17, 200);
    expect(far.far.find((s) => s.kind === "broadleaf")?.count).toBe(2);
  });

  it("orders by distance across cells, including the ring", () => {
    const cells = new Map([
      [cellKey(CELL.x, CELL.y), [instances("conifer", [[SIZE / 2, SIZE / 2]])]],
      [cellKey(CELL.x + 1, CELL.y), [instances("conifer", [[1, SIZE / 2]])]],
      [cellKey(CELL.x + 2, CELL.y), [instances("conifer", [[1, SIZE / 2]])]],
    ]);
    const selection = selectInstances(cells, camera, { trees: 2, furniture: 0 }, 17);
    const conifers = selection.near.find((s) => s.kind === "conifer");
    expect(conifers?.count).toBe(2);
    const usedCells = new Set(Array.from(conifers?.cell ?? []).map((i) => selection.cells[i]?.x));
    expect(usedCells).toEqual(new Set([CELL.x, CELL.x + 1]));
  });

  it("keeps the same equal-distance winner as the foreground queue turns", () => {
    const bounds: [number, number, number, number] = [
      lngOf(35198),
      latOf(21493),
      lngOf(35201),
      latOf(21492),
    ];
    const centre = { lng: lngOf(35199), lat: latOf(21492.5) };
    for (const focus of [35198.1, 35200.1]) {
      const order = visibleCells(bounds, [lngOf(focus), centre.lat]);
      const cells = new Map<string, Instances[]>();
      for (const { x, y } of order)
        if (y === 21492 && (x === 35198 || x === 35200))
          cells.set(cellKey(x, y), [instances("signal", [[0, 50]])]);
      expect([...cells.keys()][0]).toBe(cellKey(Math.floor(focus), 21492));
      expect(selectInstances(cells, centre, { trees: 0, furniture: 1 }, 17).cells[0]?.x).toBe(
        35198,
      );
    }
  });

  it("bounds sorting even when a nearer cell arrives last, preserving equal-distance order", () => {
    const centre = SIZE / 2;
    const trees = instances(
      "conifer",
      Array.from({ length: 10_000 }, (_, i) => [centre + 100 - (i % 100), centre]),
    );
    // Different headings make the equal-distance winners distinguishable.
    for (let i = 0; i < trees.count; i++) trees.data[i * INSTANCE_STRIDE + 2] = i;
    const cells = new Map([
      [cellKey(CELL.x + 1, CELL.y), [instances("signal", [[10, 120]])]],
      [cellKey(CELL.x, CELL.y), [trees, instances("signal", [[centre, centre]])]],
    ]);
    const sort = vi.spyOn(Array.prototype, "sort");
    let selection: Selection;
    let largest = 0;
    try {
      selection = selectInstances(cells, camera, { trees: 3, furniture: 1 }, 17);
      largest = Math.max(
        0,
        ...sort.mock.contexts.filter(Array.isArray).map((array) => array.length),
      );
    } finally {
      sort.mockRestore();
    }
    expect(largest).toBeLessThanOrEqual(4);
    const chosen = selection.near.find((s) => s.kind === "conifer");
    expect([chosen?.data[2], chosen?.data[10], chosen?.data[18]]).toEqual([99, 199, 299]);
    expect(selection.cells.map((c) => c.x)).toEqual([CELL.x]);
  });

  it("thins the stable planted subset after the cap without removing mapped trees or signals", () => {
    const trees = instances("broadleaf", [
      [120, 120],
      [121, 120],
      [122, 120],
      [123, 120],
    ]);
    trees.data[5] = 0;
    trees.data[7] = 0;
    trees.data[13] = 3;
    trees.data[15] = 0;
    trees.data[21] = 3;
    trees.data[29] = 0;
    trees.data[31] = 0;
    const cells = new Map([[cellKey(CELL.x, CELL.y), [trees, instances("signal", [[90, 90]])]]]);
    const reduced = selectInstances(cells, camera, { trees: 3, furniture: 1, reduced: true }, 17);
    const kept = reduced.near.find((s) => s.kind === "broadleaf");
    expect(kept?.count).toBe(2);
    expect([kept?.data[0], kept?.data[8]]).toEqual([123, 122]);
    expect(reduced.near.find((s) => s.kind === "signal")?.count).toBe(1);
    expect(count(selectInstances(cells, camera, { trees: 3, furniture: 1 }, 17).near)).toBe(4);
  });

  it("leaves furniture out below zoom 17", () => {
    const cells = new Map([
      [
        cellKey(CELL.x, CELL.y),
        [
          instances("bench", [[SIZE / 2, SIZE / 2]]),
          instances("broadleaf", [[SIZE / 2, SIZE / 2]]),
        ],
      ],
    ]);
    const selection = selectInstances(cells, camera, { trees: 10, furniture: 10 }, 16.5);
    expect(selection.near.map((s) => s.kind)).toEqual(["broadleaf"]);
  });
});
