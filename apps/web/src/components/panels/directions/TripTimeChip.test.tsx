import { screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderWithIntl } from "@/test/intl";
import { TripTimeChip } from "./TripTimeChip";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 24, 12) });
});
afterEach(() => vi.useRealTimers());

it.each([
  ["today", 24, undefined],
  ["tomorrow", 25, "tomorrow"],
  ["a later day", 28, "Mon, Dec 28"],
])("names the day of a time chosen for %s", async (_case, date, day) => {
  await renderWithIntl(
    <TripTimeChip
      mode="depart"
      value={new Date(2026, 11, date, 14, 30)}
      open={false}
      onToggle={() => {}}
    />,
    { messages: { directions: { departAt: "Depart at" } } },
  );
  const chip = screen.getByRole("button");
  expect(chip).toHaveTextContent(/^Depart at 02:30 PM/);
  if (day) expect(chip).toHaveTextContent(day);
  else expect(chip.textContent).toMatch(/PM$/);
});
