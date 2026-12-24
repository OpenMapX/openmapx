import {
  createOverlayStore,
  getRegisteredOverlayStore,
  type OverlayStoreBase,
  registerOverlayEntry,
  runOverlayTransaction,
  useLayerStore,
  useNavigationStore,
} from "@openmapx/core";
import { act, render } from "@testing-library/react";
import { Style } from "maplibre-gl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addLayerInSlot,
  layerRegistrations,
  unregisterLayerSlot,
} from "@/integration-api/map/layerStack";
import {
  NEUTRAL_SCENE_LIGHT,
  NIGHT_SCENE_LIGHT,
  useSceneLightStore,
} from "@/integration-api/map/sceneLight";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { createFakeMap, nth } from "@/test";
import { GlobeProjection } from "./GlobeProjection";

let fake: ReturnType<typeof createFakeMap>;
let context: { mapRef: { current: typeof fake.map }; mapReady: boolean; styleVersion: number };
let container: HTMLDivElement;
let projection: { type: string };
let sky: Record<string, unknown>;
const setProjection = vi.fn((value: unknown) => {
  projection = value as typeof projection;
});
const setSky = vi.fn((value: unknown) => {
  sky = value as typeof sky;
});
const HORIZON = "openmapx-mercator-horizon";
const SKY_ID = "openmapx-globe-sky";

const scheme = vi.hoisted(() => ({ mode: "dark" as "light" | "dark" }));
vi.mock("@mui/material/styles", () => ({ useColorScheme: () => ({ mode: scheme.mode }) }));
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => context }));

interface FakeSky {
  options: Record<string, unknown>;
  events: {
    onContent?: (content: { milkyWay: boolean; nightLights: boolean }) => void;
    onUnavailable?: () => void;
  };
  setOptions: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}
const skies = vi.hoisted(() => [] as FakeSky[]);
vi.mock("./globe/GlobeSkyLayer", () => ({
  GlobeSkyLayer: class {
    readonly id = "openmapx-globe-sky";
    readonly type = "custom";
    readonly renderingMode = "2d";
    setOptions = vi.fn();
    dispose = vi.fn();
    constructor(
      public options: FakeSky["options"],
      public events: FakeSky["events"],
    ) {
      skies.push(this as unknown as FakeSky);
    }
  },
}));

