import { type TransitProgress, useNavigationStore } from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { MobileRuntimeProvider } from "@/lib/mobile/MobileRuntimeProvider";
import { useLocationAccessStore } from "@/lib/navigation/locationAccessStore";
import { sentToPageTrip, showTransitTrip } from "@/test/trips";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/lib/navigation/trip/pageTripChannel", async () =>
  (await import("@/test/trips")).mockPageTripChannel(),
);

import { TransitJourneyControls } from "./TransitJourneyControls";

const controls = () => (
  <MobileRuntimeProvider webBuildId="web-build-1" scope={{}}>
    <TransitJourneyControls onAlternatives={() => {}} />
  </MobileRuntimeProvider>
);

afterEach(() => {
  useLocationAccessStore.setState({ denied: false });
  useNavigationStore.getState().clearTrip();
  sentToPageTrip.length = 0;
});
it("requires explicit boarding, then provides alighting and undo", async () => {
  const itinerary = {
    legs: [
      {
        mode: "bus",
        tripId: "bus",
        from: { name: "Central", lat: 0, lng: 0 },
        to: { name: "Museum", lat: 0, lng: 0.01 },
        route: { shortName: "12" },
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [0.01, 0],
          ],
        },
        startTime: "2026-11-04T12:00:00Z",
        endTime: "2026-11-04T12:20:00Z",
      },
    ],
    duration: 1200,
    startTime: "",
    endTime: "",
    transfers: 0,
    walkDistance: 0,
  } as TripItinerary;
  const at = (phase: "waiting-to-board" | "riding") => ({
    currentLegIndex: 0,
    phase,
    snapped: [0, 0] as [number, number],
    fractionAlongLeg: 0,
    deviationMeters: 0,
    arrived: false,
  });
  showTransitTrip(itinerary, { transitProgress: at("waiting-to-board") });
  render(controls());
  fireEvent.click(screen.getByRole("button", { name: "navigation.confirmBoard" }));
  await waitFor(() => expect(sentToPageTrip).toHaveLength(1));
  expect(sentToPageTrip[0]).toMatchObject({
    type: "transit.action",
    payload: { type: "board", legIndex: 0, expectedPhase: "waiting-to-board" },
  });
  // Boarding is shown once the trip says so, not because the button was pressed.
  expect(screen.queryByRole("button", { name: "navigation.confirmAlight" })).toBeNull();
  act(() =>
    showTransitTrip(itinerary, {
      transitProgress: { ...at("riding"), canUndo: true, lastActionLegIndex: 0 },
    }),
  );
  expect(screen.getByRole("button", { name: "navigation.confirmAlight" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "navigation.undoTransitAction" }));
  await waitFor(() => expect(sentToPageTrip).toHaveLength(2));
  expect(sentToPageTrip[1]).toMatchObject({
    type: "transit.action",
    payload: { type: "undo", legIndex: 0, expectedPhase: "riding" },
  });
  act(() => showTransitTrip(itinerary, { transitProgress: at("waiting-to-board") }));
  expect(screen.getByRole("button", { name: "navigation.confirmBoard" })).toBeEnabled();
});
it.each([
  { mode: "walking", skipped: false },
  { mode: "walking", skipped: true },
  { mode: "cycling", skipped: true },
  { mode: "driving", skipped: true },
])("explains skipped boarding on the way to the stop ($mode, $skipped)", ({ mode, skipped }) => {
  const itinerary = {
    legs: [
      {
        mode,
        from: { name: "Home", lat: 0, lng: 0 },
        to: { name: "Stop", lat: 0, lng: 0.02 },
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [0.02, 0],
          ],
        },
      },
      {
        mode: "bus",
        tripId: "bus",
        route: { shortName: "12" },
        from: { stopId: "board", name: "Stop", lat: 0, lng: 0.02, platformCode: "37" },
        to: { name: "End", lat: 0, lng: 0.03 },
      },
    ],
  } as TripItinerary;
  showTransitTrip(itinerary, {
    transitCaptures: [
      {
        legIndex: 1,
        tripId: "bus",
        status: "captured",
        capturedAtMs: Date.now(),
        stops: [
          {
            stopId: "board",
            canceled: skipped,
            fieldContributors: { canceled: [{ sourceId: "calls", name: "Live calls" }] },
            name: "Stop",
            lat: 0,
            lng: 0.02,
            departurePlatform: { code: "3", kind: "correction", sourceId: "siri" },
          },
        ],
      },
    ],
    transitProgress: {
      currentLegIndex: 0,
      phase: "walking",
      position: [0.001, 0],
      positionTimestampMs: Date.now(),
      snapped: [0.001, 0],
      deviationMeters: 0,
      fractionAlongLeg: 0.05,
      arrived: false,
    },
  });
  render(controls());
  expect(screen.queryByText("navigation.boardPrompt")).toBeNull();
  const credits = JSON.stringify(useMapAttributionStore.getState().byLayer);
  expect(credits.includes("Live calls")).toBe(skipped);
  if (skipped) {
    expect(screen.getByRole("alert")).toHaveTextContent("navigation.rideStopSkipped");
    expect(screen.queryByText("transit.platform 3")).toBeNull();
    expect(
      screen.getByRole("button", { name: "navigation.findTransitAlternatives" }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: "navigation.confirmBoard" })).toBeEnabled();
  } else {
    expect(screen.getByText("transit.platform 3")).toBeInTheDocument();
  }
  expect(screen.queryByText("transit.platform 37")).toBeNull();
});

