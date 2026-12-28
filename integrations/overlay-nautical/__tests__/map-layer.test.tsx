import { usePlaceStore } from "@openmapx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  createFakeMap,
  createQueryWrapper,
  type FakeMap,
  nth,
  render,
  renderedFeature,
} from "@/test";

let fake: FakeMap;
const mapRef = {
  get current() {
    return fake.map;
  },
};
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, mapReady: true, styleVersion: 0 }),
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "https://api.test" }),
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

import { NauticalLayer } from "../map-layer";
import { useNauticalStore } from "../store";

const NOAA_LAYER = "openmapx-nautical-noaa-layer";
const KARTVERKET_LAYER = "openmapx-nautical-kartverket-layer";
const NORTH_SEA = { west: 2, south: 52, east: 4, north: 54 };
const CHESAPEAKE = { west: -77, south: 37, east: -76, north: 39 };
const OSLOFJORD = { west: 10, south: 59, east: 11, north: 60 };

let bounds: { west: number; south: number; east: number; north: number };

function panTo(next: typeof bounds) {
  Object.assign(bounds, next);
  act(() => fake.emit("moveend"));
}

beforeEach(() => {
  bounds = { ...NORTH_SEA };
  fake = createFakeMap({ bounds });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
  useNauticalStore.setState({
    panelOpen: true,
    layerVisible: true,
    showNoaaCharts: true,
    showSeamarks: false,
    showDepth: false,
    showHarbors: false,
    showTideStations: false,
  });
});

afterEach(() => {
  useNauticalStore.setState({ panelOpen: false, layerVisible: false });
  vi.unstubAllGlobals();
});

describe("nautical chart coverage", () => {
  it("starts one station read per enable, filter or new viewport and cancels superseded reads", () => {
    const view = render(<NauticalLayer />, { wrapper: createQueryWrapper() });
    const requests = () =>
      vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/stations?"));
    act(() => useNauticalStore.setState({ showTideStations: true, tideStationFilter: "all" }));
    expect(requests()).toHaveLength(1);
    act(() => useNauticalStore.getState().setTideStationFilter("currents"));
    expect(requests()).toHaveLength(2);
    expect(nth(requests(), 0)[1]?.signal?.aborted).toBe(true);
    expect(String(nth(requests(), 1)[0])).toContain("currents");
    panTo(NORTH_SEA);
    expect(requests()).toHaveLength(2);
    panTo(OSLOFJORD);
    expect(requests()).toHaveLength(3);
    act(() => useNauticalStore.setState({ layerVisible: false }));
    expect(nth(requests(), 2)[1]?.signal?.aborted).toBe(true);
    act(() => useNauticalStore.setState({ layerVisible: true }));
    expect(requests()).toHaveLength(4);
    view.unmount();
    expect(nth(requests(), 3)[1]?.signal?.aborted).toBe(true);
  });

  it("follows the viewport into and out of each provider's waters", () => {
    const view = render(<NauticalLayer />, { wrapper: createQueryWrapper() });
    expect(fake.map.getLayer(NOAA_LAYER)).toBeUndefined();
    expect(fake.map.getLayer(KARTVERKET_LAYER)).toBeUndefined();

    panTo(CHESAPEAKE);
    expect(fake.map.getLayer(NOAA_LAYER)).toBeDefined();
    expect(fake.map.getLayer(KARTVERKET_LAYER)).toBeUndefined();

    panTo(OSLOFJORD);
    expect(fake.map.getLayer(NOAA_LAYER)).toBeUndefined();
    expect(fake.map.getLayer(KARTVERKET_LAYER)).toBeDefined();

    view.unmount();
    expect(fake.map.getLayer(KARTVERKET_LAYER)).toBeUndefined();
    expect(fake.state.sources.size).toBe(0);
  });

  it("stops following the viewport once charts are switched off", () => {
    const view = render(<NauticalLayer />, { wrapper: createQueryWrapper() });
    act(() => useNauticalStore.setState({ showNoaaCharts: false }));
    panTo(CHESAPEAKE);
    expect(fake.map.getLayer(NOAA_LAYER)).toBeUndefined();
    view.unmount();
  });
});

