import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { act, createFakeMap, type FakeMap, render } from "@/test";
import hikingManifest from "../overlay-hiking/manifest.json";
import { useHikingStore } from "../overlay-hiking/store";
import nauticalManifest from "../overlay-nautical/manifest.json";
import { useNauticalStore } from "../overlay-nautical/store";
import trafficManifest from "../overlay-traffic-tomtom/manifest.json";
import { useTrafficStore } from "../overlay-traffic-tomtom/store";
import weatherManifest from "./manifest.json";
import { useWeatherStore } from "./store";

let fake: FakeMap;
const MAP_REF = {
  get current() {
    return fake.map;
  },
};
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef: MAP_REF, mapReady: true, styleVersion: 0 }),
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useOptionalEnv: () => ({
    apiUrl: "https://api.test",
    trafficTileUrlTemplate: "https://api.test/traffic/{z}/{x}/{y}.png",
  }),

  useEnv: () => ({
    apiUrl: "https://api.test",
    trafficTileUrlTemplate: "https://api.test/traffic/{z}/{x}/{y}.png",
  }),
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => Object.assign((key: string) => key, { has: () => true }),
}));

import { HikingTrailsLayer } from "../overlay-hiking/map-layer";
import { MountainShelterLayer } from "../overlay-hiking/shelter-layer";
import { NauticalLayer } from "../overlay-nautical/map-layer";
import { TrafficLayer } from "../overlay-traffic-tomtom/map-layer";
import { WeatherLayer } from "./map-layer";

const registry = new IntegrationRegistry(
  [weatherManifest, nauticalManifest, hikingManifest, trafficManifest].map((m) => ({
    ...m,
    name: m.id,
    enabled: true,
    isBuiltIn: true,
  })) as never,
);
const wrapper = ({ children }: { children: ReactNode }) => (
  <IntegrationRegistryContext.Provider value={registry}>
    {children}
  </IntegrationRegistryContext.Provider>
);
let loaded: Set<string>;
function bridge() {
  const tiles = new WeakMap<object, { hasData(): boolean; texture: object; fadeOpacity: number }>();
  function tileFor(id: string) {
    const source = fake.map.getSource(id);
    if (!source) return undefined;
    let tile = tiles.get(source);
    if (!tile) {
      tile = { hasData: () => loaded.has(id), texture: {}, fadeOpacity: 1 };
      tiles.set(source, tile);
    }
    return tile;
  }
  Object.defineProperty(fake.map, "style", {
    configurable: true,
    value: {
      getLayer: (id: string) => {
        const l = fake.state.layers.get(id);
        return l
          ? {
              type: l.type,
              paint: { get: (name: string) => Reflect.get(l.paint ?? {}, name) ?? 1 },
            }
          : undefined;
      },
      tileManagers: new Proxy(
        {},
        {
          get: (_t, id: string) => ({
            getVisibleCoordinates: () => [{ key: id }],
            getTile: () => tileFor(id),
          }),
        },
      ),
    },
  });
}
function flush() {
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
}
function html() {
  return Object.values(useMapAttributionStore.getState().byLayer)
    .flat()
    .map((entry) => entry.fullHtml)
    .join(" ");
}
beforeEach(() => {
  vi.useFakeTimers();
  useWeatherStore.setState({ radarUpdatedAt: null });
  fake = createFakeMap();
  loaded = new Set();
  bridge();
  useMapAttributionStore.setState({ byLayer: {} });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("pauses radar playback and metadata while another layer or tab is visible", () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const radar = () =>
    vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/radar/meta"));
  useWeatherStore.setState({
    layerVisible: true,
    activeSubLayer: "temperature",
    owmAvailable: true,
    radarPlaying: true,
    radarHost: "https://tilecache.rainviewer.com",
    radarFrameIndex: 0,
    radarPastFrames: [
      { time: 1, path: "/1" },
      { time: 2, path: "/2" },
    ],
    radarNowcastFrames: [],
  });
  const view = render(<WeatherLayer />, { wrapper });
  try {
    act(() => {
      vi.advanceTimersByTime(300_500);
    });
    expect(radar()).toHaveLength(0);
    expect(useWeatherStore.getState().radarFrameIndex).toBe(0);
    act(() => useWeatherStore.setState({ owmAvailable: false }));
    expect(radar()).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(useWeatherStore.getState().radarFrameIndex).toBe(1);
    visibility.mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(radar()[0]?.[1]?.signal?.aborted).toBe(true);
    act(() => {
      vi.advanceTimersByTime(300_500);
    });
    expect(useWeatherStore.getState().radarFrameIndex).toBe(1);
    expect(radar()).toHaveLength(1);
    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(radar()).toHaveLength(2);
    act(() => useWeatherStore.setState({ layerVisible: false }));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(useWeatherStore.getState().radarFrameIndex).toBe(0);
    expect(useWeatherStore.getState().radarLoading).toBe(false);
  } finally {
    view.unmount();
    visibility.mockRestore();
    useWeatherStore.setState({ radarPlaying: false });
  }
});

it("keeps a quick radar switch warm but drops overdue frames before a slow refresh", async () => {
  useWeatherStore.setState({
    layerVisible: true,
    activeSubLayer: "radar",
    owmAvailable: true,
    radarPlaying: true,
    radarHost: "",
    radarPastFrames: [],
    radarNowcastFrames: [],
    radarFrameIndex: 0,
  });
  const radar = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        host: "https://tilecache.rainviewer.com",
        past: [
          { time: 1, path: "/1" },
          { time: 2, path: "/2" },
        ],
        nowcast: [],
      }),
    )
    .mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal("fetch", (url: string) =>
    url.endsWith("/radar/meta") ? radar() : new Promise(() => {}),
  );
  const view = render(<WeatherLayer />, { wrapper });
  const switchTo = (activeSubLayer: "temperature" | "radar") =>
    act(() => useWeatherStore.setState({ activeSubLayer }));
  try {
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(useWeatherStore.getState().radarPastFrames).toHaveLength(2);
    switchTo("temperature");
    switchTo("radar");
    expect(radar).toHaveBeenCalledTimes(1);
    expect(fake.map.getLayer("weather-radar-layer-0")).toBeDefined();
    switchTo("temperature");
    act(() => {
      vi.advanceTimersByTime(3_600_000);
    });
    switchTo("radar");
    expect(radar).toHaveBeenCalledTimes(2);
    expect(useWeatherStore.getState().radarPastFrames).toHaveLength(0);
    expect(fake.map.getLayer("weather-radar-layer-0")).toBeUndefined();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(useWeatherStore.getState().radarFrameIndex).toBe(0);
  } finally {
    view.unmount();
    useWeatherStore.setState({ radarPlaying: false });
  }
});