it.each([
  { realtime: true, itineraryLive: true, unavailable: false, label: "navigation.departureLive" },
  {
    realtime: true,
    itineraryLive: true,
    unavailable: true,
    label: "navigation.departureLastKnown",
  },
  // The vehicle is followed again, but nothing refreshes the itinerary any more.
  {
    realtime: true,
    itineraryLive: false,
    unavailable: false,
    label: "navigation.departureLastKnown",
  },
  {
    realtime: false,
    itineraryLive: true,
    unavailable: true,
    label: "navigation.departureScheduled",
  },
])(
  "labels departure freshness honestly: $label / live=$itineraryLive unavailable=$unavailable",
  ({ realtime, itineraryLive, unavailable, label }) => {
    const itinerary = {
      duration: 1200,
      startTime: "",
      endTime: "",
      transfers: 0,
      walkDistance: 0,
      legs: [
        {
          mode: "bus",
          tripId: "bus",
          realtime,
          route: { shortName: "12" },
          from: { name: "Stop", lat: 0, lng: 0 },
          to: { name: "End", lat: 0, lng: 0.01 },
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [0.01, 0],
            ],
          },
          startTime: new Date(Date.now() + 300000).toISOString(),
          endTime: "",
        },
      ],
    } as TripItinerary;
    showTransitTrip(itinerary, { itineraryLive, liveDataUnavailable: unavailable });
    render(controls());
    expect(screen.getByText(label)).toBeTruthy();
    if (label !== "navigation.departureLive")
      expect(screen.queryByText("navigation.departureLive")).toBeNull();
    expect(!!screen.queryByText("navigation.transitLiveUpdatesUnavailable")).toBe(unavailable);
  },
);

