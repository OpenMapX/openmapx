import type { EvDirectionsResult } from "@openmapx/core";
import { usePlaceStore } from "@openmapx/core";
import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { describe, expect, it, vi } from "vitest";
import { AttributionDetailsGroup } from "@/components/ui/AttributionDetailsGroup";
import { createQueryWrapper, fireEvent, nth, render, screen } from "@/test";
import { EvPlanCard } from "./EvPlanCard";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
// The card looks up the data-source list for the charger category; no source is
// listed here, as when the list has not loaded.
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useDataSources: () => ({ data: { sources: [] }, isLoading: false }),
}));

const baseResult: EvDirectionsResult = {
  routes: [
    {
      distance: 300_000,
      duration: 12_000,
      geometry: [],
      legs: [],
      steps: [],
      mode: "driving",
    },
  ],
  activeRouteIndex: 0,
  waypoints: [
    [6.08, 50.78],
    [6.95, 50.94],
  ],
  stops: [
    {
      station: {
        id: "oc:feature:de-bnetza-charging:12345",
        name: "Ionity Aachen",
        coordinates: [6, 50],
      },
      connector: "ccs2",
      powerKw: 150,
      operator: "Ionity",
      isPreferredNetwork: true,
      arriveSocPct: 12,
      departSocPct: 80,
      chargeSeconds: 1500,
      addedKwh: 40,
      availability: { available: 3, total: 6, updatedAt: "2026-07-21T10:00:00Z" },
      tariffPrice: { amount: 0.55, currency: "EUR", unit: "kWh" },
      estimatedCost: { amount: 12.5, currency: "EUR" },
      attributions: [
        { sourceId: "OpenChargeMap", name: "OpenChargeMap", url: "https://openchargemap.org" },
      ],
    },
  ],
  totals: { driveSeconds: 12_000, chargeSeconds: 1500, energyKwh: 55 },
  warnings: [],
};

