// @vitest-environment jsdom
import { useNavigationStore } from "@openmapx/core";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { afterEach, expect, it, vi } from "vitest";
import { render, screen } from "@/test";
import { showTransitTrip } from "@/test/trips";
import { TransitConnectionRisk } from "./TransitConnectionRisk";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

afterEach(() => useNavigationStore.getState().clearTrip());

const time = (minute: number) => `2026-03-10T10:${minute}:00Z`;
const stop = { name: "Central", lat: 51.5, lng: -0.12 };
const ride = {
  mode: "rail",
  route: { shortName: "RE1" },
  from: stop,
  to: stop,
  startTime: time(10),
  endTime: time(20),
} as TripLeg;

it.each([
  [300, 24, "Later"],
  [60, 22, "Sooner"],
  [0, 20, "Sooner"],
  [undefined, 22, "Later"],
] as const)(
  "checks the walk to the alternative departure (%s seconds)",
  (accessSeconds, minute, expected) => {
    const alternatives = [
      { routeShortName: "Sooner", startTime: time(minute), endTime: time(35), accessSeconds },
      { routeShortName: "Later", startTime: time(27), endTime: time(40) },
    ];
    showTransitTrip({
      legs: [
        ride,
        { mode: "walking", durationSeconds: 180, from: stop, to: stop },
        { ...ride, startTime: time(21), endTime: time(34), alternatives },
      ],
    } as TripItinerary);
    render(<TransitConnectionRisk legIndex={0} />);
    expect(screen.getByRole("status")).toHaveTextContent(expected);
  },
);