it.each([
  { prediction: "expected", current: true, passed: false },
  { prediction: "delay", current: true, passed: false },
  { prediction: "schedule", current: true, passed: true },
  { prediction: "expected", current: false, passed: true },
])(
  "checks a passed departure against the $prediction update (current=$current)",
  ({ prediction, current, passed }) => {
    const now = Date.now();
    const startTime = new Date(now - 5 * 60_000).toISOString();
    const from = { name: "Central", stopId: "a", lat: 0, lng: 0 };
    const to = { name: "Museum", stopId: "b", lat: 0, lng: 0.01 };
    const itinerary = {
      refreshedAt: new Date(now).toISOString(),
      legs: [
        {
          mode: "bus",
          tripId: "bus",
          route: { shortName: "12" },
          from,
          to,
          scheduledStartTime: startTime,
          startTime,
        },
      ],
    } as TripItinerary;
    const boarding = {
      ...from,
      scheduledDeparture: startTime,
      expectedDeparture:
        prediction === "expected" ? new Date(now + 4 * 60_000).toISOString() : undefined,
      delaySeconds: prediction === "delay" ? 540 : undefined,
    };
    showTransitTrip(itinerary, {
      itineraryLive: false,
      transitCaptures: [
        {
          legIndex: 0,
          tripId: "bus",
          status: "captured",
          capturedAtMs: current ? now : now - 1,
          stops: [boarding, to],
        },
      ],
    });
    render(controls());
    expect(!!screen.queryByText("navigation.departurePassed")).toBe(passed);
    expect(!!screen.queryByText("navigation.delayMinutes")).toBe(!passed);
    expect(!!screen.queryByText("navigation.departureLive")).toBe(!passed);
    expect(!!screen.queryByText("navigation.departureScheduled")).toBe(passed);
  },
);

it("credits an on-time stop prediction in collapsed controls and retires it after boarding", () => {
  const now = Date.now();
  const startTime = new Date(now + 300_000).toISOString();
  const from = { name: "Central", stopId: "a", lat: 0, lng: 0 };
  const to = { name: "Museum", stopId: "b", lat: 0, lng: 0.01 };
  const itinerary = {
    legs: [{ mode: "bus", tripId: "bus", from, to, startTime, realtime: false }],
  } as TripItinerary;
  const boarding = {
    ...from,
    scheduledDeparture: startTime,
    expectedDeparture: startTime,
    fieldContributors: {
      expectedDeparture: [{ sourceId: "vehicle", name: "Vehicle feed" }],
      delaySeconds: [{ sourceId: "unused", name: "Unused delay" }],
    },
  };
  const transitCaptures = [
    {
      legIndex: 0,
      tripId: "bus",
      status: "captured" as const,
      capturedAtMs: now,
      stops: [boarding, to],
    },
  ];
  const credits = () => JSON.stringify(useMapAttributionStore.getState().byLayer);
  showTransitTrip(itinerary, { transitCaptures, itineraryLive: false });
  render(controls());
  expect(credits()).toContain("Vehicle feed");
  expect(credits()).not.toContain("Unused delay");
  expect(screen.getByText("navigation.departureLive")).toBeInTheDocument();
  act(() => showTransitTrip(itinerary, { transitCaptures, liveDataUnavailable: true }));
  expect(screen.getByText("navigation.departureLastKnown")).toBeInTheDocument();
  expect(credits()).toContain("Vehicle feed");
  act(() =>
    showTransitTrip(itinerary, {
      transitCaptures,
      transitProgress: {
        phase: "riding",
        currentLegIndex: 0,
        snapped: [0, 0],
        fractionAlongLeg: 0,
        deviationMeters: 0,
        arrived: false,
      },
    }),
  );
  expect(credits()).not.toContain("Vehicle feed");
});

it.each([
  { realtime: true, unavailable: true, label: "navigation.departureLastKnown" },
  { realtime: false, unavailable: false, label: "navigation.departureLastKnown" },
  { realtime: true, unavailable: false, label: "navigation.departureLive" },
])("keeps a +1 delay visible with $label", ({ realtime, unavailable, label }) => {
  const scheduled = new Date(Math.floor((Date.now() + 300000) / 60000) * 60000).toISOString();
  const expected = new Date(Date.parse(scheduled) + 60000).toISOString();
  const itinerary = {
    duration: 1200,
    startTime: scheduled,
    endTime: expected,
    transfers: 0,
    walkDistance: 0,
    legs: [
      {
        mode: "bus",
        tripId: "bus",
        realtime,
        route: { shortName: "21" },
        from: { name: "Bushof", lat: 0, lng: 0 },
        to: { name: "Liebigstraße", lat: 0, lng: 0.01 },
        startTime: expected,
        scheduledStartTime: scheduled,
        endTime: expected,
      },
    ],
  } as TripItinerary;
  showTransitTrip(itinerary, { itineraryLive: true, liveDataUnavailable: unavailable });
  render(controls());
  expect(screen.getByText(label)).toBeInTheDocument();
  expect(screen.getByText("navigation.delayMinutes")).toBeInTheDocument();
  if (unavailable) expect(screen.queryByText("navigation.departureLive")).toBeNull();
});

