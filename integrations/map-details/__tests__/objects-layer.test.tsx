import { mercatorOrigin } from "@openmapx/core";
import { Color, type InstancedMesh, Matrix4 } from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INSTANCE_STRIDE, type ModelKind } from "../web/derive/forest";
import { EARTH_CIRCUMFERENCE_M, tileCentreLat } from "../web/derive/units";
import { type Selection, selectInstances } from "../web/selection";

const fake = vi.hoisted(() => {
  const state = { fail: false, renderers: [] as FakeRenderer[], calls: [] as string[] };
  class FakeRenderer {
    autoClear = true;
    resetState = vi.fn(() => state.calls.push("reset"));
    render = vi.fn(() => state.calls.push("render"));
    dispose = vi.fn();
    private readonly context: unknown;
    constructor(parameters: { context?: unknown } = {}) {
      if (state.fail) throw new Error("WebGL unavailable");
      this.context = parameters.context;
      state.renderers.push(this);
    }
    getContext() {
      return this.context;
    }
  }
  return { state, FakeRenderer };
});

vi.mock("three", async (original) => ({
  ...(await original<typeof import("three")>()),
  WebGLRenderer: fake.FakeRenderer,
}));

import { ROLE_COLOURS } from "../web/models";
import {
  MapDetailsObjectsLayer,
  OBJECTS_LAYER_ID,
  type ObjectLighting,
} from "../web/objects-layer";
import { createMapDetailsScene } from "../web/scene";

const CELL = { key: "35209/21492", x: 35209, y: 21492 };
const N = 2 ** 16;
const ORIGIN: [number, number] = [
  ((CELL.x + 0.5) / N) * 360 - 180,
  (Math.atan(Math.sinh(Math.PI * (1 - (2 * (CELL.y + 0.5)) / N))) * 180) / Math.PI,
];
const SIZE = (EARTH_CIRCUMFERENCE_M * Math.cos((tileCentreLat(16, CELL.y) * Math.PI) / 180)) / N;
const LIGHT: ObjectLighting = {
  direction: [0.3, -0.4, 0.8],
  color: "#ffffff",
  intensity: 1,
  ambientColor: "#ffffff",
  ambientIntensity: 0.1,
  night: false,
};

function selected(
  kind: ModelKind,
  rows: Array<[number, number, number]>,
): Selection["near"][number] {
  const data = new Float32Array(rows.length * INSTANCE_STRIDE);
  for (const [i, [x, y, mapped]] of rows.entries())
    data.set([x, y, 0, 10, 6, 0, 0.05, mapped], i * INSTANCE_STRIDE);
  return { kind, count: rows.length, data, cell: new Uint16Array(rows.length) };
}
function selection(...near: Selection["near"]): Selection {
  return { near, far: [], cells: [CELL] };
}

function fakeMap() {
  return {
    getZoom: () => 17,
    getCanvas: () => ({ clientWidth: 800, clientHeight: 600 }) as HTMLCanvasElement,
    triggerRepaint: vi.fn(),
  };
}
const renderArgs = (projectionTransition = 0) =>
  ({
    defaultProjectionData: {
      mainMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      projectionTransition,
    },
  }) as never;

function setup() {
  const onUnsupported = vi.fn();
  const layer = new MapDetailsObjectsLayer({ lighting: LIGHT, onUnsupported });
  const map = fakeMap();
  const gl = {} as WebGL2RenderingContext;
  layer.onAdd(map as never, gl);
  return { layer, map, gl, onUnsupported };
}
const mesh = (layer: MapDetailsObjectsLayer, key: string) =>
  layer.instancedMeshes().get(key) as InstancedMesh;
const zOf = (m: InstancedMesh, i: number) => m.instanceMatrix.array[i * 16 + 14] as number;

afterEach(() => {
  fake.state.renderers.length = 0;
  fake.state.calls.length = 0;
  fake.state.fail = false;
});

