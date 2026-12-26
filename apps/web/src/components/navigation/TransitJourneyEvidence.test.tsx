import { useNavigationStore } from "@openmapx/core";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showTransitTrip } from "@/test/trips";

vi.mock("@/lib/navigation/useTransferInfo", () => ({
  useTransferInfo: () => ({
    nextHeadsign: "Next train",
    boardPlatform: "4",
    platformChanged: true,
    levelChange: null,
    walkMinutes: 2,
  }),
}));

import { TransitJourneySheet } from "./TransitJourneySheet";
import { TransitLegBanner } from "./TransitLegBanner";

const journeyQuery = vi.hoisted(() => vi.fn((_tripId: string | null) => ({ data: undefined })));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/useDateTimeFormat", () => ({
  useDateTimeFormat: () => ({ time: (v: string) => v.slice(11, 16) }),
}));
vi.mock("@/lib/navigation/navNotify", () => ({ notifyGetOff: vi.fn(), playAlarmTone: vi.fn() }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useVehicleJourney: journeyQuery,
  useRouteAlerts: () => ({ data: undefined }),
  useStopTransfers: () => ({ data: undefined }),
}));
const leg: TripLeg = {
  mode: "rail",
  tripId: "ms:trip-a",
  startTime: "2026-10-07T08:05:00Z",
  endTime: "2026-10-07T08:20:00Z",
  durationSeconds: 900,
  realtime: true,
  from: {
    name: "Parent station / platform 4",
    stopId: "ms:stop-4",
    lat: 52.52,
    lng: 13.37,
    platformCode: "4",
    scheduledPlatformCode: "3",
  },
  to: { name: "Sibling station", stopId: "ms:stop-b", lat: 52.53, lng: 13.38 },
  routeId: "ms:route-a",
  route: { shortName: "RE1", longName: "" },
  geometry: {
    type: "LineString",
    coordinates: [
      [13.37, 52.52],
      [13.38, 52.53],
    ],
  },
};
const itinerary: TripItinerary = {
  id: "journey",
  source: "ms",
  duration: 1800,
  startTime: leg.startTime,
  endTime: leg.endTime,
  transfers: 1,
  walkDistance: 0,
  refreshedAt: "2026-10-07T08:00:00Z",
  legs: [leg, { ...leg, tripId: "mo:trip-b", cancelled: true }],
};
beforeEach(() => {
  journeyQuery.mockClear();
  showTransitTrip(itinerary, {
    transitCaptures: [
      {
        legIndex: 0,
        tripId: "ms:trip-a",
        status: "captured",
        capturedAtMs: 0,
        stops: [leg.from, leg.to].map(({ stopId = "", name, lat, lng }) => ({
          stopId,
          name,
          lat,
          lng,
        })),
      },
    ],
  });
});
afterEach(() => useNavigationStore.getState().clearTrip());

describe("journey and navigation use the same transit evidence", () => {
  it("keeps source-aware trip and platform context and labels an upcoming cancellation", () => {
    render(
      <TransitJourneySheet itinerary={itinerary} currentLegIndex={0} transitProgress={null} />,
    );
    for (const platform of screen.getAllByText(/3 → 4/))
      expect(platform).toHaveTextContent("platformChanged");
    // The upcoming cancelled ride is labelled in the trip's timeline.
    expect(screen.getByText(/directions.journeyCancelled/)).toBeInTheDocument();
    expect(
      screen.queryByText(/dataStatus.realtime|dataStatus.unknown|dataStatus.local/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/dataStatus.fresh/)).not.toBeInTheDocument();
  });
  it("makes the cancellation of the current ride prominent", () => {
    render(
      <TransitLegBanner
        leg={{ ...leg, cancelled: true }}
        legIndex={0}
        transitProgress={null}
        source="ms"
      />,
    );
    expect(screen.getByText("RE1: transit.canceled")).toBeInTheDocument();
  });
  it("leaves the live data of the ride to the trip", () => {
    render(
      <>
        <TransitJourneySheet itinerary={itinerary} currentLegIndex={0} transitProgress={null} />
        <TransitLegBanner leg={leg} legIndex={0} transitProgress={null} source="ms" />
      </>,
    );
    expect(journeyQuery.mock.calls.every(([tripId]) => tripId === null)).toBe(true);
    expect(
      screen.queryByText(/dataStatus.realtime|dataStatus.unknown|dataStatus.local/),
    ).not.toBeInTheDocument();
  });
});

it("asks the rider to get off rather than to change to a cancelled ride", () => {
  render(
    <TransitLegBanner
      leg={leg}
      legIndex={0}
      source="ms"
      transitProgress={{
        currentLegIndex: 0,
        snapped: [13.3798, 52.5298],
        position: [13.3798, 52.5298],
        fractionAlongLeg: 0.98,
        phase: "riding",
        confidence: "gps",
        stopCursor: 1,
        deviationMeters: 0,
        arrived: false,
      }}
      transfer={{
        nextLeg: { ...leg, tripId: "ms:cancelled-next", cancelled: true },
        walkSeconds: 120,
      }}
    />,
  );
  expect(screen.getByText(/transit.nextServiceCanceled/)).toBeInTheDocument();
  expect(screen.getByText("navigation.alightSoon")).toBeInTheDocument();
  expect(screen.queryByText("navigation.changeAt")).not.toBeInTheDocument();
});
