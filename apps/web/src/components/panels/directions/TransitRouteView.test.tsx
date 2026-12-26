import Box from "@mui/material/Box";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitForElementToBeRemoved,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import { TransitChainView } from "./TransitChainView";
import { TransitItineraryCard } from "./TransitRouteView";
import { SAMPLE_TRANSIT_ITINERARY } from "./TransitRouteView.fixtures";

vi.mock("@/integration-api/runtime/useDateTimeFormat", () => ({
  useDateTimeFormat: () => ({
    time: (v: string | number | Date) => String(v),
    date: (v: string | number | Date) => String(v),
    dateTime: (v: string | number | Date) => String(v),
  }),
}));

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
    if (namespace === "directions" && key === "transfers") {
      return `${String(values?.count ?? 0)} transfer`;
    }
    if (namespace === "directions" && key === "walkDistance") {
      return `${String(values?.distance ?? "")} walk`;
    }
    if (namespace === "directions" && key === "lowestCo2") return "Lowest CO₂";
    if (namespace === "directions" && key === "co2Emissions") return "CO₂";
    if (namespace === "directions" && key === "cancelledServices") {
      const count = Number(values?.count ?? 0);
      return `${count} ${count === 1 ? "service" : "services"} cancelled`;
    }
    if (namespace === "directions" && key === "wheelchairRestrictedLegs") {
      const count = Number(values?.count ?? 0);
      return `${count} ${count === 1 ? "leg" : "legs"} not wheelchair accessible`;
    }
    if (namespace === "directions" && key === "wheelchairUnconfirmedLegs") {
      const count = Number(values?.count ?? 0);
      return `Wheelchair accessibility not confirmed for ${count} ${count === 1 ? "leg" : "legs"}`;
    }
    if (namespace === "navigation" && key === "towards")
      return `towards ${String(values?.headsign)}`;
    if (namespace === "transit" && key === "platform") return "Pl.";
    if (namespace === "common" && key === "details") return "Details";
    return key;
  },
  useLocale: () => "en",
}));

afterEach(cleanup);

const itineraryWith = (legs: TripItinerary["legs"]): TripItinerary => ({
  ...SAMPLE_TRANSIT_ITINERARY,
  legs,
});

const railLeg = nth(SAMPLE_TRANSIT_ITINERARY.legs, 0);

vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  formatMeasurementDistance: (distance: number) => `${distance} m`,
  formatOverviewDistance: (distance: number) => `${distance} m`,
  formatDuration: (duration: number) => `${duration}s`,
  timeZoneAt: () => null,
  useVehicleJourney: () => ({ data: null }),
  useRefreshTransitItinerary: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSettingsStore: (sel: (s: { units: string }) => unknown) => sel({ units: "metric" }),
  useNavigationStore: Object.assign(
    (sel: (s: { startTransitNavigation: () => void }) => unknown) =>
      sel({ startTransitNavigation: () => {} }),
    { getState: () => ({ startTransitNavigation: () => {} }) },
  ),
}));

vi.mock("@/components/panels/transit/RouteBadge", () => ({
  RouteBadge: ({ shortName }: { shortName: string }) => <span>{shortName}</span>,
}));

vi.mock("@/components/panels/transit/RemarkChip", () => ({
  RemarkChip: () => null,
}));

vi.mock("@/lib/fareUtils", () => ({
  extractFareSummary: () => null,
  formatFare: () => "",
}));

const startTransit = vi.fn().mockResolvedValue({ ok: true });
vi.mock("@/lib/navigation/trip/useStartNavigation", () => ({
  useStartNavigation: () => ({ startTransit }),
}));
vi.mock("@/lib/navigation/navNotify", () => ({ ensureNotificationPermission: vi.fn() }));
vi.mock("@/lib/navigation/useNavigationVoice", () => ({ primeSpeechSynthesis: vi.fn() }));
vi.mock("./TripScheduleCard", () => ({ TripScheduleCard: () => null }));
vi.mock("@/components/ui/AttributionStrip", () => ({ AttributionStrip: () => null }));

