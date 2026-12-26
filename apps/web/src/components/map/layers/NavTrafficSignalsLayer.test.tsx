import { cumulativeDistances, type Route, useNavigationStore } from "@openmapx/core";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNavigationSceneStore } from "@/integration-api/map/navigationScene";
import { createFakeMap, expectStyleSwapIsLossless } from "@/test";
import { moveTrip, showGroundTrip } from "@/test/trips";

const fake = createFakeMap({
  styleLoaded: true,
  baseLayers: [{ id: "place-labels", type: "symbol" }],
});

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef: { current: fake.map }, mapReady: true, styleVersion: 0 }),
}));
vi.mock("@/lib/trafficLightMarker", () => ({
  TRAFFIC_LIGHT_IMAGE_ID: "nav-traffic-light",
  loadTrafficLightImage: (map: {
    hasImage: (id: string) => boolean;
    addImage: (id: string, i: unknown) => void;
  }) => {
    if (!map.hasImage("nav-traffic-light")) map.addImage("nav-traffic-light", {});
  },
}));

import { NavTrafficSignalsLayer } from "./NavTrafficSignalsLayer";

const SOURCE = "nav-traffic-signals-source";

const route = {
  mode: "driving",
  distance: 2600,
  duration: 200,
  geometry: [
    [8, 50],
    [8.01, 50.01],
    [8.02, 50.02],
  ],
  legs: [],
  steps: [],
} as Route;
const icons = () =>
  (
    fake.state.sources.get(SOURCE)?.data as {
      features: { geometry: { coordinates: number[] } }[];
    }
  ).features.map((f) => f.geometry.coordinates.map((degrees) => Number(degrees.toFixed(5))));

describe("NavTrafficSignalsLayer", () => {
  beforeEach(() =>
    showGroundTrip(route, { signalsAlong: cumulativeDistances(route.geometry).slice(0, 2) }),
  );
  afterEach(() => act(() => useNavigationStore.getState().clearTrip()));

  it("draws a point per signal on the route", () => {
    render(<NavTrafficSignalsLayer />);
    expect(icons()).toEqual([
      [8, 50],
      [8.01, 50.01],
    ]);
  });

  it("draws none before they are known or once the trip has arrived", () => {
    render(<NavTrafficSignalsLayer />);
    act(() => moveTrip({ status: "arrived" }));
    expect(icons()).toEqual([]);
    act(() => showGroundTrip(route));
    expect(icons()).toEqual([]);
  });

  it("keeps icons outside the grounded scene and restores all when the scene ends", () => {
    render(<NavTrafficSignalsLayer />);
    const store = useNavigationSceneStore.getState();
    act(() => store.setActive(true));
    expect(icons()).toHaveLength(2);
    act(() => store.setDrawnSignals(new Set(["8.00000,50.00000", "8.02000,50.02000"])));
    expect(icons()).toEqual([[8.01, 50.01]]);
    act(() => store.setActive(false));
    expect(icons()).toHaveLength(2);
  });

  it("keeps the signals and re-registers the icon across a style change", () => {
    render(<NavTrafficSignalsLayer />);
    let imageWasPresentAtStyleLoad = false;
    fake.map.on("style.load", () => {
      imageWasPresentAtStyleLoad = fake.state.images.has("nav-traffic-light");
    });
    expectStyleSwapIsLossless(fake);
    expect(imageWasPresentAtStyleLoad).toBe(true);
    expect(fake.state.images.has("nav-traffic-light")).toBe(true);
  });
});
