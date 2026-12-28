import { useNavigationStore } from "@openmapx/core";
import { captureTransitLegStops } from "@openmapx/core/navigation";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { showTransitTrip } from "@/test/trips";
import { TransitJourneySheet } from "./TransitJourneySheet";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/useDateTimeFormat", () => ({
  useDateTimeFormat: () => ({ time: (v: string) => v.slice(11, 16) }),
}));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useVehicleJourney: () => ({ data: undefined }),
  useRouteAlerts: () => ({ data: undefined }),
  useStopTransfers: () => ({ data: undefined }),
}));
const time = (clock: string) => `2026-11-06T${clock}:00Z`;
const leg: TripLeg = {
  mode: "bus",
  tripId: "bus-21",
  route: { shortName: "21", longName: "" },
  from: { name: "Bushof", lat: 50, lng: 6 },
  to: { name: "Liebigstraße", lat: 50.01, lng: 6.01 },
  geometry: {
    type: "LineString",
    coordinates: [
      [6, 50],
      [6.01, 50.01],
    ],
  },
  startTime: time("08:45"),
  scheduledStartTime: time("08:44"),
  endTime: time("08:53"),
  scheduledEndTime: time("08:52"),
  durationSeconds: 480,
  realtime: true,
};
const itinerary = {
  legs: [leg],
  duration: 480,
  startTime: leg.startTime,
  endTime: leg.endTime,
  transfers: 0,
  walkDistance: 0,
} satisfies TripItinerary;
afterEach(() => useNavigationStore.getState().clearTrip());
it("credits the displayed legs, including a common parent, and captured stops only once", () => {
  const current = [{ name: "Current operator", sourceId: "current" }];
  const earlier = [{ name: "Previous operator", sourceId: "earlier" }];
  const stops = ["A", "B", "C"].map((name, i) => ({
    name,
    stopId: String(i),
    lat: 50,
    lng: 6,
    scheduledDeparture: time("08:47"),
    fieldContributors: { name: [{ sourceId: "local", name: "Local stop source" }] },
  }));
  showTransitTrip(itinerary, {
    transitCaptures: [
      { legIndex: 1, tripId: "bus-21", status: "captured", capturedAtMs: 0, stops },
    ],
  });
  render(
    <TransitJourneySheet
      itinerary={{
        ...itinerary,
        contributors: [...current, ...earlier],
        legs: [
          { ...leg, tripId: "earlier", contributors: earlier },
          { ...leg, contributors: current },
        ],
      }}
      currentLegIndex={1}
      transitProgress={null}
    />,
  );
  expect(screen.getAllByText("Current operator")).toHaveLength(1);
  expect(screen.getAllByText("Local stop source")).toHaveLength(1);
  expect(screen.queryByText("Previous operator")).toBeNull();
  fireEvent.click(screen.getByText("navigation.showPreviousSteps"));
  expect(screen.getAllByText("Previous operator")).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "footer.attributions" })).toHaveLength(1);
});
it.each([true, false])(
  "retains the trip service also seen on a hidden leg (explicit %s)",
  (explicit) => {
    const service = {
      sourceId: "service",
      name: "Journey service",
      licensing: explicit
        ? undefined
        : {
            version: 1 as const,
            bindings: [
              {
                scope: "service" as const,
                subject: "Journeys",
                license: { kind: "unknown" as const },
              },
            ],
          },
    };
    const hidden = { sourceId: "hidden", name: "Earlier feed" };
    const current = { sourceId: "current", name: "Next feed" };
    const trip = {
      ...itinerary,
      source: "service",
      contributors: [service, hidden, current],
      fieldContributors: explicit ? { source: [service] } : undefined,
      legs: [
        { ...leg, tripId: "past", contributors: [service, hidden] },
        { ...leg, contributors: [current] },
      ],
    };
    render(<TransitJourneySheet itinerary={trip} currentLegIndex={1} transitProgress={null} />);
    expect(screen.getByText("Journey service")).toBeVisible();
    expect(screen.getByText("Next feed")).toBeVisible();
    expect(screen.queryByText("Earlier feed")).toBeNull();
  },
);