describe("nautical marker status", () => {
  const station = {
    type: "Feature",
    geometry: { type: "Point", coordinates: [3, 53] },
    properties: { id: "a" },
  };
  const show = async (answer?: Response) => {
    if (answer) vi.mocked(fetch).mockImplementation(async () => answer.clone());
    useNauticalStore.setState({ showHarbors: true, showTideStations: true });
    render(<NauticalLayer />, { wrapper: createQueryWrapper() });
    await act(async () => {});
    const { harborsStatus, stationsStatus } = useNauticalStore.getState();
    return { harborsStatus, stationsStatus };
  };

  it("says that it is loading", async () => {
    expect(await show()).toEqual({ harborsStatus: "loading", stationsStatus: "loading" });
  });

  it("says that the markers are not available", async () => {
    expect(await show(new Response(null, { status: 502 }))).toEqual({
      harborsStatus: "unavailable",
      stationsStatus: "unavailable",
    });
  });

  it("takes the markers of the last view off the map when a request fails, and asks again", async () => {
    await show(Response.json({ type: "FeatureCollection", features: [station] }));
    const drawn = () =>
      ["harbor", "station"].map(
        (kind) =>
          (
            fake.state.sources.get(`openmapx-nautical-${kind}-source`)
              ?.data as GeoJSON.FeatureCollection
          ).features.length,
      );
    expect(drawn()).toEqual([1, 1]);
    vi.mocked(fetch).mockImplementation(async () => new Response(null, { status: 502 }));
    await act(async () => panTo(OSLOFJORD));
    expect(drawn()).toEqual([0, 0]);
    vi.mocked(fetch).mockClear();
    await act(async () => panTo(OSLOFJORD));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("requests harbours again when they are shown again before the answer", async () => {
    await show();
    vi.mocked(fetch).mockClear();
    act(() => useNauticalStore.setState({ showHarbors: false }));
    act(() => useNauticalStore.setState({ showHarbors: true }));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("says that nothing is in this area, or nothing at all beside markers", async () => {
    expect(await show(Response.json({ type: "FeatureCollection", features: [] }))).toEqual({
      harborsStatus: "empty",
      stationsStatus: "empty",
    });
    vi.mocked(fetch).mockImplementation(async () =>
      Response.json({ type: "FeatureCollection", features: [station] }),
    );
    await act(async () => panTo(OSLOFJORD));
    expect(useNauticalStore.getState()).toMatchObject({
      harborsStatus: null,
      stationsStatus: null,
    });
  });

  it("says that a gauge network did not answer", async () => {
    const answer = { type: "FeatureCollection", features: [station], partial: true };
    expect((await show(Response.json(answer))).stationsStatus).toBe("partial");
  });

  it("asks to zoom in instead of requesting markers that are not drawn", async () => {
    fake.state.zoom = 5.9;
    expect(await show()).toEqual({ harborsStatus: "zoom", stationsStatus: "zoom" });
    expect(fetch).not.toHaveBeenCalled();
    fake.state.zoom = 8.9;
    await act(async () => panTo(OSLOFJORD));
    expect(useNauticalStore.getState()).toMatchObject({
      harborsStatus: "zoom",
      stationsStatus: "loading",
    });
  });
});

describe("harbour click", () => {
  it.each([
    [{ id: "way/1", type: "marina", name: "Olympiahafen" }, "Olympiahafen", "harborMarina"],
    [{ id: "node/2", type: "anchorage" }, "nautical.harborAnchorage", "harborAnchorage"],
  ])("opens the OpenStreetMap place of %o", (properties, name, label) => {
    useNauticalStore.setState({ showHarbors: true });
    render(<NauticalLayer />, { wrapper: createQueryWrapper() });
    fake.setRenderedFeatures("openmapx-nautical-harbor-icons", [
      renderedFeature({ geometry: { type: "Point", coordinates: [3, 53] }, properties }),
    ]);
    act(() => fake.emit("click", { point: { x: 0, y: 0 } }));
    expect(usePlaceStore.getState().selectedPlace).toMatchObject({
      id: `osm:${properties.id}`,
      name,
      categoryLabel: `nautical.${label}`,
      coordinates: [3, 53],
    });
  });
});
