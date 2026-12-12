import { createOverlayStore, useLayerStore, useNavigationStore } from "@openmapx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { layerRegistrations } from "@/integration-api/map/layerStack";
import { useNavigationSceneStore } from "@/integration-api/map/navigationScene";
import {
  NEUTRAL_SCENE_LIGHT,
  NIGHT_SCENE_LIGHT,
  sunVector,
  useSceneLightStore,
} from "@/integration-api/map/sceneLight";
import { act, createFakeMap, type FakeMap, render } from "@/test";
import { INSTANCE_STRIDE, type Instances } from "../web/derive/forest";
import type { Selection } from "../web/selection";
import type { ObjectsQuery } from "../web/worker-client";

let fake: FakeMap;
let mapRef: { current: FakeMap["map"] };
const env = vi.hoisted(() => ({ streetDetailTilesUrl: "/tiles/data/street_detail.json" }));
const detail = vi.hoisted(() => ({ reduced: false }));
vi.mock("@/integration-api/map/sceneQuality", () => ({
  useReducedSceneDetail: () => detail.reduced,
}));
const hooks = vi.hoisted(() => ({
  calls: [] as Array<{
    key: string;
    visible: boolean;
    options?: { resolveCustomContributors?: () => readonly { sourceId: string }[] };
  }>,
}));
const worker = vi.hoisted(() => ({
  queries: [] as Array<{
    query: ObjectsQuery;
    signal?: AbortSignal;
    resolve(v: Instances[] | null): void;
    reject(error: Error): void;
  }>,
}));
const sceneMock = vi.hoisted(() => ({
  created: 0,
  options: undefined as undefined | { lighting: Record<string, unknown> },
  layer: undefined as unknown as Record<string, ReturnType<typeof vi.fn> | string>,
  mapped: false,
}));

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, mapReady: true, styleVersion: 0 }),
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => env,
  useOptionalEnv: () => env,
}));
vi.mock("@/integration-api/map/offlinePackage", () => ({ useOfflinePackageActive: () => false }));
vi.mock("@/integration-api/overlay/useRenderedMapAttributions", () => ({
  useRenderedMapAttributions: (
    key: string,
    _layers: readonly string[],
    visible: boolean,
    options?: never,
  ) => {
    hooks.calls.push({ key, visible, options });
  },
}));
vi.mock("@openmapx/integration-framework/react", async () => {
  const manifest = (await import("../manifest.json")).default;
  return {
    useIntegrationRegistry: () => ({
      findDataSource: (id: string) => manifest.dataSources.find((s) => s.sourceId === id),
    }),
  };
});
vi.mock("../web/paint-protocol", async (original) => ({
  ...(await original<typeof import("../web/paint-protocol")>()),
  ensurePaintProtocol: vi.fn(),
}));
vi.mock("../web/worker-client", async (original) => ({
  absoluteTemplate: (await original<typeof import("../web/worker-client")>()).absoluteTemplate,
  createMapDetailsWorker: () => ({
    paint: vi.fn(async () => null),
    objects: (query: ObjectsQuery, signal?: AbortSignal) =>
      new Promise<Instances[] | null>((resolve, reject) => {
        // Allow a late result to race with cancellation.
        worker.queries.push({ query, signal, resolve, reject });
      }),
    dispose: vi.fn(),
  }),
}));
vi.mock("../web/scene", () => ({
  createMapDetailsScene: (options: typeof sceneMock.options) => {
    sceneMock.created += 1;
    sceneMock.options = options;
    sceneMock.layer = {
      id: "openmapx-map-details-objects",
      type: "custom",
      renderingMode: "3d",
      onAdd: vi.fn(),
      render: vi.fn(),
      setInstances: vi.fn(),
      setLighting: vi.fn(),
      setSignalReporter: vi.fn(),
      invalidateSignalGround: vi.fn(),
      drewMapped: vi.fn(() => sceneMock.mapped),
      dispose: vi.fn(),
    };
    return { layer: sceneMock.layer };
  },
}));

