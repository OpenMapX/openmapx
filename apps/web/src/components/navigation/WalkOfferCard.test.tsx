import type { Route } from "@openmapx/core";
import { useDirectionsStore, useNavigationStore } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocationCard } from "@/components/panels/locationCard";
import type { SaveParkingResult } from "@/components/panels/parking/useSaveParking";
import type { TripChannel } from "@/lib/navigation/trip/tripChannel";
import { TripCommands } from "@/lib/navigation/trip/tripCommands";
import { useWalkOffer } from "@/lib/navigation/trip/walkOffer";
import { act, render, screen, userEvent, waitFor } from "@/test";
import { showGroundTrip } from "@/test/trips";

const state = vi.hoisted(() => ({
  saveHere: vi.fn(async (): Promise<SaveParkingResult> => "saved"),
  fetchDirections: vi.fn(),
}));

/** The trip session as the page reaches it; it agrees to everything. */
const request = vi.fn<TripChannel["request"]>(async (type) => ({
  type: type === "session.prepare" ? "session.prepared" : "session.started",
  payload: { sessionId: "walk", revision: 1 },
}));
const belongsTo = vi.fn();
const runtime = {
  state: "browser",
  commands: new TripCommands({ request }, () => null),
  pageTrip: { load: async () => {}, belongsTo },
};
vi.mock("@/lib/mobile/MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));
vi.mock("@/components/panels/parking/useSaveParking", () => ({
  useSaveParking: () => ({ saveHere: state.saveHere, saveAt: vi.fn(), isSaving: false }),
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => ({ data: { user: { id: "driver" } } }),
  fetchDirections: state.fetchDirections,
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

import { WalkOfferCard } from "./WalkOfferCard";

const walk = {
  distance: 400,
  duration: 300,
  geometry: [
    [10, 50.0168],
    [10, 50.02],
  ],
  legs: [],
  steps: [],
  mode: "walking",
} as unknown as Route;

const offer = {
  from: [10, 50.0168] as [number, number],
  to: [10, 50.02] as [number, number],
  journey: {
    version: 2 as const,
    mode: "driving" as const,
    waypoints: [
      { lng: 10, lat: 50 },
      { lng: 10, lat: 50.02, label: "Museum" },
    ],
    avoidFerries: true,
  },
  mode: "motorcycle" as const,
};

const planTo = (coords: [number, number] | null) =>
  useDirectionsStore.setState(({ waypoints }) => ({
    waypoints: waypoints.map((stop, i) =>
      i === waypoints.length - 1 ? { ...stop, coords } : stop,
    ),
  }));

const card = () => screen.queryByRole("region", { name: "Parked here?" });

beforeEach(() => {
  vi.clearAllMocks();
  state.fetchDirections.mockResolvedValue({ routes: [walk], provider: "valhalla" });
  useNavigationStore.getState().clearTrip();
  useWalkOffer.setState({ offer });
});

describe("WalkOfferCard", () => {
  it("starts the walk from the car to the destination as a trip of its own", async () => {
    render(<WalkOfferCard />);
    expect(await screen.findByText("Walk to Museum: 5 min (400 m)")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Parked here?" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Start walking" }));

    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    // The drive has ended, so nothing is left to complete.
    expect(request.mock.calls.map(([type]) => type)).toEqual(["session.prepare", "session.start"]);
    expect(request.mock.calls[0]?.[1]).toEqual({
      startPackage: expect.objectContaining({
        mode: "walking",
        route: walk,
        journey: offer.journey,
        destinationWaypoints: [offer.from, offer.to],
        routeOptions: expect.objectContaining({ avoidFerries: true }),
      }),
    });
    expect(belongsTo).toHaveBeenCalledWith("driver");
  });

  it("saves the parking spot once, and only when asked", async () => {
    render(<WalkOfferCard />);
    const save = await screen.findByRole("button", { name: "Save parking" });
    expect(state.saveHere).not.toHaveBeenCalled();
    let found = () => {};
    state.saveHere.mockReturnValueOnce(new Promise((resolve) => (found = () => resolve("saved"))));
    await userEvent.click(save);
    expect(state.saveHere).toHaveBeenCalledExactlyOnceWith({
      source: "arrival",
      mode: "motorcycle",
    });
    // The position can take a while.
    for (const name of ["Save parking", "Start walking"])
      expect(screen.getByRole("button", { name })).toBeDisabled();
    await act(async () => found());
    expect(await screen.findByText("Parking saved")).toBeInTheDocument();
    expect(save).toBeDisabled();
  });

  it("can save the parking spot after the question for the vehicle was cancelled", async () => {
    state.saveHere.mockResolvedValueOnce("cancelled");
    render(<WalkOfferCard />);
    const save = await screen.findByRole("button", { name: "Save parking" });
    await userEvent.click(save);
    expect(save).toBeEnabled();
    expect(screen.queryByText(/saved|location/i)).toBeNull();
  });

  it("still saves the parking spot when no walk can be planned", async () => {
    state.fetchDirections.mockRejectedValue(new Error("offline"));
    render(<WalkOfferCard />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Start walking" })).toBeNull());
    expect(screen.getByRole("button", { name: "Save parking" })).toBeEnabled();
  });

  it.each([
    ["it is closed", () => userEvent.click(screen.getByRole("button", { name: "Close" }))],
    ["another trip begins", async () => act(() => showGroundTrip(walk))],
    ["a route to somewhere else is planned", async () => act(() => planTo([11, 51]))],
    [
      "the card of another point opens",
      async () => {
        const other = { ariaLabel: "Pin", icon: null, heading: "Pin", actions: null };
        render(<LocationCard {...other} onClose={() => {}} />);
        expect(screen.getByRole("region", { name: "Pin" })).toBeInTheDocument();
      },
    ],
  ])("goes away for good when %s", async (_, end) => {
    render(<WalkOfferCard />);
    expect(card()).toBeInTheDocument();
    await end();
    expect(card()).toBeNull();
    act(() => useNavigationStore.getState().clearTrip());
    expect(card()).toBeNull();
  });

  it("stays while the route is shown again or closed", () => {
    act(() => planTo([10, 50.02]));
    render(<WalkOfferCard />);
    act(() => planTo([10, 50.02]));
    act(() => planTo(null));
    expect(card()).toBeInTheDocument();
  });
});
