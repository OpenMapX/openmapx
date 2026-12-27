import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test";

const values = vi.hoisted(() => {
  const row = (id: string, mode: string, name: string) => ({
    tripId: id,
    scheduledAt: "2026-01-01T00:00:00Z",
    headsign: id,
    route: { id, shortName: id, longName: "", mode },
    contributors: [{ sourceId: id, name }],
  });
  return {
    departures: [row("a", "rail", "Rail supplier A"), row("b", "bus", "Hidden bus B")],
    arrivals: [row("d", "rail", "Arrival supplier D")],
  };
});
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useLinkedTransitDepartures: () => ({
    data: values.departures,
    attributions: [{ sourceId: "z", name: "Envelope Z" }],
    isLoading: false,
  }),
  useLinkedTransitArrivals: () => ({ data: values.arrivals, attributions: [], isLoading: false }),
  useLinkedTransitAlerts: () => ({
    data: [],
    attributions: [{ sourceId: "x", name: "Hidden alerts X" }],
  }),
}));
vi.mock("./DepartureRow", () => ({
  DepartureRow: ({ departure }: { departure: { tripId: string } }) => <div>{departure.tripId}</div>,
}));
vi.mock("@/components/ui/AttributionStrip", () => ({
  AttributionStrip: ({ attributions }: { attributions: Array<{ name: string }> }) => (
    <div data-testid="credits">{attributions.map((receipt) => receipt.name).join(";")}</div>
  ),
}));

import { PlaceDeparturesView, type PlaceDeparturesViewProps } from "./PlaceDeparturesView";
import type { BoardTab } from "./TransitBoardHeader";

/** The board under an owner that holds the chosen list, as the place card does. */
function Board(props: Omit<PlaceDeparturesViewProps, "tab" | "onTab">) {
  const [tab, setTab] = useState<BoardTab>("departures");
  return <PlaceDeparturesView {...props} tab={tab} onTab={setTab} />;
}

describe("displayed board provenance", () => {
  it("credits only the active tab and selected mode", () => {
    render(
      <Board
        place={{ name: "Stop", coordinates: [13.4, 52.5] } as never}
        modeFilter="rail"
        onBack={() => {}}
        onDepartureClick={() => {}}
      />,
    );
    expect(screen.getByTestId("credits").textContent).toBe("Rail supplier A");
    fireEvent.click(screen.getByRole("button", { name: "arrivals" }));
    expect(screen.getByTestId("credits").textContent).toBe("Arrival supplier D");
  });
});

describe("departures and arrivals toggle", () => {
  const initialArrivals = values.arrivals;
  afterEach(() => {
    values.arrivals = initialArrivals;
  });

  it("keeps the way back to departures when arrivals run out", () => {
    const renderBoard = () => (
      <Board
        place={{ name: "Stop", coordinates: [13.4, 52.5] } as never}
        onBack={() => {}}
        onDepartureClick={() => {}}
      />
    );
    const view = render(renderBoard());
    fireEvent.click(screen.getByRole("button", { name: "arrivals" }));
    expect(screen.getByText("d")).toBeTruthy();

    // A refetch returns no arrivals while the Arrivals tab is selected.
    values.arrivals = [];
    view.rerender(renderBoard());
    expect(screen.queryByText("d")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "departures" }));
    expect(screen.getByText("a")).toBeTruthy();
  });
});
