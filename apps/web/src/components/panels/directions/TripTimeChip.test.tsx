import { viewerTimeZone } from "@openmapx/core";
import { de } from "@openmapx/i18n";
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
      travelMode="driving"
      value={{
        at: new Date(2026, 11, date, 14, 30),
        clock: `2026-12-${date}T14:30`,
        timeZone: viewerTimeZone(),
      }}
      open={false}
      onToggle={() => {}}
    />,
    { messages: { directions: { departAt: "Depart at" } } },
  );
  const chip = screen.getByRole("button");
  expect(chip).toHaveTextContent(/^Depart at 2:30 PM/);
  if (day) expect(chip).toHaveTextContent(day);
  else expect(chip.textContent).toMatch(/PM$/);
});

it("has its own words for setting off on foot", async () => {
  await renderWithIntl(
    <TripTimeChip mode="now" travelMode="walking" value={null} open={false} onToggle={() => {}} />,
    { locale: "de", messages: { directions: de.directions } },
  );
  expect(screen.getByRole("button")).toHaveTextContent("Jetzt losgehen");
});
