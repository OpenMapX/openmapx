import { useHotelSearchStore } from "@openmapx/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

import { HotelSearchControls } from "./HotelSearchControls";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 1, 12));
  useHotelSearchStore.setState({ checkIn: "2026-12-10", checkOut: "2026-12-12" });
});
afterEach(() => {
  vi.useRealTimers();
});

const stay = () => {
  const { checkIn, checkOut } = useHotelSearchStore.getState();
  return [checkIn, checkOut];
};

it("lets a later check-out be typed through earlier days", () => {
  render(<HotelSearchControls />);
  const input = screen.getByLabelText("place.checkOut");
  // Typing "25" over the day gives the 2nd first.
  fireEvent.change(input, { target: { value: "2026-12-02" } });
  expect(input).toHaveValue("2026-12-02");
  expect(stay()).toEqual(["2026-12-10", "2026-12-12"]);
  fireEvent.change(input, { target: { value: "2026-12-25" } });
  expect(stay()).toEqual(["2026-12-10", "2026-12-25"]);
});

it("does not search a check-in year that is still being typed", () => {
  render(<HotelSearchControls />);
  const input = screen.getByLabelText("place.checkIn");
  for (const value of ["0002-01-05", "0020-01-05", "0202-01-05"]) {
    fireEvent.change(input, { target: { value } });
    expect(stay()).toEqual(["2026-12-10", "2026-12-12"]);
  }
  fireEvent.change(input, { target: { value: "2027-01-05" } });
  expect(stay()).toEqual(["2027-01-05", "2027-01-06"]);
});

it("offers the day after the check-in as the first check-out", () => {
  render(<HotelSearchControls />);
  expect(screen.getByLabelText("place.checkOut")).toHaveAttribute("min", "2026-12-11");
});
