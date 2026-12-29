import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeMap, type FakeMap, nth, render } from "@/test";

const state = vi.hoisted(() => {
  const a = { sourceId: "a", name: "Timetable A" };
  const b = { sourceId: "b", name: "GPS B" };
  const c = { sourceId: "c", name: "Infrastructure C" };
  return {
    routeStops: vi.fn(),
    a,
    b,
    c,
    fitBounds: vi.fn(),
    selection: {} as { selectedPlace?: { id: string }; activeRouteId?: string | null },
    route: {
      contributors: [a],
      geometry: {
        type: "LineString",
        coordinates: [
          [8, 50],
          [8.1, 50.1],
        ],
      },
    },
    stops: [{ id: "stop", name: "Stop", lat: 50, lng: 8, contributors: [a] }] as Array<{
      id: string;
      name: string;
      lat?: number;
      lng?: number;
      contributors: unknown[];
    }>,
    live: { vehicles: [{ id: "vehicle", lat: 50, lng: 8, contributors: [b] }] },
    infrastructure: {
      stopId: "stop",
      contributors: [c],
      platforms: [{ id: "platform", lat: 50, lng: 8, publicCode: "1", contributors: [c] }],
      parking: [],
      geometry: {},
    },
  };
});
let fake: FakeMap;
const mapRef = {
  get current() {
    return fake.map;
  },
};
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({
    mapRef,
    mapReady: true,
    styleVersion: 0,
    fitBounds: state.fitBounds,
    flyTo: vi.fn(),
  }),
}));
vi.mock("@openmapx/core", () => ({
  routeColor: () => "#0055aa",
  usePlaceStore: Object.assign((selector?: (s: unknown) => unknown) => {
    const s = {
      selectedPlace: { id: "stop", rawCategory: "transit_stop" },
      activeRouteId: "route",
      activeRouteHintStopId: "stop",
      transitMapFocus: null,
      ...state.selection,
    };
    return selector ? selector(s) : s;
  }, {}),
  useTransitRoute: () => ({ data: state.route }),
  useRouteStops: state.routeStops,
  useRouteLive: () => ({ data: state.live }),
  usePlaceStopInfrastructure: () => ({ data: state.infrastructure }),
}));

import { SelectedStopInfrastructureLayer } from "./SelectedStopInfrastructureLayer";
import { TransitRouteLayer } from "./TransitRouteLayer";
import { VehicleLiveLayer } from "./VehicleLiveLayer";

function Layers() {
  return (
    <>
      <TransitRouteLayer />
      <VehicleLiveLayer />
      <SelectedStopInfrastructureLayer />
    </>
  );
}