beforeEach(() => {
  fake = createFakeMap({ styleLoaded: true, baseLayers: [{ id: "labels", type: "symbol" }] });
  container = document.createElement("div");
  container.style.backgroundColor = "red";
  Object.defineProperties(container, {
    clientWidth: { value: 1000 },
    clientHeight: { value: 800 },
  });
  useNavigationStore.setState({ status: "idle" });
  projection = { type: "mercator" };
  sky = {};
  Object.assign(fake.map, {
    getContainer: () => container,
    getProjection: () => projection,
    getSky: () => sky,
    setProjection,
    setSky,
  });
  context = { mapRef: { current: fake.map }, mapReady: true, styleVersion: 0 };
  // The scene lighting publishes night for the dark theme these tests run in.
  scheme.mode = "dark";
  useSceneLightStore.setState({ light: NIGHT_SCENE_LIGHT });
  useLayerStore.setState({
    globeView: true,
    globeCameraBehavior: "reveal",
    globeLighting: true,
    activeLayer: "satellite",
  });
  vi.clearAllMocks();
  skies.length = 0;
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: false })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GlobeProjection sky lifecycle", () => {
  it.each([true, false])(
    "applies globe=%s after tile loading finishes without a style reload",
    (enabled) => {
      useLayerStore.setState({ globeView: !enabled });
      render(<GlobeProjection />);
      fake.state.styleLoaded = false;
      act(() => useLayerStore.getState().setGlobeView(enabled));
      fake.state.styleLoaded = true;
      act(() => fake.emit("idle"));
      expect(projection.type).toBe(enabled ? "globe" : "mercator");
      expect(Boolean(fake.map.getLayer(SKY_ID))).toBe(enabled);
    },
  );

  it("does not repeat projection or sky mutations on styledata", () => {
    render(<GlobeProjection />);
    const projectionWrites = setProjection.mock.calls.length;
    const skyWrites = setSky.mock.calls.length;
    act(() => {
      fake.emit("styledata");
      fake.emit("styledata");
    });
    expect(setProjection).toHaveBeenCalledTimes(projectionWrites);
    expect(setSky).toHaveBeenCalledTimes(skyWrites);
  });

  it("cancels pending globe changes on replacement and unmount", () => {
    const { unmount } = render(<GlobeProjection />);
    fake.state.styleLoaded = false;
    act(() => useLayerStore.getState().setGlobeView(false));
    act(() => useLayerStore.getState().setGlobeView(true));
    unmount();
    const writes = setProjection.mock.calls.length;
    fake.state.styleLoaded = true;
    act(() => fake.emit("idle"));
    expect(setProjection).toHaveBeenCalledTimes(writes);
    expect(fake.map.getLayer(SKY_ID)).toBeUndefined();
    expect(fake.state.handlers.get("idle")?.size ?? 0).toBe(0);
  });

  it("keeps one sky layer for every base map and removes it with globe view", () => {
    const { unmount } = render(<GlobeProjection />);
    expect(setProjection).toHaveBeenLastCalledWith({ type: "globe" });
    expect([...fake.state.layers.keys()]).toEqual([SKY_ID, "labels"]);
    expect(fake.state.handlers.get("move")?.size ?? 0).toBe(0);
    const adds = fake.state.counts.addLayer.get(SKY_ID);

    act(() => useLayerStore.setState({ activeLayer: "default" }));
    expect(fake.map.getLayer(SKY_ID)).toBeDefined();
    expect(fake.state.counts.addLayer.get(SKY_ID)).toBe(adds);
    expect(container.style.backgroundColor).toBe("rgb(16, 24, 40)");

    act(() => useLayerStore.setState({ globeView: false }));
    expect(fake.map.getLayer(SKY_ID)).toBeUndefined();
    expect(layerRegistrations().find((r) => r.id === SKY_ID)).toBeUndefined();
    expect(setProjection).toHaveBeenLastCalledWith({ type: "mercator" });
    expect(container.style.backgroundColor).toBe("red");
    unmount();
    expect(fake.state.handlers.get("style.load")?.size ?? 0).toBe(0);
  });

  it("takes the globe's vector sky from the scene light", () => {
    scheme.mode = "light";
    useLayerStore.setState({ activeLayer: "default" });
    useSceneLightStore.setState({ light: NEUTRAL_SCENE_LIGHT });
    fake.state.zoom = 9;
    render(<GlobeProjection />);
    act(() =>
      useSceneLightStore.getState().publish({
        ...NEUTRAL_SCENE_LIGHT,
        preset: "dusk",
        sky: { skyColor: "#5d6fa8", horizonColor: "#e3b4a6", fogColor: "#c9c1d3" },
      }),
    );
    expect(setSky).toHaveBeenLastCalledWith(
      expect.objectContaining({
        "sky-color": "#5d6fa8",
        "horizon-color": "#e3b4a6",
        "fog-color": "#c9c1d3",
        "sky-horizon-blend": 0.5,
      }),
    );
    expect(container.style.backgroundColor).toBe("rgb(227, 180, 166)");
    expect(nth(skies, 0).setOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ themeSky: [227 / 255, 180 / 255, 166 / 255] }),
    );
  });

  it("keeps today's sky for the neutral and night lights", () => {
    scheme.mode = "light";
    useLayerStore.setState({ activeLayer: "default" });
    useSceneLightStore.setState({ light: NEUTRAL_SCENE_LIGHT });
    fake.state.zoom = 9;
    const { unmount } = render(<GlobeProjection />);
    expect(sky).toMatchObject({
      "sky-color": "#88c6fc",
      "horizon-color": "#d6e8f7",
      "fog-color": "#ffffff",
      "sky-horizon-blend": 0.5,
    });
    unmount();

    scheme.mode = "dark";
    useSceneLightStore.setState({ light: NIGHT_SCENE_LIGHT });
    render(<GlobeProjection />);
    expect(sky).toMatchObject({
      "sky-color": "#0a0a1a",
      "horizon-color": "#101828",
      "fog-color": "#0a0a0a",
      "sky-horizon-blend": 0.6,
    });
  });

  it("leaves a flat Mercator stylesheet's own sky untouched", () => {
    sky = { "sky-color": "#113355" };
    useLayerStore.setState({ globeView: false, activeLayer: "default" });
    render(<GlobeProjection />);
    act(() =>
      useSceneLightStore.getState().publish({
        ...NEUTRAL_SCENE_LIGHT,
        sky: { skyColor: "#5d6fa8", horizonColor: "#e3b4a6", fogColor: "#c9c1d3" },
      }),
    );
    expect(sky).toEqual({ "sky-color": "#113355" });
    expect(fake.map.getLayer(HORIZON)).toBeUndefined();
  });

  it("restores both the authored sky and its effective defaults after tilted browsing", () => {
    useLayerStore.setState({ globeView: false, activeLayer: "default" });
    const original = { "sky-color": "navy" };
    const defaults: Record<string, unknown> = {
      "sky-color": "#88C6FC",
      "horizon-color": "#ffffff",
      "fog-color": "#ffffff",
      "fog-ground-blend": 0.5,
      "horizon-fog-blend": 0.8,
      "sky-horizon-blend": 0.8,
      "atmosphere-blend": 0.8,
    };
    const cleared = {
      "sky-color": "transparent",
      "horizon-color": "transparent",
      "fog-color": "transparent",
      "fog-ground-blend": 1,
      "atmosphere-blend": 0,
    };
    const evaluated: Record<string, unknown> = { ...defaults, ...original };
    // MapLibre's real Style setter stores the supplied spec but the underlying
    // Sky merges only present keys into the values used for drawing.
    const style = {
      _checkLoaded: () => {},
      stylesheet: { sky: original },
      getSky: Style.prototype.getSky,
      setSky: Style.prototype.setSky,
      sky: {
        setSky(values: Record<string, unknown> = cleared) {
          for (const [key, value] of Object.entries(values))
            evaluated[key] = value === undefined ? defaults[key] : value;
          return true;
        },
        updateTransitions: () => {},
      },
    };
    Object.assign(fake.map, {
      style,
      getSky: style.getSky.bind(style),
      setSky: style.setSky.bind(style),
    });
    fake.state.pitch = 60;
    render(<GlobeProjection />);
    expect(evaluated["horizon-color"]).toBe("#101828");
    fake.state.pitch = 0;
    act(() => fake.emit("pitch"));
    expect(fake.map.getSky()).toStrictEqual(original);
    expect(evaluated).toEqual({ ...defaults, ...original });
  });

  it("places the Mercator horizon below guidance and labels only while steeply tilted", () => {
    useLayerStore.setState({ globeView: false, activeLayer: "default" });
    const original = { "atmosphere-blend": 0, "sky-color": "navy" };
    sky = original;
    addLayerInSlot(fake.map, { id: "route", type: "line", source: "route" }, "route-active");
    const { unmount } = render(<GlobeProjection />);
    try {
      fake.state.pitch = 60;
      act(() => fake.emit("pitch"));
      expect(fake.map.getLayersOrder()).toEqual([HORIZON, "route", "labels"]);
      expect(sky).toMatchObject({ "sky-color": "#0a0a1a", "horizon-color": "#101828" });
      expect(container.style.backgroundColor).toBe("red");
      expect(skies).toHaveLength(0);
      setSky.mockClear();
      act(() => {
        fake.emit("pitch");
        fake.emit("styledata");
      });
      expect(setSky).not.toHaveBeenCalled();
      fake.state.pitch = 20;
      act(() => fake.emit("pitch"));
      expect(sky).toEqual(original);
      expect(fake.map.getLayer(HORIZON)).toBeUndefined();
      expect(layerRegistrations().some((r) => r.id === HORIZON)).toBe(false);
    } finally {
      unmount();
      unregisterLayerSlot("route");
    }
    expect(fake.state.handlers.get("pitch")?.size).toBe(0);
  });

  it("reuses the horizon through daylight changes and restores the replacement style on unmount", () => {
    useLayerStore.setState({ globeView: false, activeLayer: "terrain" });
    scheme.mode = "light";
    useSceneLightStore.setState({ light: NEUTRAL_SCENE_LIGHT });
    fake.state.pitch = 57;
    const { unmount } = render(<GlobeProjection />);
    expect(sky).toMatchObject({ "sky-color": "#88c6fc", "horizon-color": "#d6e8f7" });
    act(() =>
      useSceneLightStore.getState().publish({
        ...NEUTRAL_SCENE_LIGHT,
        preset: "golden",
        sky: { skyColor: "#9cc1e6", horizonColor: "#ffd8ad", fogColor: "#ffe9d2" },
      }),
    );
    expect(sky).toMatchObject({ "horizon-color": "#ffd8ad", "fog-color": "#ffe9d2" });
    expect(fake.state.counts.addLayer.get(HORIZON)).toBe(1);
    sky = { "fog-ground-blend": 0.8 };
    act(() => {
      fake.map.setStyle(null);
    });
    expect(fake.map.getLayer(HORIZON)).toBeDefined();
    expect(sky).toMatchObject({ "sky-color": "#9cc1e6" });
    unmount();
    expect(sky).toEqual({ "fog-ground-blend": 0.8 });
    expect(fake.map.getLayer(HORIZON)).toBeUndefined();
  });

  it.each([
    ["the light map", "light", { globeView: false, activeLayer: "default" }],
    ["the dark map", "dark", { globeView: false, activeLayer: "default" }],
    ["terrain", "light", { globeView: false, activeLayer: "terrain" }],
    ["the globe", "light", { globeView: true, activeLayer: "default" }],
    ["satellite imagery on the globe", "light", { globeView: true, activeLayer: "satellite" }],
  ] as const)("keeps MapLibre's own fog off the route on %s", (_, mode, layers) => {
    scheme.mode = mode;
    useLayerStore.setState(layers);
    fake.state.pitch = 68;
    render(<GlobeProjection />);
    expect(sky).toMatchObject({ "fog-ground-blend": 1 });
  });

  it("hands sky ownership to the globe and gives satellite its unmodified Mercator view", () => {
    useLayerStore.setState({ globeView: false, activeLayer: "default" });
    fake.state.pitch = 60;
    const { unmount } = render(<GlobeProjection />);
    expect(fake.map.getLayer(HORIZON)).toBeDefined();
    act(() => useLayerStore.getState().setGlobeView(true));
    expect(fake.map.getLayer(HORIZON)).toBeUndefined();
    expect(fake.map.getLayer(SKY_ID)).toBeDefined();
    act(() => useLayerStore.setState({ globeView: false, activeLayer: "satellite" }));
    expect(fake.map.getLayer(HORIZON)).toBeUndefined();
    expect(sky).toEqual({});
    unmount();
  });

  it("leaves the satellite sky alone", () => {
    render(<GlobeProjection />);
    act(() =>
      useSceneLightStore.getState().publish({
        ...NEUTRAL_SCENE_LIGHT,
        sky: { skyColor: "#5d6fa8", horizonColor: "#e3b4a6", fogColor: "#c9c1d3" },
      }),
    );
    expect(sky).toMatchObject({ "sky-color": "#0a0a2e", "horizon-color": "#1a3a5e" });
  });

  it("updates the sky in place when lighting, the base map or the style changes", () => {
    const { rerender } = render(<GlobeProjection />);
    const setOptions = nth(skies, 0).setOptions;
    act(() => useLayerStore.getState().setGlobeLighting(false));
    expect(setOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ lighting: false, base: "satellite", dark: true }),
    );
    act(() => useLayerStore.setState({ activeLayer: "cycling" }));
    expect(setOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ base: "map", themeSky: [16 / 255, 24 / 255, 40 / 255] }),
    );
    context.styleVersion++;
    rerender(<GlobeProjection />);
    expect(skies).toHaveLength(1);
    expect(nth(skies, 0).dispose).not.toHaveBeenCalled();
    expect(fake.state.counts.addLayer.get(SKY_ID)).toBe(1);
  });

  it("suspends day and night while the Daylight & time zones overlay is open", () => {
    createOverlayStore({ overlayId: "sun-time", extra: {} });
    registerOverlayEntry({
      id: "sun-time",
      getState: () => getRegisteredOverlayStore("sun-time")?.getState() as OverlayStoreBase,
      useActive: () => false,
      excludes: [],
    });
    render(<GlobeProjection />);
    act(() => {
      runOverlayTransaction("sun-time", { panelOpen: true }, { kind: "user" });
    });
    expect(nth(skies, 0).setOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ lighting: false }),
    );
    act(() => {
      runOverlayTransaction("sun-time", { panelOpen: false }, { kind: "user" });
    });
    expect(nth(skies, 0).setOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ lighting: true }),
    );
  });

  it("falls back to MapLibre's haze and the theme's background when the GPU cannot run the sky", () => {
    fake.state.zoom = 3;
    useLayerStore.setState({ activeLayer: "default" });
    render(<GlobeProjection />);
    expect(container.style.backgroundColor).toBe("rgb(2, 3, 6)");
    act(() => nth(skies, 0).events.onUnavailable?.());
    expect(sky["atmosphere-blend"]).toEqual([
      "interpolate",
      ["linear"],
      ["zoom"],
      0,
      0.6,
      5,
      0.6,
      8,
      0.25,
      11,
      0,
    ]);
    expect(container.style.backgroundColor).toBe("rgb(16, 24, 40)");
  });

  it("hands MapLibre's haze to the custom glow below zoom 5", () => {
    render(<GlobeProjection />);
    expect(sky["atmosphere-blend"]).toEqual([
      "interpolate",
      ["linear"],
      ["zoom"],
      0,
      0,
      5,
      0,
      7,
      0.32,
      8,
      0,
    ]);
    act(() => useLayerStore.setState({ activeLayer: "default" }));
    expect(sky["atmosphere-blend"]).toEqual([
      "interpolate",
      ["linear"],
      ["zoom"],
      0,
      0,
      5,
      0,
      7,
      0.37,
      8,
      0.25,
      11,
      0,
    ]);
  });

  it("keeps the background dark around the globe while the sky is space", () => {
    fake.state.zoom = 3;
    useLayerStore.setState({ activeLayer: "default" });
    render(<GlobeProjection />);
    expect(container.style.backgroundColor).toBe("rgb(2, 3, 6)");
    fake.state.zoom = 9;
    act(() => fake.emit("zoom"));
    expect(container.style.backgroundColor).toBe("rgb(16, 24, 40)");
  });

  it("moves the terminator once a minute while visible, without an animation loop", () => {
    vi.useFakeTimers();
    try {
      fake.state.zoom = 3;
      const repaint = vi.spyOn(fake.map, "triggerRepaint");
      const { unmount } = render(<GlobeProjection />);
      repaint.mockClear();
      act(() => vi.advanceTimersByTime(60_000));
      expect(repaint).toHaveBeenCalledTimes(1);

      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      act(() => vi.advanceTimersByTime(60_000));
      expect(repaint).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue("visible");
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(repaint).toHaveBeenCalledTimes(2);

      fake.state.zoom = 9;
      act(() => fake.emit("zoom"));
      act(() => vi.advanceTimersByTime(120_000));
      expect(repaint).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("credits exactly the imagery the sky reports drawing", () => {
    const credits = () =>
      Object.values(useMapAttributionStore.getState().byLayer)
        .flat()
        .map((entry) => JSON.stringify(entry));
    const { unmount } = render(<GlobeProjection />);
    expect(credits()).toEqual([]);

    act(() => nth(skies, 0).events.onContent?.({ milkyWay: true, nightLights: true }));
    expect(credits().some((entry) => entry.includes("ESO/S. Brunier"))).toBe(true);
    expect(credits().some((entry) => entry.includes("NASA Earth Observatory"))).toBe(true);

    act(() => nth(skies, 0).events.onContent?.({ milkyWay: true, nightLights: false }));
    expect(credits().some((entry) => entry.includes("ESO/S. Brunier"))).toBe(true);
    expect(credits().some((entry) => entry.includes("NASA Earth Observatory"))).toBe(false);

    act(() => useLayerStore.setState({ globeView: false }));
    expect(credits()).toEqual([]);
    unmount();
  });

  it("waits for a parsed stylesheet and rebuilds a single sky after style/context replacement", () => {
    fake.state.styleLoaded = false;
    const parsedStyle = fake.map.getStyle();
    let parsed = false;
    vi.spyOn(fake.map, "getStyle").mockImplementation(() =>
      parsed ? parsedStyle : (undefined as never),
    );
    const { rerender, unmount } = render(<GlobeProjection />);
    expect(fake.map.getLayer(SKY_ID)).toBeUndefined();
    parsed = true;
    act(() => fake.emit("style.load"));
    expect(fake.map.getLayer(SKY_ID)).toBeDefined();

    fake.state.layers.delete(SKY_ID); // MapLibre drops custom layers on context loss.
    act(() => fake.emit("style.load"));
    context.styleVersion++;
    rerender(<GlobeProjection />);
    expect([...fake.state.layers.keys()].filter((id) => id === SKY_ID)).toHaveLength(1);
    expect(fake.state.cameraTransitions).toEqual([]);
    unmount();
    expect(fake.map.getLayer(SKY_ID)).toBeUndefined();
    expect(container.style.backgroundColor).toBe("red");
  });

  it("marks an animated globe reveal as an app camera movement", () => {
    fake.state.zoom = 14;
    render(<GlobeProjection />);
    expect(fake.state.cameraTransitions).toEqual([
      { method: "easeTo", options: { zoom: 3, duration: 1500 }, eventData: { programmatic: true } },
    ]);
  });

  it("keeps the reduced-motion globe reveal immediate and does not repeat it on style reload", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: true })),
    );
    fake.state.zoom = 14;
    const { rerender } = render(<GlobeProjection />);
    expect(fake.state.cameraTransitions).toEqual([
      { method: "jumpTo", options: { zoom: 3 }, eventData: { programmatic: true } },
    ]);
    context.styleVersion++;
    rerender(<GlobeProjection />);
    expect(fake.state.cameraTransitions).toHaveLength(1);
  });
});

