import type { MergedDeparture } from "@openmapx/mobility-core/transit";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DepartureRow } from "./DepartureRow";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/useDateTimeFormat", () => ({
  useDateTimeFormat: () => ({ time: (v: string) => v.slice(11, 16) }),
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  routeColor: () => "#333333",
}));

const bus: MergedDeparture = {
  tripId: "ms:b1",
  route: { id: "ms:250", shortName: "250", longName: "", mode: "bus" },
  headsign: "Bergisch Gladbach",
  scheduledAt: "2026-10-31T10:02:00Z",
  providers: ["ms"],
  stop: { id: "ms:breslauer", name: "Köln Breslauer Platz/Hbf" },
};

describe("DepartureRow stop name", () => {
  it("names the stop of a row leaving from another of the place's stops", () => {
    render(<DepartureRow departure={{ ...bus, atOtherStop: true }} />);
    expect(screen.getByText("Köln Breslauer Platz/Hbf")).toBeTruthy();
    expect(screen.getByText("transit.rowStop:")).toBeTruthy();
  });

  it("leaves rows from the place's main stop unnamed", () => {
    render(<DepartureRow departure={bus} />);
    expect(screen.queryByText("Köln Breslauer Platz/Hbf")).toBeNull();
  });
});

it("shows exactly +60 seconds from timestamps and only one cancellation label", () => {
  const { rerender } = render(
    <DepartureRow departure={{ ...bus, expectedAt: "2026-10-31T10:03:00Z" }} />,
  );
  expect(screen.getByText("10:02")).toHaveStyle({ textDecoration: "line-through" });
  expect(screen.getByText("10:03")).toBeInTheDocument();
  expect(screen.getByText("navigation.delayMinutes")).toBeInTheDocument();
  rerender(
    <DepartureRow departure={{ ...bus, expectedAt: "2026-10-31T10:03:00Z", canceled: true }} />,
  );
  expect(screen.queryByText("10:03")).toBeNull();
  expect(screen.queryByText("navigation.delayMinutes")).toBeNull();
  expect(screen.getAllByText("transit.canceled")).toHaveLength(1);
});

it("says which day a departure is on once it is not today's at the stop", () => {
  const now = Date.parse("2026-10-30T23:30:00Z");
  const cologne = { lat: 50.943, lng: 6.959 };
  const { rerender } = render(<DepartureRow departure={bus} now={now} location={cologne} />);
  // Half past midnight in Cologne, on the day the bus runs.
  expect(screen.queryByText("tomorrow")).toBeNull();
  rerender(<DepartureRow departure={bus} now={now - 3_600_000 * 2} location={cologne} />);
  expect(screen.getByText("tomorrow")).toBeInTheDocument();
  // The day belongs to the time that counts: a bus of 23:55 now expected at 00:15.
  const late = { scheduledAt: "2026-10-31T22:55:00Z", expectedAt: "2026-10-31T23:15:00Z" };
  const evening = Date.parse("2026-10-31T22:50:00Z");
  rerender(<DepartureRow departure={{ ...bus, ...late }} now={evening} location={cologne} />);
  expect(screen.getByText("tomorrow")).toBeInTheDocument();
  rerender(
    <DepartureRow
      departure={{ ...bus, ...late, canceled: true }}
      now={evening}
      location={cologne}
    />,
  );
  expect(screen.queryByText("tomorrow")).toBeNull();
});