it("credits nested stop and route leaves from indexed and leg overrides", () => {
  const sources = {
    "from.name": [{ sourceId: "stop", name: "Stop names" }],
    "route.shortName": [{ sourceId: "line", name: "Line names" }],
    "route.longName": [{ sourceId: "unused", name: "Hidden name" }],
  };
  const owner = {
    ...leg,
    headsign: "Central",
    route: { shortName: "21", longName: "This alternative label is hidden" },
  };
  const props = { currentLegIndex: 0, transitProgress: null };
  const { rerender } = render(
    <TransitJourneySheet
      {...props}
      itinerary={{ ...itinerary, legs: [{ ...owner, fieldContributors: sources }] }}
    />,
  );
  expect(screen.getByText("Stop names")).toBeVisible();
  expect(screen.getByText("Line names")).toBeVisible();
  expect(screen.queryByText("Hidden name")).toBeNull();
  const indexed = {
    ...itinerary,
    legs: [owner],
    fieldContributors: { "legs.0.route.shortName": [{ sourceId: "index", name: "Indexed line" }] },
  };
  rerender(<TransitJourneySheet {...props} itinerary={indexed} />);
  expect(screen.getByText("Indexed line")).toBeVisible();
});

it("replaces a skipped endpoint's time with the warning and credits the live source", () => {
  const ride = { ...leg, from: { ...leg.from, stopId: "a" }, to: { ...leg.to, stopId: "b" } };
  const trip = { ...itinerary, legs: [ride], plannedAt: time("08:40") };
  const source = [{ sourceId: "cancellations", name: "Network updates" }];
  const transitCaptures = captureTransitLegStops(
    trip.legs,
    {
      "bus-21": [
        ride.from,
        { ...ride.to, canceled: true, fieldContributors: { canceled: source } },
      ],
    },
    Date.parse(time("08:42")),
  );
  showTransitTrip(trip, { transitCaptures });
  const props = { currentLegIndex: 0, transitProgress: null };
  const { rerender } = render(<TransitJourneySheet itinerary={trip} {...props} />);
  expect(screen.getByText("navigation.stopSkipped")).toBeVisible();
  expect(screen.queryByText("08:53")).toBeNull();
  expect(screen.getByText("08:45")).toBeVisible();
  expect(screen.getByText("Network updates")).toBeVisible();
  rerender(<TransitJourneySheet itinerary={{ ...trip, refreshedAt: time("08:43") }} {...props} />);
  expect(screen.getByText("navigation.stopSkipped")).toBeVisible();
  expect(screen.getByText("Network updates")).toBeVisible();
  expect(screen.queryByText("08:53")).toBeNull();
  act(() =>
    showTransitTrip(trip, {
      transitCaptures: captureTransitLegStops(
        trip.legs,
        { "bus-21": [ride.from, { ...ride.to, canceled: false }] },
        Date.parse(time("08:44")),
      ),
    }),
  );
  expect(screen.queryByText("navigation.stopSkipped")).toBeNull();
  expect(screen.queryByText("Network updates")).toBeNull();
  expect(screen.getByText("08:53")).toBeVisible();
});

