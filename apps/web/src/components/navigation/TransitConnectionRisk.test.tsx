// @vitest-environment jsdom
import { type TransitProgress, useNavigationStore } from "@openmapx/core";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, render, screen } from "@/test";
import { showTransitTrip } from "@/test/trips";
import { TransitAlertBanner } from "./TransitAlertBanner";
import { TransitConnectionRisk } from "./TransitConnectionRisk";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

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

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(time(18)));
});
afterEach(() => {
  vi.useRealTimers();
  act(() => useNavigationStore.getState().clearTrip());
});

function showRisk(alternatives: TripLeg["alternatives"]) {
  showTransitTrip({
    legs: [
      ride,
      { mode: "walking", durationSeconds: 180, from: stop, to: stop },
      { ...ride, startTime: time(21), endTime: time(34), alternatives },
    ],
  } as TripItinerary);
  render(<TransitConnectionRisk legIndex={0} />);
  return screen.getByRole("status");
}

it.each([
  [300, 24, "Later"],
  [60, 22, "Sooner"],
  [0, 20, "Sooner"],
  [undefined, 22, "Later"],
] as const)(
  "checks the walk to the alternative departure (%s seconds)",
  (accessSeconds, minute, expected) => {
    const warning = showRisk([
      { routeShortName: "Sooner", startTime: time(minute), endTime: time(35), accessSeconds },
      { routeShortName: "Later", startTime: time(27), endTime: time(40) },
    ]);
    expect(warning).toHaveTextContent(expected);
  },
);

it("updates the next option without waiting for a new arrival forecast", () => {
  const warning = showRisk([
    { routeShortName: "Sooner", startTime: time(22), endTime: time(35), accessSeconds: 60 },
    { routeShortName: "Later", startTime: time(27), endTime: time(40) },
  ]);
  expect(warning).toHaveTextContent("Sooner");
  // At 10:21 the minute to the platform still fits exactly.
  act(() => vi.advanceTimersByTime(180_000));
  expect(warning).toHaveTextContent("Sooner");
  act(() => vi.advanceTimersByTime(5_000));
  expect(warning).toHaveTextContent("Later");
  // At 10:24:05 there is no longer time for the three-minute transfer either.
  act(() => vi.advanceTimersByTime(180_000));
  expect(warning).not.toHaveTextContent(/Sooner|Later/);
  expect(warning).toBeVisible();
});

function showChange({
  progress,
  cancelled,
  alternatives,
  departure = 26,
}: {
  progress?: Partial<TransitProgress>;
  cancelled?: "current" | "next";
  alternatives?: TripLeg["alternatives"];
  departure?: number;
} = {}) {
  const transitProgress: TransitProgress = {
    currentLegIndex: 0,
    phase: "riding",
    snapped: [-0.12, 51.5],
    fractionAlongLeg: 0.9,
    deviationMeters: 0,
    arrived: false,
    ...progress,
  };
  const itinerary = {
    legs: [
      { ...ride, cancelled: cancelled === "current" },
      { mode: "walking", durationSeconds: 180, from: stop, to: stop },
      {
        ...ride,
        route: { shortName: "RE2" },
        startTime: time(departure),
        endTime: time(40),
        cancelled: cancelled === "next",
        alternatives,
      },
    ],
  } as TripItinerary;
  showTransitTrip(itinerary, { transitProgress });
  render(
    <>
      <TransitAlertBanner
        itinerary={itinerary}
        currentLegIndex={0}
        transitProgress={transitProgress}
      />
      <TransitConnectionRisk legIndex={0} />
    </>,
  );
}

it.each(["current", "next"] as const)(
  "shows only the cancellation for the %s ride",
  (cancelled) => {
    showChange({ cancelled });
    act(() => vi.advanceTimersByTime(4 * 60_000));
    expect(
      screen.getByText(cancelled === "current" ? "RE1 is canceled" : "RE2 is canceled"),
    ).toBeVisible();
    expect(screen.queryByRole("status")).toBeNull();
    act(() => vi.advanceTimersByTime(65_000));
    expect(screen.queryByRole("status")).toBeNull();
  },
);

it("leaves out the warning when the rider got off early", () => {
  showChange({ progress: { offPlan: true, phase: "waiting-to-board" }, departure: 21 });
  act(() => vi.advanceTimersByTime(6 * 60_000));
  expect(screen.queryByRole("status")).toBeNull();
});

it("credits the walk since reaching the stop even before the rider confirms", () => {
  vi.setSystemTime(new Date(time(20)));
  showChange({
    progress: { reachedAlightAtMs: Date.parse(time(20)) },
    alternatives: [{ routeShortName: "RE3", startTime: time(27), endTime: time(42) }],
  });
  act(() => vi.advanceTimersByTime(185_000));
  expect(screen.queryByRole("status")).toBeNull();
  act(() => vi.advanceTimersByTime(60_000));
  expect(screen.getByRole("status")).toHaveTextContent("Tight connection");
  expect(screen.getByRole("status")).toHaveTextContent("RE3");
  act(() => vi.advanceTimersByTime(180_000));
  expect(screen.getByRole("status")).not.toHaveTextContent("RE3");
});

it("counts down the transfer margin while the rider is still on the train", () => {
  showChange();
  expect(screen.queryByRole("status")).toBeNull();
  // The train was due at 10:20. At 10:22 the walk leaves only a minute.
  act(() => vi.advanceTimersByTime(4 * 60_000));
  expect(screen.getByRole("status")).toHaveTextContent("Tight connection: 1 min");
  act(() => vi.advanceTimersByTime(65_000));
  expect(screen.getByRole("status")).toHaveTextContent("Connection may no longer work");
});
