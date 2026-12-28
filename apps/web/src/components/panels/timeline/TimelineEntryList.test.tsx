import type { PersonalTimelineDayV1 } from "@openmapx/core";
import { usePersonalTimelineStore } from "@openmapx/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, nth, render, screen, userEvent, within } from "@/test";

const renderCounter = vi.hoisted(() => ({ rows: 0 }));

vi.mock("next-intl", async () =>
  (await import("@/test/intl")).mockNextIntl({
    useTranslations: (namespace: string) => (key: string, values?: { moment: string }) =>
      [`${namespace}.${key}`, values?.moment].filter(Boolean).join(" "),
  }),
);
vi.mock("@/components/ui/TimelineRail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/TimelineRail")>();
  return {
    ...actual,
    TimelineRow: (props: Parameters<typeof actual.TimelineRow>[0]) => {
      renderCounter.rows++;
      return actual.TimelineRow(props);
    },
  };
});

import { TimelineEntryList } from "./TimelineEntryList";

const day: PersonalTimelineDayV1 = {
  version: 1,
  date: "2026-08-09",
  timeZone: "Europe/Berlin",
  distanceUnit: "km",
  summary: { totalDistance: 12.5, placesVisited: 1, movingMinutes: 30, stationaryMinutes: 90 },
  bounds: [13.3, 52.4, 13.5, 52.6],
  entries: [
    {
      type: "journey",
      id: "journey-1",
      startedAt: "2026-08-09T10:00:00.000Z",
      endedAt: "2026-08-09T10:30:00.000Z",
      durationSeconds: 1800,
      distance: 12.5,
      distanceUnit: "km",
      dominantMode: "cycling",
      averageSpeed: 25,
      speedUnit: "km/h",
      elevationGain: 42,
      elevationLoss: 0,
    },
    {
      type: "visit",
      id: "visit-1",
      name: null,
      status: "confirmed",
      startedAt: "2026-08-09T08:00:00.000Z",
      endedAt: "2026-08-09T09:30:00.000Z",
      durationMinutes: 90,
      pointCount: 5,
      tags: ["coffee", "work"],
      location: { longitude: 13.4, latitude: 52.5 },
    },
    {
      type: "journey",
      id: "journey-minimal",
      startedAt: "2026-08-09T12:00:00.000Z",
      endedAt: "2026-08-09T12:10:00.000Z",
      durationSeconds: 600,
      distanceUnit: "km",
      dominantMode: null,
    },
  ],
  map: {
    tracks: { type: "FeatureCollection", features: [] },
    visits: { type: "FeatureCollection", features: [] },
  },
  capabilities: { trackGeometry: true, elevation: true },
  warnings: [],
};

