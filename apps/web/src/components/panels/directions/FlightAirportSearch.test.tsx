import { useDirectionsStore } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { expect, it, vi } from "vitest";
import { FlightPanel } from "./FlightPanel";

vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useNearestAirports: () => ({ isLoading: false }),
  useFlightProviders: () => ({ data: { providers: [] } }),
  useAirportSearch: (query: string) => ({
    data: {
      matches:
        query === "vie"
          ? [
              {
                id: "1",
                name: "Vienna International",
                iata: "VIE",
                municipality: "Schwechat",
                lng: 16.57,
                lat: 48.11,
              },
              { id: "2", name: "No code" },
            ]
          : [],
    },
  }),
}));

it("chooses an airport by keyboard and excludes airports without a code", async () => {
  const previous = useDirectionsStore.getState().waypoints;
  useDirectionsStore.getState().setWaypoint(0, [16, 48], "Vienna");
  useDirectionsStore.getState().setWaypoint(1, [13, 52], "Berlin");
  try {
    const user = userEvent.setup();
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <FlightPanel />
      </NextIntlClientProvider>,
    );
    await user.type(screen.getByRole("combobox", { name: en.directions.flightFrom }), "vie");
    expect(within(await screen.findByRole("listbox")).getByRole("option")).toHaveTextContent(
      "VIE · Vienna International · Schwechat",
    );
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByText("VIE")).toBeInTheDocument();
    expect(screen.queryByRole("listbox")).toBeNull();
  } finally {
    cleanup();
    useDirectionsStore.setState({ waypoints: previous });
  }
});
