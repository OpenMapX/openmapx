// @vitest-environment jsdom

import { MeasurementLayer } from "@integrations/overlay-tool-measurement/map-layer";
import { useMeasurementStore } from "@integrations/overlay-tool-measurement/store";
import { TravelTimeLayer } from "@integrations/overlay-tool-travel-time/map-layer";
import { useTravelTimeStore } from "@integrations/overlay-tool-travel-time/store";
import { useMapClickStore, useParkingStore } from "@openmapx/core";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimMapClickForMarker } from "@/integration-api/map/mapClickOwnership";
import { registerMapClickMode } from "@/integration-api/runtime/mapClickModes";
import { createFakeMap } from "@/test/fakeMap";
import { MapClickHandler } from "./MapClickHandler";

const context = vi.hoisted(() => ({
  mapRef: { current: null as unknown },
  mapReady: true,
  styleVersion: 0,
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => context }));
vi.mock("@/integration-api/map/useGeoJsonSourceDataBridge", () => ({
  useGeoJsonSourceDataBridge: () => ({ publish: () => undefined }),
}));
vi.mock("@/integration-api/overlay/useMapAttributions", () => ({
  useMapAttributions: () => undefined,
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useIsochrone: () => ({ data: undefined }),
  useTransitIsochrone: () => ({ data: undefined }),
  useTransitReachability: () => ({ data: undefined }),
}));

let removeDemoMode: (() => void) | null = null;

function reset() {
  removeDemoMode?.();
  removeDemoMode = null;
  useParkingStore.getState().reset();
  useMeasurementStore.getState().deactivate();
  useTravelTimeStore.getState().deactivate();
}

beforeEach(reset);
afterEach(() => {
  cleanup();
  reset();
});

function toolMap() {
  const fake = createFakeMap();
  Object.assign(fake.map, { doubleClickZoom: { enable: vi.fn(), disable: vi.fn() } });
  context.mapRef.current = fake.map;
  return fake;
}

