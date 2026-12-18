import { de, en } from "@openmapx/i18n";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderWithIntl } from "@/test/intl";
import { TimetableAge } from "./TimetableAge";

const fetchedAt = "2026-10-07T08:00:00Z";
const plan = { fetchedAt, hasRealtimeData: false, isStale: false };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(fetchedAt));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("ages a displayed plan at two minutes even without a new response", async () => {
  const { container } = await renderWithIntl(<TimetableAge freshness={plan} />, { messages: en });
  act(() => {
    vi.advanceTimersByTime(119_999);
  });
  expect(container).toBeEmptyDOMElement();
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(container).toHaveTextContent("Timetable retrieved 2 minutes ago");
});

it("uses the source date for a scheduled plan", async () => {
  const { container } = await renderWithIntl(
    <TimetableAge freshness={{ ...plan, dataAsOf: "2026-10-07T07:15:00Z" }} />,
    { locale: "de", messages: de },
  );
  expect(container).toHaveTextContent("Fahrplandaten von vor 45 Minuten");
});

it.each([
  { dataAsOf: "2026-10-07T07:15:00Z", hasRealtimeData: true, isStale: true },
  { dataAsOf: "2026-10-07T09:00:00Z" },
  { fetchedAt: "invalid" },
])("does not claim timetable age from a live, future or invalid stamp %o", async (fields) => {
  const { container } = await renderWithIntl(<TimetableAge freshness={{ ...plan, ...fields }} />, {
    messages: en,
  });
  expect(container).toBeEmptyDOMElement();
});