it("passes chain access requirements to navigation when starting a segment", async () => {
  const itinerary = itineraryWith([railLeg]);
  const replanOptions = {
    rentalFormFactors: ["CAR"],
    rentalSource: "cars",
    wheelchairRequired: true,
  };
  render(
    <TransitChainView
      plan={{
        segments: [
          {
            fromIndex: 0,
            toIndex: 1,
            itinerary,
            alternatives: [],
            boardingWaitSeconds: 0,
            delaySeconds: 0,
          },
        ],
        schedule: {
          stops: [],
          legs: [],
          departure: itinerary.startTime,
          arrival: itinerary.endTime,
          totalTravelSeconds: itinerary.duration,
          totalDwellSeconds: 0,
          totalWaitSeconds: 0,
          multiDay: false,
          violations: [],
        },
        fidelity: "exact",
        warnings: [],
      }}
      waypointLabels={["A", "B"]}
      replanOptions={replanOptions}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "start" }));
  expect(startTransit).toHaveBeenCalledWith(expect.objectContaining({ itinerary, replanOptions }));
});

describe("starting a connection", () => {
  const card = (props: Partial<Parameters<typeof TransitItineraryCard>[0]> = {}) => (
    <TransitItineraryCard
      itinerary={itineraryWith([railLeg])}
      active
      onDetails={vi.fn()}
      {...props}
    />
  );
  /** Presses Start and returns the signal that gives the start up. */
  const start = async () => {
    startTransit.mockClear().mockReturnValueOnce(new Promise(() => {}));
    await userEvent.click(screen.getByRole("button", { name: "start" }));
    return startTransit.mock.calls[0]?.[0].signal as AbortSignal;
  };

  it("is given up when another connection is chosen or the directions are closed", async () => {
    const view = render(card());
    const chosen = await start();
    view.rerender(card({ onDetails: vi.fn() }));
    expect(chosen.aborted).toBe(false);
    view.rerender(card({ active: false }));
    expect(chosen.aborted).toBe(true);
    view.unmount();

    const closed = render(card());
    const signal = await start();
    closed.unmount();
    expect(signal.aborted).toBe(true);
  });

  it("is given up when another segment of a chained trip is started", async () => {
    render(
      <>
        {card()}
        {card()}
      </>,
    );
    startTransit.mockClear().mockReturnValue(new Promise(() => {}));
    const [first, second] = screen.getAllByRole("button", { name: "start" });
    await userEvent.click(first as HTMLElement);
    await userEvent.click(second as HTMLElement);
    const signals = startTransit.mock.calls.map(([input]) => input.signal.aborted);
    startTransit.mockReset().mockResolvedValue({ ok: true });
    expect(signals).toEqual([true, false]);
  });

  it("is not offered for a connection without a ride", () => {
    const { route: _, tripId: _tripId, ...leg } = railLeg;
    render(card({ itinerary: itineraryWith([{ ...leg, mode: "cycling" } as typeof railLeg]) }));
    expect(screen.getByRole("button", { name: "Details" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "start" })).toBeNull();
  });
});

