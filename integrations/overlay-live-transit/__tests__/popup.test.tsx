import type { VehicleJourneyStop } from "@openmapx/mobility-core/transit";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@/test";
import { LiveTransitPopup, type ParsedVehicle } from "../popup";

const { journey } = vi.hoisted(() => ({ journey: vi.fn() }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useVehicleJourney: journey,
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const vehicle: ParsedVehicle = {
  id: "mo:s11",
  provider: "mo",
  sourceId: "transitous",
  tripId: "mo:s11",
  mode: "rail",
  displayLabel: "S11",
  lat: 50.95,
  lng: 6.96,
  updatedAt: new Date(2026, 11, 25, 13, 51, 20).toISOString(),
  positionKind: "interpolated",
  speedKmh: null,
  color: "#123456",
  alerts: [],
};

/** The popup shows local times, so build the timetable in the same zone. */
function stop(name: string, minute: number, late = 0): VehicleJourneyStop {
  const at = (offset: number) => new Date(2026, 11, 25, 13, minute + offset).toISOString();
  return { stopId: name, name, scheduledArrival: at(0), expectedArrival: at(late) };
}

const answer = (stops: VehicleJourneyStop[]) => ({ data: { stops }, isError: false });

describe("live vehicle popup", () => {
  it("tells where the vehicle is going, its next stops and how late it is", () => {
    journey.mockReturnValue(
      answer([
        stop("Köln Hbf", 40, 3),
        stop("Köln Hansaring", 49, 4),
        { ...stop("Köln West", 52, 3), canceled: true },
        stop("Köln-Nippes", 55, 3),
        stop("Köln Geldernstr.", 58, 3),
        stop("Köln-Longerich", 59, 3),
        stop("Düsseldorf Flughafen", 80, 0),
        { ...stop("Düsseldorf Flughafen Terminal", 83, 0), canceled: true },
      ]),
    );

    const { container } = render(<LiveTransitPopup vehicle={vehicle} />);

    expect(journey).toHaveBeenCalledWith("mo:s11");
    expect(screen.getByText("Düsseldorf Flughafen")).toBeVisible();
    expect(screen.getByText("4 min late")).toBeVisible();
    expect(
      [...container.querySelectorAll(".omx-overlay-popup__row")].map((row) => row.textContent),
    ).toEqual(["Köln Hansaring1:53 PM", "Köln-Nippes1:58 PM", "Köln Geldernstr.2:01 PM"]);
    expect(screen.getByText("Estimated position")).toBeVisible();
    expect(screen.queryByText(/^Updated/)).toBeNull();
  });

  it("reads the departure of a stop without an arrival time", () => {
    const { scheduledArrival, expectedArrival, ...rest } = stop("Köln Hansaring", 52, 2);
    journey.mockReturnValue(
      answer([
        { ...rest, scheduledDeparture: scheduledArrival, expectedDeparture: expectedArrival },
        stop("Köln-Nippes", 55, 0),
      ]),
    );

    render(<LiveTransitPopup vehicle={vehicle} />);

    expect(screen.getByText("2 min late")).toBeVisible();
    expect(screen.getByText("Köln Hansaring")).toBeVisible();
  });

  it("keeps the stops it has when asking again fails", () => {
    journey.mockReturnValue({ ...answer([stop("Köln-Nippes", 55)]), isError: true });

    render(<LiveTransitPopup vehicle={vehicle} />);

    expect(screen.queryByText("The next stops could not be loaded.")).toBeNull();
  });

  it("keeps the source's own direction when the trip cannot be looked up", () => {
    journey.mockReturnValue({ data: undefined, isError: true });

    render(
      <LiveTransitPopup
        vehicle={{ ...vehicle, positionKind: "observed", secondaryLabel: "Köln -> Berlin" }}
      />,
    );

    expect(screen.getByText("Köln -> Berlin")).toBeVisible();
    expect(screen.getByText("The next stops could not be loaded.")).toBeVisible();
    expect(screen.getByText(/^Updated/)).toBeVisible();
  });
});
