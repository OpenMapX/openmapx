import { useLayerStore, useNavigationStore } from "@openmapx/core";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeMap, type FakeMap } from "@/test";
import type { generatedContourUrl } from "./generatedContours";
import { MapAtmosphere } from "./MapAtmosphere";
import { TerrainBaseLayer } from "./TerrainBaseLayer";

let fake: FakeMap;
let terrain: unknown;
const mapRef = {
  get current() {
    return fake.map;
  },
};
let sky: Record<string, unknown> | undefined;
let resolveTileUrl: (url: string) => void;
let rejectTileUrl: (reason: Error) => void;
let tileUrl: Promise<string>;
const generated = vi.fn<typeof generatedContourUrl>(() =>
  Promise.resolve("dem-contour://test/{z}/{x}/{y}"),
);
vi.mock("./generatedContours", () => ({
  contourDemTileUrl: () => tileUrl,
  generatedContourUrl: (...args: Parameters<typeof generatedContourUrl>) => generated(...args),
}));
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, mapReady: true, styleVersion: 0 }),
}));
vi.mock("@mui/material/styles", () => ({ useColorScheme: () => ({ mode: "light" }) }));
vi.mock("@/integration-api/overlay/useMapAttributions", () => ({ useMapAttributions: () => {} }));
vi.mock("@/lib/offlineAreas", () => ({ useOfflinePackageActive: () => false }));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({
    terrainDemTilejsonUrl: "https://example.test/dem.json",
    terrainDemEncoding: "terrarium",
    terrainContourMode: "generated",
    terrainContourTilejsonUrl: "",
  }),
}));

beforeEach(() => {
  fake = createFakeMap();
  terrain = null;
  sky = undefined;
  Object.assign(fake.map.getContainer(), { style: { backgroundColor: "" } });
  Object.assign(fake.map, {
    getSky: () => sky,
    setSky: (value: typeof sky) => {
      sky = value;
    },
    getProjection: () => ({ type: "mercator" }),
    getTerrain: () => terrain,
    setTerrain: (value: unknown) => {
      terrain = value;
    },
  });
  tileUrl = new Promise((resolve, reject) => {
    resolveTileUrl = resolve;
    rejectTileUrl = reject;
  });
  generated.mockClear();
  generated.mockImplementation(() => Promise.resolve("dem-contour://test/{z}/{x}/{y}"));
  useLayerStore.setState({ activeLayer: "terrain", globeView: false });
  useNavigationStore.setState({ status: "idle" });
});
afterEach(cleanup);

describe("optional generated contours", () => {
  it("enables elevation and hillshade before TileJSON resolves, then adds contours", async () => {
    render(<TerrainBaseLayer />);
    expect(terrain).toEqual({ source: "openmapx-terrain-dem", exaggeration: 1 });
    expect(fake.map.getLayer("openmapx-terrain-hillshade")).toBeTruthy();
    expect(fake.map.getLayer("openmapx-terrain-contour-lines")).toBeFalsy();
    await act(async () => resolveTileUrl("https://example.test/{z}/{x}/{y}.png"));
    expect(fake.map.getLayer("openmapx-terrain-contour-lines")).toBeTruthy();
  });

  it("keeps elevation after optional setup fails", async () => {
    render(<TerrainBaseLayer />);
    await act(async () => rejectTileUrl(new Error("unavailable")));
    expect(terrain).toEqual({ source: "openmapx-terrain-dem", exaggeration: 1 });
    expect(fake.map.getLayer("openmapx-terrain-hillshade")).toBeTruthy();
  });

  it("ignores setup completing after a basemap change", async () => {
    render(<TerrainBaseLayer />);
    act(() => useLayerStore.getState().setActiveLayer("satellite"));
    await act(async () => resolveTileUrl("https://example.test/{z}/{x}/{y}.png"));
    expect(terrain).toBeNull();
    expect(generated).not.toHaveBeenCalled();
    expect(fake.map.getLayer("openmapx-terrain-contour-lines")).toBeFalsy();
  });

  it("does not initialize a contour worker after unmount", async () => {
    const { unmount } = render(<TerrainBaseLayer />);
    unmount();
    await act(async () => resolveTileUrl("https://example.test/{z}/{x}/{y}.png"));
    expect(generated).not.toHaveBeenCalled();
  });

  it("ignores a worker URL resolving after a basemap change", async () => {
    let resolveWorker!: (url: string) => void;
    generated.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveWorker = resolve;
        }),
    );
    render(<TerrainBaseLayer />);
    await act(async () => resolveTileUrl("https://example.test/{z}/{x}/{y}.png"));
    expect(generated).toHaveBeenCalledTimes(1);
    expect(terrain).toEqual({ source: "openmapx-terrain-dem", exaggeration: 1 });
    act(() => useLayerStore.getState().setActiveLayer("satellite"));
    await act(async () => resolveWorker("dem-contour://test/{z}/{x}/{y}"));
    expect(terrain).toBeNull();
    expect(fake.map.getLayer("openmapx-terrain-contour-lines")).toBeFalsy();
  });
});