it.each(["reopen", "refresh"])(
  "withdraws radar frames on supplier denial during %s",
  async (trigger) => {
    useWeatherStore.setState({
      layerVisible: true,
      activeSubLayer: "radar",
      radarPlaying: false,
      radarFrameIndex: 0,
      radarHost: "",
      radarPastFrames: [],
      radarNowcastFrames: [],
      radarUnavailable: false,
    });
    const radar = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          host: "https://tilecache.rainviewer.com",
          past: [{ time: 1, path: "/1" }],
          nowcast: [],
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 451 }));
    vi.stubGlobal("fetch", (url: string) =>
      url.endsWith("/radar/meta") ? radar() : new Promise(() => {}),
    );
    const view = render(<WeatherLayer />, { wrapper });
    try {
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(fake.map.getLayer("weather-radar-layer-0")).toBeDefined();
      if (trigger === "reopen") {
        act(() => useWeatherStore.getState().setLayerVisible(false));
        await act(async () => useWeatherStore.getState().setLayerVisible(true));
      } else {
        await act(async () => vi.advanceTimersByTimeAsync(300_000));
      }
      expect(radar).toHaveBeenCalledTimes(2);
      expect(useWeatherStore.getState().radarUnavailable).toBe(true);
      expect(fake.map.getLayer("weather-radar-layer-0")).toBeUndefined();
      await act(async () => vi.advanceTimersByTimeAsync(299_999));
      expect(radar).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
    }
  },
);

