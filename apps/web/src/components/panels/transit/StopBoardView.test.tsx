import { type ComponentProps, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, nth, render, screen } from "@/test";
import { StopBoardView } from "./StopBoardView";
import type { BoardTab } from "./TransitBoardHeader";

const departures = [
  {
    contributors: [{ sourceId: "row-a", name: "Row A" }],
    tripId: "entur:2026-04-22|VYG:ServiceJourney:1",
    route: {
      id: "entur:VYG:Line:R14",
      shortName: "R14",
      longName: "Asker-Oslo S-Kongsvinger",
      mode: "rail",
      color: "DF2027",
    },
    headsign: "Kongsvinger",
    scheduledAt: "2026-04-22T10:00:00+02:00",
    platform: "11",
  },
];

const arrival = {
  ...nth(departures, 0),
  tripId: "entur:2026-04-22|VYG:ServiceJourney:2",
  route: { ...nth(departures, 0).route, id: "entur:VYG:Line:L1", shortName: "L1" },
  headsign: "Lillestrøm",
};

const board: { arrivals: (typeof departures)[number][] } = { arrivals: [] };

const alerts = [
  {
    id: "alert-1",
    providers: ["entur"],
    severity: "severe",
    title: "Platform change",
    affectedRouteIds: ["entur:VYG:Line:R14"],
    affectedStopIds: ["entur:NSR:StopPlace:337"],
    activePeriods: [{ start: "2026-04-22T09:00:00+02:00" }],
  },
];

const sharedAttributions = [
  {
    sourceId: "entur",
    name: "Entur",
    url: "https://entur.no",
    licensing: {
      version: 1,
      bindings: [
        { scope: "data", subject: "Data", license: { kind: "spdx", expression: "CC-BY-4.0" } },
      ],
    } as const,
  },
];

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
    if (namespace === "common" && key === "back") return "Back";
    if (namespace === "common" && key === "dataSources") return "Data sources";
    if (key === "fromOrigin") return `From ${String(values?.origin)}`;
    if (key === "noDeparturesGeneric") return `No ${String(values?.tab ?? "departures")} found.`;
    return (
      {
        departures: "Departures",
        arrivals: "Arrivals",
      }[key] ?? key
    );
  },
}));

vi.mock("@openmapx/core", () => ({
  useDepartures: () => ({
    data: departures,
    isLoading: false,
    attributions: sharedAttributions,
  }),
  useArrivals: () => ({
    data: board.arrivals,
    isLoading: false,
    attributions: [{ sourceId: "b", name: "Hidden B" }],
  }),
  useStopAlerts: () => ({ data: alerts, attributions: [] }),
}));

vi.mock("@/components/ui/AttributionStrip", () => ({
  AttributionStrip: ({ attributions }: { attributions: Array<{ name: string }> }) => (
    <div data-testid="attribution-strip">{attributions.map((a) => a.name).join(" · ")}</div>
  ),
}));

vi.mock("./DepartureRow", () => ({
  DepartureRow: ({
    departure,
    alertSeverity,
  }: {
    departure: { headsign: string; route: { id: string } };
    alertSeverity?: string;
  }) => <div>{`${departure.headsign}:${alertSeverity === "severe" ? "alert" : "ok"}`}</div>,
}));

vi.mock("./AlertsBanner", () => ({
  AlertsBanner: ({ alerts: alertItems }: { alerts: Array<{ title: string }> }) => (
    <div>{alertItems.map((alert) => alert.title).join(" | ")}</div>
  ),
}));

/** The board under an owner that holds the chosen list, as the place card does. */
function Board(props: Omit<ComponentProps<typeof StopBoardView>, "tab" | "onTab">) {
  const [tab, setTab] = useState<BoardTab>("departures");
  return <StopBoardView {...props} tab={tab} onTab={setTab} />;
}

describe("StopBoardView", () => {
  beforeEach(() => {
    board.arrivals = [];
  });

  it("renders stop alerts and flags severe affected routes", () => {
    const markup = renderToStaticMarkup(
      <Board
        stopId="entur:NSR:StopPlace:337"
        title="Oslo S"
        onBack={() => {}}
        onDepartureClick={() => {}}
      />,
    );

    expect(markup).toContain("Platform change");
    expect(markup).toContain("Kongsvinger:alert");
    // AttributionStrip mock renders source names — confirms strip is wired.
    expect(markup).toContain("Row A");
    expect(markup).not.toContain("Entur");
    expect(markup).not.toContain("Hidden B");
  });

  it("keeps the way back to departures when arrivals run out", () => {
    const renderBoard = () => (
      <Board
        stopId="entur:NSR:StopPlace:337"
        title="Oslo S"
        onBack={() => {}}
        onDepartureClick={() => {}}
      />
    );
    // An arrival's headsign is where the train comes from.
    board.arrivals = [arrival];
    const view = render(renderBoard());
    fireEvent.click(screen.getByRole("button", { name: "Arrivals" }));
    expect(screen.getByText("From Lillestrøm:ok")).toBeTruthy();

    // A refetch returns no arrivals while the Arrivals tab is selected.
    board.arrivals = [];
    view.rerender(renderBoard());
    expect(screen.getByText("No Arrivals found.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Departures" }));
    expect(screen.getByText("Kongsvinger:alert")).toBeTruthy();
  });
});
