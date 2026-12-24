import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { layerRegistrations } from "@/integration-api/map/layerStack";
import { act, createFakeMap, type FakeMap, render } from "@/test";
import { useTravelTimeStore } from "../store";

let fake: FakeMap;
const { fitBounds, loading } = vi.hoisted(() => ({
  fitBounds: vi.fn(),
  loading: { current: false },
}));
const mapRef = {
  get current() {
    return fake.map;
  },
};
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, mapReady: true, styleVersion: 0, fitBounds }),
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useIsochrone: () => ({
    isFetching: loading.current,
    data: loading.current
      ? undefined
      : {
          mode: "walking",
          contours: [
            {
              time: 10,
              geometry: {
                type: "Polygon",
                coordinates: [
                  [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                    [0, 0],
                  ],
                ],
              },
              contributors: [],
            },
          ],
        },
  }),
  useTransitIsochrone: () => ({ data: undefined }),
  useTransitReachability: () => ({ data: undefined }),
}));

import { TravelTimeLayer } from "../map-layer";

const SOURCE = "travel-time-source";
const ORIGIN_SOURCE = "travel-time-origin-source";
const LAYERS = [
  "travel-time-fill",
  "travel-time-outline",
  "travel-time-reach",
  "travel-time-origin-pulse",
  "travel-time-origin",
];

/** Puts the corner at [1, 1] this many pixels from the one at [0, 0]. */
function projectTo(pixels: number) {
  fake.map.project = ((point: [number, number]) => ({
    x: point[0] * pixels,
    y: point[1] * pixels,
  })) as unknown as typeof fake.map.project;
  Object.defineProperties(fake.map.getCanvas(), {
    clientWidth: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 1000 },
  });
}

function features(sourceId: string) {
  return (fake.state.sources.get(sourceId)?.data as GeoJSON.FeatureCollection | undefined)
    ?.features;
}

beforeEach(() => {
  fake = createFakeMap();
  fitBounds.mockClear();
  const handler = { enable: vi.fn(), disable: vi.fn() };
  Object.assign(fake.map, { doubleClickZoom: handler, dragPan: handler });
  useTravelTimeStore.setState({ isActive: true, mode: "walking", origin: [0.5, 0.5] });
});
afterEach(() => {
  act(() => useTravelTimeStore.setState({ isActive: false, origin: null }));
});

it("keeps contours and the origin across a style rebuild, then removes everything on deactivate", () => {
  const view = render(<TravelTimeLayer />);
  expect(features(SOURCE)).toHaveLength(1);
  expect(features(ORIGIN_SOURCE)).toHaveLength(1);

  act(() => {
    fake.map.setStyle({ version: 8, sources: {}, layers: [] });
  });
  for (const id of LAYERS) expect(fake.map.getLayer(id)).toBeDefined();
  expect(features(SOURCE)).toHaveLength(1);
  expect(features(ORIGIN_SOURCE)?.[0]?.geometry).toEqual({
    type: "Point",
    coordinates: [0.5, 0.5],
  });

  act(() => useTravelTimeStore.setState({ isActive: false }));
  for (const id of LAYERS) expect(fake.map.getLayer(id)).toBeUndefined();
  expect(fake.map.getSource(SOURCE)).toBeUndefined();
  expect(fake.map.getSource(ORIGIN_SOURCE)).toBeUndefined();
  expect(layerRegistrations().filter((entry) => entry.id.startsWith("travel-time-"))).toEqual([]);
  view.unmount();
});

describe("the view", () => {
  const change = (state: Partial<ReturnType<typeof useTravelTimeStore.getState>>) =>
    act(() => useTravelTimeStore.setState(state));

  beforeEach(() => projectTo(2000));

  it("shows the whole area once after the user asked for it", () => {
    render(<TravelTimeLayer />);
    expect(fitBounds).not.toHaveBeenCalled();

    change({ showWholeArea: true });
    expect(fitBounds).toHaveBeenCalledExactlyOnceWith([
      [0, 0],
      [1, 1],
    ]);
    expect(useTravelTimeStore.getState().showWholeArea).toBe(false);
  });

  it("stays where it is when the whole area is on screen", () => {
    projectTo(100);
    render(<TravelTimeLayer />);
    change({ showWholeArea: true });
    expect(fitBounds).not.toHaveBeenCalled();
    expect(useTravelTimeStore.getState().showWholeArea).toBe(false);
  });

  it("waits with the whole area until the marker is dropped", () => {
    render(<TravelTimeLayer />);
    const at = { lngLat: { lng: 0.5, lat: 0.5 }, point: { x: 1, y: 1 }, preventDefault() {} };
    fake.setRenderedFeatures("travel-time-origin", [{} as never]);
    act(() => fake.emit("mousedown", at));
    act(() => fake.emit("mousemove", at));
    expect(fitBounds).not.toHaveBeenCalled();
    act(() => fake.emit("mouseup", at));
    expect(fitBounds).toHaveBeenCalledTimes(1);
  });

  it("waits for the result, and forgets the request where there is none to show", () => {
    loading.current = true;
    const view = render(<TravelTimeLayer />);
    change({ showWholeArea: true });
    expect(useTravelTimeStore.getState().showWholeArea).toBe(true);
    loading.current = false;
    view.rerender(<TravelTimeLayer />);
    expect(fitBounds).toHaveBeenCalledTimes(1);

    change({ mode: "transit", transitSurfaceKind: "polygons", showWholeArea: true });
    expect(useTravelTimeStore.getState().showWholeArea).toBe(false);
    expect(fitBounds).toHaveBeenCalledTimes(1);
    change({ mode: "walking", transitSurfaceKind: "estimated" });
  });

  it("stays with the results of a searched place", () => {
    useTravelTimeStore.setState({ anchored: true, showWholeArea: true });
    render(<TravelTimeLayer />);
    expect(fitBounds).not.toHaveBeenCalled();
    expect(useTravelTimeStore.getState().showWholeArea).toBe(false);
    change({ anchored: false, showWholeArea: false });
  });
});