it.each(["upstream", "offline"])(
  "retires playing radar frames after an %s failure and retries early until recovery",
  async (failure) => {
    const store = useWeatherStore.getState();
    useWeatherStore.setState({
      layerVisible: true,
      activeSubLayer: "radar",
      radarPlaying: true,
      radarUnavailable: false,
    });
    const host = "https://tilecache.rainviewer.com";
    store.setRadarMeta(host, [{ time: 1, path: "/1" }], [{ time: 2, path: "/2" }]);
    const radar = vi
      .fn()
      .mockImplementationOnce(async () => {
        if (failure === "offline") throw new TypeError("offline");
        return new Response(null, { status: 502 });
      })
      .mockResolvedValueOnce(Response.json({ host, past: [{ time: 3, path: "/3" }], nowcast: [] }))
      .mockImplementation(() => new Promise(() => {}));
    vi.stubGlobal("fetch", (url: string) =>
      url.endsWith("/radar/meta") ? radar() : new Promise(() => {}),
    );
    const view = render(<WeatherLayer />, { wrapper });
    try {
      expect(fake.map.getLayer("weather-radar-layer-1")).toBeDefined();
      await act(async () => vi.advanceTimersByTimeAsync(300_000));
      expect(useWeatherStore.getState()).toMatchObject({
        radarUnavailable: true,
        radarUpdatedAt: null,
        radarPastFrames: [],
        radarNowcastFrames: [],
      });
      expect(fake.map.getLayer("weather-radar-layer-0")).toBeUndefined();
      expect(fake.map.getSource("weather-radar-1")).toBeUndefined();
      await act(async () => vi.advanceTimersByTimeAsync(59_999));
      expect(radar).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(radar).toHaveBeenCalledTimes(2);
      expect(useWeatherStore.getState()).toMatchObject({
        radarUnavailable: false,
        radarPastFrames: [{ time: 3, path: "/3" }],
      });
      expect(fake.map.getLayer("weather-radar-layer-0")).toBeDefined();
      await act(async () => vi.advanceTimersByTimeAsync(299_999));
      expect(radar).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(radar).toHaveBeenCalledTimes(3);
    } finally {
      view.unmount();
      useWeatherStore.setState({ radarPlaying: false });
    }
  },
);

it("weather credits effective radar, excluding unavailable OWM and transparent preload frames", () => {
  useWeatherStore.setState({
    layerVisible: true,
    activeSubLayer: "temperature",
    owmAvailable: false,
    radarHost: "https://tilecache.rainviewer.com",
    radarPastFrames: [
      { time: 1, path: "/1" },
      { time: 2, path: "/2" },
    ],
    radarNowcastFrames: [],
    radarFrameIndex: 0,
  });
  render(<WeatherLayer />, { wrapper });
  loaded.add("weather-radar-1");
  flush();
  expect(html()).toBe("");
  loaded.add("weather-radar-0");
  flush();
  expect(html()).toContain("RainViewer");
  expect(html()).toContain("https://www.rainviewer.com/");
  expect(html()).not.toContain("OpenWeather");
  act(() => useWeatherStore.setState({ owmAvailable: true }));
  loaded.add("weather-owm-source");
  flush();
  expect(html()).toContain("OpenWeather");
  expect(html()).not.toContain("RainViewer");
});
it("TomTom credits no failed first tile or low zoom, but retains successful cached content", () => {
  useTrafficStore.setState({ panelOpen: true, layerVisible: true });
  render(<TrafficLayer />, { wrapper });
  flush();
  expect(html()).toBe("");
  loaded.add("openmapx-traffic-source");
  flush();
  expect(html()).toContain("TomTom");
  fake.state.zoom = 9;
  flush();
  expect(html()).toBe("");
  fake.state.zoom = 12;
  fake.emit("error", { sourceId: "openmapx-traffic-source" });
  flush();
  expect(html()).toContain("TomTom");
});
it("hiking raster alone owes no Refuges.info credit", () => {
  useHikingStore.setState({ layerVisible: true });
  render(<HikingTrailsLayer />, { wrapper });
  loaded.add("openmapx-hiking-trails-source");
  flush();
  expect(html()).toContain("waymarkedtrails");
  expect(html()).not.toContain("Refuges.info");
});
it("nautical default tiles credit OpenSeaMap and its OSM data, excluding disabled charts and gauges", () => {
  useNauticalStore.setState({
    panelOpen: true,
    layerVisible: true,
    showSeamarks: true,
    showDepth: false,
    showNoaaCharts: false,
    showHarbors: false,
    showTideStations: false,
  });
  render(<NauticalLayer />, { wrapper });
  loaded.add("openmapx-nautical-seamark-source");
  flush();
  expect(html()).toContain("OpenSeaMap");
  expect(html()).toContain("OpenStreetMap");
  expect(html()).not.toContain("GEBCO");
  expect(html()).not.toContain("CO-OPS");
});

