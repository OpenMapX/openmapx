import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createFakeMap, type FakeMap, render } from "@/test";
import { useEarthquakeStore } from "./store";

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
  useOptionalEnv: () => undefined,
  useEnv: () => ({ apiUrl: "https://api.test" }),
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const { EarthquakeLayer } = await import("./map-layer");

const HEATMAP_LAYER_ID = "openmapx-earthquakes-heatmap";
const CIRCLE_LAYER_ID = "openmapx-earthquakes-circles";
const PULSE_LAYER_ID = "openmapx-earthquakes-pulse";

beforeEach(() => {
  vi.useFakeTimers();
  fake = createFakeMap();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
  useEarthquakeStore.setState({ layerVisible: true, showHeatmap: true, colorMode: "depth" });
});

afterEach(() => {
  act(() => useEarthquakeStore.setState({ layerVisible: false, showHeatmap: false }));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("EarthquakeLayer lifecycle", () => {
  it("installs the heatmap once a stylesheet still parsing at show time is ready", () => {
    const style = fake.map.getStyle();
    let parsed = false;
    vi.spyOn(fake.map, "getStyle").mockImplementation(() =>
      parsed ? style : (undefined as never),
    );
    const view = render(<EarthquakeLayer />);
    expect(fake.map.getLayer(HEATMAP_LAYER_ID)).toBeUndefined();

    parsed = true;
    act(() => {
      fake.emit("styledata");
      fake.emit("style.load");
    });
    expect(fake.map.getLayer(HEATMAP_LAYER_ID)).toBeDefined();
    view.unmount();
  });

  it("toggles the heatmap and recolours the circles without leaving stale layers", () => {
    const view = render(<EarthquakeLayer />);
    expect(fake.map.getLayer(HEATMAP_LAYER_ID)).toBeDefined();

    act(() => useEarthquakeStore.setState({ showHeatmap: false, colorMode: "recency" }));
    expect(fake.map.getLayer(HEATMAP_LAYER_ID)).toBeUndefined();
    expect(JSON.stringify(fake.state.paint.get(CIRCLE_LAYER_ID)?.["circle-color"])).toContain(
      "ageMs",
    );

    act(() => useEarthquakeStore.setState({ layerVisible: false }));
    expect(fake.map.getLayer(CIRCLE_LAYER_ID)).toBeUndefined();
    expect(fake.map.getLayer(PULSE_LAYER_ID)).toBeUndefined();
    view.unmount();
  });

  /** Shows the overlay with one earthquake of the given age. */
  async function renderWithEarthquake(ageMs: number) {
    vi.mocked(fetch).mockResolvedValue(
      Response.json({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [13.4, 52.5] },
            properties: { mag: 4, depth: 10, ageMs, sources: [] },
          },
        ],
      }),
    );
    const view = render(<EarthquakeLayer />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    return view;
  }

  const pulseFrames = () =>
    fake.state.counts.setPaintPropertyByName.get(`${PULSE_LAYER_ID}:circle-stroke-opacity`) ?? 0;

  it("pulses for an earthquake of the last hour without changing a data-driven property", async () => {
    const view = await renderWithEarthquake(60_000);
    fake.state.counts.setPaintPropertyByName.clear();
    act(() => {
      vi.advanceTimersByTime(100);
    });

    expect(pulseFrames()).toBeGreaterThan(1);
    const animated = [...fake.state.counts.setPaintPropertyByName.keys()].map(
      (key) => key.split(":")[1] ?? "",
    );
    const paint = fake.state.paint.get(PULSE_LAYER_ID) ?? {};
    expect(animated.map((name) => typeof paint[name])).toEqual(animated.map(() => "number"));
    view.unmount();
  });

  it("leaves the map alone when no earthquake is recent", async () => {
    const view = await renderWithEarthquake(2 * 3_600_000);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(pulseFrames()).toBe(0);
    view.unmount();
  });

  it("keeps the pulse animating after a style rebuild", async () => {
    const view = await renderWithEarthquake(60_000);
    act(() => {
      fake.map.setStyle({} as never);
    });
    expect(fake.map.getLayer(PULSE_LAYER_ID)).toBeDefined();

    const before = pulseFrames();
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(pulseFrames()).toBeGreaterThan(before);
    view.unmount();
  });
});