beforeEach(() => {
  state.fitBounds.mockClear();
  state.selection = {};
  fake = createFakeMap({ styleLoaded: true, zoom: 16 });
  state.stops = [{ id: "stop", name: "Stop", lat: 50, lng: 8, contributors: [state.a] }];
  state.routeStops.mockImplementation(() => ({ data: state.stops }));
  state.live = { vehicles: [{ id: "vehicle", lat: 50, lng: 8, contributors: [state.b] }] };
});
function features(source: string): Array<{
  properties?: { _mapAttributions?: string };
  geometry?: { coordinates?: unknown };
}> {
  return ((fake.state.sources.get(source)?.data as { features?: unknown[] })?.features ??
    []) as Array<{ properties?: { _mapAttributions?: string } }>;
}
describe("core transit map acquisition receipts", () => {
  it("queries the same stop sequence as the selected line", () => {
    render(<TransitRouteLayer />);
    expect(state.routeStops).toHaveBeenLastCalledWith("route", "stop");
  });
  it("keeps independently fetched vehicle and infrastructure snapshots on their actual features", () => {
    render(<Layers />);
    expect(
      JSON.parse(nth(features("vehicle-live-source"), 0).properties?._mapAttributions ?? "[]"),
    ).toEqual([state.b, state.a]);
    expect(
      JSON.parse(
        nth(features("selected-stop-platform-source"), 0).properties?._mapAttributions ?? "[]",
      ),
    ).toEqual([state.c]);
    expect(
      JSON.parse(
        nth(features("transit-route-detail-stops-source"), 0).properties?._mapAttributions ?? "[]",
      ),
    ).toEqual([state.a]);
  });

  it("draws only the route stops that have coordinates", () => {
    const route = state.route;
    state.route = { contributors: [state.a] } as typeof state.route;
    state.stops = [
      { id: "first", name: "First", lat: 50, lng: 8, contributors: [state.a] },
      { id: "unplaced", name: "Unplaced", contributors: [state.a] },
      { id: "last", name: "Last", lat: 50.1, lng: 8.1, contributors: [state.a] },
    ];
    try {
      render(<TransitRouteLayer />);
      expect(
        features("transit-route-detail-stops-source").map(
          (feature) => feature.geometry?.coordinates,
        ),
      ).toEqual([
        [8, 50],
        [8.1, 50.1],
      ]);
      const line = fake.state.sources.get("transit-route-detail-source")?.data as {
        geometry?: { coordinates?: unknown };
      };
      expect(line.geometry?.coordinates).toEqual([
        [8, 50],
        [8.1, 50.1],
      ]);
    } finally {
      state.route = route;
    }
  });

  const first = [179, 50];
  const last = [-179, 51];
  const edge = [180, 51];
  const localLast = [181, 51];
  it.each([
    {
      name: "a route shape",
      shape: { type: "LineString", coordinates: [first, last] },
      expected: [first, localLast],
    },
    {
      name: "separate parts",
      shape: {
        type: "MultiLineString",
        coordinates: [
          [first, edge],
          [[-180, 51], last],
        ],
      },
      expected: [
        [first, edge],
        [edge, localLast],
      ],
    },
    { name: "a stop sequence", shape: undefined, expected: [first, localLast] },
  ])("keeps $name crossing the date line local on the route detail map", ({ shape, expected }) => {
    const route = state.route;
    try {
      state.route = { ...route, geometry: shape } as typeof state.route;
      state.stops = [
        { id: "first", name: "First", lat: 50, lng: 179, contributors: [state.a] },
        { id: "last", name: "Last", lat: 51, lng: -179, contributors: [state.a] },
      ];
      render(<TransitRouteLayer />);
      expect(fake.state.sources.get("transit-route-detail-source")?.data).toMatchObject({
        geometry: { coordinates: expected },
      });
    } finally {
      state.route = route;
    }
  });

  it("keeps the view for changing departures and fits the first route shape", () => {
    const route = state.route;
    try {
      state.route = {
        ...route,
        geometry: undefined as typeof route.geometry | undefined,
      } as typeof state.route;
      state.stops = [
        { id: "first", name: "First", lat: 50, lng: 179, contributors: [state.a] },
        { id: "last", name: "Last", lat: 51, lng: -179, contributors: [state.a] },
      ];
      const { rerender } = render(<TransitRouteLayer />);
      expect(state.fitBounds).toHaveBeenLastCalledWith([first, localLast], 60);
      state.stops = [
        ...state.stops,
        { id: "extra", name: "Extra", lat: 52, lng: -178, contributors: [state.a] },
      ];
      rerender(<TransitRouteLayer />);
      expect(state.fitBounds).toHaveBeenCalledTimes(1);
      state.route = route;
      rerender(<TransitRouteLayer />);
      expect(state.fitBounds).toHaveBeenCalledTimes(2);
    } finally {
      state.route = route;
    }
  });

  it("keeps the camera on refresh and refits for new selections and reopened lines", () => {
    const route = state.route;
    try {
      const { rerender } = render(<TransitRouteLayer />);
      expect(state.fitBounds).toHaveBeenCalledTimes(1);

      state.stops = structuredClone(state.stops);
      state.route = structuredClone(route);
      state.route.geometry.coordinates.splice(1, 0, [8.05, 50.05]);
      rerender(<TransitRouteLayer />);
      expect(state.fitBounds).toHaveBeenCalledTimes(1);
      expect(fake.state.sources.get("transit-route-detail-source")?.data).toMatchObject({
        geometry: state.route.geometry,
      });

      state.route = { ...route, geometry: { ...route.geometry, coordinates: [first, last] } };
      rerender(<TransitRouteLayer />);
      expect(state.fitBounds).toHaveBeenCalledTimes(1);
      state.selection.selectedPlace = { id: "another-stop" };
      rerender(<TransitRouteLayer />);
      expect(state.fitBounds).toHaveBeenCalledTimes(2);
      state.selection.activeRouteId = "another-route";
      rerender(<TransitRouteLayer />);
      expect(state.fitBounds).toHaveBeenCalledTimes(3);
      state.selection.activeRouteId = null;
      rerender(<TransitRouteLayer />);
      state.selection.activeRouteId = "another-route";
      rerender(<TransitRouteLayer />);
      expect(state.fitBounds).toHaveBeenCalledTimes(4);
    } finally {
      state.route = route;
    }
  });

  it("moves a vehicle in place instead of re-adding its layer", () => {
    const { rerender } = render(<Layers />);
    const added = fake.state.counts.addLayer.get("vehicle-live-layer");
    expect(added).toBe(1);

    state.live = { vehicles: [{ id: "vehicle", lat: 50.01, lng: 8.01, contributors: [state.b] }] };
    rerender(<Layers />);

    expect(fake.state.counts.addLayer.get("vehicle-live-layer")).toBe(added);
    expect(fake.state.counts.removeLayer.get("vehicle-live-layer")).toBeUndefined();
    expect(nth(features("vehicle-live-source"), 0).geometry?.coordinates).toEqual([8.01, 50.01]);
  });
});