it("nautical depth separates GEBCO relief from OpenSeaMap contours across zoom", () => {
  useNauticalStore.setState({
    panelOpen: true,
    layerVisible: true,
    showSeamarks: false,
    showDepth: true,
    showNoaaCharts: false,
    showHarbors: false,
    showTideStations: false,
  });
  fake.state.zoom = 7;
  render(<NauticalLayer />, { wrapper });
  loaded.add("openmapx-nautical-depth-relief-source");
  loaded.add("openmapx-nautical-depth-contour-source");
  flush();
  expect(html()).toContain("GEBCO");
  expect(html()).toContain("OpenSeaMap");
  expect(html()).not.toContain("OpenStreetMap");
  fake.state.zoom = 5;
  flush();
  expect(html()).toContain("GEBCO");
  expect(html()).not.toContain("OpenSeaMap");
});
it("nautical national chart credits follow the actual regional mounted raster", () => {
  let norway = false;
  fake.map.fire = ((event: string) => {
    fake.emit(event);
    return fake.map;
  }) as never;
  fake.map.getBounds = () =>
    ({
      getSouth: () => (norway ? 60 : 40),
      getNorth: () => (norway ? 62 : 43),
      getWest: () => (norway ? 5 : -73),
      getEast: () => (norway ? 8 : -70),
    }) as never;
  useNauticalStore.setState({
    panelOpen: true,
    layerVisible: true,
    showSeamarks: false,
    showDepth: false,
    showNoaaCharts: true,
    showHarbors: false,
    showTideStations: false,
  });
  render(<NauticalLayer />, { wrapper });
  loaded.add("openmapx-nautical-noaa-source");
  loaded.add("openmapx-nautical-kartverket-source");
  flush();
  expect(html()).toContain("NOAA Office of Coast Survey");
  expect(html()).not.toContain("Kartverket");
  norway = true;
  act(() => fake.emit("moveend"));
  flush();
  expect(html()).toContain("Kartverket");
  expect(html()).not.toContain("NOAA");
});
it("shelter credit follows actual rendered viewport markers and minimum zoom", () => {
  useHikingStore.setState({ layerVisible: true });
  render(<MountainShelterLayer />, { wrapper });
  const feature = {
    type: "Feature",
    geometry: { type: "Point", coordinates: [6, 51] },
    properties: { _mapAttributions: '[{"sourceId":"refuges-info","name":"Refuges.info"}]' },
  };
  fake.setRenderedFeatures("openmapx-shelters-circles", [feature] as never);
  flush();
  expect(html()).toContain("Refuges.info");
  fake.state.zoom = 9;
  flush();
  expect(html()).toBe("");
  fake.state.zoom = 10;
  flush();
  expect(html()).toContain("Refuges.info");
  fake.setRenderedFeatures("openmapx-shelters-circles", []);
  flush();
  expect(html()).toBe("");
});
it.each([
  ["2026-03-10T04:00:00Z", "night"],
  ["2026-03-10T12:00:00Z", "day"],
])("legend uses request coordinates for its icon at %s", async (time, variant) => {
  const { WeatherLegend } = await import("./legend");
  fake.state.center = { lng: 6, lat: 51 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes("/weather/current")
          ? {
              current: {
                weatherCode: 0,
                time,
                temperature: 20,
                feelsLike: 20,
                windSpeed: 10,
                humidity: 50,
                pressure: 1000,
                cloudCover: 0,
              },
              source: "unknown",
              contributors: [
                {
                  sourceId: "current",
                  name: "Current supplier",
                  attributionText: '<a href="https://current.test/">Current supplier</a>',
                },
              ],
            }
          : String(url).includes("/geocode/reverse")
            ? {
                city: "City",
                contributors: [
                  {
                    sourceId: "reverse",
                    name: "Reverse supplier",
                    attributionText: '<a href="https://reverse.test/">Reverse supplier</a>',
                  },
                ],
              }
            : String(url).includes("/config")
              ? { temperature: false }
              : { host: "https://tilecache.rainviewer.com", past: [], nowcast: [] },
    })),
  );
  useWeatherStore.setState({
    panelOpen: true,
    layerVisible: true,
    activeSubLayer: "radar",
    currentWeather: null,
    locationName: "",
    currentWeatherContributors: [],
    locationNameContributors: [],
  });
  const { container, getByRole } = render(
    <>
      <WeatherLayer />
      <WeatherLegend />
    </>,
    { wrapper },
  );
  await act(async () => {
    vi.advanceTimersByTime(1600);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(getByRole("link", { name: "Current supplier" })).toBeVisible();
  expect(getByRole("link", { name: "Current supplier" })).toHaveAttribute(
    "href",
    "https://current.test/",
  );
  expect(getByRole("link", { name: "Reverse supplier" })).toBeVisible();
  expect(getByRole("link", { name: "Reverse supplier" })).toHaveAttribute(
    "href",
    "https://reverse.test/",
  );
  expect(container.querySelector("img")).toHaveAttribute(
    "src",
    `/icons/meteocons/clear-${variant}-fill.svg`,
  );
  expect(html()).toBe("");
});