it.each([
  { cancelled: false, offered: true, checkSection: false },
  { cancelled: false, offered: true, checkSection: true },
  { cancelled: true, offered: false, checkSection: false },
])(
  "offers to continue where the vehicle goes on (cancelled $cancelled, section check $checkSection)",
  ({ cancelled, offered, checkSection }) => {
    const ride = {
      mode: "bus",
      tripId: "bus",
      route: { shortName: "12" },
      from: { name: "A", lat: 0, lng: 0 },
      to: { name: "B", lat: 0, lng: 0.01 },
      startTime: "",
      endTime: new Date(Date.now() + 10 * 60_000).toISOString(),
    };
    const itinerary = {
      duration: 1200,
      startTime: "",
      endTime: "",
      transfers: 0,
      walkDistance: 0,
      legs: [
        ride,
        {
          ...ride,
          tripId: "bus-2",
          interlineWithPrevious: true,
          cancelled,
          intermodal: checkSection ? { transferType: "changeWithinVehicle" } : undefined,
        },
      ],
    } as TripItinerary;
    const riding: TransitProgress = {
      currentLegIndex: 0,
      phase: "riding",
      position: [0.005, 0],
      snapped: [0.005, 0],
      fractionAlongLeg: 0.5,
      deviationMeters: 0,
      arrived: false,
      confidence: "gps",
      // The final stop can be skipped even while the train calls at the junction.
      approachingAlight: false,
    };
    showTransitTrip(itinerary, { transitProgress: riding });
    render(controls());
    const section = { name: "navigation.confirmTrainSection" };
    expect(screen.queryByRole("button", section)).toBeNull();
    act(() =>
      showTransitTrip(itinerary, {
        transitProgress: {
          ...riding,
          position: [0.01, 0],
          snapped: [0.01, 0],
          fractionAlongLeg: 1,
        },
      }),
    );
    const stay = screen.queryByRole("button", {
      name: checkSection ? "navigation.confirmTrainSection" : "navigation.stayOnBoard",
    });
    const alight = screen.getByRole("button", { name: "navigation.confirmAlight" });
    expect(stay !== null).toBe(offered);
    expect(stay ?? alight).toHaveClass("MuiButton-contained");
    expect(alight.classList.contains("MuiButton-contained")).toBe(!offered);
    expect(screen.queryByText("navigation.alightPrompt") === null).toBe(offered);
    if (checkSection) {
      // In a tunnel the rider still needs to confirm at the expected arrival.
      const due = {
        ...itinerary,
        legs: [
          { ...ride, endTime: new Date(Date.now() - 60_000).toISOString() },
          ...itinerary.legs.slice(1),
        ],
      } as TripItinerary;
      act(() => showTransitTrip(due, { transitProgress: { ...riding, confidence: "stale" } }));
      expect(screen.getByRole("button", section)).toBeEnabled();
    }
  },
);

it("says that the browser blocks the location, before the trip has any position", () => {
  showTransitTrip({ legs: [{ mode: "walking", from: {}, to: {} }] } as unknown as TripItinerary);
  render(controls());
  expect(screen.queryByRole("status")).toBeNull();
  act(() => useLocationAccessStore.setState({ denied: true }));
  expect(screen.getByRole("status")).toHaveTextContent("navigation.locationDenied");
});
