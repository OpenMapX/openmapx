import { type FixInput, type Route, useNavigationStore } from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLocationAccessStore } from "@/lib/navigation/locationAccessStore";
import { useNavRecordingStore } from "@/lib/navigation/navRecordingStore";
import { useNavSimStore } from "@/lib/navigation/navSimStore";
import { moveTrip, showGroundTrip, showTransitTrip } from "@/test/trips";

const runtime = vi.hoisted(() => ({
  pageTrip: null as { locate: ReturnType<typeof vi.fn> } | null,
}));
vi.mock("@/lib/mobile/MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));
const wakeLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/useWakeLock", () => ({ useWakeLock: wakeLock }));

import { PageTripRuntime } from "./PageTripRuntime";

const route: Route = {
  distance: 1000,
  duration: 60,
  geometry: [
    [8, 50],
    [8.01, 50],
  ],
  legs: [],
  steps: [],
  mode: "driving",
};
const itinerary = { legs: [] } as unknown as TripItinerary;

const locate = vi.fn<(fix: FixInput) => void>();
const watches = new Map<number, PositionCallback>();
let fail: PositionErrorCallback | null | undefined;
const screenHeld = () => wakeLock.mock.calls.at(-1)?.[0] ?? false;

/** The device reports a position to whoever watches it. */
function report() {
  const position = {
    timestamp: 1_000,
    coords: { longitude: 8.002, latitude: 50, accuracy: 5, heading: 90, speed: 14 },
  } as GeolocationPosition;
  for (const watch of watches.values()) watch(position);
}

beforeEach(() => {
  vi.useFakeTimers();
  locate.mockClear();
  wakeLock.mockClear();
  watches.clear();
  let watch = 0;
  vi.stubGlobal(
    "navigator",
    Object.assign(Object.create(navigator), {
      geolocation: {
        watchPosition: (onPosition: PositionCallback, onError: PositionErrorCallback) => {
          watches.set(++watch, onPosition);
          fail = onError;
          return watch;
        },
        clearWatch: (id: number) => watches.delete(id),
      },
    }),
  );
  runtime.pageTrip = { locate };
  useNavigationStore.setState({ keepScreenOn: true });
});

afterEach(() => {
  window.history.replaceState({}, "", "/");
  useNavigationStore.getState().clearTrip();
  useNavSimStore.getState().setEnabled(false);
  useNavRecordingStore.setState({ replay: null });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("PageTripRuntime", () => {
  it.each([
    ["road", () => showGroundTrip(route)],
    ["public transport", () => showTransitTrip(itinerary)],
  ])("tells a %s trip where the device is until it arrives", (_name, start) => {
    start();
    render(<PageTripRuntime />);
    report();
    expect(locate).toHaveBeenCalledOnce();
    expect(locate).toHaveBeenCalledWith({
      coords: [8.002, 50],
      accuracy: 5,
      heading: 90,
      speed: 14,
      timestampMs: 1_000,
    });
    act(() => moveTrip({ status: "arrived" }));
    expect(watches.size).toBe(0);
  });

  it("knows while the browser keeps the position from the trip, and not merely has none yet", () => {
    const failWith = (code: number) => act(() => fail?.({ code } as GeolocationPositionError));
    const denied = () => useLocationAccessStore.getState().denied;
    showGroundTrip(route);
    render(<PageTripRuntime />);
    failWith(3);
    expect(denied()).toBe(false);
    failWith(1);
    expect(denied()).toBe(true);
    act(report);
    expect(denied()).toBe(false);
    failWith(1);
    act(() => moveTrip({ status: "arrived" }));
    expect(denied()).toBe(false);
  });

  it("neither watches the position nor holds the screen in the installed app", () => {
    runtime.pageTrip = null;
    showGroundTrip(route);
    render(<PageTripRuntime />);
    expect(watches.size).toBe(0);
    expect(wakeLock).not.toHaveBeenCalled();
  });

  it("drives along the route instead when the address asks for the simulator", () => {
    window.history.replaceState({}, "", "/?navsim=1");
    showGroundTrip(route);
    render(<PageTripRuntime />);
    expect(watches.size).toBe(0);
    act(() => vi.advanceTimersByTime(3_000));
    const driven = locate.mock.calls.map(([{ coords }]) => coords[0]);
    expect(driven).toHaveLength(3);
    expect(driven[0]).toBeLessThan(driven[2] ?? 0);
  });

  it("leaves the positions to a recording that is replayed", () => {
    useNavSimStore.getState().setEnabled(true);
    useNavRecordingStore.setState({ replay: new AbortController() });
    showGroundTrip(route);
    render(<PageTripRuntime />);
    act(() => vi.advanceTimersByTime(3_000));
    expect(watches.size).toBe(0);
    expect(locate).not.toHaveBeenCalled();
  });

  it("holds the screen while a trip is live and the setting is on", () => {
    showGroundTrip(route);
    render(<PageTripRuntime />);
    expect(screenHeld()).toBe(true);
    act(() => useNavigationStore.getState().toggleKeepScreenOn());
    expect(screenHeld()).toBe(false);
    act(() => useNavigationStore.getState().toggleKeepScreenOn());
    expect(screenHeld()).toBe(true);
    act(() => moveTrip({ status: "arrived" }));
    expect(screenHeld()).toBe(false);
  });
});