describe("EvPlanCard", () => {
  it("renders each stop with power and charge time, and the total", () => {
    render(<EvPlanCard result={baseResult} />, { wrapper: createQueryWrapper() });
    screen.getByText(/Ionity Aachen/);
    screen.getByText(/150 kW/);
    screen.getByText("55.0 kWh");
    screen.getByText("directions.ev.onYourNetwork");
    expect(screen.getAllByText(/25 min/).length).toBeGreaterThan(0); // 1500s charge
  });

  it("says when a closure stays on the way or could not be checked", () => {
    const withImpact = (availability: "limited" | "current" | "unsupported", reason: string) => (
      <EvPlanCard
        result={{
          ...baseResult,
          roadConditionImpact: {
            availability,
            evaluatedAt: "2026-09-30T07:00:00Z",
            validUntil: null,
            reasons: [reason],
          },
        }}
      />
    );
    const { rerender } = render(withImpact("limited", "planned_closure_on_route"), {
      wrapper: createQueryWrapper(),
    });
    screen.getByText("directions.roadConditionNotice.notApplied");
    rerender(withImpact("current", "planned_closures_unavailable"));
    screen.getByText("directions.roadConditionNotice.checkFailed");
    rerender(withImpact("unsupported", "planned_closures_avoided"));
    expect(screen.queryByTestId("road-condition-route-status")).toBeNull();
  });

  it("opens the charger in the floating place card when a stop is clicked", () => {
    usePlaceStore.getState().setSelectedPlace(null);
    render(<EvPlanCard result={baseResult} />, { wrapper: createQueryWrapper() });

    fireEvent.click(screen.getByRole("button", { name: "Ionity Aachen" }));

    const place = usePlaceStore.getState().selectedPlace;
    // Same id space the data-source layer resolves details with, so the panel
    // fetches the real station rather than showing only the preview.
    expect(place?.ids?.["ev-charging"]).toBe("oc:feature:de-bnetza-charging:12345");
    expect(place?.name).toBe("Ionity Aachen");
    expect(place?.coordinates).toEqual([6, 50]);
  });

  it("shows an unreachable warning banner instead of the stop list", () => {
    render(
      <EvPlanCard
        result={{
          ...baseResult,
          stops: [],
          warnings: [{ kind: "unreachable", afterStopIndex: -1 }],
        }}
      />,
      { wrapper: createQueryWrapper() },
    );
    screen.getByText("directions.ev.unreachable");
    expect(screen.queryByText(/Ionity Aachen/)).toBeNull();
  });

  it("shows the stop's cost beside the tariff it was costed on, and undated availability", () => {
    const stop = nth(baseResult.stops, 0);
    render(
      <EvPlanCard
        result={{
          ...baseResult,
          stops: [{ ...stop, availability: { available: 1, total: 4 } }],
        }}
      />,
      { wrapper: createQueryWrapper() },
    );
    screen.getByText(/directions\.ev\.tariffPrice/);
    screen.getByText(/12\.50/);
    screen.getByText("directions.ev.availability");
  });

  it("shows when availability was last reported", () => {
    render(<EvPlanCard result={baseResult} />, { wrapper: createQueryWrapper() });
    screen.getByText("directions.ev.availabilityAsOf");
    expect(screen.queryByText("directions.ev.availability")).toBeNull();
  });

  it("labels a price costed on a member or roaming tariff", () => {
    const stop = nth(baseResult.stops, 0);
    const { rerender } = render(<EvPlanCard result={baseResult} />, {
      wrapper: createQueryWrapper(),
    });
    expect(screen.queryByText(/directions\.ev\.contractTariff/)).toBeNull();

    rerender(<EvPlanCard result={{ ...baseResult, stops: [{ ...stop, contractTariff: true }] }} />);
    screen.getByText(/directions\.ev\.contractTariff/);
  });

  it("says that a stop's cost and the trip's leave out a possible congestion fee", () => {
    const stop = nth(baseResult.stops, 0);
    const totals = {
      ...baseResult.totals,
      estimatedCost: { amount: 20, currency: "EUR", homeKwh: 10, publicKwh: 25 },
    };
    const { rerender } = render(<EvPlanCard result={{ ...baseResult, totals }} />, {
      wrapper: createQueryWrapper(),
    });
    expect(screen.queryByText(/ongestion/)).toBeNull();

    const stops = [{ ...stop, mayAddCongestionFee: true as const }];
    rerender(<EvPlanCard result={{ ...baseResult, totals, stops }} />);
    screen.getByText("directions.ev.mayAddCongestionFee");
    screen.getByText("directions.ev.tripCostCongestion");
  });

  it("says that a charger is for customers only", () => {
    const stop = nth(baseResult.stops, 0);
    const { rerender } = render(<EvPlanCard result={baseResult} />, {
      wrapper: createQueryWrapper(),
    });
    expect(screen.queryByText("directions.ev.customersOnly")).toBeNull();

    rerender(<EvPlanCard result={{ ...baseResult, stops: [{ ...stop, customersOnly: true }] }} />);
    screen.getByText("directions.ev.customersOnly");
    expect(
      screen.getByRole("button", {
        name: "Ionity Aachen",
        description: "directions.ev.customersOnly",
      }),
    ).toBeDefined();
  });

  it("notes when the plan fell back to straight-line distances", () => {
    render(
      <EvPlanCard result={{ ...baseResult, warnings: [{ kind: "straight-line-distances" }] }} />,
      { wrapper: createQueryWrapper() },
    );
    screen.getByText("directions.ev.straightLineDistances");
  });

  it("says there is no charger data instead of calling the route unreachable", () => {
    render(
      <EvPlanCard
        result={{
          ...baseResult,
          stops: [],
          warnings: [{ kind: "no-charger-data" }, { kind: "unreachable", afterStopIndex: -1 }],
        }}
      />,
      { wrapper: createQueryWrapper() },
    );
    screen.getByText("directions.ev.noChargers");
    expect(screen.queryByText("directions.ev.unreachable")).toBeNull();
  });

  it("says when the reserve cannot be kept, and when a stop may be closed", () => {
    const result: EvDirectionsResult = {
      ...baseResult,
      stops: [{ ...nth(baseResult.stops, 0), customersOnly: true, mayBeClosed: true }],
      warnings: [{ kind: "below-reserve" }],
    };
    const { rerender } = render(<EvPlanCard result={result} />, { wrapper: createQueryWrapper() });
    expect(screen.getByRole("button", { name: "Ionity Aachen" })).toHaveAccessibleDescription(
      /customersOnly.*mayBeClosed/,
    );
    // No advice to charge longer where the car may not get to charge at all.
    expect(screen.getByRole("alert")).toHaveTextContent(/^directions\.ev\.belowReserve$/);
    const open = { ...nth(result.stops, 0), mayBeClosed: undefined };
    rerender(<EvPlanCard result={{ ...result, stops: [open] }} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/belowReserve.*chargeLongerAt/);
  });

  it("warns of a low charge on arrival also when there is no charger data", () => {
    const low: EvDirectionsResult = {
      ...baseResult,
      stops: [],
      warnings: [{ kind: "no-charger-data" }, { kind: "tight-margin", legIndex: 0 }],
    };
    render(<EvPlanCard result={low} />, { wrapper: createQueryWrapper() });
    screen.getByText("directions.ev.noChargers");
    screen.getByText(/^directions\.ev\.tightMargin/);
  });

  it("says the rest of the route has no charger data when earlier stops were planned", () => {
    render(
      <EvPlanCard
        result={{
          ...baseResult,
          warnings: [{ kind: "no-charger-data" }, { kind: "unreachable", afterStopIndex: 0 }],
        }}
      />,
      { wrapper: createQueryWrapper() },
    );
    screen.getByText("directions.ev.noChargersAhead");
    expect(screen.queryByText("directions.ev.noChargers")).toBeNull();
    screen.getByText(/Ionity Aachen/);
  });

  it("says the charger sources did not answer instead of claiming there is no charger data", () => {
    render(
      <EvPlanCard
        result={{
          ...baseResult,
          stops: [],
          warnings: [
            { kind: "charger-sources-unavailable" },
            { kind: "unreachable", afterStopIndex: -1 },
            { kind: "partial-charger-data" },
          ],
        }}
      />,
      { wrapper: createQueryWrapper() },
    );
    screen.getByText("directions.ev.chargerSourcesUnavailable");
    expect(screen.queryByText("directions.ev.noChargers")).toBeNull();
    expect(screen.queryByText("directions.ev.unreachable")).toBeNull();
    expect(screen.queryByText("directions.ev.partialChargers")).toBeNull();
  });

  it("says the charger sources did not answer for the rest of the route after earlier stops", () => {
    render(
      <EvPlanCard
        result={{
          ...baseResult,
          warnings: [
            { kind: "charger-sources-unavailable" },
            { kind: "unreachable", afterStopIndex: 0 },
          ],
        }}
      />,
      { wrapper: createQueryWrapper() },
    );
    screen.getByText("directions.ev.chargerSourcesUnavailableAhead");
    screen.getByText(/Ionity Aachen/);
  });

  it("notes when charger sources answered only in part", () => {
    render(
      <EvPlanCard result={{ ...baseResult, warnings: [{ kind: "partial-charger-data" }] }} />,
      { wrapper: createQueryWrapper() },
    );
    screen.getByText("directions.ev.partialChargers");
    screen.getByText(/Ionity Aachen/);
  });

  it("shows the no-allowed-network warning with a retry action", () => {
    const onRetry = vi.fn();
    render(
      <EvPlanCard
        result={{
          ...baseResult,
          stops: [],
          warnings: [{ kind: "no-allowed-network", afterStopIndex: 0 }],
        }}
        onRetryWithoutNetworkRestriction={onRetry}
      />,
      { wrapper: createQueryWrapper() },
    );
    screen.getByText("directions.ev.noAllowedNetwork");
    const retryButton = screen.getByText("directions.ev.routeWithoutRestriction");
    fireEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

it("credits captured routing totals and respects a canonical empty charge-stop receipt", () => {
  const route = { sourceId: "routing", name: "Captured route" };
  const result = {
    ...baseResult,
    routes: baseResult.routes.map((item) => ({ ...item, contributors: [route] })),
    stops: baseResult.stops.map((stop) => ({ ...stop, contributors: [] })),
  };
  render(<EvPlanCard result={result} />, { wrapper: createQueryWrapper() });
  expect(screen.getByText("Captured route")).toBeTruthy();
  expect(screen.queryByText("OpenChargeMap")).toBeNull();
});

it("projects actual visible stop fields and captured totals independently", () => {
  const visible = { sourceId: "same", name: "Visible model", attributionText: "Visible notice" };
  const hidden = { sourceId: "same", name: "Hidden model", attributionText: "Hidden notice" };
  const stop = {
    ...nth(baseResult.stops, 0),
    operator: undefined,
    isPreferredNetwork: false,
    availability: undefined,
    tariffPrice: undefined,
    estimatedCost: undefined,
    contributors: [],
    fieldContributors: {
      "station.name": [visible],
      addedKwh: [hidden],
      operator: [hidden],
      availability: [hidden],
      tariffPrice: [hidden],
      estimatedCost: [hidden],
    },
  };
  render(
    <EvPlanCard
      result={{
        ...baseResult,
        stops: [stop],
        totals: {
          ...baseResult.totals,
          contributors: [visible],
          fieldContributors: { energyKwh: [visible], estimatedCost: [hidden] },
        },
      }}
    />,
    { wrapper: createQueryWrapper() },
  );
  expect(screen.getAllByText("Visible notice").length).toBe(2);
  expect(screen.queryByText("Hidden model")).toBeNull();
});

it("shows one OSM notice for totals and multiple stops without collecting the tariff notice", () => {
  const local = {
    sourceId: "tariff",
    name: "Tariff",
    attributionText: "Current tariff from operator",
  };
  const route = OPENSTREETMAP_ATTRIBUTION;
  const stop = nth(baseResult.stops, 0);
  const result = {
    ...baseResult,
    routes: baseResult.routes.map((item) => ({ ...item, contributors: [route] })),
    stops: ["Alpha", "Beta", "Gamma"].map((name, i) => ({
      ...stop,
      station: { ...stop.station, id: name, name },
      contributors: i === 1 ? [route, local] : [route],
    })),
  };
  render(
    <AttributionDetailsGroup shareNotices="journey" placement="footer">
      <EvPlanCard result={result} />
    </AttributionDetailsGroup>,
    { wrapper: createQueryWrapper() },
  );
  expect(screen.getAllByRole("link", { name: /OpenStreetMap/ })).toHaveLength(1);
  expect(screen.getByText("Current tariff from operator")).toBeVisible();
  expect(screen.getByText("Gamma")).toBeVisible();
});