describe("tilted terrain relief", () => {
  const SHADE = "openmapx-terrain-hillshade";
  const LINES = "openmapx-terrain-contour-lines";
  const shade = () => fake.map.getPaintProperty(SHADE, "hillshade-exaggeration");

  function elevations() {
    const sample = vi.fn<
      (point: { lng: number; lat: number }, ownOnly: boolean) => number | undefined
    >(() => 0);
    Object.assign(fake.map, {
      terrain: {
        getElevationAndDEMStateForLngLat: () => ({ demState: "loaded" }),
        getDrawnElevationForLngLat: sample,
      },
      unproject: ([x, y]: [number, number]) => ({ lng: x / 100, lat: y / 100 }),
    });
    fake.state.pitch = 60;
    fake.state.zoom = 12;
    return sample;
  }

  it("uses the settled range of nine exact heights for sky and slope contrast without reloading contours", async () => {
    const sample = elevations();
    render(<MapAtmosphere />);
    await act(async () => resolveTileUrl("https://example.test/{z}/{x}/{y}.png"));
    const initial = { ...sky };
    const contour = fake.map.getPaintProperty(LINES, "line-opacity");
    const altitude = fake.map.getPaintProperty(SHADE, "hillshade-illumination-altitude");
    const direction = fake.map.getPaintProperty(SHADE, "hillshade-illumination-direction");
    const source = fake.map.getSource("openmapx-terrain-dem");
    expect(shade()).toBe(0.35);
    sample.mockClear().mockImplementation(({ lng }) => (lng > 6 ? 500 : 0));
    act(() => fake.emit("moveend"));
    expect(sample).toHaveBeenCalledTimes(9);
    expect(sample).toHaveBeenCalledWith(expect.anything(), true);
    expect(sky?.["horizon-color"]).not.toBe(initial["horizon-color"]);
    expect(shade()).toBe(0.55);
    expect(fake.map.getPaintProperty(SHADE, "hillshade-illumination-altitude")).not.toEqual(
      altitude,
    );
    expect(fake.map.getPaintProperty(SHADE, "hillshade-illumination-direction")).toEqual(direction);
    expect(fake.map.getPaintProperty(LINES, "line-opacity")).not.toEqual(contour);
    const writes = fake.state.counts.setPaintProperty.get(SHADE);
    act(() => {
      fake.emit("styledata");
      fake.emit("idle");
      fake.emit("render");
    });
    expect(fake.state.counts.setPaintProperty.get(SHADE)).toBe(writes);
    expect(generated).toHaveBeenCalledTimes(1);
    expect(fake.map.getSource("openmapx-terrain-dem")).toBe(source);
    // Between the thresholds the existing decision holds.
    sample.mockImplementation(({ lng }) => (lng > 6 ? 240 : 0));
    act(() => fake.emit("moveend"));
    expect(shade()).toBeGreaterThan(0.35);
    sample.mockReturnValueOnce(undefined);
    act(() => fake.emit("moveend"));
    expect(shade()).toBe(0.35);
    expect(fake.map.getPaintProperty(SHADE, "hillshade-illumination-altitude")).toEqual(altitude);
    expect(fake.map.getPaintProperty(LINES, "line-opacity")).toEqual(contour);
    expect(sky).toEqual(initial);
    act(() => fake.emit("moveend"));
    expect(shade()).toBe(0.35);
    sample.mockReturnValue(0).mockReturnValueOnce(6400);
    act(() => fake.emit("moveend"));
    expect(shade()).toBe(0.35);
  });

  it("rechecks a cached jump after the drawn tiles change without a source event", () => {
    const sample = elevations();
    let coverage = {};
    Object.assign(fake.map.terrain ?? {}, { getCoverageIndex: () => coverage });
    render(<MapAtmosphere />);
    const frame = () =>
      act(() => {
        fake.emit("render");
        fake.emit("idle");
      });

    sample.mockClear().mockReturnValue(undefined);
    act(() => fake.emit("moveend"));
    expect(sample).toHaveBeenCalledOnce();
    expect(shade()).toBe(0.35);

    coverage = {};
    sample.mockClear().mockImplementation(({ lng }) => (lng > 6 ? 500 : 0));
    frame();
    expect(shade()).toBe(0.55);
    expect(sample).toHaveBeenCalledTimes(9);
    frame();
    expect(sample).toHaveBeenCalledTimes(9);

    // The next move ends over an unchanged tile set. Sample that pose only once.
    sample.mockClear();
    act(() => fake.emit("moveend"));
    frame();
    expect(sample).toHaveBeenCalledTimes(9);
  });

  it("retries after elevation arrives and drops mountain styling and work on tilt exit, navigation or a base change", () => {
    const sample = elevations();
    sample.mockReturnValue(undefined);
    const { unmount } = render(<MapAtmosphere />);
    sample.mockImplementation(({ lat }) => (lat > 4 ? 600 : 0));
    act(() => {
      fake.emit("sourcedata", { sourceId: "openmapx-terrain-dem" });
      fake.emit("idle");
    });
    expect(shade()).toBeGreaterThan(0.35);
    fake.state.pitch = 0;
    act(() => fake.emit("pitch"));
    expect(shade()).toBe(0.35);
    expect(sky).toBeUndefined();
    fake.state.pitch = 60;
    act(() => {
      fake.emit("pitch");
      fake.emit("moveend");
    });
    expect(shade()).toBeGreaterThan(0.35);
    act(() => useNavigationStore.setState({ status: "navigating" }));
    expect(shade()).toBe(0.35);
    sample.mockClear();
    act(() => {
      fake.emit("moveend");
      fake.emit("idle");
    });
    expect(sample).not.toHaveBeenCalled();
    act(() => useLayerStore.getState().setActiveLayer("satellite"));
    act(() => useNavigationStore.setState({ status: "idle" }));
    expect(sky).toBeUndefined();
    expect(sample).not.toHaveBeenCalled();
    unmount();
    expect(fake.state.handlers.get("moveend")?.size ?? 0).toBe(0);
  });
});
