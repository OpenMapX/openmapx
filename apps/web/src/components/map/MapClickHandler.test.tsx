// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeMap, nth, render } from "@/test";

vi.mock("@/integration-api/map/MapContext", () => {
  const mapContext = { mapRef: { current: null as unknown }, mapReady: true, styleVersion: 0 };
  return { __test: mapContext, useMap: () => mapContext };
});

import {
  createPlace,
  PANEL,
  useDirectionsStore,
  useMapClickStore,
  useNavigationStore,
  useParkingStore,
  usePlaceStore,
  useSidebarStore,
} from "@openmapx/core";
import * as mapContextModule from "@/integration-api/map/MapContext";
import {
  registerCustomMapHitTester,
  registerMapClickMode,
} from "@/integration-api/map/mapClickOwnership";
import { consumeLongPressClick, LONG_PRESS_MS } from "@/lib/mapTouch";
import { useWaypointDraftStore } from "@/stores/waypointDraftStore";
import { MapClickHandler } from "./MapClickHandler";

const mapContextTest = (mapContextModule as unknown as { __test: { mapRef: { current: unknown } } })
  .__test;

let fake: ReturnType<typeof createFakeMap>;

const PLACE = createPlace({
  primaryScheme: "coordinate",
  ids: { coordinate: "50.000000,6.000000" },
  name: "Somewhere",
  address: "Somewhere",
  coordinates: [6, 50],
});

function click(pointerType: "mouse" | "touch"): void {
  fake.emit("click", {
    lngLat: { lng: 6.1, lat: 50.1 },
    point: { x: 10, y: 10 },
    originalEvent: { pointerType },
  });
}

function touch(type: string, points: Array<[number, number]>): void {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, "touches", {
    value: points.map(([clientX, clientY]) => ({ clientX, clientY })),
  });
  fake.state.canvas.dispatchEvent(event);
}

function openPlace(): void {
  usePlaceStore.getState().setSelectedPlace(PLACE);
  useSidebarStore.getState().openSidebar(PANEL.PLACE);
}

beforeEach(() => {
  fake = createFakeMap();
  fake.map.unproject = (() => ({ lng: 7, lat: 51 })) as never;
  mapContextTest.mapRef.current = fake.map;
  useMapClickStore.getState().setClickedLngLat(null);
  usePlaceStore.getState().setSelectedPlace(null);
  useSidebarStore.setState({ activeSidebarId: null, activeDetailId: null, collapsed: false });
  useDirectionsStore.getState().close();
  useNavigationStore.setState({ status: "idle" });
  useParkingStore.setState({ picking: false });
  consumeLongPressClick();
});

afterEach(() => {
  touch("touchend", []);
  vi.useRealTimers();
});

describe("MapClickHandler with a mouse", () => {
  it("no pin drops under custom content", () => {
    const unregister = registerCustomMapHitTester(fake.map, "test-models", () => true);
    try {
      render(<MapClickHandler />);
      openPlace();
      fake.emit("click", {
        target: fake.map,
        lngLat: { lng: 6.1, lat: 50.1 },
        point: { x: 10, y: 10 },
        originalEvent: { pointerType: "mouse" },
      });
      expect(useMapClickStore.getState().clickedLngLat).toBeNull();
      expect(usePlaceStore.getState().selectedPlace).toEqual(PLACE);
    } finally {
      unregister();
    }
  });

  it("drops the gray pin on a click, as before", () => {
    render(<MapClickHandler />);
    openPlace();
    click("mouse");
    expect(useMapClickStore.getState().clickedLngLat).toEqual([6.1, 50.1]);
    expect(usePlaceStore.getState().selectedPlace).toBeNull();
  });
});

describe("MapClickHandler beside the directions form", () => {
  const stops = () => useDirectionsStore.getState().waypoints;
  const type = (stop: number, text: string) =>
    useWaypointDraftStore.getState().set(nth(stops(), stop).id, { text });

  beforeEach(() => {
    useDirectionsStore.getState().open();
    render(<MapClickHandler />);
  });

  it("fills the next stop without a place", () => {
    useDirectionsStore.getState().setWaypoint(0, [13.3, 52.5], "Berlin");
    click("mouse");
    expect(stops()[1]).toMatchObject({ coords: [6.1, 50.1], label: "50.10000, 6.10000" });
  });

  it("leaves a stop alone whose field holds typed text", () => {
    useDirectionsStore.getState().setWaypoint(0, [13.3, 52.5], "Berlin");
    type(1, "Hamburg");
    click("mouse");
    expect(stops()[1]).toMatchObject({ coords: null, label: "" });
    expect(useMapClickStore.getState().clickedLngLat).toEqual([6.1, 50.1]);
  });

  it("fills the empty stop after one that holds typed text", () => {
    type(0, "Hamburg");
    click("mouse");
    expect(stops().map(({ coords }) => coords)).toEqual([null, [6.1, 50.1]]);
  });

  it("fills a stop whose text was emptied", () => {
    useDirectionsStore.getState().setWaypoint(0, [13.3, 52.5], "Berlin");
    type(1, " ");
    click("mouse");
    expect(stops()[1]?.coords).toEqual([6.1, 50.1]);
  });
});

