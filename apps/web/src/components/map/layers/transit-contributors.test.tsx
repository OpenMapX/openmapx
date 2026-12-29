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
  useMap: () => ({ mapRef, mapReady: true, styleVersion: 0, fitBounds: vi.fn(), flyTo: vi.fn() }),
}));
vi.mock("@openmapx/core", () => ({
  routeColor: () => "#0055aa",
  usePlaceStore: Object.assign((selector?: (s: unknown) => unknown) => {
    const s = {
      selectedPlace: { id: "stop", rawCategory: "transit_stop" },
      activeRouteId: "route",
      activeRouteHintStopId: "stop",
      transitMapFocus: null,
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
