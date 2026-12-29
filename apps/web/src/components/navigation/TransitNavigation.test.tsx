import { useNavigationStore } from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NAV_LANDSCAPE_PANEL_WIDTH } from "@/lib/layout";
import { getMapObstructionInsets } from "@/lib/mapObstructions";
import { CHANNEL_GLOBAL } from "@/lib/mobile/mobileShellEnvironment";
import { createQueryWrapper, nth } from "@/test";
import { moveTrip, showTransitTrip } from "@/test/trips";

const calls = { watch: [] as boolean[], wakeLock: [] as boolean[] };
const mapCtx = { fitBounds: vi.fn() };

vi.mock("@/integration-api/map/MapContext", async () => ({
  ...(await vi.importActual<typeof import("@/integration-api/map/MapContext")>(
    "@/integration-api/map/MapContext",
  )),
  useMapOptional: () => mapCtx,
}));

vi.mock("@/lib/useWatchPosition", () => ({
  useWatchPosition: (enabled: boolean) => {
    calls.watch.push(enabled);
  },
}));
vi.mock("@/lib/useWakeLock", () => ({
  useWakeLock: (enabled: boolean) => {
    calls.wakeLock.push(enabled);
  },
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const { TransitNavigation } = await import("./TransitNavigation");
const { MobileRuntimeProvider } = await import("@/lib/mobile/MobileRuntimeProvider");

const itinerary = {
  duration: 1_800,
  startTime: "2026-06-01T10:00:00Z",
  endTime: "2026-06-01T10:30:00Z",
  transfers: 0,
  walkDistance: 0,
  legs: [
    {
      mode: "rail",
      tripId: "t1",
      startTime: "2026-06-01T10:00:00Z",
      endTime: "2026-06-01T10:30:00Z",
      from: { stopId: "a", name: "A", lat: 50, lng: 8 },
      to: { stopId: "b", name: "B", lat: 50.1, lng: 8.1 },
      intermediateStops: [],
      geometry: {
        coordinates: [
          [8, 50],
          [8.1, 50.1],
        ],
      },
    },
  ],
} as unknown as TripItinerary;

const shellScope = () => ({
  [CHANNEL_GLOBAL]: { nonce: "abc123" },
  addEventListener: () => {},
  removeEventListener: () => {},
  ReactNativeWebView: { postMessage: () => {} },
});

function mount(scope?: unknown) {
  return render(
    <MobileRuntimeProvider webBuildId="web-build-1" scope={scope}>
      <TransitNavigation />
    </MobileRuntimeProvider>,
    { wrapper: createQueryWrapper() },
  );
}

describe("TransitNavigation runtime ownership", () => {
  beforeEach(() => {
    calls.watch = [];
    calls.wakeLock = [];
    useNavigationStore.setState({ keepScreenOn: true });
    showTransitTrip(itinerary);
  });

  afterEach(() => {
    cleanup();
    useNavigationStore.getState().clearTrip();
  });

  it("watches the position and holds the screen in an ordinary browser", () => {
    mount({});

    expect(calls.watch).toContain(true);
    expect(calls.wakeLock).toContain(true);
  });

  it("does neither inside the installed shell", () => {
    const view = mount(shellScope());
    fireEvent.click(view.getByLabelText("navigation.moreOptions"));
    expect(view.getByText("navigation.overview")).toBeInTheDocument();

    // The app watches the position and holds the screen itself.
    expect(calls.watch).toEqual([]);
    expect(calls.wakeLock).toEqual([]);
  });
});

describe("TransitNavigation overview", () => {
  beforeEach(() => {
    mapCtx.fitBounds.mockClear();
    showTransitTrip(itinerary);
  });
  afterEach(() => {
    cleanup();
    useNavigationStore.getState().clearTrip();
  });

  it("frames a crossing and the following leg in one world copy", () => {
    const trip = structuredClone(itinerary);
    const first = nth(trip.legs, 0);
    first.geometry.coordinates = [
      [179, 50],
      [-179, 51],
    ];
    trip.legs.push({
      ...first,
      geometry: {
        type: "LineString",
        coordinates: [
          [-179, 51],
          [-178, 52],
        ],
      },
    });
    showTransitTrip(trip);
    const view = mount({});
    fireEvent.click(view.getByLabelText("navigation.moreOptions"));
    fireEvent.click(view.getByText("navigation.overview"));
    expect(mapCtx.fitBounds).toHaveBeenCalledWith(
      [
        [179, 50],
        [182, 52],
      ],
      64,
      { bearing: 0, pitch: 0 },
    );
  });

  it("frames the whole trip north-up and level", () => {
    const view = mount({});
    fireEvent.click(view.getByLabelText("navigation.moreOptions"));
    fireEvent.click(view.getByText("navigation.overview"));

    // A trip overview is read like a map, whatever pose the follow camera was
    // holding, and the framing only straightens and levels when it is asked to.
    expect(mapCtx.fitBounds).toHaveBeenCalledWith(
      [
        [8, 50],
        [8.1, 50.1],
      ],
      64,
      { bearing: 0, pitch: 0 },
    );
  });
});

describe("TransitNavigation map coverage", () => {
  afterEach(() => {
    cleanup();
    useNavigationStore.getState().clearTrip();
  });

  it("releases the column on arrival, where only the floating card remains", () => {
    showTransitTrip(itinerary, { status: "idle" });
    mount({});
    expect(getMapObstructionInsets().left).toBe(0);
    act(() => moveTrip({ status: "navigating" }));
    expect(getMapObstructionInsets().left).toBe(NAV_LANDSCAPE_PANEL_WIDTH + 32);

    act(() => moveTrip({ status: "arrived" }));
    expect(getMapObstructionInsets().left).toBe(0);
  });
});