describe("MapClickHandler with a registered click mode", () => {
  it("hands the click to the active mode and leaves the place and pin alone", () => {
    const onPick = vi.fn();
    const remove = registerMapClickMode("acme", { isActive: () => true, onPick });
    try {
      render(<MapClickHandler />);
      openPlace();
      click("mouse");
      expect(onPick).toHaveBeenCalledExactlyOnceWith([6.1, 50.1]);
      expect(useMapClickStore.getState().clickedLngLat).toBeNull();
      expect(usePlaceStore.getState().selectedPlace).toEqual(PLACE);
    } finally {
      remove();
    }
  });

  it("returns clicks to the map once the mode is removed", () => {
    const onPick = vi.fn();
    registerMapClickMode("acme", { isActive: () => true, onPick })();
    render(<MapClickHandler />);
    click("mouse");
    expect(onPick).not.toHaveBeenCalled();
    expect(useMapClickStore.getState().clickedLngLat).toEqual([6.1, 50.1]);
  });

  it("keeps handling clicks after a mode's onPick throws", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const onPick = vi.fn(() => {
      throw new Error("boom");
    });
    const remove = registerMapClickMode("acme", { isActive: () => true, onPick });
    try {
      render(<MapClickHandler />);
      click("mouse");
      click("mouse");
      expect(onPick).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenCalledTimes(1);
      remove();
      click("mouse");
      expect(useMapClickStore.getState().clickedLngLat).toEqual([6.1, 50.1]);
    } finally {
      remove();
      error.mockRestore();
    }
  });

  it("lets the parking picker win while it is choosing a spot", () => {
    const onPick = vi.fn();
    const remove = registerMapClickMode("acme", { isActive: () => true, onPick });
    try {
      useParkingStore.setState({ picking: true });
      render(<MapClickHandler />);
      click("mouse");
      expect(onPick).not.toHaveBeenCalled();
      expect(useParkingStore.getState().pickedCoords).toEqual([6.1, 50.1]);
    } finally {
      remove();
      useParkingStore.getState().reset();
    }
  });
});

describe("MapClickHandler on a touch screen", () => {
  it("only puts away the open place on a tap, without dropping a pin", () => {
    render(<MapClickHandler />);
    openPlace();
    click("touch");
    expect(usePlaceStore.getState().selectedPlace).toBeNull();
    expect(useSidebarStore.getState().activeSidebarId).toBeNull();
    expect(useMapClickStore.getState().clickedLngLat).toBeNull();
  });

  it("takes a dropped pin away on a tap before anything else", () => {
    render(<MapClickHandler />);
    useMapClickStore.getState().setClickedLngLat([6, 50]);
    click("touch");
    expect(useMapClickStore.getState().clickedLngLat).toBeNull();
  });

  it("drops the pin on a long-press, closing the open place", () => {
    vi.useFakeTimers();
    render(<MapClickHandler />);
    openPlace();
    touch("touchstart", [[20, 30]]);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(useMapClickStore.getState().clickedLngLat).toEqual([7, 51]);
    expect(usePlaceStore.getState().selectedPlace).toBeNull();

    // The click some browsers fire as the finger lifts leaves the pin alone.
    click("touch");
    expect(useMapClickStore.getState().clickedLngLat).toEqual([7, 51]);
  });

  it("keeps the pin when the finger lifts long after it dropped", () => {
    vi.useFakeTimers();
    render(<MapClickHandler />);
    touch("touchstart", [[20, 30]]);
    vi.advanceTimersByTime(LONG_PRESS_MS + 2500);
    touch("touchend", []);
    click("touch");
    expect(useMapClickStore.getState().clickedLngLat).toEqual([7, 51]);

    // The next tap is a tap of its own, and clears the pin.
    touch("touchstart", [[20, 30]]);
    touch("touchend", []);
    click("touch");
    expect(useMapClickStore.getState().clickedLngLat).toBeNull();
  });

  it("leaves a long-press to the parking picker while it is choosing a spot", () => {
    vi.useFakeTimers();
    useParkingStore.setState({ picking: true });
    render(<MapClickHandler />);
    touch("touchstart", [[20, 30]]);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(useMapClickStore.getState().clickedLngLat).toBeNull();
  });

  it("drops no pin during guidance", () => {
    vi.useFakeTimers();
    useNavigationStore.setState({ status: "navigating" });
    render(<MapClickHandler />);
    touch("touchstart", [[20, 30]]);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(useMapClickStore.getState().clickedLngLat).toBeNull();
  });
});