describe("MapDetailsObjectsLayer", () => {
  it("is a 3D custom layer with a fixed id", () => {
    const { layer } = setup();
    expect(layer).toMatchObject({ id: OBJECTS_LAYER_ID, type: "custom", renderingMode: "3d" });
    expect(OBJECTS_LAYER_ID).toBe("openmapx-map-details-objects");
  });

  it("reuses its renderer for the same context and makes a new one for a new context", () => {
    const { layer, map, gl } = setup();
    layer.onAdd(map as never, gl);
    expect(fake.state.renderers).toHaveLength(1);
    layer.onAdd(map as never, {} as WebGL2RenderingContext);
    expect(fake.state.renderers).toHaveLength(2);
    expect(fake.state.renderers[0]?.dispose).toHaveBeenCalled();
    expect(fake.state.renderers[1]?.autoClear).toBe(false);
  });

  it("resets GL state around each draw and never asks for a repaint from render", () => {
    const { layer, map, gl } = setup();
    layer.setInstances(selection(selected("broadleaf", [[10, 10, 0]])), ORIGIN);
    map.triggerRepaint.mockClear();
    layer.render(gl, renderArgs());
    expect(fake.state.calls).toEqual(["reset", "render", "reset"]);
    expect(map.triggerRepaint).not.toHaveBeenCalled();
  });

  it("skips frames during the globe transition", () => {
    const { layer, gl } = setup();
    layer.render(gl, renderArgs(0.5));
    expect(fake.state.calls).toEqual([]);
  });

  it("repaints only when instances or lighting change", () => {
    const { layer, map } = setup();
    layer.setLighting(LIGHT);
    expect(map.triggerRepaint).not.toHaveBeenCalled();
    layer.setInstances(selection(selected("broadleaf", [[10, 10, 0]])), ORIGIN);
    layer.setLighting({ ...LIGHT, intensity: 0.5 });
    expect(map.triggerRepaint).toHaveBeenCalledTimes(2);
  });

  it("takes all selected heights together in one layout", () => {
    const { layer, map } = setup();
    const set = selected("broadleaf", [
      [10, 10, 0],
      [20, 20, 0],
    ]);
    set.cell[1] = 1;
    const trees = selection(set);
    trees.cells.push({ key: "35210/21492", x: 35210, y: 21492 });
    layer.setInstances(trees, ORIGIN);
    const tree = mesh(layer, "broadleaf|near");
    const version = tree.instanceMatrix.version;
    map.triggerRepaint.mockClear();
    layer.setInstances(
      trees,
      ORIGIN,
      new Map([
        [CELL.key, new Float32Array(81).fill(33)],
        ["35210/21492", new Float32Array(81).fill(84)],
      ]),
    );
    expect([zOf(tree, 0), zOf(tree, 1)]).toEqual([33, 84]);
    expect(tree.instanceMatrix.version).toBe(version + 1);
    expect(map.triggerRepaint).toHaveBeenCalledOnce();
  });

  function frame(rotation = 0, z = 0, depth = 200, shift = 0) {
    const o = mercatorOrigin(...ORIGIN);
    const k = 1 / o.metersToUnits;
    const mainMatrix = new Matrix4()
      .makeScale(1 / 30, 1 / 110, 1 / depth)
      .multiply(new Matrix4().makeRotationZ(rotation))
      .multiply(new Matrix4().makeTranslation(-shift, 0, -z))
      .multiply(new Matrix4().makeScale(k, -k, k))
      .multiply(new Matrix4().makeTranslation(-o.x, -o.y, 0));
    return {
      defaultProjectionData: { mainMatrix: mainMatrix.elements, projectionTransition: 0 },
    } as never;
  }

  it("keeps a visible road node flat when its only kerbside signal head is clipped", () => {
    const { layer, gl } = setup();
    const report = vi.fn();
    layer.setSignalReporter(report);
    // The node is 2 m inside the right edge, but the only pole is 3.25 m farther east.
    const pole = selected("signal", [[SIZE / 2 + 31.25, SIZE / 2, 1]]);
    pole.data[3] = 3.5;
    pole.signalNodes = new Float32Array([SIZE / 2 + 28, SIZE / 2]);
    layer.setInstances(selection(pole), ORIGIN);
    layer.render(gl, frame());
    expect(report.mock.calls.every(([keys]) => !keys.size)).toBe(true);
    layer.render(gl, frame(Math.PI / 2));
    expect(report.mock.calls.at(-1)?.[0].size).toBe(1);
    const count = report.mock.calls.length;
    layer.render(gl, frame(Math.PI / 2 + 0.01));
    layer.setInstances(selection(pole), ORIGIN);
    layer.render(gl, frame(Math.PI / 2));
    expect(report).toHaveBeenCalledTimes(count);
    layer.render(gl, frame());
    expect(report).toHaveBeenLastCalledWith(new Set());
    // Clip the actual head above the viewport while the base remains in it.
    layer.render(gl, frame(Math.PI / 2, 0, 1));
    expect(report).toHaveBeenLastCalledWith(new Set());
  });

  describe("forest visibility", () => {
    function grove(x: number, y: number, n = 160) {
      return Array.from({ length: n }, (): [number, number, number] => [
        SIZE / 2 + x,
        SIZE / 2 + y,
        0,
      ]);
    }

    it("reuses the same batches and uploads only on visibility changes across a rotation", () => {
      const { layer, gl } = setup();
      const trees = selected("broadleaf", [
        ...grove(90, 5),
        ...grove(5, 90),
        [SIZE / 2 + 150, SIZE / 2 + 150, 1],
      ]);
      trees.data[6] = -0.1;
      layer.setInstances(selection(trees, selected("signal", [[10, 10, 1]])), ORIGIN);
      const batch = mesh(layer, "broadleaf|near");
      const shadows = layer.shadowMesh();
      const matrices = batch.instanceMatrix.array;
      layer.render(gl, frame());
      expect(batch.count).toBe(161);
      expect(shadows.count).toBe(161);
      expect(matrices[12]).toBeCloseTo(5, 2);
      expect(batch.instanceColor?.array[0]).toBeCloseTo(1.05, 3);
      const version = batch.instanceMatrix.version;
      layer.render(gl, frame(0.01));
      expect(batch.instanceMatrix.version).toBe(version);
      layer.render(gl, frame(Math.PI / 2));
      expect(batch.count).toBe(161);
      expect(shadows.count).toBe(161);
      expect(matrices[12]).toBeCloseTo(90, 2);
      expect(shadows.instanceMatrix.array[12]).toBeCloseTo(90, 2);
      expect(batch.instanceColor?.array[0]).toBeCloseTo(0.9, 3);
      expect(batch.instanceMatrix.array).toBe(matrices);
      expect(mesh(layer, "signal|near").count).toBe(1);
      expect(layer.drewMapped()).toBe(true);
      expect(layer.instancedMeshes().size).toBe(2);
      layer.render(gl, frame());
      expect(matrices[12]).toBeCloseTo(5, 2);
    });

    it("keeps the projected disc and the actual crown height with a margin and rebuilds on terrain changes", () => {
      const { layer, gl } = setup();
      // x=53 is beyond the 30 m edge and 16 m guard, but its 15.6 m disc reaches both.
      const trees = selected("conifer", [...grove(53, 0), ...grove(145, 0)]);
      for (let i = 0; i < trees.count; i++) {
        trees.data[i * INSTANCE_STRIDE + 3] = 30;
        trees.data[i * INSTANCE_STRIDE + 4] = 12;
      }
      const chosen = selection(trees);
      layer.setInstances(chosen, ORIGIN, new Map([[CELL.key, new Float32Array(81).fill(85)]]));
      const batch = mesh(layer, "conifer|near");
      layer.render(gl, frame(0, 130, 3));
      expect(batch.count).toBe(160);
      expect(zOf(batch, 0)).toBeCloseTo(85, 1);
      expect(layer.shadowMesh().count).toBe(160);
      layer.setInstances(chosen, ORIGIN, new Map([[CELL.key, new Float32Array(81).fill(2)]]));
      layer.render(gl, frame(0, 130, 3));
      expect(batch.count).toBe(0);
      expect(layer.shadowMesh().count).toBe(0);
      layer.setInstances(selection(selected("conifer", grove(0, 0))), ORIGIN);
      layer.render(gl, frame());
      expect(batch.count).toBe(160);
      expect(zOf(batch, 0)).toBeCloseTo(0, 1);
    });

    it("bypasses low savings and reconsiders after a pan", () => {
      const { layer, gl } = setup();
      layer.setInstances(
        selection(selected("broadleaf", [...grove(0, 0), ...grove(150, 0, 1)])),
        ORIGIN,
      );
      const batch = mesh(layer, "broadleaf|near");
      const v = batch.instanceMatrix.version;
      layer.render(gl, frame());
      expect(batch.count).toBe(161);
      expect(batch.instanceMatrix.version).toBe(v);
      layer.render(gl, frame(0, 0, 200, 150));
      expect(batch.count).toBe(1);
    });
  });

  it("draws the contact discs before the trees", () => {
    const { layer } = setup();
    layer.setInstances(selection(selected("broadleaf", [[10, 10, 0]])), ORIGIN);
    const shadows = layer.shadowMesh();
    expect(shadows.count).toBe(1);
    expect(shadows.renderOrder).toBeLessThan(mesh(layer, "broadleaf|near").renderOrder);
  });

  it("frees the old disc geometry when the shadow mesh grows", () => {
    const { layer } = setup();
    const before = layer.shadowMesh();
    let freed = false;
    before.geometry.addEventListener("dispose", () => {
      freed = true;
    });
    const many = Array.from({ length: 40 }, (_, i): [number, number, number] => [i * 2, 10, 0]);
    layer.setInstances(selection(selected("broadleaf", many)), ORIGIN);
    expect(layer.shadowMesh()).not.toBe(before);
    expect(layer.shadowMesh().count).toBe(40);
    expect(freed).toBe(true);
  });

  it("hides a cell while its terrain loads and grounds it on the sampled grid", () => {
    const { layer } = setup();
    const chosen = selection(selected("broadleaf", [[SIZE / 2, SIZE / 2, 0]]));
    layer.setInstances(chosen, ORIGIN);
    expect(mesh(layer, "broadleaf|near").count).toBe(1);
    expect(zOf(mesh(layer, "broadleaf|near"), 0)).toBeCloseTo(0, 6);
    layer.setInstances(chosen, ORIGIN, new Map([[CELL.key, "pending"]]));
    expect(mesh(layer, "broadleaf|near").count).toBe(0);
    // A 9 × 9 grid rising 10 m per row northwards: the cell centre sits at 40 m.
    const grid = new Float32Array(81).map((_, i) => Math.floor(i / 9) * 10);
    layer.setInstances(chosen, ORIGIN, new Map([[CELL.key, grid]]));
    expect(mesh(layer, "broadleaf|near").count).toBe(1);
    expect(zOf(mesh(layer, "broadleaf|near"), 0)).toBeCloseTo(40, 1);
  });

  it("hides only planted trees on satellite imagery", () => {
    const { layer } = setup();
    const chosen = selection(
      selected("broadleaf", [
        [10, 10, 0],
        [20, 20, 1],
      ]),
    );
    layer.setInstances(chosen, ORIGIN);
    expect(mesh(layer, "broadleaf|near").count).toBe(2);
    layer.setInstances(chosen, ORIGIN, undefined, true);
    expect(mesh(layer, "broadleaf|near").count).toBe(1);
  });

  it("knows whether it draws OpenStreetMap objects or only planted trees", () => {
    const { layer } = setup();
    expect(layer.drewMapped()).toBe(false);
    layer.setInstances(selection(selected("broadleaf", [[10, 10, 0]])), ORIGIN);
    expect(layer.drewMapped()).toBe(false);
    const chosen = selection(selected("lamp_arm", [[10, 10, 1]]));
    layer.setInstances(chosen, ORIGIN);
    expect(layer.drewMapped()).toBe(true);
    layer.setInstances(chosen, ORIGIN, new Map([[CELL.key, "pending"]]));
    expect(layer.drewMapped()).toBe(false);
  });

  it("withdraws only stale signal cells immediately while waiting for a terrain batch", () => {
    const { layer, gl } = setup();
    const report = vi.fn();
    layer.setSignalReporter(report);
    const signal = selected("signal", [
      [10, 20, 1],
      [10, 20, 1],
    ]);
    signal.signalNodes = new Float32Array([10, 20, 10, 20]);
    signal.cell[1] = 1;
    const chosen = selection(signal);
    chosen.cells.push({ key: "35210/21492", x: 35210, y: 21492 });
    const grids = new Map([
      [CELL.key, new Float32Array(81).fill(22)],
      ["35210/21492", new Float32Array(81).fill(22)],
    ]);
    layer.setInstances(chosen, ORIGIN, grids);
    layer.render(gl, renderArgs());
    expect(report.mock.calls.at(-1)?.[0].size).toBe(2);
    grids.delete(CELL.key);
    layer.invalidateSignalGround(grids);
    expect(report.mock.calls.at(-1)?.[0].size).toBe(1);
    layer.render(gl, renderArgs());
    expect(report.mock.calls.at(-1)?.[0].size).toBe(1);
    // A tile event between a replacement layout and its first frame cannot
    // grant coverage for a new pole that has never been drawn.
    signal.signalNodes[2] = 45;
    layer.setInstances(chosen, ORIGIN, grids);
    layer.invalidateSignalGround(grids);
    expect(report).toHaveBeenLastCalledWith(new Set());
    layer.render(gl, renderArgs());
    expect(report.mock.calls.at(-1)?.[0].size).toBe(1);
    layer.invalidateSignalGround();
    layer.render(gl, renderArgs());
    expect(report).toHaveBeenLastCalledWith(new Set());
  });

  it("reports selected, grounded signal nodes once after drawing and restores fallback when detached", () => {
    const { layer, gl, map } = setup();
    const report = vi.fn();
    layer.setSignalReporter(report);
    const signals = selected("signal", [
      [10, 10, 1],
      [SIZE / 2 + 3, SIZE / 2, 1],
    ]);
    const chosen = selectInstances(
      new Map([
        [CELL.key, [{ ...signals, signalNodes: new Float32Array([10, 10, SIZE / 2, SIZE / 2]) }]],
      ]),
      { lng: ORIGIN[0], lat: ORIGIN[1] },
      { trees: 0, furniture: 1 },
      17,
    );
    layer.setInstances(chosen, ORIGIN);
    layer.setInstances(chosen, ORIGIN, new Map([[CELL.key, "pending"]]));
    layer.render(gl, renderArgs());
    expect(report.mock.calls.every(([keys]) => !keys.size)).toBe(true);
    layer.setInstances(chosen, ORIGIN, new Map([[CELL.key, new Float32Array(81).fill(60)]]));
    expect(report.mock.calls.every(([keys]) => !keys.size)).toBe(true);
    layer.render(gl, renderArgs());
    const centreKey = ORIGIN.map((v) => v.toFixed(5)).join(",");
    expect(report).toHaveBeenLastCalledWith(new Set([centreKey]));
    const count = report.mock.calls.length;
    layer.render(gl, renderArgs());
    expect(report).toHaveBeenCalledTimes(count);
    layer.onRemove();
    expect(report).toHaveBeenLastCalledWith(new Set());
    layer.onAdd(map as never, gl);
    layer.render(gl, renderArgs());
    expect(report).toHaveBeenLastCalledWith(new Set([centreKey]));
    layer.dispose();
    expect(report).toHaveBeenLastCalledWith(new Set());
  });

  it("switches to the night palette with an ambient floor", () => {
    const { layer } = setup();
    layer.setInstances(selection(selected("signal", [[10, 10, 1]])), ORIGIN);
    layer.setLighting({ ...LIGHT, night: true, ambientIntensity: 0.01 });
    const geometry = mesh(layer, "signal|near").geometry;
    const role = geometry.getAttribute("role");
    const colour = geometry.getAttribute("color");
    const lens = Array.from({ length: role.count }, (_, i) => i).find(
      (i) => role.getX(i) === 4,
    ) as number;
    const warm = new Color(ROLE_COLOURS.night.lens);
    expect(colour.getX(lens)).toBeCloseTo(warm.r, 5);
    expect(layer.ambientIntensity()).toBeGreaterThanOrEqual(0.3);
  });

  it("reports an unsupported context once", () => {
    fake.state.fail = true;
    const onUnsupported = vi.fn();
    const layer = new MapDetailsObjectsLayer({ lighting: LIGHT, onUnsupported });
    layer.onAdd(fakeMap() as never, {} as WebGL2RenderingContext);
    layer.onAdd(fakeMap() as never, {} as WebGL2RenderingContext);
    expect(onUnsupported).toHaveBeenCalledTimes(1);
  });

  it("is created by the scene module", () => {
    const { layer } = createMapDetailsScene({ lighting: LIGHT, onUnsupported: vi.fn() });
    expect(layer).toBeInstanceOf(MapDetailsObjectsLayer);
  });
});
