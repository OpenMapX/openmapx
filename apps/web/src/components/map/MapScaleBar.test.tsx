// @vitest-environment jsdom

import { useNavigationStore } from "@openmapx/core";
import { act, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = () => void;
const map = vi.hoisted(() => {
  const handlers = new Map<string, Set<Handler>>();
  const fake = {
    handlers,
    // 64 px span ≈ 73 m, which reads as a 50 m bar.
    metresPerPixel: 73 / 64,
    instance: {
      getContainer: () => ({ clientHeight: 800 }),
      unproject: ([x]: [number, number]) => ({
        distanceTo: (other: { x: number }) => Math.abs(other.x - x) * fake.metresPerPixel,
        x,
      }),
      on: (event: string, handler: Handler) => {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event)?.add(handler);
      },
      off: (event: string, handler: Handler) => handlers.get(event)?.delete(handler),
    },
    emit(event: string) {
      for (const handler of handlers.get(event) ?? []) handler();
    },
  };
  return fake;
});
const screenSize = vi.hoisted(() => ({ phone: true }));
// One context object, as MapProvider keeps one ref for the map's lifetime.
const mapContext = vi.hoisted(() => ({ mapRef: { current: null as unknown }, mapReady: true }));

vi.mock("@/integration-api/map/MapContext", () => ({
  useMapOptional: () => mapContext,
}));
vi.mock("@mui/material/useMediaQuery", () => ({ default: () => screenSize.phone }));

import { MapScaleBar } from "./MapScaleBar";

beforeEach(() => {
  mapContext.mapRef.current = map.instance;
  vi.useFakeTimers();
  screenSize.phone = true;
  map.handlers.clear();
  map.metresPerPixel = 73 / 64;
});

afterEach(() => {
  vi.useRealTimers();
  act(() => useNavigationStore.getState().stopNavigation());
});

const overlayOpacity = () =>
  getComputedStyle(screen.getByTestId("map-scale").parentElement as HTMLElement).opacity;

describe("MapScaleBar", () => {
  it("reads a round distance in the footer", () => {
    render(<MapScaleBar />);
    expect(screen.getByTestId("map-scale").textContent).toBe("50 m");
  });

  it("shows the phone overlay while the map zooms, then fades it out", () => {
    render(<MapScaleBar variant="overlay" />);
    expect(overlayOpacity()).toBe("0");

    act(() => map.emit("zoom"));
    expect(overlayOpacity()).toBe("1");

    act(() => map.emit("zoomend"));
    act(() => vi.advanceTimersByTime(1500));
    expect(overlayOpacity()).toBe("0");
  });

  it("renders again only when the scale changes", () => {
    const onRender = vi.fn();
    render(
      <Profiler id="scale" onRender={onRender}>
        <MapScaleBar />
      </Profiler>,
    );
    const move = () =>
      act(() => {
        map.emit("move");
        vi.advanceTimersByTime(20);
      });
    onRender.mockClear();

    move();
    move();
    expect(onRender).not.toHaveBeenCalled();

    map.metresPerPixel = 1.5;
    move();
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("map-scale").textContent).toBe("50 m");
    expect(screen.getByTestId("map-scale").querySelector("span")?.style.width).toBe("33px");
  });

  it("has no overlay on wider screens or during turn-by-turn guidance", () => {
    screenSize.phone = false;
    const { unmount } = render(<MapScaleBar variant="overlay" />);
    expect(screen.queryByTestId("map-scale")).toBeNull();
    expect([...map.handlers.values()].every((handlers) => handlers.size === 0)).toBe(true);
    unmount();

    screenSize.phone = true;
    act(() => useNavigationStore.setState({ status: "navigating", kind: "ground" }));
    render(<MapScaleBar variant="overlay" />);
    expect(screen.queryByTestId("map-scale")).toBeNull();
  });
});
