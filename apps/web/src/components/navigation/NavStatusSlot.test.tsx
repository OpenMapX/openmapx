import { type NavProgress, type Route, useNavigationStore } from "@openmapx/core";
import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useLocationAccessStore } from "@/lib/navigation/locationAccessStore";
import { moveTrip, showGroundTrip } from "@/test/trips";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

import { NavStatusSlot } from "./NavStatusSlot";

const route: Route = {
  distance: 1000,
  duration: 60,
  geometry: [
    [8, 50],
    [8.01, 50],
  ],
  legs: [],
  steps: [],
  mode: "driving",
};

afterEach(() => {
  useLocationAccessStore.setState({ denied: false });
  useNavigationStore.getState().clearTrip();
});

it("asks for location access instead of waiting for a signal that cannot come", () => {
  showGroundTrip(route);
  render(<NavStatusSlot />);
  expect(screen.getByRole("status")).toHaveTextContent("navigation.waitingForGps");
  act(() => useLocationAccessStore.setState({ denied: true }));
  expect(screen.getByRole("status")).toHaveTextContent("navigation.locationDenied");
});

it("says how far a track is away, and not that of a route, which is planned again", () => {
  const strayed = { offRoute: true, progress: { deviationMeters: 83 } as NavProgress };
  showGroundTrip(route);
  moveTrip(strayed);
  const { container } = render(<NavStatusSlot />);
  expect(container).toBeEmptyDOMElement();

  act(() => showGroundTrip(route, { followsTrack: true, ...strayed }));
  expect(container).toHaveTextContent("navigation.offTrack");
  // Read out with every step, it would drown the guidance.
  expect(screen.queryByRole("status")).toBeNull();

  act(() => moveTrip({ weakGps: true }));
  expect(screen.getByRole("status")).toHaveTextContent("navigation.weakGps");
  act(() => moveTrip({ weakGps: false, offRoute: false }));
  expect(container).toBeEmptyDOMElement();
});