describe("TransitItineraryCard", () => {
  it("shows each boarded leg's own departure, known platform, and vehicle direction", () => {
    const markup = renderToStaticMarkup(
      <TransitItineraryCard
        itinerary={itineraryWith([
          { ...railLeg, mode: "walking", route: undefined, startTime: "2026-04-21T22:00:00+02:00" },
          {
            ...railLeg,
            startTime: "2026-04-21T22:15:00+02:00",
            from: { ...railLeg.from, platformCode: "4", scheduledPlatformCode: "3" },
            headsign: "Drammen",
          },
        ])}
        active={false}
        onSelect={() => {}}
        onDetails={() => {}}
      />,
    );

    expect(markup).toContain("2026-04-21T22:15:00+02:00");
    expect(markup).toContain("Pl. 3 → 4");
    expect(markup).toContain("towards Drammen");
    expect(markup).not.toContain("Pl. undefined");
  });

  it("shows a leg of another mode with a neutral icon instead of a bus", () => {
    const markup = renderToStaticMarkup(
      <TransitItineraryCard
        itinerary={itineraryWith([{ ...railLeg, mode: "other", route: undefined }])}
        active={false}
        onSelect={() => {}}
        onDetails={() => {}}
      />,
    );
    expect(markup).toContain('data-testid="CommuteIcon"');
    expect(markup).not.toContain('data-testid="DirectionsBusIcon"');
  });

  it("does not invent boarding details when the provider omitted them", () => {
    const markup = renderToStaticMarkup(
      <TransitItineraryCard
        itinerary={itineraryWith([{ ...railLeg, headsign: undefined }])}
        active={false}
        onSelect={() => {}}
        onDetails={() => {}}
      />,
    );
    expect(markup).not.toContain("boarding-summary");
    expect(markup).not.toContain("towards");
  });

  it("keeps only the first boarding on the summary card", () => {
    const markup = renderToStaticMarkup(
      <TransitItineraryCard
        itinerary={itineraryWith([
          { ...railLeg, from: { ...railLeg.from, platformCode: "2" } },
          { ...railLeg, headsign: "Dal" },
        ])}
        active={false}
        onSelect={() => {}}
        onDetails={() => {}}
      />,
    );

    expect(markup.match(/data-testid="boarding-summary"/g)).toHaveLength(1);
    expect(markup).toContain("Pl. 2");
    expect(markup).not.toContain("towards Dal");
  });

  it("renders a first-class CO2 badge for the lowest-emission itinerary", () => {
    const markup = renderToStaticMarkup(
      <TransitItineraryCard
        itinerary={SAMPLE_TRANSIT_ITINERARY}
        active={false}
        isLowestCo2
        onSelect={() => {}}
        onDetails={() => {}}
      />,
    );

    expect(markup).toContain("1 transfer");
    expect(markup).toContain("250 m walk");
    expect(markup).toContain("Lowest CO₂");
    expect(markup).toContain("43 g CO₂");
    expect(markup).not.toContain("cancelled");
    expect(markup).not.toContain("not wheelchair accessible");
  });

  it("counts confirmed cancellations across multiple legs", () => {
    const markup = renderToStaticMarkup(
      <TransitItineraryCard
        itinerary={itineraryWith([
          { ...railLeg, cancelled: true },
          { ...railLeg, cancelled: false },
          { ...railLeg, cancelled: true },
        ])}
        active={false}
        onSelect={() => {}}
        onDetails={() => {}}
      />,
    );
    expect(markup).toContain("2 services cancelled");
    expect(markup).not.toContain("not wheelchair accessible");
  });

  it("summarizes only confirmed wheelchair restrictions", () => {
    const markup = renderToStaticMarkup(
      <TransitItineraryCard
        itinerary={itineraryWith([
          { ...railLeg, wheelchairAccessible: true },
          { ...railLeg, wheelchairAccessible: false },
          { ...railLeg },
        ])}
        active={false}
        onSelect={() => {}}
        onDetails={() => {}}
      />,
    );
    expect(markup).toContain("1 leg not wheelchair accessible");
    expect(markup).not.toMatch(/\b(?:service|services) cancelled\b/i);
  });

  it("shows both confirmed conditions without treating unknown legs as clear", () => {
    const markup = renderToStaticMarkup(
      <TransitItineraryCard
        itinerary={itineraryWith([
          { ...railLeg, cancelled: true },
          { ...railLeg, wheelchairAccessible: false },
          { ...railLeg },
        ])}
        active={false}
        onSelect={() => {}}
        onDetails={() => {}}
      />,
    );
    expect(markup).toContain("1 service cancelled");
    expect(markup).toContain("1 leg not wheelchair accessible");
    expect(markup).not.toContain("Wheelchair accessible");
  });

  it("presents MOTIS negatives as a focusable uncertainty icon without visible warning text", () => {
    const { container } = render(
      <TransitItineraryCard
        itinerary={{
          ...itineraryWith([{ ...railLeg, wheelchairAccessible: false }]),
          instance: "mo",
        }}
        active={false}
        onSelect={() => {}}
        onDetails={() => {}}
      />,
    );
    const indicator = screen.getByRole("button", {
      name: "Wheelchair accessibility not confirmed for 1 leg",
    });
    expect(indicator.tabIndex).toBe(0);
    expect(indicator.textContent).toBe("");
    expect(container.textContent).not.toContain("not wheelchair accessible");
    expect(indicator.parentElement?.textContent).toContain("250 m walk");
  });

  it("opens accessibility on focus, Enter, Space and tap without selecting the itinerary", async () => {
    const onSelect = vi.fn();
    render(
      <TransitItineraryCard
        itinerary={{
          ...itineraryWith([{ ...railLeg, wheelchairAccessible: false }]),
          instance: "ms",
        }}
        active={false}
        onSelect={onSelect}
        onDetails={() => {}}
      />,
    );
    const indicator = screen.getByRole("button", {
      name: "Wheelchair accessibility not confirmed for 1 leg",
    });
    await userEvent.tab();
    await userEvent.tab();
    expect(document.activeElement).toBe(indicator);
    expect((await screen.findByRole("tooltip")).textContent).toContain("not confirmed");
    await userEvent.keyboard("{Escape}");
    await waitForElementToBeRemoved(() => screen.queryByRole("tooltip"));
    for (const key of ["{Enter}", " "]) {
      await userEvent.keyboard(key);
      expect((await screen.findByRole("tooltip")).textContent).toContain("not confirmed");
      expect(onSelect).not.toHaveBeenCalled();
      await userEvent.keyboard("{Escape}");
      await waitForElementToBeRemoved(() => screen.queryByRole("tooltip"));
    }
    fireEvent.click(indicator);
    expect((await screen.findByRole("tooltip")).textContent).toContain("not confirmed");
    expect(onSelect).not.toHaveBeenCalled();
    await userEvent.click(document.body);
    await waitForElementToBeRemoved(() => screen.queryByRole("tooltip"));
  });

  it("does not infer cancellation from a severe alert or unknown accessibility", () => {
    const markup = renderToStaticMarkup(
      <TransitItineraryCard
        itinerary={itineraryWith([
          {
            ...railLeg,
            alerts: [
              {
                id: "maintenance",
                providers: ["test"],
                severity: "severe",
                title: "Service disruption",
                affectedRouteIds: [],
                affectedStopIds: [],
                activePeriods: [],
              },
            ],
          },
        ])}
        active={false}
        onSelect={() => {}}
        onDetails={() => {}}
      />,
    );
    expect(markup).not.toMatch(/\b(?:service|services) cancelled\b/i);
    expect(markup).not.toContain("not wheelchair accessible");
  });

  it("keeps itinerary selection and Details separate when a warning is present", () => {
    const onSelect = vi.fn();
    const onDetails = vi.fn();
    const view = render(
      <TransitItineraryCard
        itinerary={itineraryWith([{ ...railLeg, cancelled: true }])}
        active
        onSelect={onSelect}
        onDetails={onDetails}
      />,
    );
    fireEvent.click(view.container.firstElementChild as Element);
    expect(onSelect).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Details"));
    expect(onDetails).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

it("lets the keyboard reach and choose another connection", async () => {
  const onSelect = vi.fn();
  const user = userEvent.setup();
  render(
    <>
      <TransitItineraryCard
        itinerary={SAMPLE_TRANSIT_ITINERARY}
        active
        onSelect={() => {}}
        onDetails={() => {}}
      />
      <TransitItineraryCard
        itinerary={{ ...SAMPLE_TRANSIT_ITINERARY, duration: 4200 }}
        active={false}
        onSelect={onSelect}
        onDetails={() => {}}
      />
    </>,
  );
  await user.tab();
  expect(screen.getByRole("radio", { checked: true })).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(screen.getByRole("radio", { name: /4200s/ })).toHaveFocus();
  expect(onSelect).toHaveBeenCalledTimes(1);
});

it("keeps its own click from reopening the phone sheet it collapses", () => {
  const onBackgroundTap = vi.fn();
  const view = render(
    <Box onClick={onBackgroundTap}>
      <TransitItineraryCard
        itinerary={SAMPLE_TRANSIT_ITINERARY}
        active={false}
        onSelect={() => {}}
        onDetails={() => {}}
      />
    </Box>,
  );
  fireEvent.click(view.getByText("164s"));
  expect(onBackgroundTap).not.toHaveBeenCalled();
});

it("offers no choice where the connection is the only one", () => {
  render(<TransitItineraryCard itinerary={SAMPLE_TRANSIT_ITINERARY} active onDetails={() => {}} />);
  expect(screen.queryByRole("radio")).not.toBeInTheDocument();
});

it("identifies supplemented regional services without making a ticket claim", () => {
  const html = renderToStaticMarkup(
    <TransitItineraryCard
      itinerary={{ ...SAMPLE_TRANSIT_ITINERARY, regionalOnly: true }}
      active={false}
      onSelect={() => {}}
      onDetails={() => {}}
    />,
  );
  expect(html).toContain("regionalLocal");
  expect(html).not.toContain("Deutschlandticket");
});