it("legend keeps the latest viewport's weather when an earlier answer arrives late", async () => {
  type Answer = { ok: boolean; json: () => Promise<unknown> };
  const pending = new Map<string, (answer: Answer) => void>();
  const weatherAt = (temperature: number) => ({
    current: { weatherCode: 0, time: "2026-03-10T12:00:00Z", temperature, isDay: true },
    source: "unknown",
    contributors: [],
  });
  vi.stubGlobal(
    "fetch",
    // Answers ignore the abort signal, as a response already on its way would:
    // the layer itself must refuse what a superseded request returns.
    vi.fn((url: string) => {
      const href = String(url);
      if (!href.includes("/weather/current") && !href.includes("/geocode/reverse")) {
        return new Promise(() => {});
      }
      return new Promise<Answer>((resolve) => {
        pending.set(href, resolve);
      });
    }),
  );
  const answer = (fragment: string, body: unknown) => {
    const key = [...pending.keys()].find((href) => href.includes(fragment));
    if (!key) throw new Error(`no request for ${fragment}`);
    pending.get(key)?.({ ok: true, json: async () => body });
    pending.delete(key);
  };
  useWeatherStore.setState({
    layerVisible: true,
    activeSubLayer: "radar",
    currentWeather: null,
    locationName: "",
  });
  fake.state.center = { lng: 6, lat: 51 };
  render(<WeatherLayer />, { wrapper });
  await act(async () => {
    vi.advanceTimersByTime(1600);
  });

  fake.state.center = { lng: 13.4, lat: 52.5 };
  await act(async () => {
    fake.emit("moveend");
    vi.advanceTimersByTime(1600);
  });
  await act(async () => {
    answer("current?lat=52.50&lng=13.40", weatherAt(5));
    answer("reverse?lat=52.50&lng=13.40", { city: "Berlin" });
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
  // The first center's answers arrive after the newer ones.
  await act(async () => {
    answer("current?lat=51.00&lng=6.00", weatherAt(-20));
    answer("reverse?lat=51.00&lng=6.00", { city: "Aachen" });
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });

  const state = useWeatherStore.getState();
  expect(state.locationName).toBe("Berlin");
  expect(state.currentWeather?.temperature).toBe(5);
  expect(state.currentWeatherLocation).toEqual([13.4, 52.5]);
});

it("weather removes obsolete mounted frames when a refreshed catalog shrinks", () => {
  useWeatherStore.setState({
    layerVisible: true,
    activeSubLayer: "radar",
    radarHost: "https://radar.test",
    radarPastFrames: Array.from({ length: 12 }, (_, i) => ({ time: i, path: `/${i}` })),
    radarNowcastFrames: [],
    radarFrameIndex: 10,
    radarPlaying: false,
  });
  render(<WeatherLayer />, { wrapper });
  loaded.add("weather-radar-10");
  flush();
  expect(fake.map.getLayer("weather-radar-layer-10")).toBeDefined();
  act(() =>
    useWeatherStore.getState().setRadarMeta(
      "https://radar.test",
      Array.from({ length: 6 }, (_, i) => ({ time: 20 + i, path: `/new/${i}` })),
      [],
    ),
  );
  flush();
  expect(fake.map.getLayer("weather-radar-layer-10")).toBeUndefined();
  expect(fake.map.getSource("weather-radar-10")).toBeUndefined();
});

it.each([
  ["weather", "rainviewer", "weather-radar-0", WeatherLayer],
  ["hiking", "waymarked-trails", "openmapx-hiking-trails-source", HikingTrailsLayer],
  ["traffic", "tomtom", "openmapx-traffic-source", TrafficLayer],
  ["nautical", "openseamap", "openmapx-nautical-seamark-source", NauticalLayer],
] as const)(
  "%s retains the notice of the exact mounted tile after registry metadata refresh",
  (_name, sourceId, tileSource, Component) => {
    useWeatherStore.setState({
      layerVisible: true,
      activeSubLayer: "radar",
      radarHost: "https://radar.test",
      radarPastFrames: [{ time: 1, path: "/1" }],
      radarNowcastFrames: [],
      radarFrameIndex: 0,
    });
    useHikingStore.setState({ layerVisible: true });
    useTrafficStore.setState({ panelOpen: true, layerVisible: true });
    useNauticalStore.setState({
      panelOpen: true,
      layerVisible: true,
      showSeamarks: true,
      showDepth: false,
      showNoaaCharts: false,
      showHarbors: false,
      showTideStations: false,
    });
    const metadata = registry.findDataSource(sourceId);
    if (!metadata) throw new Error(sourceId);
    const original = metadata.attribution;
    metadata.attribution = "ORIGINAL NOTICE";
    try {
      const view = render(<Component />, { wrapper });
      loaded.add(tileSource);
      flush();
      expect(html()).toContain("ORIGINAL NOTICE");
      metadata.attribution = "REPLACEMENT NOTICE";
      view.rerender(<Component />);
      flush();
      expect(html()).toContain("ORIGINAL NOTICE");
      expect(html()).not.toContain("REPLACEMENT NOTICE");
    } finally {
      metadata.attribution = original;
    }
  },
);

it.each(["radar", "disabled", "unmounted", "map-replaced"] as const)(
  "weather cancels an obsolete pending OWM mount when %s",
  (change) => {
    useWeatherStore.setState({
      layerVisible: true,
      activeSubLayer: "temperature",
      owmAvailable: true,
      radarHost: "https://radar.test",
      radarPastFrames: [{ time: 1, path: "/1" }],
      radarNowcastFrames: [],
      radarFrameIndex: 0,
    });
    fake.state.styleLoaded = false;
    const oldMap = fake;
    const parsedStyle = oldMap.map.getStyle();
    vi.spyOn(oldMap.map, "getStyle").mockImplementation(() =>
      oldMap.state.styleLoaded ? parsedStyle : (undefined as never),
    );
    const view = render(<WeatherLayer />, { wrapper });
    expect(oldMap.map.getLayer("weather-owm-layer")).toBeUndefined();
    if (change === "unmounted") view.unmount();
    else if (change === "map-replaced") {
      fake = createFakeMap();
      bridge();
      view.rerender(<WeatherLayer />);
    } else
      act(() =>
        useWeatherStore.setState(
          change === "radar" ? { activeSubLayer: "radar" } : { layerVisible: false },
        ),
      );
    oldMap.state.styleLoaded = true;
    act(() => oldMap.emit("idle"));
    expect(oldMap.map.getLayer("weather-owm-layer")).toBeUndefined();
    expect(oldMap.map.getSource("weather-owm-source")).toBeUndefined();
    if (change === "map-replaced") expect(fake.map.getLayer("weather-owm-layer")).toBeDefined();
  },
);

it("weather radar only writes frame opacity that changed", () => {
  useWeatherStore.setState({
    layerVisible: true,
    activeSubLayer: "radar",
    radarHost: "https://radar.test",
    radarPastFrames: Array.from({ length: 3 }, (_, i) => ({ time: i, path: `/${i}` })),
    radarNowcastFrames: [],
    radarFrameIndex: 0,
    radarPlaying: false,
  });
  render(<WeatherLayer />, { wrapper });
  const writes = () => new Map(fake.state.counts.setPaintProperty);
  const before = writes();
  act(() => {
    fake.emit("styledata");
    fake.emit("styledata");
  });
  expect(writes()).toEqual(before);
  act(() => useWeatherStore.setState({ radarFrameIndex: 1 }));
  expect(fake.map.getPaintProperty("weather-radar-layer-0", "raster-opacity")).toBe(0);
  expect(fake.map.getPaintProperty("weather-radar-layer-1", "raster-opacity")).toBe(0.7);
  expect(fake.state.counts.setPaintProperty.get("weather-radar-layer-2")).toBe(
    before.get("weather-radar-layer-2"),
  );
});