afterEach(() => {
  renderCounter.rows = 0;
  act(() => usePersonalTimelineStore.getState().resetForSession());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("TimelineEntryList", () => {
  it("sorts chronologically and renders visit and journey values without inventing optionals", () => {
    render(<TimelineEntryList day={day} />);
    const list = screen.getByRole("list", { name: "timeline.entriesAriaLabel" });
    const entries = within(list).getAllByRole("button");

    expect(entries.map((entry) => entry.getAttribute("data-entry-id"))).toEqual([
      "visit-1",
      "journey-1",
      "journey-minimal",
    ]);
    const visit = screen.getByRole("button", { name: /timeline.visitFallback/ });
    expect(visit).toHaveTextContent("90 min");
    expect(screen.getByText("coffee, work")).toBeInTheDocument();
    // A journey reads as one line: how, how long, how far, and any climb.
    const ride = screen.getByRole("button", { name: /timeline.modes.cycling/ });
    expect(ride).toHaveTextContent(
      "timeline.modes.cycling, 30 min, 12.5 km, timeline.elevationGain 42 m",
    );
    // A zero descent and the point count are noise, not information.
    expect(ride).not.toHaveTextContent("timeline.elevationLoss");
    expect(visit).not.toHaveTextContent("5");

    const minimal = screen.getByRole("button", { name: /timeline.journeyFallback/ });
    expect(minimal).not.toHaveTextContent("0 km");
    expect(minimal).not.toHaveTextContent("0 km/h");
  });

  it("shows only this day's part of entries that cross midnight and dates the other end", () => {
    render(
      <TimelineEntryList
        day={{
          ...day,
          entries: [
            {
              type: "visit",
              id: "visit-1",
              name: "Hotel",
              status: "confirmed",
              startedAt: "2026-08-08T20:00:00.000Z",
              endedAt: "2026-08-09T05:30:00.000Z",
              durationMinutes: 570,
              dayDurationMinutes: 450,
              tags: [],
              location: null,
            },
            {
              type: "journey",
              id: "journey-1",
              startedAt: "2026-08-09T21:00:00.000Z",
              endedAt: "2026-08-10T01:00:00.000Z",
              durationSeconds: 14_400,
              dayDurationSeconds: 3600,
              distance: 400,
              dayDistance: 100,
              distanceUnit: "km",
              dominantMode: "train",
              elevationGain: 42,
            },
          ],
        }}
      />,
    );

    expect(screen.getByRole("button", { name: /Hotel/ })).toHaveTextContent(
      "Hotel450 min, timeline.since 08/08/2026, 10:00 PM, timeline.until 7:30 AM",
    );
    expect(screen.getByRole("button", { name: /timeline.modes.train/ })).toHaveTextContent(
      /^timeline.modes.train, 60 min, 100 km, timeline.until 08\/10\/2026, 3:00 AM$/,
    );
  });

  it.each(["{Enter}", " "])(
    "selects a card button with %s and exposes pressed state",
    async (key) => {
      const user = userEvent.setup();
      render(<TimelineEntryList day={day} />);
      const visit = screen.getByRole("button", { name: /timeline.visitFallback/ });
      visit.focus();

      await user.keyboard(key);

      expect(usePersonalTimelineStore.getState().selectedEntryId).toBe("visit-1");
      expect(visit).toHaveAttribute("aria-pressed", "true");
    },
  );

  it("scrolls a map-selected card with reduced-motion-safe behavior", () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: true })),
    );
    const { rerender } = render(<TimelineEntryList day={day} />);

    act(() => usePersonalTimelineStore.getState().selectEntry("journey-1"));
    rerender(<TimelineEntryList day={day} />);

    expect(scroll).toHaveBeenCalledWith({ behavior: "auto", block: "nearest" });
  });

  it("only re-renders affected rows on selection and avoids re-sorting entries", () => {
    const manyEntries: PersonalTimelineDayV1["entries"] = Array.from({ length: 12 }, (_, i) => ({
      type: "visit" as const,
      id: `visit-${i}`,
      name: `Stop ${i}`,
      status: "confirmed" as const,
      startedAt: new Date(Date.parse("2026-08-09T08:00:00.000Z") + i * 600_000).toISOString(),
      endedAt: new Date(Date.parse("2026-08-09T08:05:00.000Z") + i * 600_000).toISOString(),
      durationMinutes: 5,
      pointCount: 2,
      tags: [],
      location: { longitude: 13.4, latitude: 52.5 },
    }));
    const manyDay: PersonalTimelineDayV1 = { ...day, entries: manyEntries };

    renderCounter.rows = 0;
    const { rerender } = render(<TimelineEntryList day={manyDay} />);
    expect(renderCounter.rows).toBe(12);

    const localeCompareSpy = vi.spyOn(String.prototype, "localeCompare");
    const RealNumberFormat = Intl.NumberFormat;
    let nfConstructs = 0;
    Intl.NumberFormat = new Proxy(RealNumberFormat, {
      construct(target, args, newTarget) {
        nfConstructs++;
        return Reflect.construct(target, args, newTarget);
      },
    });

    try {
      const buttons = screen.getAllByRole("button");

      renderCounter.rows = 0;
      fireEvent.click(nth(buttons, 0));
      expect(renderCounter.rows).toBe(1);
      expect(nth(buttons, 0)).toHaveAttribute("aria-pressed", "true");

      renderCounter.rows = 0;
      fireEvent.click(nth(buttons, 1));
      expect(renderCounter.rows).toBe(2);
      expect(nth(buttons, 0)).toHaveAttribute("aria-pressed", "false");
      expect(nth(buttons, 1)).toHaveAttribute("aria-pressed", "true");

      // Re-rendering with a new day shell referencing the same entries array does not re-sort.
      renderCounter.rows = 0;
      rerender(<TimelineEntryList day={{ ...manyDay }} />);
      expect(renderCounter.rows).toBe(0);

      expect(localeCompareSpy).not.toHaveBeenCalled();
      expect(nfConstructs).toBe(0);
    } finally {
      Intl.NumberFormat = RealNumberFormat;
    }
  });
});
