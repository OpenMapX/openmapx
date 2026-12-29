import { createTheme } from "@mui/material/styles";
import type { TransitStop } from "@openmapx/mobility-core/transit";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LineDetail } from "./LineDetail";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const query = vi.hoisted(() => ({ stopRequest: vi.fn(), isError: false, refetch: vi.fn() }));
const stops = vi.hoisted(() => [
  { id: "otdch:bern", name: "Bern", lat: 46.949, lng: 7.439, sequence: 1 },
  { id: "otdch:thun", name: "Thun", sequence: 2 },
  { id: "otdch:spiez", name: "Spiez", lat: 46.686, lng: 7.68, sequence: 3 },
]);
vi.mock("@openmapx/core", () => ({
  routeColor: () => "#0055aa",
  useRouteAlerts: () => ({ data: [] }),
  useRouteStops: (id: string, hint?: string) => {
    query.stopRequest(id, hint);
    return { data: stops, isLoading: false, ...query };
  },
  useTransitRoute: () => ({
    data: { id: "otdch:ic6", shortName: "IC6", longName: "Spiez", mode: "rail" },
    isLoading: false,
  }),
}));

const currentStop: TransitStop = {
  id: "otdch:bern",
  name: "Bern",
  lat: 46.949,
  lng: 7.439,
  modes: ["rail"],
  provider: "otdch",
};

describe("LineDetail stop list", () => {
  it("lists a stop without coordinates in order but does not offer it as a place", () => {
    const onSelectStop = vi.fn();
    render(
      <LineDetail
        routeId="otdch:ic6"
        hintStopId={currentStop.id}
        currentStop={currentStop}
        onBack={() => {}}
        onSelectStop={onSelectStop}
      />,
    );

    expect(query.stopRequest).toHaveBeenLastCalledWith("otdch:ic6", "otdch:bern");
    const rows = screen.getAllByRole("button", { name: /Bern|Thun|Spiez/ });
    expect(rows.map((row) => within(row).getAllByText(/Bern|Thun|Spiez/)[0]?.textContent)).toEqual([
      "Bern",
      "Thun",
      "Spiez",
    ]);
    const thun = screen.getByRole("button", { name: /Thun/ });
    expect(thun).toBeDisabled();
    // The unplaced row says why it cannot be opened; placed rows do not.
    expect(within(thun).getByText("stopNotPlaced")).toBeInTheDocument();
    expect(screen.getAllByText("stopNotPlaced")).toHaveLength(1);
    // Non-current stops share the secondary shade; the italic caption marks the unplaced one.
    const { secondary } = createTheme().palette.text;
    expect(within(thun).getByText("Thun")).toHaveStyle({ color: secondary });
    expect(within(screen.getByRole("button", { name: /Spiez/ })).getByText("Spiez")).toHaveStyle({
      color: secondary,
    });
    expect(within(thun).getByText("stopNotPlaced")).toHaveStyle({
      color: secondary,
      fontStyle: "italic",
    });

    fireEvent.click(thun);
    expect(onSelectStop).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Spiez/ }));
    expect(onSelectStop).toHaveBeenCalledWith(
      expect.objectContaining({ id: "otdch:spiez", lat: 46.686, lng: 7.68 }),
    );
  });
});

it("keeps known stops while offering a retry after a failed refresh", () => {
  query.isError = true;
  try {
    render(<LineDetail routeId="otdch:ic6" onBack={() => {}} />);
    expect(screen.getByText("Bern")).toBeInTheDocument();
    expect(screen.getByText("couldNotLoadStops")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    expect(query.refetch).toHaveBeenCalledOnce();
  } finally {
    query.isError = false;
  }
});