import { MapDetailsLayer } from "../map-layer";

const buildings = createOverlayStore({ overlayId: "3d-buildings", extra: {} });
const OBJECTS = "openmapx-map-details-objects";
const CENTER = { lng: 13.41, lat: 52.52 };

async function flush() {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await Promise.resolve();
    });
}
async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
  await flush();
}
async function activate() {
  act(() => buildings.setState({ panelOpen: true, layerVisible: true }));
  await flush();
  await advance(200);
}
const lastSelection = () =>
  (sceneMock.layer.setInstances as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as
    | Selection
    | undefined;
function instances(mapped: number): Instances[] {
  const data = new Float32Array(INSTANCE_STRIDE);
  data.set([100, 100, 0, 6, 6, 0, 0, mapped]);
  return [{ kind: mapped ? "lamp_arm" : "broadleaf", count: 1, data }];
}

beforeEach(() => {
  vi.useFakeTimers();
  detail.reduced = false;
  env.streetDetailTilesUrl = "/tiles/data/street_detail.json";
  hooks.calls = [];
  worker.queries = [];
  sceneMock.created = 0;
  sceneMock.mapped = false;
  useSceneLightStore.setState({ light: NEUTRAL_SCENE_LIGHT });
  fake = createFakeMap({
    zoom: 17,
    pitch: 60,
    center: CENTER,
    bounds: { west: 13.405, south: 52.517, east: 13.415, north: 52.523 },
  });
  fake.map.addSource("openmaptiles", {
    type: "vector",
    tiles: ["https://tiles.example/{z}/{x}/{y}.pbf"],
    maxzoom: 14,
  } as never);
  fake.map.addLayer({
    id: "landcover-wood",
    type: "fill",
    source: "openmaptiles",
    "source-layer": "landcover",
  } as never);
  mapRef = { current: fake.map };
  buildings.setState({ panelOpen: false, layerVisible: false });
  useNavigationStore.setState({ status: "idle" });
  useLayerStore.setState({ activeLayer: "default" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ tiles: ["https://maps.example/street/{z}/{x}/{y}.pbf"] })),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("objects wiring", () => {
  it("defers street data and the renderer at z12 until details can appear", async () => {
    fake.state.zoom = 12;
    render(<MapDetailsLayer />);
    await activate();
    expect(sceneMock.created).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    fake.state.zoom = 16;
    act(() => fake.emit("moveend"));
    await advance(300);
    expect(sceneMock.created).toBe(1);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not import the renderer with no usable source, then picks up a late basemap", async () => {
    env.streetDetailTilesUrl = "";
    fake.map.removeSource("openmaptiles");
    render(<MapDetailsLayer />);
    await activate();
    expect(sceneMock.created).toBe(0);
    fake.map.addSource("openmaptiles", {
      type: "vector",
      tiles: ["https://tiles.example/{z}/{x}/{y}.pbf"],
    } as never);
    act(() => fake.emit("sourcedata", { sourceId: "openmaptiles", sourceDataType: "metadata" }));
    await advance(300);
    expect(sceneMock.created).toBe(1);
  });

  it("loads the scene module only on first activation and adds its layer", async () => {
    render(<MapDetailsLayer />);
    await flush();
    expect(sceneMock.created).toBe(0);
    await activate();
    expect(sceneMock.created).toBe(1);
    expect(fake.state.layers.has(OBJECTS)).toBe(true);
  });

  it("re-adds the objects layer once after a style swap", async () => {
    render(<MapDetailsLayer />);
    await activate();
    const before = fake.state.counts.addLayer.get(OBJECTS) ?? 0;
    act(() => fake.map.setStyle({ version: 8, sources: {}, layers: [] }));
    await flush();
    expect(fake.state.counts.addLayer.get(OBJECTS)).toBe(before + 1);
  });

  describe("scene slot", () => {
    const slotOf = () => layerRegistrations().find((r) => r.id === OBJECTS);
    afterEach(() => {
      act(() => useNavigationSceneStore.getState().setActive(false));
    });

    it("adds its layer in scene-3d while the navigation scene is active", async () => {
      act(() => useNavigationSceneStore.getState().setActive(true));
      render(<MapDetailsLayer />);
      await activate();
      expect(slotOf()).toMatchObject({ slot: "scene-3d", order: 13 });
    });

    it("moves back to area-overlays when it ends", async () => {
      render(<MapDetailsLayer />);
      await activate();
      expect(slotOf()?.slot).toBe("area-overlays");
      act(() => useNavigationSceneStore.getState().setActive(true));
      expect(slotOf()?.slot).toBe("scene-3d");
      act(() => useNavigationSceneStore.getState().setActive(false));
      expect(slotOf()).toMatchObject({ slot: "area-overlays", order: 13 });
    });

    it("a style swap during 3D navigation re-adds it in scene-3d", async () => {
      act(() => useNavigationSceneStore.getState().setActive(true));
      render(<MapDetailsLayer />);
      await activate();
      act(() => fake.map.setStyle({ version: 8, sources: {}, layers: [] }));
      await flush();
      expect(fake.state.layers.has(OBJECTS)).toBe(true);
      expect(slotOf()?.slot).toBe("scene-3d");
    });
  });

  it("releases the scene 30 s after deactivation", async () => {
    render(<MapDetailsLayer />);
    await activate();
    act(() => buildings.setState({ panelOpen: false, layerVisible: false }));
    await flush();
    expect(fake.state.layers.has(OBJECTS)).toBe(false);
    await advance(29_000);
    expect(sceneMock.layer.dispose).not.toHaveBeenCalled();
    await advance(1_500);
    expect(sceneMock.layer.dispose).toHaveBeenCalledTimes(1);
  });

  it("asks the worker for each visible cell with the forest and street templates", async () => {
    render(<MapDetailsLayer />);
    await activate();
    expect(worker.queries.length).toBeGreaterThan(0);
    for (const { query } of worker.queries) {
      expect(query.basemapTemplates).toEqual(["https://tiles.example/{z}/{x}/{y}.pbf"]);
      expect(query.basemapMaxzoom).toBe(14);
      expect(query.streetTemplate).toBe("https://maps.example/street/{z}/{x}/{y}.pbf");
    }
  });

  it("plants forests without street detail", async () => {
    env.streetDetailTilesUrl = "";
    render(<MapDetailsLayer />);
    await activate();
    expect(worker.queries.length).toBeGreaterThan(0);
    expect(worker.queries.every(({ query }) => query.streetTemplate === null)).toBe(true);
  });

  it("asks again with the street template once a late TileJSON arrives", async () => {
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      ),
    );
    render(<MapDetailsLayer />);
    await activate();
    expect(worker.queries.length).toBeGreaterThan(0);
    expect(worker.queries.every(({ query }) => query.streetTemplate === null)).toBe(true);
    const before = worker.queries.length;
    answer(Response.json({ tiles: ["https://maps.example/street/{z}/{x}/{y}.pbf"] }));
    await flush();
    const later = worker.queries.slice(before);
    expect(later.length).toBeGreaterThan(0);
    expect(
      later.every(
        ({ query }) => query.streetTemplate === "https://maps.example/street/{z}/{x}/{y}.pbf",
      ),
    ).toBe(true);
  });

  it("rebuilds after the camera settles and ignores superseded answers", async () => {
    render(<MapDetailsLayer />);
    await activate();
    const first = worker.queries.slice();
    fake.state.center = { lng: 13.53, lat: 52.52 };
    fake.state.bounds = { west: 13.525, south: 52.517, east: 13.535, north: 52.523 };
    act(() => fake.emit("moveend"));
    await advance(100);
    expect(worker.queries.length).toBe(first.length);
    await advance(100);
    expect(worker.queries.length).toBeGreaterThan(first.length);
    expect(first.every(({ signal }) => signal?.aborted)).toBe(true);
    // Return before the cancelled requests settle. Their answers must neither
    // draw stale results nor remove the new pending requests for these cells.
    fake.state.center = CENTER;
    fake.state.bounds = { west: 13.405, south: 52.517, east: 13.415, north: 52.523 };
    act(() => fake.emit("moveend"));
    await advance(200);
    const count = worker.queries.length;
    const calls = (sceneMock.layer.setInstances as ReturnType<typeof vi.fn>).mock.calls.length;
    for (const { resolve } of first) resolve(instances(1));
    await advance(300);
    expect((sceneMock.layer.setInstances as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      calls,
    );
    act(() => fake.emit("moveend"));
    await advance(200);
    expect(worker.queries).toHaveLength(count);
    expect(lastSelection()?.cells).toHaveLength(0);
  });

  it("keeps slow cells in flight across repeated stops and accepts their answers", async () => {
    render(<MapDetailsLayer />);
    await activate();
    const first = worker.queries.slice();
    for (let i = 0; i < 2; i++) {
      act(() => fake.emit("moveend"));
      await advance(1000);
    }
    expect(worker.queries).toHaveLength(first.length);
    expect(first.every(({ signal }) => !signal?.aborted)).toBe(true);
    first[0]?.resolve(instances(1));
    await flush();
    await advance(300);
    expect(lastSelection()?.cells).toHaveLength(1);
  });

  it("cancels only the outgoing column before requesting the new foreground", async () => {
    const { unmount } = render(<MapDetailsLayer />);
    await activate();
    const first = worker.queries.slice();
    const columns = first.map(({ query }) => query.cellX);
    const west = Math.min(...columns);
    const east = Math.max(...columns);
    // Pan one z16 cell east, then settle over the same cells.
    fake.state.center = { lng: 13.4155, lat: 52.52 };
    fake.state.bounds = { west: 13.4105, south: 52.517, east: 13.4205, north: 52.523 };
    act(() => {
      fake.emit("move");
      fake.emit("moveend");
    });
    await advance(200);
    for (const { query, signal } of first) expect(signal?.aborted).toBe(query.cellX === west);
    const incoming = worker.queries.slice(first.length);
    expect(incoming).toHaveLength(columns.filter((x) => x === west).length);
    expect(incoming.every(({ query }) => query.cellX === east + 1)).toBe(true);
    unmount();
    expect(worker.queries.every(({ signal }) => signal?.aborted)).toBe(true);
  });

  it("retries null and failed cells on the next rebuild without disturbing other cells", async () => {
    render(<MapDetailsLayer />);
    await activate();
    const first = worker.queries.slice();
    first[0]?.resolve(null);
    first[1]?.reject(new Error("worker unavailable"));
    first[2]?.resolve([]);
    await flush();
    await advance(300);
    expect(worker.queries).toHaveLength(first.length);
    act(() => fake.emit("moveend"));
    await advance(200);
    expect(worker.queries.slice(first.length).map(({ query }) => query)).toEqual([
      first[0]?.query,
      first[1]?.query,
    ]);
  });

  it("keeps partial objects through failed retries and stops requesting a recovered cell", async () => {
    render(<MapDetailsLayer />);
    await activate();
    const first = worker.queries.slice();
    first[0]?.resolve(Object.assign(instances(0), { partial: true }));
    first[1]?.resolve([]);
    await flush();
    const kinds = () =>
      [...(lastSelection()?.near ?? []), ...(lastSelection()?.far ?? [])].map((s) => s.kind).sort();
    const rebuild = async () => {
      act(() => fake.emit("moveend"));
      await advance(160);
    };
    await rebuild();
    expect(worker.queries).toHaveLength(first.length);
    await advance(1000);
    expect(kinds()).toEqual(["broadleaf"]);
    expect(worker.queries).toHaveLength(first.length);
    await rebuild();
    expect(worker.queries.slice(first.length).map(({ query }) => query)).toEqual([first[0]?.query]);
    expect(kinds()).toEqual(["broadleaf"]);
    worker.queries.at(-1)?.reject(new Error("disconnected"));
    await flush();
    await rebuild();
    await rebuild();
    expect(worker.queries).toHaveLength(first.length + 1);
    expect(kinds()).toEqual(["broadleaf"]);

    // A long outage must still allow recovery within a bounded interval.
    for (let attempt = 0; attempt < 9; attempt++) {
      await advance(30_000);
      await rebuild();
      expect(worker.queries).toHaveLength(first.length + attempt + 2);
      worker.queries.at(-1)?.resolve(Object.assign(instances(0), { partial: true }));
      await flush();
    }
    await advance(30_000);
    await rebuild();
    const recovered = worker.queries.length;
    worker.queries.at(-1)?.resolve([...instances(0), ...instances(1)]);
    await flush();
    await advance(30_000);
    await rebuild();
    expect(kinds()).toEqual(["broadleaf", "lamp_arm"]);
    expect(worker.queries).toHaveLength(recovered);
  });

  it("reselects during a long move even when the cells stay the same", async () => {
    render(<MapDetailsLayer />);
    await activate();
    const initial = lastSelection();
    const count = worker.queries.length;
    fake.state.center = { lng: 13.4105, lat: 52.52 };
    act(() => fake.emit("move"));
    await flush();
    expect(lastSelection()).toBe(initial);
    fake.state.center = { lng: 13.4135, lat: 52.52 };
    fake.state.bounds = { west: 13.408, south: 52.517, east: 13.418, north: 52.523 };
    act(() => fake.emit("move"));
    await flush();
    expect(lastSelection()).not.toBe(initial);
    expect(worker.queries).toHaveLength(count);
  });

  it("selects instances as worker results arrive", async () => {
    render(<MapDetailsLayer />);
    await activate();
    worker.queries[0]?.resolve(instances(0));
    await advance(300);
    const selection = lastSelection();
    expect((selection?.near.length ?? 0) + (selection?.far.length ?? 0)).toBeGreaterThan(0);
  });

  it("responds to sustained pressure and recovery without cancelling the foreground queue", async () => {
    const { rerender } = render(<MapDetailsLayer />);
    await activate();
    const [planted] = instances(0);
    if (!planted) throw Error("missing tree");
    planted.data[5] = 3;
    worker.queries[0]?.resolve([planted, ...instances(1)]);
    await flush();
    await advance(300);
    const kinds = () =>
      [...(lastSelection()?.near ?? []), ...(lastSelection()?.far ?? [])].map((s) => s.kind).sort();
    expect(kinds()).toEqual(["broadleaf", "lamp_arm"]);
    const queryCount = worker.queries.length;
    detail.reduced = true;
    rerender(<MapDetailsLayer />);
    expect(kinds()).toEqual(["lamp_arm"]);
    detail.reduced = false;
    rerender(<MapDetailsLayer />);
    expect(kinds()).toEqual(["broadleaf", "lamp_arm"]);
    expect(worker.queries).toHaveLength(queryCount);
  });

  it("batches only selected terrain, retries pending cells, and drops grids after a pan", async () => {
    fake.state.terrain = { source: "dem" };
    render(<MapDetailsLayer />);
    await activate();
    const draw = sceneMock.layer.setInstances as ReturnType<typeof vi.fn>;
    draw.mockClear();
    worker.queries[0]?.resolve(instances(0));
    worker.queries[1]?.resolve(instances(1));
    worker.queries[2]?.resolve([]);
    await flush();
    await advance(300);
    expect(draw).toHaveBeenCalledTimes(1);
    const grids = () => draw.mock.calls.at(-1)?.[2] as Map<string, unknown>;
    expect([...grids().values()]).toEqual(["pending", "pending"]);
    Object.assign(fake.map, {
      terrain: {
        getElevationAndDEMStateForLngLat: () => ({ demState: "loaded" }),
        getDrawnElevationForLngLat: () => 45,
      },
    });
    act(() => fake.emit("sourcedata", { sourceId: "dem" }));
    await advance(300);
    expect(draw).toHaveBeenCalledTimes(2);
    expect([...grids().values()]).toEqual([
      new Float32Array(81).fill(45),
      new Float32Array(81).fill(45),
    ]);
    fake.state.center = { lng: 14, lat: 52.52 };
    fake.state.bounds = { west: 13.99, south: 52.517, east: 14.01, north: 52.523 };
    act(() => fake.emit("moveend"));
    await advance(300);
    expect(grids().size).toBe(0);
  });

  it("passes the shared scene light, night and satellite through", async () => {
    render(<MapDetailsLayer />);
    await activate();
    expect(sceneMock.options?.lighting).toMatchObject({
      direction: sunVector(NEUTRAL_SCENE_LIGHT),
      night: false,
    });
    act(() => useSceneLightStore.setState({ light: NIGHT_SCENE_LIGHT }));
    await flush();
    expect(sceneMock.layer.setLighting).toHaveBeenLastCalledWith(
      expect.objectContaining({ night: true }),
    );
    const previous = worker.queries.length;
    act(() => useLayerStore.setState({ activeLayer: "satellite" }));
    await flush();
    const onImagery = worker.queries.slice(previous);
    expect(onImagery.length).toBeGreaterThan(0);
    expect(
      onImagery.every((q) => q.query.basemapTemplates.length === 0 && q.query.streetTemplate),
    ).toBe(true);
  });

  describe("navigation mode", () => {
    const enter3dNavigation = () =>
      act(() => {
        useNavigationStore.setState({ status: "navigating" });
        useNavigationSceneStore.getState().setActive(true);
      });
    afterEach(() => {
      act(() => {
        useNavigationSceneStore.getState().setActive(false);
        useNavigationStore.setState({ status: "idle" });
      });
    });

    async function renderTerrainSignal() {
      enter3dNavigation();
      fake.state.terrain = { source: "dem" };
      let height: number | undefined = 45;
      let coverage = {};
      const sample = vi.fn(() => height);
      const changeCoverage = (next: number | undefined) => {
        height = next;
        coverage = {};
      };
      Object.assign(fake.map, {
        terrain: {
          getElevationAndDEMStateForLngLat: () => ({ demState: "loaded" }),
          getDrawnElevationForLngLat: sample,
          getCoverageIndex: () => coverage,
        },
      });
      render(<MapDetailsLayer />);
      await activate();
      const request = worker.queries[0];
      if (!request) throw Error("missing signal cell");
      const { cellX: x, cellY: y } = request.query;
      const data = new Float32Array([100, 100, 0, 3.5, 3.5, 0, 0, 1]);
      request.resolve([
        { kind: "signal", count: 1, data, signalNodes: new Float32Array([100, 100]) },
      ]);
      await flush();
      await advance(300);
      const draw = sceneMock.layer.setInstances as ReturnType<typeof vi.fn>;
      const grid = () => (draw.mock.calls.at(-1)?.[2] as Map<string, unknown>).get(`${x}/${y}`);
      expect(grid()).toEqual(new Float32Array(81).fill(45));
      draw.mockClear();
      return { x, y, changeCoverage, grid, draw, sample };
    }

    it.each([17, 18])(
      "refreshes cached terrain after a move to z%i with no source event",
      async (zoom) => {
        const { changeCoverage, grid, draw, sample } = await renderTerrainSignal();
        const invalidate = sceneMock.layer.invalidateSignalGround;
        // MapLibre emits move before zoom. A jump can rebuild from the previous
        // drawn tiles before the new camera's terrain becomes available.
        fake.state.center = { lng: zoom === 18 ? 13.4135 : 13.4105, lat: 52.52 };
        fake.state.bounds = { west: 13.408, south: 52.517, east: 13.418, north: 52.523 };
        fake.state.zoom = zoom;
        act(() => {
          fake.emit("move");
          if (zoom === 18) fake.emit("zoom");
          fake.emit("moveend");
        });
        draw.mockClear();
        changeCoverage(undefined);
        act(() => fake.emit("render"));
        await advance(300);
        expect(grid()).toBe("pending");
        expect(invalidate).toHaveBeenCalledOnce();
        expect(draw).toHaveBeenCalledOnce();

        // Another pan restores a cached exact tile, even before moveend.
        fake.state.center = { lng: fake.state.center.lng + 0.0001, lat: 52.52 };
        act(() => {
          fake.emit("move");
          changeCoverage(82);
          fake.emit("render");
        });
        await advance(300);
        expect(grid()).toEqual(new Float32Array(81).fill(82));
        expect(draw).toHaveBeenCalledTimes(2);
        sample.mockClear();
        act(() => {
          fake.emit("move");
          fake.emit("render");
          fake.emit("render");
          fake.emit("render");
        });
        await advance(500);
        expect(sample).not.toHaveBeenCalled();
        expect(draw).toHaveBeenCalledTimes(2);
      },
    );

    it("resamples once on settling when the terrain exposes no coverage index", async () => {
      const { changeCoverage, grid, draw } = await renderTerrainSignal();
      Object.assign(fake.map.terrain ?? {}, { getCoverageIndex: undefined });
      act(() => {
        fake.emit("move");
        fake.emit("moveend");
        changeCoverage(undefined);
        fake.emit("render");
        fake.emit("render");
      });
      await advance(300);
      expect(grid()).toBe("pending");
      expect(draw).toHaveBeenCalledOnce();
      act(() => {
        fake.emit("move");
        fake.emit("moveend");
        changeCoverage(82);
      });
      await advance(300);
      expect(grid()).toEqual(new Float32Array(81).fill(82));
      expect(draw).toHaveBeenCalledTimes(2);
    });

    it("invalidates loaded terrain when the same signal cell loses and regains exact coverage", async () => {
      const { x, y, changeCoverage, grid, draw, sample } = await renderTerrainSignal();
      changeCoverage(undefined);
      fake.state.zoom = 18;
      act(() => fake.emit("zoom"));
      expect(sceneMock.layer.invalidateSignalGround).toHaveBeenCalledOnce();
      act(() => fake.emit("moveend"));
      await advance(300);
      expect(draw).toHaveBeenCalledTimes(1);
      expect(grid()).toBe("pending");
      const tile = (col: number) => ({
        sourceId: "dem",
        coord: { canonical: { x: col * 4 + 1, y: y * 4 + 1, z: 18 } },
      });
      sample.mockClear();
      act(() => {
        // MapLibre resets the index even for a DEM tile outside the selection.
        changeCoverage(undefined);
        fake.emit("sourcedata", tile(x + 5));
        fake.emit("render");
      });
      await advance(300);
      expect(sample).not.toHaveBeenCalled();
      expect(sceneMock.layer.invalidateSignalGround).toHaveBeenCalledOnce();
      expect(draw).toHaveBeenCalledTimes(1);
      changeCoverage(82);
      act(() => fake.emit("sourcedata", tile(x)));
      await advance(300);
      expect(draw).toHaveBeenCalledTimes(2);
      expect(grid()).toEqual(new Float32Array(81).fill(82));
      changeCoverage(undefined);
      act(() => fake.emit("sourcedata", tile(x)));
      await advance(300);
      expect(grid()).toBe("pending");
      changeCoverage(74);
      act(() => fake.emit("sourcedata", tile(x)));
      await advance(300);
      expect(grid()).toEqual(new Float32Array(81).fill(74));
      expect(draw).toHaveBeenCalledTimes(4);
    });

    it("navigation mode requests no basemap templates", async () => {
      enter3dNavigation();
      render(<MapDetailsLayer />);
      await activate();
      expect(worker.queries.length).toBeGreaterThan(0);
      expect(worker.queries.every((q) => q.query.basemapTemplates.length === 0)).toBe(true);
    });

    it("objects layer keeps only signals and signs in navigation mode", async () => {
      enter3dNavigation();
      render(<MapDetailsLayer />);
      await activate();
      const mixed: Instances[] = (
        ["lamp_arm", "signal", "stop", "broadleaf", "give_way"] as const
      ).map((kind) => {
        const data = new Float32Array(INSTANCE_STRIDE);
        data.set([100, 100, 0, 3, 3, 0, 0, 1]);
        return { kind, count: 1, data };
      });
      for (const query of worker.queries) query.resolve(mixed);
      await advance(300);
      const selection = lastSelection();
      const kinds = new Set(
        [...(selection?.near ?? []), ...(selection?.far ?? [])].map((s) => s.kind),
      );
      expect([...kinds].sort()).toEqual(["give_way", "signal", "stop"]);
    });

    it("keeps the flat fallback at z16.612 and hands off only after a live draw at z17", async () => {
      fake.state.zoom = 16.612;
      enter3dNavigation();
      const { unmount } = render(<MapDetailsLayer />);
      await activate();
      const state = () => useNavigationSceneStore.getState();
      expect(state().drawnSignals.size).toBe(0);
      expect(fetch).toHaveBeenCalledOnce();
      expect(sceneMock.created).toBe(0);
      fake.state.zoom = 17;
      act(() => fake.emit("moveend"));
      await advance(300);
      expect(worker.queries.length).toBeGreaterThan(0);
      expect(state().drawnSignals.size).toBe(0);
      const report = (sceneMock.layer.setSignalReporter as ReturnType<typeof vi.fn>).mock.calls.at(
        -1,
      )?.[0];
      act(() => report(new Set(["13.41000,52.52000"])));
      expect(state().drawnSignals.size).toBe(1);
      fake.state.zoom = 16.99;
      act(() => fake.emit("moveend"));
      expect(state().drawnSignals.size).toBe(0);
      fake.state.zoom = 17;
      act(() => fake.emit("moveend"));
      await advance(300);
      expect(state().drawnSignals.size).toBe(0);
      const next = (sceneMock.layer.setSignalReporter as ReturnType<typeof vi.fn>).mock.calls.at(
        -1,
      )?.[0];
      act(() => next(new Set(["13.41000,52.52000"])));
      unmount();
      expect(state().drawnSignals.size).toBe(0);
    });

    it("keeps flat icons and skips an empty navigation scene without street data", async () => {
      env.streetDetailTilesUrl = "";
      enter3dNavigation();
      render(<MapDetailsLayer />);
      await activate();
      expect(sceneMock.created).toBe(0);
      expect(useNavigationSceneStore.getState().drawnSignals.size).toBe(0);
    });
  });

  it("credits OpenStreetMap only while street objects are drawn", async () => {
    render(<MapDetailsLayer />);
    await activate();
    const call = hooks.calls.filter((c) => c.key === "map-details-objects").at(-1);
    expect(call?.visible).toBe(true);
    expect(call?.options?.resolveCustomContributors?.()).toEqual([]);
    sceneMock.mapped = true;
    expect(call?.options?.resolveCustomContributors?.().map((c) => c.sourceId)).toEqual([
      "osm-street-detail",
    ]);
  });

  it("does nothing while navigating", async () => {
    useNavigationStore.setState({ status: "navigating" });
    render(<MapDetailsLayer />);
    await activate();
    expect(sceneMock.created).toBe(0);
    expect(worker.queries).toEqual([]);
  });
});
