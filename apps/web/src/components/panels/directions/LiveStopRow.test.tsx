import { dataSourceToAttribution } from "@openmapx/mobility-core/contributors";
import type { VehicleJourneyStop } from "@openmapx/mobility-core/transit";
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AttributionDetailsGroup } from "@/components/ui/AttributionDetailsGroup";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { nth } from "@/test";
import motis from "../../../../../../integrations/transit-motis/manifest.json";
import { LiveStopRow, TransitLiveBadge } from "./TransitRouteView";

const query = vi.hoisted(() => ({ stops: [] as VehicleJourneyStop[] }));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useVehicleJourney: () => ({ data: query }),
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/useDateTimeFormat", () => ({
  useDateTimeFormat: () => ({ time: (v: string) => v.slice(11, 16) }),
}));
const at = (clock: string) => `2026-11-06T${clock}:00Z`;
it("uses explicit departure timestamps, without relying on numeric delay hints", () => {
  query.stops = [
    {
      stopId: "stop",
      name: "Stop",
      lat: 50,
      lng: 6,
      scheduledArrival: at("08:43"),
      expectedArrival: at("08:44"),
      scheduledDeparture: at("08:44"),
      expectedDeparture: at("08:45"),
      contributors: [{ sourceId: "live", name: "Prediction supplier" }],
    },
  ];
  render(<LiveStopRow time={{ scheduledAt: at("08:44") }} tripId="trip" stopId="stop" />);
  expect(screen.getByText("08:44")).toHaveStyle({ textDecoration: "line-through" });
  expect(screen.getByText("08:45")).toBeInTheDocument();
  expect(screen.getByText("navigation.delayMinutes")).toBeInTheDocument();
  expect(screen.getByText("Prediction supplier")).toBeInTheDocument();
});
it("uses the arrival pair for arrival rows, including dwell time", () => {
  query.stops = [
    {
      stopId: "stop",
      name: "Stop",
      lat: 50,
      lng: 6,
      scheduledArrival: at("08:43"),
      expectedArrival: at("08:44"),
      scheduledDeparture: at("08:45"),
      expectedDeparture: at("08:45"),
    },
  ];
  render(
    <LiveStopRow time={{ scheduledAt: at("08:43") }} event="arrival" tripId="trip" stopId="stop" />,
  );
  expect(screen.getByText("08:43")).toHaveStyle({ textDecoration: "line-through" });
  expect(screen.getByText("08:44")).toBeInTheDocument();
  expect(screen.queryByText("08:45")).toBeNull();
});
it("retains itinerary evidence before the independent vehicle query is available", () => {
  query.stops = [];
  render(
    <LiveStopRow
      time={{ scheduledAt: at("08:44"), expectedAt: at("08:45") }}
      tripId="trip"
      stopId="stop"
    />,
  );
  expect(screen.getByText("08:44")).toHaveStyle({ textDecoration: "line-through" });
  expect(screen.getByText("08:45")).toBeInTheDocument();
});

it.each(["departure", "arrival"] as const)(
  "does not replace an itinerary prediction with a timetable-only %s lookup",
  (event) => {
    query.stops = [
      {
        stopId: "stop",
        name: "Stop",
        lat: 50,
        lng: 6,
        scheduledDeparture: at("08:44"),
        scheduledArrival: at("08:44"),
        contributors: [{ sourceId: "timetable", name: "Timetable-only supplier" }],
      },
    ];
    render(
      <LiveStopRow
        time={{ scheduledAt: at("08:44"), expectedAt: at("08:45") }}
        event={event}
        tripId="trip"
        stopId="stop"
      />,
    );
    expect(screen.getByText("08:44")).toHaveStyle({ textDecoration: "line-through" });
    expect(screen.getByText("08:45")).toBeInTheDocument();
    expect(screen.getByText("navigation.delayMinutes")).toBeInTheDocument();
    expect(screen.queryByText("Timetable-only supplier")).toBeNull();
  },
);

it("shares the Transitous link across live stops, badges and the trip, leaving custom notices outside live indicators", () => {
  const provider = dataSourceToAttribution(nth(motis.dataSources, 0));
  const local = {
    sourceId: "live",
    name: "Local",
    attributionText: "Live predictions by operator",
  };
  query.stops = [
    {
      stopId: "stop",
      name: "Stop",
      lat: 50,
      lng: 6,
      scheduledDeparture: at("08:44"),
      expectedDeparture: at("08:45"),
      delaySeconds: 60,
      contributors: [provider, local],
    },
  ];
  render(
    <AttributionDetailsGroup placement="footer" shareNotices="journey">
      <LiveStopRow time={{ scheduledAt: at("08:44") }} tripId="trip" stopId="stop">
        Stop
      </LiveStopRow>
      <TransitLiveBadge tripId="trip" />
      <AttributionStrip attributions={[provider]} />
    </AttributionDetailsGroup>,
  );
  expect(screen.getAllByRole("link", { name: "Transitous sources" })).toHaveLength(1);
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(screen.getAllByText("Live predictions by operator")).toHaveLength(2);
  expect(screen.getByText("common.live").parentElement).toHaveTextContent(/^common.live$/);
  const timeCell = screen.getByText("Stop").nextElementSibling;
  expect(timeCell).toHaveTextContent("08:45");
  expect(timeCell).not.toHaveTextContent("Live predictions by operator");
});