describe("label hierarchy when browsing in 3D", () => {
  const POI = "poi-level-3";
  beforeEach(() => {
    useLayerStore.setState({ globeView: false, activeLayer: "default" });
    const getStyle = fake.map.getStyle.bind(fake.map);
    vi.spyOn(fake.map, "getStyle").mockImplementation(() => ({
      ...getStyle(),
      name: "OpenMapX Streets",
    }));
    fake.state.zoom = 17;
    fake.state.pitch = 60;
    fake.map.addSource("openmaptiles", { type: "vector", tiles: [] });
    for (const id of [
      POI,
      "highway-name-major",
      "poi-level-1",
      "poi-landmark",
      "poi-railway",
      "route-markers",
    ]) {
      fake.map.addLayer({
        id,
        source: "openmaptiles",
        "source-layer": "poi",
        type: "symbol",
        layout: { "text-field": "{name}", "icon-image": "poi" },
        paint: { "text-opacity": 0.85 },
      });
    }
  });

  it("keeps major streets and guidance unchanged without any layer scans or restyling on pan", () => {
    const { unmount } = render(<GlobeProjection />);
    const steep = fake.map.getPaintProperty(POI, "text-opacity");
    expect(steep).not.toBe(0.85);
    for (const id of [
      "highway-name-major",
      "poi-level-1",
      "poi-landmark",
      "poi-railway",
      "route-markers",
    ])
      expect(fake.map.getPaintProperty(id, "text-opacity")).toBe(0.85);
    const reads = vi.spyOn(fake.map, "getStyle");
    reads.mockClear();
    const writes = vi.spyOn(fake.map, "setPaintProperty");
    const query = vi.spyOn(fake.map, "queryRenderedFeatures");
    act(() => {
      for (let i = 0; i < 60; i++) {
        fake.state.center.lng = i;
        fake.emit("render");
        fake.emit("move");
        fake.emit("moveend");
        fake.emit("styledata");
        fake.emit("idle");
      }
    });
    expect(query).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    fake.state.pitch = 45;
    act(() => fake.emit("pitch"));
    expect(fake.map.getPaintProperty(POI, "text-opacity")).not.toEqual(steep);
    unmount();
    expect(fake.map.getPaintProperty(POI, "text-opacity")).toBe(0.85);
    expect(fake.map.getPaintProperty(POI, "icon-opacity")).toBeUndefined();
  });

  it.each([40, 55])(
    "does not repeatedly relayout vector symbols when pitch oscillates around %i degrees",
    (threshold) => {
      fake.state.pitch = threshold - 5;
      render(<GlobeProjection />);
      const initial = fake.map.getPaintProperty(POI, "text-opacity");
      fake.state.pitch = threshold + 0.1;
      act(() => fake.emit("pitch"));
      expect(fake.map.getPaintProperty(POI, "text-opacity")).not.toEqual(initial);
      const writes = vi.spyOn(fake.map, "setPaintProperty");
      for (let i = 0; i < 20; i++) {
        fake.state.pitch = threshold + (i % 2 ? 0.2 : -0.2);
        act(() => {
          fake.emit("pitch");
          fake.emit("moveend");
        });
      }
      expect(writes).not.toHaveBeenCalled();
      fake.state.pitch = threshold - 5;
      act(() => fake.emit("pitch"));
      expect(fake.map.getPaintProperty(POI, "text-opacity")).toEqual(initial);
    },
  );

  it("takes a new native baseline when a style diff reuses the same layer", () => {
    const { unmount } = render(<GlobeProjection />);
    fake.map.setPaintProperty(POI, "text-opacity", 0.67);
    act(() => fake.emit("style.load"));
    expect(fake.map.getPaintProperty(POI, "text-opacity")).not.toBe(0.67);
    unmount();
    expect(fake.map.getPaintProperty(POI, "text-opacity")).toBe(0.67);
  });

  it("respects a hosted style with similarly named layers", () => {
    const style = fake.map.getStyle();
    vi.mocked(fake.map.getStyle).mockReturnValue({ ...style, name: "Hosted" });
    render(<GlobeProjection />);
    expect(fake.map.getPaintProperty(POI, "text-opacity")).toBe(0.85);
  });

  it("restores the new style on navigation, respects provider expressions and picks up late ambient labels", () => {
    const { unmount } = render(<GlobeProjection />);
    expect(fake.map.getPaintProperty(POI, "text-opacity")).not.toBe(0.85);
    act(() => {
      fake.map.setStyle(null);
    });
    fake.map.addLayer({
      id: POI,
      source: "openmaptiles",
      "source-layer": "poi",
      type: "symbol",
      layout: { "text-field": "{name}", "icon-image": "poi" },
      paint: {
        "text-opacity": 0.77,
        "icon-opacity": ["interpolate", ["linear"], ["zoom"], 15, 0, 18, 1],
      },
    });
    fake.map.addLayer({
      id: "ambient-places-labels",
      source: "ambient-places-source",
      "source-layer": "ambient_places",
      type: "symbol",
      layout: { "text-field": "{name}" },
    });
    act(() => fake.emit("styledata"));
    expect(fake.map.getPaintProperty(POI, "text-opacity")).not.toBe(0.77);
    expect(fake.map.getPaintProperty(POI, "icon-opacity")).toEqual([
      "interpolate",
      ["linear"],
      ["zoom"],
      15,
      0,
      18,
      1,
    ]);
    expect(fake.map.getPaintProperty("ambient-places-labels", "text-opacity")).toBeDefined();
    act(() => useNavigationStore.setState({ status: "navigating" }));
    expect(fake.map.getPaintProperty(POI, "text-opacity")).toBe(0.77);
    expect(fake.map.getPaintProperty("ambient-places-labels", "text-opacity")).toBeUndefined();
    act(() => useNavigationStore.setState({ status: "idle" }));
    expect(fake.map.getPaintProperty(POI, "text-opacity")).not.toBe(0.77);
    fake.state.pitch = 0;
    act(() => fake.emit("pitch"));
    expect(fake.map.getPaintProperty(POI, "text-opacity")).toBe(0.77);
    unmount();
  });
});