it("uses fresh endpoint predictions after a stop refresh and credits their source", () => {
  const ride = { ...leg, from: { ...leg.from, stopId: "a" }, to: { ...leg.to, stopId: "b" } };
  const trip = { ...itinerary, legs: [ride], plannedAt: time("08:40") };
  const source = [{ sourceId: "prediction", name: "Live forecasts" }];
  const transitCaptures = captureTransitLegStops(
    trip.legs,
    {
      "bus-21": [
        {
          ...ride.from,
          scheduledDeparture: time("08:44"),
          expectedDeparture: time("08:48"),
          fieldContributors: { expectedDeparture: source },
        },
        {
          ...ride.to,
          scheduledArrival: time("08:52"),
          delaySeconds: 120,
          fieldContributors: { delaySeconds: [{ sourceId: "delays", name: "Arrival delays" }] },
        },
      ],
    },
    Date.parse(time("08:42")),
  );
  showTransitTrip(trip, { transitCaptures });
  const props = { currentLegIndex: 0, transitProgress: null };
  const { rerender } = render(<TransitJourneySheet itinerary={trip} {...props} />);
  expect(screen.getByText("08:48")).toBeVisible();
  expect(screen.getByText("08:54")).toBeVisible();
  expect(screen.getByText("Live forecasts")).toBeVisible();
  expect(screen.getByText("Arrival delays")).toBeVisible();
  rerender(<TransitJourneySheet itinerary={{ ...trip, refreshedAt: time("08:43") }} {...props} />);
  expect(screen.queryByText("Live forecasts")).toBeNull();
  expect(screen.queryByText("Arrival delays")).toBeNull();
  expect(screen.getByText("08:45")).toBeVisible();
  expect(screen.getByText("08:53")).toBeVisible();
});

it("shows captured stop delays without delaySeconds and anchors endpoints to the leg", () => {
  const stops = [
    { name: "Bushof", scheduledDeparture: time("08:44"), expectedDeparture: time("08:46") },
    { name: "Hansemannplatz", scheduledDeparture: time("08:46"), expectedDeparture: time("08:47") },
    {
      name: "Dwell",
      scheduledArrival: time("08:47"),
      expectedArrival: time("08:48"),
      scheduledDeparture: time("08:49"),
      expectedDeparture: time("08:49"),
    },
    {
      name: "Skipped",
      scheduledDeparture: time("08:50"),
      expectedDeparture: time("08:51"),
      canceled: true,
    },
    { name: "Liebigstraße", scheduledArrival: time("08:52"), expectedArrival: time("08:54") },
  ].map((s, i) => ({ ...s, stopId: String(i), lat: 50, lng: 6 }));
  showTransitTrip(itinerary, {
    transitCaptures: [
      { legIndex: 0, tripId: "bus-21", status: "captured", capturedAtMs: 0, stops },
    ],
  });
  render(<TransitJourneySheet itinerary={itinerary} currentLegIndex={0} transitProgress={null} />);
  expect(screen.getByText("08:44")).toHaveStyle({ textDecoration: "line-through" });
  expect(screen.getByText("08:45")).toBeInTheDocument();
  expect(screen.getByText("08:46")).toHaveStyle({ textDecoration: "line-through" });
  expect(screen.getByText("08:47")).toBeInTheDocument();
  expect(screen.getByText("08:49")).not.toHaveStyle({ textDecoration: "line-through" });
  expect(screen.getByText("08:52")).toHaveStyle({ textDecoration: "line-through" });
  expect(screen.getByText("08:53")).toBeInTheDocument();
  expect(screen.queryByText("08:54")).toBeNull();
  expect(screen.queryByText("08:48")).toBeNull();
  expect(screen.getAllByText("navigation.delayMinutes")).toHaveLength(3);
  expect(screen.getAllByText("navigation.stopSkipped")).toHaveLength(1);
  expect(screen.queryByText("transit.canceled")).toBeNull();
});
it("shows delay on an upcoming selected ride", () => {
  render(
    <TransitJourneySheet
      itinerary={{ ...itinerary, legs: [leg, { ...leg, tripId: "next-ride" }] }}
      currentLegIndex={0}
      transitProgress={null}
    />,
  );
  // Both rides show the planned time struck through beside the live one.
  const scheduled = screen.getAllByText("08:44");
  expect(scheduled).toHaveLength(2);
  for (const time of scheduled) expect(time).toHaveStyle({ textDecoration: "line-through" });
  expect(screen.getAllByText("08:45")).toHaveLength(2);
  expect(screen.getAllByText("navigation.delayMinutes").length).toBeGreaterThan(0);
});
