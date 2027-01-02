import { useDirectionsStore } from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import type { TransitDirectionsPlan } from "./useTransitDirectionsPlan";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
const refresh = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useRefreshTransitItinerary: () => ({ mutateAsync: refresh, isPending: false }),
}));
const startTransit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/navigation/trip/useStartNavigation", () => ({
  useStartNavigation: () => ({ startTransit }),
}));
vi.mock("@/lib/navigation/navNotify", () => ({ ensureNotificationPermission: vi.fn() }));
vi.mock("@/components/ui/AttributionStrip", () => ({ AttributionStrip: () => null }));

import { TransitItineraryResults } from "./TransitItineraryResults";

/** A bus at this hour, planned long enough ago to be looked up again before it starts. */
const bus = (hour: string, tripId: string): TripItinerary => ({
  duration: 600,
  startTime: `2026-11-04T${hour}:00:00Z`,
  endTime: `2026-11-04T${hour}:10:00Z`,
  transfers: 0,
  walkDistance: 0,
  refreshToken: `token-${tripId}`,
  legs: [
    {
      mode: "bus",
      tripId,
      route: { shortName: "12", longName: "Bus 12" },
      startTime: `2026-11-04T${hour}:00:00Z`,
      endTime: `2026-11-04T${hour}:10:00Z`,
      from: { name: "A", lat: 0, lng: 0 },
      to: { name: "B", lat: 0, lng: 0.02 },
      geometry: {
        type: "LineString",
        coordinates: [
          [0, 0],
          [0.02, 0],
        ],
      },
    },
  ],
});

/** The panel over the itineraries of the store, as the plan provides them. */
function Panel({
  search = "first search",
  plan,
}: {
  search?: string;
  plan?: Partial<Pick<TransitDirectionsPlan, "planQuery" | "paging">>;
}) {
  const itineraries = useDirectionsStore((s) => s.transitItineraries);
  const transit = {
    queryIdentity: search,
    itineraries,
    planQuery: { isLoading: false, data: { itineraries } },
    paging: { isPage: false },
    freshnessByItinerary: new WeakMap(),
    attributions: [],
    choose: vi.fn(),
    ...plan,
  } as unknown as TransitDirectionsPlan;
  return (
    <TransitItineraryResults
      transit={transit}
      recovery={{} as never}
      details={{} as never}
      onNotify={() => {}}
    />
  );
}

const chosen = () => useDirectionsStore.getState().activeItineraryIndex;
const startButton = () => screen.getByRole("button", { name: "navigation.start" });

describe("starting a connection that is looked up again first", () => {
  let answer: (itinerary: TripItinerary) => Promise<void>;
  beforeEach(() => {
    startTransit.mockReset().mockResolvedValue({ ok: true });
    refresh.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = (itinerary) =>
            act(async () => resolve({ data: { itinerary, fallbackOccurred: false } }));
        }),
    );
    const store = useDirectionsStore.getState();
    store.setTransitItineraries([bus("10", "first"), bus("11", "second"), bus("12", "third")]);
    store.setActiveItineraryIndex(1);
  });
  afterEach(() => {
    cleanup();
    useDirectionsStore.getState().close();
  });

  it("starts the updated connection, which stays the chosen one", async () => {
    render(<Panel />);
    await userEvent.click(startButton());
    const updated = { ...bus("11", "second"), endTime: "2026-11-04T11:14:00Z" };
    await answer(updated);

    expect(chosen()).toBe(1);
    expect(nth(useDirectionsStore.getState().transitItineraries, 1)).toMatchObject({
      endTime: updated.endTime,
    });
    expect(startTransit).toHaveBeenCalledOnce();
    const { itinerary, signal } = startTransit.mock.calls[0]?.[0] ?? {};
    expect(itinerary).toEqual(updated);
    expect(signal.aborted).toBe(false);
  });

  it("starts nothing and leaves the choice alone once another connection is chosen", async () => {
    render(<Panel />);
    await userEvent.click(startButton());
    act(() => useDirectionsStore.getState().setActiveItineraryIndex(2));
    await answer(bus("11", "second"));

    expect(chosen()).toBe(2);
    expect(startTransit).not.toHaveBeenCalled();
    expect(startButton()).toBeEnabled();
  });

  it("starts nothing once another search has put a connection in its place", async () => {
    const { rerender } = render(<Panel />);
    await userEvent.click(startButton());
    act(() => {
      useDirectionsStore.getState().setTransitItineraries([bus("10", "a"), bus("11", "b")]);
      useDirectionsStore.getState().setActiveItineraryIndex(1);
    });
    rerender(<Panel search="another search" />);
    await answer(bus("11", "second"));

    expect(startTransit).not.toHaveBeenCalled();
    expect(startButton()).toBeEnabled();
  });
});

describe("a list that another request updates", () => {
  const query = (state: object) =>
    ({ data: undefined, isLoading: false, isError: false, ...state }) as never;
  beforeEach(() => {
    useDirectionsStore.getState().setTransitItineraries([bus("10", "a"), bus("11", "b")]);
  });
  afterEach(() => {
    cleanup();
    useDirectionsStore.getState().close();
  });

  it("stays while later connections load, and when they cannot be loaded", async () => {
    const paging = { isPage: true, direction: "next", previousToken: "earlier" } as never;
    const { rerender } = render(
      <Panel plan={{ paging, planQuery: query({ isLoading: true, isFetching: true }) }} />,
    );
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.getByRole("button", { name: /laterConnections/ })).toBeDisabled();

    const refetch = vi.fn();
    rerender(<Panel plan={{ paging, planQuery: query({ isError: true, refetch }) }} />);
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.getByRole("status")).toHaveTextContent("common.refreshFailed");
    await userEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it("gives way to the wait for another search", () => {
    render(<Panel plan={{ planQuery: query({ isLoading: true }) }} />);
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
  });
});
