import { useDirectionsStore } from "@openmapx/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test";
import { createQueryWrapper } from "@/test/query";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

import { FlightPanel } from "./FlightPanel";

const initialWaypoints = useDirectionsStore.getState().waypoints;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 3, 12));
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  useDirectionsStore.setState({
    waypoints: [
      { id: "from", coords: [13.4, 52.5], label: "Berlin", type: "origin" },
      { id: "to", coords: [2.35, 48.86], label: "Paris", type: "destination" },
    ],
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useDirectionsStore.setState({ waypoints: initialWaypoints });
});

function setup() {
  render(<FlightPanel />, { wrapper: createQueryWrapper() });
  return {
    depart: screen.getByLabelText("directions.departDate"),
    back: screen.getByLabelText("directions.returnDateLabel"),
  };
}
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

it("lets a return date be typed through days before the departure", () => {
  const { depart, back } = setup();
  expect(depart).toHaveValue("2026-12-10");
  // Typing "25" over the day gives the 2nd first.
  type(back, "2026-12-02");
  expect(back).toHaveValue("2026-12-02");
  type(back, "2026-12-25");
  expect(back).toHaveValue("2026-12-25");
  fireEvent.blur(back);
  expect(back).toHaveValue("2026-12-25");
});

it("keeps the last possible return when the field is left with one before the departure", () => {
  const { back } = setup();
  type(back, "2026-12-02");
  fireEvent.blur(back);
  expect(back).toHaveValue("2026-12-17");
});

it("moves the return along with a later departure", () => {
  const { depart, back } = setup();
  type(depart, "2026-12-20");
  expect(back).toHaveValue("2026-12-20");
});
