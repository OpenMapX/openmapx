import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TransitBoardingDepartures } from "./TransitBoardingDepartures";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useDepartures: () => ({
    data: ["A", "B", "C", "D", "E"].map((tripId) => ({
      tripId,
      route: { shortName: "S1" },
      contributors: [{ sourceId: tripId, name: "Operator " + tripId }],
    })),
  }),
}));
vi.mock("@/components/panels/transit/DepartureRow", () => ({ DepartureRow: () => null }));

it("credits the four displayed departures after the rider's service moves first", () => {
  render(<TransitBoardingDepartures stopId="s" stopName="Stop" targetTripId="E" />);
  for (const id of ["A", "B", "C", "E"]) expect(screen.getByText("Operator " + id)).toBeVisible();
  expect(screen.queryByText("Operator D")).toBeNull();
});

it("shows the rider's own trip when many of its line leave earlier", () => {
  render(
    <TransitBoardingDepartures
      stopId="s"
      stopName="Stop"
      targetTripId="E"
      targetRouteShortName="S1"
    />,
  );
  for (const id of ["A", "B", "C", "E"]) expect(screen.getByText("Operator " + id)).toBeVisible();
  expect(screen.queryByText("Operator D")).toBeNull();
});