describe("physical map click ownership", () => {
  function renderTools(pickerFirst: boolean) {
    render(
      pickerFirst ? (
        <>
          <MapClickHandler />
          <MeasurementLayer />
          <TravelTimeLayer />
        </>
      ) : (
        <>
          <TravelTimeLayer />
          <MeasurementLayer />
          <MapClickHandler />
        </>
      ),
    );
  }

  function click(fake: ReturnType<typeof toolMap>) {
    act(() =>
      fake.emit("click", {
        point: { x: 1, y: 2 },
        lngLat: { lng: 8, lat: 50 },
        originalEvent: new MouseEvent("click"),
      }),
    );
  }

  it.each([true, false])(
    "captures parking without adding tool points (picker first: %s)",
    (pickerFirst) => {
      const fake = toolMap();
      act(() => {
        useMeasurementStore.getState().activate();
        useTravelTimeStore.getState().activate();
        useParkingStore.getState().setPicking(true);
      });
      renderTools(pickerFirst);
      click(fake);
      expect(useParkingStore.getState().pickedCoords).toEqual([8, 50]);
      expect(useMeasurementStore.getState().points).toEqual([]);
      expect(useTravelTimeStore.getState().origin).toBeNull();
    },
  );

  it.each([true, false])(
    "lets an active host tool take the click before a registered mode (mode first: %s)",
    (pickerFirst) => {
      const fake = toolMap();
      const onPick = vi.fn();
      removeDemoMode = registerMapClickMode("demo", { isActive: () => true, onPick });
      act(() => {
        useMeasurementStore.getState().activate();
        useTravelTimeStore.getState().activate();
      });
      renderTools(pickerFirst);
      click(fake);
      expect(onPick).not.toHaveBeenCalled();
      expect(useMeasurementStore.getState().points).toEqual([[8, 50]]);
      expect(useTravelTimeStore.getState().origin).toBeNull();
    },
  );

  it("hands an otherwise unowned click to a registered mode", () => {
    const fake = toolMap();
    const onPick = vi.fn();
    removeDemoMode = registerMapClickMode("demo", { isActive: () => true, onPick });
    useMapClickStore.getState().setClickedLngLat(null);
    renderTools(true);
    click(fake);
    expect(onPick).toHaveBeenCalledWith([8, 50]);
    expect(useMapClickStore.getState().clickedLngLat).toBeNull();
  });

  it("leaves a click a marker claimed to the marker", () => {
    const fake = toolMap();
    useMapClickStore.getState().setClickedLngLat(null);
    render(<MapClickHandler />);
    const onMarker = new MouseEvent("click");
    expect(claimMapClickForMarker(onMarker)).toBe(true);
    act(() =>
      fake.emit("click", {
        point: { x: 1, y: 2 },
        lngLat: { lng: 8, lat: 50 },
        originalEvent: onMarker,
      }),
    );
    expect(useMapClickStore.getState().clickedLngLat).toBeNull();

    act(() =>
      fake.emit("click", {
        point: { x: 1, y: 2 },
        lngLat: { lng: 8, lat: 50 },
        originalEvent: new MouseEvent("click"),
      }),
    );
    expect(useMapClickStore.getState().clickedLngLat).toEqual([8, 50]);
    useMapClickStore.getState().setClickedLngLat(null);
  });

  it("does not let a marker claim a click an active tool owns", () => {
    const fake = toolMap();
    act(() => useMeasurementStore.getState().activate());
    render(<MeasurementLayer />);
    const onMarker = new MouseEvent("click");
    expect(claimMapClickForMarker(onMarker)).toBe(false);
    act(() =>
      fake.emit("click", {
        point: { x: 1, y: 2 },
        lngLat: { lng: 8, lat: 50 },
        originalEvent: onMarker,
      }),
    );
    expect(useMeasurementStore.getState().points).toEqual([[8, 50]]);
  });

  it("gives measurement priority over travel-time when both tools are active", () => {
    const fake = toolMap();
    act(() => {
      useMeasurementStore.getState().activate();
      useTravelTimeStore.getState().activate();
    });
    render(
      <>
        <TravelTimeLayer />
        <MeasurementLayer />
        <MapClickHandler />
      </>,
    );
    act(() =>
      fake.emit("click", {
        point: { x: 1, y: 2 },
        lngLat: { lng: 8, lat: 50 },
        originalEvent: new MouseEvent("click"),
      }),
    );
    expect(useMeasurementStore.getState().points).toEqual([[8, 50]]);
    expect(useTravelTimeStore.getState().origin).toBeNull();
  });

  it("ends one tool with each Escape when both are active", () => {
    toolMap();
    act(() => {
      useMeasurementStore.getState().activate();
      useTravelTimeStore.getState().activate();
    });
    renderTools(true);
    const active = () =>
      [useMeasurementStore, useTravelTimeStore].filter((store) => store.getState().isActive).length;
    const pressEscape = () =>
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
    pressEscape();
    expect(active()).toBe(1);
    pressEscape();
    expect(active()).toBe(0);
  });

  it("captures an unanchored travel-time origin once", () => {
    const fake = toolMap();
    useTravelTimeStore.getState().activate();
    render(
      <>
        <TravelTimeLayer />
        <MapClickHandler />
      </>,
    );
    act(() =>
      fake.emit("click", {
        point: { x: 1, y: 2 },
        lngLat: { lng: 8, lat: 50 },
        originalEvent: new MouseEvent("click"),
      }),
    );
    expect(useTravelTimeStore.getState().origin).toEqual([8, 50]);
  });

  it("adds one measurement point across duplicate wrappers of the same physical click", () => {
    const fake = toolMap();
    useMeasurementStore.getState().activate();
    render(<MeasurementLayer />);
    const originalEvent = new MouseEvent("click");
    act(() => {
      fake.emit("click", { originalEvent, point: { x: 1, y: 2 }, lngLat: { lng: 8, lat: 50 } });
      fake.emit("click", { originalEvent, point: { x: 1, y: 2 }, lngLat: { lng: 8, lat: 50 } });
      fake.emit("click", {
        originalEvent: new MouseEvent("click"),
        point: { x: 3, y: 4 },
        lngLat: { lng: 9, lat: 51 },
      });
    });
    expect(useMeasurementStore.getState().points).toEqual([
      [8, 50],
      [9, 51],
    ]);
  });

  it("keeps an anchored travel-time origin when clicking elsewhere", () => {
    const fake = toolMap();
    useTravelTimeStore.getState().activateAnchored([7, 49]);
    render(<TravelTimeLayer />);
    act(() =>
      fake.emit("click", {
        originalEvent: new MouseEvent("click"),
        point: { x: 1, y: 2 },
        lngLat: { lng: 8, lat: 50 },
      }),
    );
    expect(useTravelTimeStore.getState().origin).toEqual([7, 49]);
  });

  it("does not change finalized measurement points", () => {
    const fake = toolMap();
    useMeasurementStore.getState().activate();
    useMeasurementStore.getState().addPoint([7, 49]);
    useMeasurementStore.getState().addPoint([8, 50]);
    useMeasurementStore.getState().finalize();
    render(<MeasurementLayer />);
    act(() =>
      fake.emit("click", {
        originalEvent: new MouseEvent("click"),
        point: { x: 1, y: 2 },
        lngLat: { lng: 9, lat: 51 },
      }),
    );
    expect(useMeasurementStore.getState().points).toEqual([
      [7, 49],
      [8, 50],
    ]);
  });
});
